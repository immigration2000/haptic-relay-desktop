// =============================================================================
// [릴레이 클라이언트] 이 앱이 릴레이 서버와 대화하는 창구 (main 프로세스에서 동작)
// =============================================================================
// 방장이든 시청자든 이 클래스 하나를 씁니다. 하는 일은 크게 넷입니다.
//   1) HTTP 로 방 생성/입장을 신청해 토큰을 받는다      (createRoom / joinRoom)
//   2) WebSocket 으로 붙어 토큰을 제출한다              (connect + room:create / viewer:join)
//   3) 내 모션을 서버로 보낸다                          (publishMotion -> flushLatest)
//   4) 남의 모션을 받아 하드웨어 쪽으로 넘긴다          ('m' 핸들러 -> onMotion)
//
// 이 파일의 핵심 장치 세 가지만 알면 나머지는 쉽습니다.
//
// (1) 최신 프레임만 보내기 (latestFrame + flushLatest)
//     모션은 초당 수십 번 발생합니다. 전부 보내면 네트워크가 밀립니다.
//     그래서 latestFrame 에 "가장 최근 것 하나"만 담아두고 일정 간격으로 그것만 보냅니다.
//     밀린 옛날 움직임은 어차피 쓸모가 없으니 버리는 것이 맞습니다.
//
// (2) 순서 추적 (MotionSequenceTracker)
//     패킷은 순서가 뒤바뀌거나 중복될 수 있습니다. sequence 번호를 비교해
//     이미 지나간 프레임은 버립니다. 안 그러면 움직임이 뒤로 튑니다.
//
// (3) 지연 버퍼 (MotionDelayBuffer)
//     받은 프레임을 사용자가 정한 시간만큼 늦춰 내보냅니다. 영상 싱크용입니다.
//
// 재접속 처리
//     연결이 끊겼다 붙으면 session 에 저장해둔 토큰으로 자동 재입장합니다(rejoinSession).
//     사용자가 방 정보를 다시 입력할 필요가 없습니다.
// =============================================================================

import { io, Socket } from 'socket.io-client';
import { performance } from 'node:perf_hooks';
import type { ApprovalRequest, MotionFrame, RoomDirectoryResponse, RoomSettings, ViewerSession } from '../protocol.js';
import { clamp01, maxHzToInterval, RELAY_MAX_HZ } from '../tuning.js';
import { decodeMotionPacket, encodeMotionPacket } from '../motion-packet.js';
import { MotionDelayBuffer } from './motion-delay-buffer.js';

export { MotionDelayBuffer } from './motion-delay-buffer.js';

type ViewerStatus = {
  roomName: string;
  status: 'approved' | 'rejected' | 'removed';
  reason?: string;
};

type StopSignal = {
  roomName: string;
  timestamp: number;
};

type RelayConnectionStatus = {
  status: 'connected' | 'disconnected' | 'reconnecting' | 'rejoined' | 'error';
  role?: 'host' | 'viewer';
  roomName?: string;
  reason?: string;
};

type HostSession = {
  role: 'host';
  roomName: string;
  token: string;
};

type ViewerSessionState = {
  role: 'viewer';
  roomName: string;
  displayName: string;
  token: string;
  waitingForApproval: boolean;
};

type RelaySession = HostSession | ViewerSessionState;

export type MotionSequenceStats = {
  receivedFrames: number;
  acceptedFrames: number;
  duplicateFrames: number;
  outOfOrderFrames: number;
  lostFrames: number;
  lastSequence?: number;
};

export class MotionSequenceTracker {
  private stats: MotionSequenceStats = emptyMotionSequenceStats();

