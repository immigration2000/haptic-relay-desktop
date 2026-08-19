// =============================================================================
// [하드웨어 컨트롤러] 시리얼 포트로 실제 장비를 움직이는 마지막 단계
// =============================================================================
// 모션 프레임 하나가 장비에 닿기까지 이 파일 안에서 거치는 순서:
//
//   queueMotion(frame)
//     +- applyProtection   : 시청자 보호 설정 적용 (강도 상한, 위치 범위, 일시정지)
//     +- latestFrame 에 저장하고 타이머 예약
//   flushLatest()
//     +- applyProfile      : 장비 프로필 적용 (스트로크 범위, 방향 반전)
//     +- encodeTCodeMotion : T-Code 문자열로 변환
//     +- writePayload      : 시리얼 포트에 실제로 쓰기
//
// 왜 보호(protection)와 프로필(profile)을 나눠서 적용하나?
//   protection = "시청자가 원하는 한계".   예: 강도 50% 넘는 건 싫다
//   profile    = "내 장비의 물리적 특성". 예: 이 기기는 0.2~0.8 구간만 안전하다
//   성격이 다르므로 따로 관리하고, 보호를 먼저 적용합니다.
//
// 안전장치 두 가지 (사람 몸에 닿는 기기라서 넣은 것)
//   1) safety timeout : 새 모션이 일정 시간 안 오면 자동으로 정지합니다.
//                       네트워크가 끊겼는데 장비가 마지막 자세로 계속 있는 것을 막습니다.
//   2) emergencyStop  : 쓰기가 실패하면 { stopped: false } 를 돌려줍니다.
//                       "정지했다"고 거짓으로 말하지 않는 것이 핵심입니다.
//                       화면은 이 값을 보고 "전원을 직접 차단하라"고 안내합니다.
//
// writing 플래그가 있는 이유
//   시리얼 쓰기는 느립니다. 이전 쓰기가 안 끝났는데 또 쓰면 명령이 섞입니다.
//   그래서 한 번에 하나만 쓰고, 그 사이 들어온 프레임은 latestFrame 으로 덮어씁니다.
// =============================================================================

import { SerialPort } from 'serialport';
import type { HardwareOutputSnapshot, HardwareProfile, HardwareProtection, MotionFrame } from '../protocol.js';
import {
  clamp01,
  HARDWARE_MAX_HZ,
  HARDWARE_SAFETY_TIMEOUT_MS,
  maxHzToInterval,
  normalizeOptionalTimeoutMs,
  TCODE_INTERVAL_MS,
  TCODE_LINEAR_AXIS,
  TCODE_VIBRATION_AXIS
} from '../tuning.js';
import { encodeTCodeMotion, encodeTCodeProbe, encodeTCodeStop, parseTCodeProbe } from './tcode-encoder.js';

const TCODE_PROBE_TIMEOUT_MS = 350;
const HARDWARE_TEST_STEP_DELAY_MS = 180;
const HARDWARE_TEST_POSITIONS = [0.2, 0.5, 0.8, 0.5];
const DEFAULT_HARDWARE_PROFILE: HardwareProfile = {
  baudRate: 115200,
  linearAxis: TCODE_LINEAR_AXIS,
  vibrationAxis: TCODE_VIBRATION_AXIS,
  strokeMin: 0,
  strokeMax: 1,
  invertPosition: false
};
const DEFAULT_HARDWARE_PROTECTION: HardwareProtection = {
  intensityLimit: 1,
  positionMin: 0,
  positionMax: 1,
  paused: false
};

type HardwareLog = {
  level: 'info' | 'warning' | 'error';
  source: 'hardware' | 'protection';
  message: string;
  details?: string;
};

type HardwarePort = Pick<SerialPort, 'path' | 'isOpen' | 'open' | 'close' | 'write' | 'once' | 'on' | 'off'>;

