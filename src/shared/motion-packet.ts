// =============================================================================
// [모션 패킷 인코더/디코더] 움직임 하나를 네트워크로 보낼 바이트로 바꾸는 곳
// =============================================================================
// 왜 JSON을 안 쓰나?
//   모션은 초당 30~60번 전송됩니다. JSON은 사람이 읽기 좋지만 크고 파싱이 느립니다.
//   여기서는 고정 20바이트 이진 패킷을 써서 크기와 처리 비용을 줄입니다.
//
// v2 패킷 구조 (총 20바이트, 빅엔디안 = 큰 자릿수를 앞쪽에 저장)
//   [0]      version       1바이트  항상 2
//   [1]      flags         1바이트  예비 플래그
//   [2~5]    sequence      4바이트  몇 번째 프레임인지 (중복/유실 판단용)
//   [6~13]   sourceTimeMs  8바이트  보낸 쪽 시각
//   [14~15]  durationMs    2바이트  이 프레임이 유지될 시간
//   [16~17]  position      2바이트  위치 0.0~1.0 을 0~65535 로 확대
//   [18~19]  intensity     2바이트  강도 0.0~1.0 을 0~65535 로 확대
//
// 0.0~1.0 실수를 왜 정수로 바꾸나?
//   소수점(float)은 바이트를 더 쓰고 기기마다 미세하게 다를 수 있습니다.
//   0~65535 정수로 바꾸면 2바이트면 충분하고 어디서나 같은 값이 나옵니다.
//
// v1(4바이트) 패킷도 읽을 수 있게 남겨뒀습니다. 구버전 앱과의 호환용입니다.
// =============================================================================

import type { MotionFrame } from './protocol.js';
import { clamp01 } from './tuning.js';

const V1_PACKET_SIZE = 4;
const V2_PACKET_SIZE = 20;
const V2_VERSION = 2;
const UINT16_SCALE = 65535;

export function encodeMotionPacket(frame: MotionFrame) {
  const packet = new Uint8Array(V2_PACKET_SIZE);
  const view = new DataView(packet.buffer);
  view.setUint8(0, V2_VERSION);
  view.setUint8(1, toUint8(frame.flags ?? 0));
  view.setUint32(2, toUint32(frame.sequence ?? 0), false);
  view.setBigUint64(6, BigInt(toSafeTimestamp(frame.sourceTimeMs ?? frame.timestamp)), false);
  view.setUint16(14, toUint16Raw(frame.durationMs ?? 0), false);
  view.setUint16(16, toUint16(frame.position), false);
  view.setUint16(18, toUint16(frame.intensity), false);
  return packet;
}

export function decodeMotionPacket(payload: ArrayBuffer | Uint8Array | Buffer): MotionFrame {
  const packet = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (packet.byteLength === V1_PACKET_SIZE) {
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    return {
      position: fromUint16(view.getUint16(0, false)),
      intensity: fromUint16(view.getUint16(2, false)),
      timestamp: Date.now(),
      protocolVersion: 1,
      durationMs: 0
    };
  }

  if (packet.byteLength !== V2_PACKET_SIZE) {
    throw new Error(`invalid-motion-packet-size:${packet.byteLength}`);
  }

  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const version = view.getUint8(0);
  if (version !== V2_VERSION) {
    throw new Error(`invalid-motion-packet-version:${version}`);
  }

  const sourceTimeMs = Number(view.getBigUint64(6, false));
  return {
    protocolVersion: 2,
    flags: view.getUint8(1),
    sequence: view.getUint32(2, false),
    sourceTimeMs,
    timestamp: sourceTimeMs,
    durationMs: view.getUint16(14, false),
    position: fromUint16(view.getUint16(16, false)),
    intensity: fromUint16(view.getUint16(18, false))
  };
}

function toUint16(value: number) {
  return Math.round(clamp01(value) * UINT16_SCALE);
}

function fromUint16(value: number) {
  return value / UINT16_SCALE;
}

function toUint8(value: number) {
  return Math.max(0, Math.min(255, Math.trunc(value)));
}

function toUint32(value: number) {
  return Math.max(0, Math.min(0xffff_ffff, Math.trunc(value)));
}

function toUint16Raw(value: number) {
  return Math.max(0, Math.min(0xffff, Math.trunc(value)));
}

function toSafeTimestamp(value: number) {
  if (!Number.isFinite(value) || value < 0) return Date.now();
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}