  /**
   * 이 프레임을 받아들일지(true) 버릴지(false) 판단합니다.
   *
   * 네트워크는 순서를 보장하지 않습니다. 3번 다음에 5번이 오거나, 4번이 두 번 올 수 있습니다.
   * 이미 지나간 프레임을 그대로 쓰면 움직임이 뒤로 튀기 때문에 여기서 걸러냅니다.
   */
  accept(frame: MotionFrame) {
    this.stats.receivedFrames += 1;

    // v1 패킷에는 sequence 자체가 없습니다. 판단할 근거가 없으니 그냥 통과시킵니다.
    if (frame.protocolVersion !== 2 || frame.sequence === undefined) {
      this.stats.acceptedFrames += 1;
      return true;
    }

    // `>>> 0` 은 "부호 없는 32비트 정수로 취급하라"는 뜻입니다.
    // JavaScript 의 숫자는 기본이 부호 있는(음수 가능) 형태라, 이 처리를 안 하면
    // 아래 뺄셈에서 음수가 나와 비교가 틀어집니다.
    const sequence = frame.sequence >>> 0;
    if (this.stats.lastSequence === undefined) {
      // 첫 프레임은 비교 대상이 없으므로 기준점으로 삼습니다.
      this.stats.lastSequence = sequence;
      this.stats.acceptedFrames += 1;
      return true;
    }

    // sequence 는 4바이트라 4294967295 다음에 0 으로 한 바퀴 돕니다(wrap around).
    // 그래서 단순히 `sequence > lastSequence` 로 비교하면 한 바퀴 돈 순간 전부 "과거"로 잘못 판정됩니다.
    // 대신 두 값의 차이를 부호 없는 32비트로 계산하면 한 바퀴를 넘어도 올바르게 나옵니다.
    //   차이가 0            -> 같은 프레임이 또 온 것 (중복)
    //   차이가 절반보다 큼  -> 사실은 "뒤로 간" 것 (늦게 도착한 과거 프레임)
    //   그 외               -> 정상적으로 앞으로 간 것
    const forwardDistance = (sequence - this.stats.lastSequence) >>> 0;
    if (forwardDistance === 0) {
      this.stats.duplicateFrames += 1;
      return false;
    }
    if (forwardDistance >= 0x8000_0000) {
      // 0x80000000 = 전체 범위의 절반. 이보다 크면 앞으로 간 게 아니라 뒤로 간 것으로 봅니다.
      this.stats.outOfOrderFrames += 1;
      return false;
    }

    // 3번 다음에 6번이 왔다면 4, 5번은 유실된 것입니다. 차이에서 1을 빼면 유실 개수가 됩니다.
    this.stats.lostFrames += forwardDistance - 1;
    this.stats.lastSequence = sequence;
    this.stats.acceptedFrames += 1;
    return true;
  }

  snapshot(): MotionSequenceStats {
    return { ...this.stats };
  }

  reset() {
    this.stats = emptyMotionSequenceStats();
  }
}

export function nextMotionSequence(sequence: number) {
  return (sequence + 1) >>> 0;
}

export function normalizeOutgoingMotionFrame(frame: MotionFrame): MotionFrame {
  const normalized = {
    ...frame,
    intensity: clamp01(frame.intensity),
    position: clamp01(frame.position)
  };
  delete normalized.sequence;
  return normalized;
}

function emptyMotionSequenceStats(): MotionSequenceStats {
  return {
    receivedFrames: 0,
    acceptedFrames: 0,
    duplicateFrames: 0,
    outOfOrderFrames: 0,
    lostFrames: 0,
    lastSequence: undefined
  };
}

export class RelayClient {
  private socket: Socket | undefined;
  private roomName = '';
  private relayUrl = '';
  private hostToken = '';
  private session: RelaySession | undefined;
  private rejoining = false;
  private latestFrame: MotionFrame | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private readonly minIntervalMs = maxHzToInterval(RELAY_MAX_HZ);
  private readonly incomingSequenceTracker = new MotionSequenceTracker();
  private readonly incomingMotionDelayBuffer = new MotionDelayBuffer();
  private incomingMotionTimer: NodeJS.Timeout | undefined;
  private outgoingSequence = 0;

  constructor(
    private readonly onMotion?: (frame: MotionFrame) => void,
    private readonly onApprovalRequest?: (request: ApprovalRequest) => void,
    private readonly onViewerStatus?: (status: ViewerStatus) => void,
    private readonly onViewerList?: (viewers: ViewerSession[]) => void,
    private readonly onEmergencyStop?: (signal: StopSignal) => void,
    private readonly onConnectionStatus?: (status: RelayConnectionStatus) => void
  ) {}