type HardwareControllerOptions = {
  onLog?: (entry: HardwareLog) => void;
  onOutput?: (snapshot: HardwareOutputSnapshot) => void;
  createPort?: (options: { path: string; baudRate: number; autoOpen: false }) => HardwarePort;
  probeTimeoutMs?: number;
};

export class HardwareController {
  private port: HardwarePort | undefined;
  private readonly options: HardwareControllerOptions;
  private profile = DEFAULT_HARDWARE_PROFILE;
  private protection = DEFAULT_HARDWARE_PROTECTION;
  private latestFrame: MotionFrame | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private safetyTimer: NodeJS.Timeout | undefined;
  private writing = false;
  private readonly minIntervalMs = maxHzToInterval(HARDWARE_MAX_HZ);
  private readonly safetyTimeoutMs = normalizeOptionalTimeoutMs(HARDWARE_SAFETY_TIMEOUT_MS);

  constructor(options: HardwareControllerOptions | HardwareControllerOptions['onLog'] = {}) {
    this.options = typeof options === 'function' ? { onLog: options } : options;
  }

  async listPorts() {
    return SerialPort.list();
  }

  async connect(pathName: string, profile: HardwareProfile = DEFAULT_HARDWARE_PROFILE) {
    await this.disconnect();
    this.profile = normalizeProfile(profile);

    const createPort = this.options.createPort ?? (options => new SerialPort(options));
    this.port = createPort({
      path: pathName,
      baudRate: this.profile.baudRate,
      autoOpen: false
    });

    await new Promise<void>((resolve, reject) => {
      this.port?.open(error => (error ? reject(error) : resolve()));
    });

    const probe = await this.probeTCodeCapabilities();
    this.options.onLog?.({ level: 'info', source: 'hardware', message: 'hardware-connected', details: `${pathName} @ ${this.profile.baudRate}` });
    return { connected: true, path: pathName, baudRate: this.profile.baudRate, profile: this.profile, probe };
  }

  async setProtection(protection: HardwareProtection) {
    this.protection = normalizeProtection(protection);
    if (this.protection.paused) {
      await this.emergencyStop();
      this.options.onLog?.({ level: 'warning', source: 'protection', message: 'receive-paused' });
    } else {
      this.options.onLog?.({ level: 'info', source: 'protection', message: 'protection-updated', details: `intensity<=${this.protection.intensityLimit.toFixed(2)}, position ${this.protection.positionMin.toFixed(2)}-${this.protection.positionMax.toFixed(2)}` });
    }

    return { protection: this.protection };
  }

  async disconnect() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.clearSafetyTimer();
    this.latestFrame = undefined;

    if (!this.port?.isOpen) {
      this.port = undefined;
      return { connected: false };
    }

