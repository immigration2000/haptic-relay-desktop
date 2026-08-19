// =============================================================================
// [모션 지연 버퍼] 받은 움직임을 일부러 늦게 내보내는 큐
// =============================================================================
// 왜 일부러 늦추나?
//   스트리머의 "영상"은 방송 플랫폼을 거치면서 몇 초 늦게 도착합니다.
//   반면 "모션"은 이 앱의 릴레이를 타고 거의 즉시 도착합니다.
//   그대로 두면 아직 화면에 안 나온 장면의 움직임이 먼저 느껴집니다.
//   그래서 시청자가 자기 영상 지연에 맞춰 모션을 늦출 수 있게 만든 장치입니다.
//
// 사용법은 세 함수뿐입니다.
//   enqueue(frame, 받은시각) -> 지연이 0이면 즉시 반환, 아니면 큐에 쌓고 빈 배열 반환
//   drain(현재시각)          -> 나갈 때가 된 프레임만 꺼냄
//   nextWaitMs(현재시각)     -> "다음 프레임까지 몇 ms 남았나" (타이머 예약용)
//
// 왜 프레임마다 setTimeout 을 걸지 않나?
//   초당 60개면 타이머가 60개 생깁니다. 대신 "가장 먼저 나갈 것" 하나만 예약하고,
//   깨어나면 그때까지 밀린 것을 한꺼번에 꺼냅니다.
//   (실제 예약은 relay-client.ts 의 scheduleDelayedMotion 이 합니다)
//
// maxFrames 상한을 두는 이유
//   지연을 크게 잡고 오래 두면 메모리가 계속 늘어납니다. 상한을 넘으면 가장 오래된 것부터
//   버리고 overflowFrames 로 몇 개 버렸는지 셉니다.
// =============================================================================

import type { MotionFrame } from '../protocol.js';

export const MIN_MOTION_DELAY_MS = 0;
export const MAX_MOTION_DELAY_MS = 10_000;
export const MOTION_DELAY_STEP_MS = 100;
export const DEFAULT_MAX_DELAYED_FRAMES = 2_048;

type DelayedFrame = {
  frame: MotionFrame;
  dueAtMs: number;
};

export type MotionDelayStats = {
  motionDelayMs: number;
  bufferedFrames: number;
  overflowFrames: number;
};

export class MotionDelayBuffer {
  private motionDelayMs = 0;
  private entries: DelayedFrame[] = [];
  private overflowFrames = 0;
  private lastReceivedAtMs: number | undefined;

  constructor(private readonly maxFrames = DEFAULT_MAX_DELAYED_FRAMES) {
    if (!Number.isInteger(maxFrames) || maxFrames < 1) throw new Error('invalid-motion-buffer-capacity');
  }

  setDelayMs(value: number) {
    const nextDelayMs = validateMotionDelayMs(value);
    if (nextDelayMs === this.motionDelayMs) return this.stats();
    this.motionDelayMs = nextDelayMs;
    this.clear();
    return this.stats();
  }

  /**
   * 프레임을 큐에 넣습니다.
   * 반환값은 "지금 당장 내보내도 되는 프레임 목록"입니다.
   *
   * receivedAtMs 는 Date.now() 가 아니라 performance.now() 를 넣습니다.
   * Date.now() 는 시스템 시계라 시간 동기화 등으로 갑자기 뒤로 갈 수 있고,
   * 그러면 지연 계산이 어긋납니다. performance.now() 는 항상 앞으로만 갑니다.
   */
  enqueue(frame: MotionFrame, receivedAtMs: number) {
    if (!Number.isFinite(receivedAtMs)) throw new Error('invalid-motion-received-time');
    // 지연이 0이면 큐를 거칠 이유가 없습니다. 바로 내보냅니다.
    if (this.motionDelayMs === 0) return [frame];
    if (this.lastReceivedAtMs !== undefined && receivedAtMs < this.lastReceivedAtMs) {
      throw new Error('invalid-motion-received-time');
    }

    this.entries.push({ frame, dueAtMs: receivedAtMs + this.motionDelayMs });
    this.lastReceivedAtMs = receivedAtMs;
    if (this.entries.length > this.maxFrames) {
      this.entries.shift();
      this.overflowFrames += 1;
    }
    return [];
  }

  drain(nowMs: number) {
    if (!Number.isFinite(nowMs)) throw new Error('invalid-motion-current-time');
    const due: MotionFrame[] = [];
    while (this.entries[0] && this.entries[0].dueAtMs <= nowMs) {
      due.push(this.entries.shift()!.frame);
    }
    if (this.entries.length === 0) this.lastReceivedAtMs = undefined;
    return due;
  }

  nextWaitMs(nowMs: number) {
    if (!Number.isFinite(nowMs)) throw new Error('invalid-motion-current-time');
    const next = this.entries[0];
    return next ? Math.max(0, next.dueAtMs - nowMs) : undefined;
  }

  clear() {
    this.entries = [];
    this.lastReceivedAtMs = undefined;
  }

  stats(): MotionDelayStats {
    return {
      motionDelayMs: this.motionDelayMs,
      bufferedFrames: this.entries.length,
      overflowFrames: this.overflowFrames
    };
  }
}

export function validateMotionDelayMs(value: number) {
  if (!Number.isInteger(value)
    || value < MIN_MOTION_DELAY_MS
    || value > MAX_MOTION_DELAY_MS
    || value % MOTION_DELAY_STEP_MS !== 0) {
    throw new Error('invalid-motion-delay');
  }
  return value;
}