  async connect(relayUrl: string) {
    if (this.socket?.connected && this.relayUrl === relayUrl) return;
    this.disconnect();

    this.relayUrl = relayUrl;
    this.socket = io(relayUrl, {
      transports: ['websocket'],
      upgrade: false,
      reconnection: true,
      timeout: 5000
    });
    this.socket.on('connect', () => {
      this.onConnectionStatus?.({ status: 'connected', role: this.session?.role, roomName: this.session?.roomName });
      if (this.session) void this.rejoinSession();
    });
    this.socket.io.on('reconnect_attempt', () => {
      this.onConnectionStatus?.({ status: 'reconnecting', role: this.session?.role, roomName: this.session?.roomName });
    });
    this.socket.on('disconnect', reason => {
      this.clearDelayedMotion();
      this.onConnectionStatus?.({ status: 'disconnected', role: this.session?.role, roomName: this.session?.roomName, reason });
    });
    this.socket.on('connect_error', error => {
      this.onConnectionStatus?.({ status: 'error', role: this.session?.role, roomName: this.session?.roomName, reason: error.message });
    });
    this.socket.on('m', payload => {
      try {
        const frame = decodeMotionPacket(payload);
        if (!this.incomingSequenceTracker.accept(frame)) return;
        for (const dueFrame of this.incomingMotionDelayBuffer.enqueue(frame, performance.now())) {
          this.onMotion?.(dueFrame);
        }
        this.scheduleDelayedMotion();
      } catch (error) {
        console.error('invalid relay motion packet', error);
      }
    });
    this.socket.on('viewer:approval-requested', request => {
      this.onApprovalRequest?.(request);
    });
    this.socket.on('viewer:approved', response => {
      if (this.session?.role === 'viewer') this.session.waitingForApproval = false;
      this.onViewerStatus?.({ roomName: response.roomName, status: 'approved' });
    });
    this.socket.on('viewer:rejected', response => {
      this.clearDelayedMotion();
      this.session = undefined;
      this.roomName = '';
      this.incomingSequenceTracker.reset();
      this.onViewerStatus?.({ roomName: response.roomName, status: 'rejected', reason: response.reason });
    });
    this.socket.on('viewer:removed', response => {
      this.clearDelayedMotion();
      this.roomName = '';
      this.session = undefined;
      this.incomingSequenceTracker.reset();
      this.onViewerStatus?.({ roomName: response.roomName, status: 'removed', reason: response.reason });
    });
    this.socket.on('room:viewers', viewers => {
      this.onViewerList?.(viewers);
    });
    this.socket.on('room:stop', signal => {
      this.clearDelayedMotion();
      this.latestFrame = undefined;
      this.incomingSequenceTracker.reset();
      this.outgoingSequence = 0;
      this.onEmergencyStop?.(signal);
    });

    await new Promise<void>((resolve, reject) => {
      this.socket?.once('connect', resolve);
      this.socket?.once('connect_error', reject);
    });
  }

  async createRoom(relayUrl: string, settings: RoomSettings) {
    const room = await postJson<{ ok: true; roomName: string; relayUrl: string; hostToken: string; entryMode: string }>(`${relayUrl}/api/rooms`, settings);
    await this.connect(room.relayUrl);

    const response = await this.emitWithAck('room:create', { token: room.hostToken });
    if (!response.ok) {
      throw new Error(response.reason ?? 'room-create-failed');
    }

    this.clearDelayedMotion();
    this.roomName = room.roomName;
    this.hostToken = room.hostToken;
    this.incomingSequenceTracker.reset();
    this.outgoingSequence = 0;
    this.session = {
      role: 'host',
      roomName: room.roomName,
      token: room.hostToken
    };
    void this.refreshViewers();
    return {
      roomName: room.roomName,
      entryMode: room.entryMode,
      relayUrl: room.relayUrl
    };
  }

  async listRooms(relayUrl: string) {
    const directory = await getJson<RoomDirectoryResponse>(`${relayUrl}/api/rooms`);
    return directory.rooms;
  }