    await new Promise<void>((resolve, reject) => {
      this.port?.close(error => (error ? reject(error) : resolve()));
    });
    this.options.onLog?.({ level: 'info', source: 'hardware', message: 'hardware-disconnected' });
    this.port = undefined;
    return { connected: false };
  }

  queueMotion(frame: MotionFrame) {
    if (!this.port?.isOpen) {
      return { queued: false, reason: 'hardware-not-connected' };
    }

    const protectedFrame = applyProtection(frame, this.protection);
    if (!protectedFrame) {
      this.latestFrame = undefined;
      this.options.onLog?.({ level: 'warning', source: 'protection', message: 'motion-dropped-paused' });
      return { queued: false, reason: 'protection-paused' };
    }

    this.latestFrame = protectedFrame;
    this.scheduleSafetyStop();
    this.scheduleFlush();
    return { queued: true };
  }

  async emergencyStop() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.clearSafetyTimer();
    this.latestFrame = undefined;

    if (!this.port?.isOpen) {
      return { stopped: false, reason: 'hardware-not-connected' };
    }

    const payload = encodeTCodeStop({
      linearAxis: this.profile.linearAxis,
      vibrationAxis: this.profile.vibrationAxis,
      stopPosition: this.profile.strokeMin
    });

    const writeError = await this.writePayload(payload).then(() => {
      this.reportOutput('stop', payload);
      return undefined;
    }).catch(error => {
      console.error('hardware emergency stop failed', error);
      this.options.onLog?.({ level: 'error', source: 'hardware', message: 'hardware-stop-write-failed', details: formatError(error) });
      return error;
    });

    if (writeError) {
      return { stopped: false, reason: 'hardware-stop-write-failed' };
    }

    this.options.onLog?.({ level: 'warning', source: 'hardware', message: 'hardware-stopped' });
    return { stopped: true };
  }

  async runTestPattern() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.clearSafetyTimer();
    this.latestFrame = undefined;

    if (!this.port?.isOpen) {
      return { tested: false, reason: 'hardware-not-connected' };
    }

    this.options.onLog?.({ level: 'info', source: 'hardware', message: 'hardware-test-started' });

    try {
      for (const position of HARDWARE_TEST_POSITIONS) {
        const protectedFrame = applyProtection({
          intensity: 0.25,
          position,
          timestamp: Date.now()
        }, this.protection);

        if (!protectedFrame) {
          return { tested: false, reason: 'protection-paused' };
        }

        const payload = encodeTCodeMotion(applyProfile(protectedFrame, this.profile), {
          linearAxis: this.profile.linearAxis,
          vibrationAxis: this.profile.vibrationAxis,
          intervalMs: HARDWARE_TEST_STEP_DELAY_MS
        });
        await this.writePayload(payload);
        this.reportOutput('test', payload);
        await delay(HARDWARE_TEST_STEP_DELAY_MS);
      }

      return { tested: true, steps: HARDWARE_TEST_POSITIONS.length };
    } catch (error) {
      console.error('hardware test pattern failed', error);
      this.options.onLog?.({ level: 'error', source: 'hardware', message: 'hardware-test-failed', details: formatError(error) });
      throw error;
    } finally {
      await this.emergencyStop();
      this.options.onLog?.({ level: 'info', source: 'hardware', message: 'hardware-test-finished' });
    }
  }

  private scheduleFlush() {
    if (this.flushTimer || this.writing) return;

    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flushLatest();
    }, this.minIntervalMs);
  }

  private async flushLatest() {
    if (!this.port?.isOpen || !this.latestFrame) return;

    this.writing = true;
    const frame = this.latestFrame;
    this.latestFrame = undefined;

    const payload = encodeTCodeMotion(applyProfile(frame, this.profile), {
      linearAxis: this.profile.linearAxis,
      vibrationAxis: this.profile.vibrationAxis,
      intervalMs: TCODE_INTERVAL_MS
    });

    try {
      await this.writePayload(payload);
      this.reportOutput('motion', payload);
    } catch (error) {
      console.error('hardware write failed', error);
      this.options.onLog?.({ level: 'error', source: 'hardware', message: 'hardware-motion-write-failed', details: formatError(error) });
    } finally {
      this.writing = false;
      if (this.latestFrame) this.scheduleFlush();
    }
  }

  /**
   * [안전 타이머] 새 모션이 들어올 때마다 타이머를 다시 겁니다.
   *
   * 모션이 계속 들어오면 타이머는 계속 리셋되어 발동하지 않습니다.
   * 반대로 네트워크가 끊겨 모션이 뚝 끊기면 타이머가 살아남아 자동으로 정지시킵니다.
   * 이게 없으면 연결이 끊긴 순간의 자세로 장비가 계속 유지됩니다.
   */
  private scheduleSafetyStop() {
    if (!this.safetyTimeoutMs) return;

    this.clearSafetyTimer();
    this.safetyTimer = setTimeout(() => {
      this.safetyTimer = undefined;
      void this.emergencyStop().then(result => {
        if (result.stopped) {
          console.warn('hardware safety timeout triggered');
          this.options.onLog?.({ level: 'warning', source: 'hardware', message: 'hardware-safety-timeout' });
        }
      });
    }, this.safetyTimeoutMs);
  }

  private clearSafetyTimer() {
    if (!this.safetyTimer) return;
    clearTimeout(this.safetyTimer);
    this.safetyTimer = undefined;
  }

  private async probeTCodeCapabilities() {
    if (!this.port?.isOpen) return parseTCodeProbe([]);

    const chunks: string[] = [];
    const onData = (chunk: Buffer) => {
      chunks.push(chunk.toString('utf8'));
    };

    this.port.on('data', onData);
    try {
      await this.writePayload(encodeTCodeProbe());
      await new Promise(resolve => setTimeout(resolve, this.options.probeTimeoutMs ?? TCODE_PROBE_TIMEOUT_MS));
    } catch (error) {
      console.warn('hardware T-Code probe failed', error);
      this.options.onLog?.({ level: 'warning', source: 'hardware', message: 'hardware-probe-failed', details: formatError(error) });
    } finally {
      this.port?.off('data', onData);
    }

    const raw = chunks
      .join('')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);

    return parseTCodeProbe(raw);
  }

  private writePayload(payload: string) {
    return new Promise<void>((resolve, reject) => {
      if (!this.port?.isOpen) {
        reject(new Error('hardware-not-connected'));
        return;
      }

      this.port.write(payload, error => (error ? reject(error) : resolve()));
    });
  }

  private reportOutput(kind: HardwareOutputSnapshot['kind'], payload: string) {
    if (!this.port) return;
    this.options.onOutput?.({
      kind,
      command: payload.trim(),
      completedAt: Date.now(),
      portPath: this.port.path,
      baudRate: this.profile.baudRate
    });
  }
}

