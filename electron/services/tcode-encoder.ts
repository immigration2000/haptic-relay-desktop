// =============================================================================
// [T-Code 인코더] 0.0~1.0 숫자를 실제 장비가 알아듣는 문자열로 바꾸는 곳
// =============================================================================
// T-Code 는 OSR/SR6 계열 햅틱 장비가 쓰는 아주 단순한 텍스트 명령입니다.
// 시리얼 포트로 한 줄씩 보냅니다.
//
//   L04200I16   ->  L0 축을, 4200 위치(=0.42)로, 16ms 에 걸쳐 이동
//     L0    축 이름 (L=선형/스트로크, V=진동, R=회전, A=보조)
//     4200  위치. 0.0~1.0 을 0~9999 로 확대한 값
//     I16   이동에 걸릴 시간(ms). 이게 있어야 뚝뚝 끊기지 않고 부드럽게 움직입니다.
//
//   L04200I16 V08000  ->  한 줄에 여러 축을 공백으로 구분해 함께 보낼 수 있음
//   DSTOP             ->  즉시 정지
//   D1 / D2           ->  장비 정보와 지원 축을 물어보는 질의(probe)
//
// 긴급정지가 DSTOP 하나로 안 끝나는 이유
//   DSTOP 을 무시하는 펌웨어가 있어서, 곧바로 "0 위치로 가라"는 명령을 한 번 더 보냅니다.
//   둘 중 하나라도 먹히면 멈춥니다. (encodeTCodeStop 참고)
// =============================================================================

import type { MotionFrame } from '../protocol.js';
import { clamp01 } from '../tuning.js';

export type TCodeOptions = {
  linearAxis: string;
  vibrationAxis?: string;
  intervalMs?: number;
  stopPosition?: number;
};

export type TCodeProbeResult = {
  detected: boolean;
  raw: string[];
  version?: string;
  axes: string[];
};

export function encodeTCodeMotion(frame: MotionFrame, options: TCodeOptions) {
  const commands = [
    encodeAxis(options.linearAxis, frame.position, options.intervalMs)
  ];

  if (options.vibrationAxis) {
    commands.push(encodeAxis(options.vibrationAxis, frame.intensity));
  }

  return `${commands.join(' ')}\n`;
}

export function encodeTCodeStop(options: TCodeOptions) {
  const fallback = encodeTCodeMotion({
    intensity: 0,
    position: options.stopPosition ?? 0,
    timestamp: Date.now()
  }, {
    ...options,
    intervalMs: 1
  }).trim();

  return `DSTOP\n${fallback}\n`;
}

export function encodeTCodeProbe() {
  return 'D1\nD2\n';
}

export function parseTCodeProbe(raw: string[]) {
  const text = raw.join('\n');
  const version = text.match(/(?:t-?code|version|v)\s*[:= ]\s*(v?\d+(?:\.\d+)?)/i)?.[1];
  const axes = [...new Set(text.match(/\b[LRVA][0-9]\b/gi)?.map(axis => axis.toUpperCase()) ?? [])].sort();

  return {
    detected: raw.length > 0,
    raw,
    version,
    axes
  } satisfies TCodeProbeResult;
}

function encodeAxis(axis: string, value: number, intervalMs?: number) {
  const normalizedAxis = normalizeAxis(axis);
  const magnitude = Math.min(9999, Math.round(clamp01(value) * 10000)).toString().padStart(4, '0');
  const interval = intervalMs && intervalMs > 0 ? `I${Math.round(intervalMs)}` : '';
  return `${normalizedAxis}${magnitude}${interval}`;
}

function normalizeAxis(axis: string) {
  const normalized = axis.trim().toUpperCase();
  if (!/^[LRVA][0-9]$/.test(normalized)) {
    throw new Error(`invalid-tcode-axis:${axis}`);
  }
  return normalized;
}