  async checkHealth(relayUrl: string) {
    const startedAt = Date.now();
    await getJson<{ ok: true }>(`${relayUrl}/healthz`, AbortSignal.timeout(4_000));
    return { online: true as const, latencyMs: Date.now() - startedAt };
  }

  async joinRoom(relayUrl: string, request: { displayName: string; roomName: string; password?: string }) {
    const encodedRoomName = encodeURIComponent(request.roomName);
    const join = await postJson<{ ok: true; roomName: string; relayUrl: string; viewerToken: string }>(`${relayUrl}/api/rooms/${encodedRoomName}/join`, request);
    await this.connect(join.relayUrl);

    const response = await this.emitWithAck('viewer:join', {
      displayName: request.displayName,
      token: join.viewerToken
    });
    if (!response.ok && response.reason !== 'approval-required') {
      throw new Error(response.reason ?? 'room-join-failed');
    }

    this.clearDelayedMotion();
    this.roomName = join.roomName;
    this.incomingSequenceTracker.reset();
    this.session = {
      role: 'viewer',
      roomName: join.roomName,
      displayName: request.displayName,
      token: join.viewerToken,
      waitingForApproval: response.reason === 'approval-required'
    };
    return response;
  }

  async approveViewer(socketId: string, approved: boolean) {
    const response = await this.emitWithAck('viewer:approve', { socketId, approved });
    if (!response.ok) {
      throw new Error(response.reason ?? 'viewer-approval-failed');
    }
    return response;
  }

  async moderateViewer(socketId: string, action: 'kick' | 'block') {
    const response = await this.emitWithAck('viewer:moderate', { socketId, action });
    if (!response.ok) {
      throw new Error(response.reason ?? 'viewer-moderation-failed');
    }
    return response;
  }

  async refreshViewers() {
    if (!this.socket?.connected) return [];
    const response = await this.emitWithAck('room:viewers', {});
    if (!response.ok) {
      throw new Error(response.reason ?? 'viewer-list-failed');
    }
    const viewers = Array.isArray(response.viewers) ? response.viewers as ViewerSession[] : [];
    this.onViewerList?.(viewers);
    return viewers;
  }

  async emergencyStop() {
    if (!this.socket?.connected || !this.roomName) {
      return { sent: false, reason: 'relay-not-connected' };
    }

    const response = await this.emitWithAck('room:stop', {});
    if (!response.ok) {
      return { sent: false, reason: response.reason ?? 'room-stop-failed' };
    }
    this.clearDelayedMotion();
    this.latestFrame = undefined;
    return { sent: true, roomName: response.roomName };
  }

  publishMotion(frame: MotionFrame) {
    if (!this.socket?.connected || !this.roomName) {
      return { sent: false, reason: 'relay-not-connected' };
    }

    this.latestFrame = normalizeOutgoingMotionFrame(frame);
    this.scheduleFlush();
    return { queued: true };
  }

  getMotionSequenceStats() {
    return this.incomingSequenceTracker.snapshot();
  }

  setMotionDelay(delayMs: number) {
    const previousDelayMs = this.incomingMotionDelayBuffer.stats().motionDelayMs;
    const stats = this.incomingMotionDelayBuffer.setDelayMs(delayMs);
    if (stats.motionDelayMs !== previousDelayMs) this.clearDelayedMotionTimer();
    return stats;
  }

  getMotionDelayStats() {
    return this.incomingMotionDelayBuffer.stats();
  }