function formatError(error: unknown) {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown-error';
}

function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeProfile(profile: HardwareProfile): HardwareProfile {
  return {
    baudRate: profile.baudRate,
    linearAxis: profile.linearAxis.trim().toUpperCase(),
    vibrationAxis: profile.vibrationAxis?.trim().toUpperCase() || undefined,
    strokeMin: clamp01(profile.strokeMin),
    strokeMax: clamp01(profile.strokeMax),
    invertPosition: profile.invertPosition
  };
}

function applyProfile(frame: MotionFrame, profile: HardwareProfile): MotionFrame {
  const low = Math.min(profile.strokeMin, profile.strokeMax);
  const high = Math.max(profile.strokeMin, profile.strokeMax);
  const normalizedPosition = profile.invertPosition ? 1 - frame.position : frame.position;

  return {
    ...frame,
    position: low + clamp01(normalizedPosition) * (high - low)
  };
}

function normalizeProtection(protection: HardwareProtection): HardwareProtection {
  return {
    intensityLimit: clamp01(protection.intensityLimit),
    positionMin: clamp01(protection.positionMin),
    positionMax: clamp01(protection.positionMax),
    paused: protection.paused
  };
}

/**
 * 시청자가 설정한 보호 한계를 프레임에 적용합니다.
 *
 * 반환값이 undefined 면 "이 프레임은 아예 내보내지 말라"는 뜻입니다(일시정지 상태).
 * 0을 돌려주지 않고 undefined 를 쓰는 이유: 0도 "0 위치로 움직여라"라는 정상 명령이라
 * "움직이지 마라"와 구분이 안 되기 때문입니다.
 */
function applyProtection(frame: MotionFrame, protection: HardwareProtection): MotionFrame | undefined {
  if (protection.paused) return undefined;

  const low = Math.min(protection.positionMin, protection.positionMax);
  const high = Math.max(protection.positionMin, protection.positionMax);

  return {
    intensity: Math.min(clamp01(frame.intensity), protection.intensityLimit),
    position: low + clamp01(frame.position) * (high - low),
    timestamp: frame.timestamp
  };
}
