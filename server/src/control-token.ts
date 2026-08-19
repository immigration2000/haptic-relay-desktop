// =============================================================================
// [입장 토큰] 방에 들어올 자격을 증명하는 짧은 문자열을 만들고 검사하는 곳
// =============================================================================
// 왜 필요한가?
//   릴레이 소켓은 누구나 접속할 수 있습니다. 토큰이 없으면 아무나 "나 방장이야"라고
//   주장하며 남의 방에 모션을 쏠 수 있습니다.
//   그래서 HTTP Control API 로 먼저 방 생성/입장을 신청해 토큰을 받고,
//   소켓 연결에서는 그 토큰만 믿습니다.
//
// 토큰 생김새 :  <payload 를 base64url 로 인코딩>.<HMAC 서명>
//   payload 에는 role(host/viewer), roomName, exp(만료시각) 이 들어갑니다.
//
// 중요: payload 는 "암호화"가 아니라 "인코딩"입니다. 누구나 열어볼 수 있습니다.
//       비밀번호 같은 것을 넣으면 안 됩니다. 서명은 "내용이 위조되지 않았음"만 보장합니다.
//
// timingSafeEqual 을 쓰는 이유
//   보통의 === 비교는 다른 글자가 나오는 순간 멈춥니다. 그 미세한 시간차를 재서
//   서명을 한 글자씩 알아내는 공격(타이밍 공격)이 가능합니다.
//   timingSafeEqual 은 항상 같은 시간이 걸리도록 비교합니다.
// =============================================================================

import { createHmac, timingSafeEqual } from 'node:crypto';

export type RelayRole = 'host' | 'viewer';

export type RelayTokenPayload = {
  role: RelayRole;
  roomName: string;
  displayName?: string;
  exp: number;
};

export function signRelayToken(payload: RelayTokenPayload, secret: string) {
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = sign(encodedPayload, secret);
  return `${encodedPayload}.${signature}`;
}

export function verifyRelayToken(token: string, secret: string): RelayTokenPayload | undefined {
  const [encodedPayload, signature] = token.split('.');
  if (!encodedPayload || !signature) return undefined;

  const expectedSignature = sign(encodedPayload, secret);
  if (!safeEqual(signature, expectedSignature)) return undefined;

  try {
    const payload = JSON.parse(base64UrlDecode(encodedPayload)) as RelayTokenPayload;
    if (payload.exp < Date.now()) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

function sign(value: string, secret: string) {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.byteLength === rightBuffer.byteLength && timingSafeEqual(leftBuffer, rightBuffer);
}

function base64UrlEncode(value: string) {
  return Buffer.from(value).toString('base64url');
}

function base64UrlDecode(value: string) {
  return Buffer.from(value, 'base64url').toString('utf8');
}