  disconnect() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.clearDelayedMotion();
    this.socket?.disconnect();
    this.socket = undefined;
    this.roomName = '';
    this.relayUrl = '';
    this.hostToken = '';
    this.session = undefined;
    this.rejoining = false;
    this.latestFrame = undefined;
    this.incomingSequenceTracker.reset();
    this.outgoingSequence = 0;
    return { connected: false };
  }

  private async rejoinSession() {
    if (!this.socket?.connected || !this.session || this.rejoining) return;

    this.rejoining = true;
    try {
      if (this.session.role === 'host') {
        const response = await this.emitWithAck('room:create', { token: this.session.token });
        if (!response.ok) throw new Error(response.reason ?? 'room-rejoin-failed');

        this.clearDelayedMotion();
        this.roomName = this.session.roomName;
        this.hostToken = this.session.token;
        void this.refreshViewers();
        this.onConnectionStatus?.({ status: 'rejoined', role: 'host', roomName: this.session.roomName });
        return;
      }

      const response = await this.emitWithAck('viewer:join', {
        displayName: this.session.displayName,
        token: this.session.token
      });
      if (!response.ok && response.reason !== 'approval-required') throw new Error(response.reason ?? 'room-rejoin-failed');

      this.clearDelayedMotion();
      this.roomName = this.session.roomName;
      this.session.waitingForApproval = response.reason === 'approval-required';
      this.onConnectionStatus?.({ status: 'rejoined', role: 'viewer', roomName: this.session.roomName, reason: response.reason });
    } catch (error) {
      this.onConnectionStatus?.({
        status: 'error',
        role: this.session.role,
        roomName: this.session.roomName,
        reason: error instanceof Error ? error.message : 'room-rejoin-failed'
      });
    } finally {
      this.rejoining = false;
    }
  }

  private scheduleFlush() {
    if (this.flushTimer) return;

    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushLatest();
    }, this.minIntervalMs);
  }

  private scheduleDelayedMotion() {
    if (this.incomingMotionTimer) return;
    const waitMs = this.incomingMotionDelayBuffer.nextWaitMs(performance.now());
    if (waitMs === undefined) return;

    const timer = setTimeout(() => {
      if (this.incomingMotionTimer !== timer) return;
      this.incomingMotionTimer = undefined;
      for (const dueFrame of this.incomingMotionDelayBuffer.drain(performance.now())) {
        this.onMotion?.(dueFrame);
      }
      this.scheduleDelayedMotion();
    }, waitMs);
    this.incomingMotionTimer = timer;
  }

  private clearDelayedMotion() {
    this.clearDelayedMotionTimer();
    this.incomingMotionDelayBuffer.clear();
  }

  private clearDelayedMotionTimer() {
    if (this.incomingMotionTimer) {
      clearTimeout(this.incomingMotionTimer);
      this.incomingMotionTimer = undefined;
    }
  }

  /**
   * 쌓아둔 "가장 최근 프레임 하나"를 실제로 서버에 보냅니다.
   *
   * volatile      : 지금 못 보내는 상황이면 큐에 쌓지 말고 그냥 버리라는 뜻입니다.
   *                 모션은 최신 값이 전부라, 밀린 옛날 프레임을 나중에 보내면 오히려 해롭습니다.
   * compress(false): 20바이트짜리를 압축하면 오히려 CPU만 쓰고 크기는 거의 안 줄어듭니다.
   */
  private flushLatest() {
    if (!this.socket?.connected || !this.roomName || !this.latestFrame) return;

    const frame = this.latestFrame;
    this.latestFrame = undefined;
    this.socket.volatile.compress(false).emit('m', encodeMotionPacket({
      ...frame,
      protocolVersion: 2,
      sequence: this.outgoingSequence,
      sourceTimeMs: frame.sourceTimeMs ?? frame.timestamp,
      durationMs: frame.durationMs ?? this.minIntervalMs
    }));
    this.outgoingSequence = nextMotionSequence(this.outgoingSequence);
  }

  private emitWithAck(eventName: string, payload: unknown) {
    return new Promise<{ ok: boolean; reason?: string; [key: string]: unknown }>((resolve, reject) => {
      this.socket?.timeout(5000).emit(eventName, payload, (error: Error | null, response: { ok: boolean; reason?: string }) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(response);
      });
    });
  }
}

async function postJson<T>(url: string, body: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const payload = await response.json() as T & { ok?: boolean; reason?: string };
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.reason ?? `request-failed:${response.status}`);
  }
  return payload as T;
}

async function getJson<T>(url: string, signal?: AbortSignal) {
  const response = await fetch(url, { signal });
  const payload = await response.json() as T & { ok?: boolean; reason?: string };
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.reason ?? `request-failed:${response.status}`);
  }
  return payload as T;
}
