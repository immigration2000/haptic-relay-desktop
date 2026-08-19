// =============================================================================
// [릴레이 서버] 방을 만들고, 입장을 통제하고, 모션을 나눠주는 독립 서버
// =============================================================================
// 이 서버는 데스크톱 앱과 완전히 별개의 프로세스입니다. `npm run server:dev` 로 띄웁니다.
// 한 프로세스가 두 가지 역할을 동시에 합니다.
//
//   1) Control API (HTTP)   : 방 생성/입장 신청을 받고 토큰을 발급
//        POST /api/rooms                 방 생성 -> hostToken
//        POST /api/rooms/:name/join      입장 신청 -> viewerToken
//        GET  /api/rooms                 공개 방 목록 (앱의 "방 찾기")
//        GET  /healthz                   생존 확인
//        GET  /metrics                   운영 지표 (토큰 필요)
//
//   2) Relay Node (WebSocket / Socket.IO) : 실제 모션을 중계
//        room:create      방장이 hostToken 을 내고 방에 바인딩
//        viewer:join      시청자가 viewerToken 을 내고 입장
//        m                모션 패킷 (가장 자주 오가는 이벤트)
//        room:stop        긴급 정지
//
// 왜 HTTP 와 WebSocket 을 나눴나?
//   비밀번호 확인, 정원 확인 같은 "한 번만 하면 되는 검사"는 HTTP 로 처리하고,
//   소켓은 검사 없이 토큰만 확인해 빠르게 중계에만 집중하게 하려는 구조입니다.
//   소켓 이벤트마다 비밀번호를 확인하면 초당 수십 번 낭비가 생깁니다.
//
// 상태를 담는 Map 들 (파일 위쪽에 모여 있음)
//   hostRoomsBySocket    소켓ID -> 방이름 (이 소켓이 어느 방의 방장인가)
//   viewerSessions       소켓ID -> 시청자 정보
//   pendingApprovals     승인 대기 중인 시청자
//   activeRooms          방이름 -> 방 정보 (모션 중계에 쓰는 빠른 캐시)
//
// activeRooms 와 roomRegistry 를 왜 둘 다 두나?
//   roomRegistry 는 메모리 또는 Redis 에 저장되는 "진짜" 저장소입니다.
//   모션은 초당 수십 번 오는데 매번 Redis 를 치면 느립니다. 그래서 중계에 필요한 정보만
//   activeRooms 에 캐시해두고 씁니다.
// =============================================================================

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Server, type Socket } from 'socket.io';
import type { MotionFrame, RoomDirectoryResponse, RoomSettings, ViewerSession } from '../../src/shared/protocol.js';
import { clamp01, DEFAULT_RELAY_MAX_HZ } from '../../src/shared/tuning.js';
import { decodeMotionPacket, encodeMotionPacket } from '../../src/shared/motion-packet.js';
import { signRelayToken, verifyRelayToken, type RelayTokenPayload } from './control-token.js';
import { FixedWindowRateLimiter, getClientAddress, getMetricsAccess } from './http-security.js';
import { createRoomRegistry, RelayDirectory, type RoomRecord, type RoomRegistry } from './room-registry.js';

type JoinRequest = {
  displayName: string;
  roomName: string;
  password?: string;
  token?: string;
};

type HostMotionFrame = MotionFrame & {
  roomName: string;
};

type HostRoomRequest = {
  token: string;
};

const hostRoomsBySocket = new Map<string, string>();
const pendingApprovals = new Map<string, { roomName: string; displayName: string }>();
const viewerSessions = new Map<string, ViewerSession>();
const blockedViewersByRoom = new Map<string, Set<string>>();
const approvedViewersByRoom = new Map<string, Set<string>>();
const lastForwardedSequenceByRoom = new Map<string, number>();
const port = Number(process.env.HAPTIC_RELAY_PORT ?? 4174);
const corsOrigin = process.env.HAPTIC_RELAY_CORS_ORIGIN ?? '*';
const publicRelayUrl = process.env.HAPTIC_PUBLIC_RELAY_URL ?? `http://localhost:${port}`;
const tokenSecret = process.env.HAPTIC_CONTROL_TOKEN_SECRET ?? 'dev-only-change-me';
const tokenTtlMs = Number(process.env.HAPTIC_CONTROL_TOKEN_TTL_MS ?? 1000 * 60 * 60 * 6);
const maxViewersPerRoom = Number(process.env.HAPTIC_MAX_VIEWERS_PER_ROOM ?? 500);
const relayMaxHz = Number(process.env.HAPTIC_RELAY_MAX_HZ ?? DEFAULT_RELAY_MAX_HZ);
const burstFrames = Number(process.env.HAPTIC_RELAY_BURST_FRAMES ?? 2);
const hostReconnectGraceMs = Number(process.env.HAPTIC_HOST_RECONNECT_GRACE_MS ?? 15_000);
const relayHost = process.env.HAPTIC_RELAY_HOST ?? '0.0.0.0';
const metricsToken = process.env.HAPTIC_METRICS_TOKEN?.trim() || undefined;
const controlRateWindowMs = Number(process.env.HAPTIC_CONTROL_RATE_WINDOW_MS ?? 60_000);
const roomCreateRateLimit = Number(process.env.HAPTIC_ROOM_CREATE_RATE_LIMIT ?? 10);
const roomJoinRateLimit = Number(process.env.HAPTIC_ROOM_JOIN_RATE_LIMIT ?? 300);
const trustCloudflareAddress = process.env.HAPTIC_TRUST_CF_CONNECTING_IP === 'true';
const relayDirectory = RelayDirectory.fromEnv(publicRelayUrl, maxViewersPerRoom);
const roomCreateRateLimiter = new FixedWindowRateLimiter({
  maxRequests: roomCreateRateLimit,
  windowMs: controlRateWindowMs
});
const roomJoinRateLimiter = new FixedWindowRateLimiter({
  maxRequests: roomJoinRateLimit,
  windowMs: controlRateWindowMs
});
let roomRegistry: RoomRegistry;
const activeRooms = new Map<string, RoomRecord>();
const hostCleanupTimers = new Map<string, NodeJS.Timeout>();
let shuttingDown = false;

validateRuntimeConfig();

const httpServer = createServer((request, response) => {
  void handleControlRequest(request, response).catch(error => {
    console.error('control request failed', error);
    if (!response.headersSent) sendJson(response, 400, { ok: false, reason: 'bad-request' });
  });
});
const io = new Server(httpServer, {
  cors: { origin: corsOrigin },
  transports: ['websocket'],
  allowUpgrades: false,
  perMessageDeflate: false,
  httpCompression: false,
  maxHttpBufferSize: 4096,
  pingInterval: 10000,
  pingTimeout: 5000
});

io.on('connection', socket => {
  socket.on('room:create', (request: HostRoomRequest, ack) => {
    void handleHostRoomCreate(socket, request, ack);
  });

  socket.on('viewer:join', (request: JoinRequest, ack) => {
    void handleViewerJoin(socket, request, ack);
  });

  socket.on('viewer:approve', (request: { socketId: string; approved: boolean }, ack) => {
    handleViewerApproval(socket, request, ack);
  });

  socket.on('viewer:moderate', (request: { socketId: string; action: 'kick' | 'block' }, ack) => {
    handleViewerModeration(socket, request, ack);
  });

  socket.on('room:viewers', (_request, ack) => {
    const roomName = hostRoomsBySocket.get(socket.id);
    ack?.({ ok: true, viewers: roomName ? getRoomViewers(roomName) : [] });
  });

  socket.on('room:stop', (_request, ack) => {
    handleEmergencyStop(socket, ack);
  });

  socket.on('m', (payload: ArrayBuffer | Uint8Array | Buffer) => {
    const roomName = hostRoomsBySocket.get(socket.id);
    if (!roomName) return;

    let frame: MotionFrame;
    try {
      frame = decodeMotionPacket(payload);
    } catch {
      return;
    }

    void forwardMotion(socket, roomName, frame);
  });

  socket.on('host:motion', (frame: HostMotionFrame) => {
    void forwardMotion(socket, frame.roomName, frame);
  });

  socket.on('disconnect', reason => {
    const roomName = hostRoomsBySocket.get(socket.id);
    if (roomName) {
      if (reason === 'client namespace disconnect') closeHostRoomImmediately(roomName, socket.id);
      else scheduleHostCleanup(roomName, socket.id);
    }
    pendingApprovals.delete(socket.id);
    hostRoomsBySocket.delete(socket.id);
    removeViewerSession(socket.id);
  });
});

roomRegistry = await createRoomRegistry(relayDirectory, burstFrames);
export const relayServerReady = new Promise<void>((resolve, reject) => {
  httpServer.once('error', reject);
  httpServer.listen(port, relayHost, () => {
    console.log(`Haptic Relay server listening on ${relayHost}:${port} at ${relayMaxHz}Hz max`);
    resolve();
  });
});
await relayServerReady;

export async function closeRelayServer() {
  shuttingDown = true;
  for (const timer of hostCleanupTimers.values()) clearTimeout(timer);
  hostCleanupTimers.clear();
  io.disconnectSockets(true);
  await new Promise<void>(resolve => io.close(() => resolve()));
  await roomRegistry.close?.();
}

async function handleHostRoomCreate(socket: Socket, request: HostRoomRequest, ack?: (response: unknown) => void) {
  const token = verifyRelayToken(request.token, tokenSecret);
  if (!token || token.role !== 'host') {
    ack?.({ ok: false, reason: 'invalid-host-token' });
    return;
  }

  const room = await roomRegistry.attachHost(token.roomName, socket.id);
  if (!room) {
    ack?.({ ok: false, reason: 'room-not-found' });
    return;
  }

  cancelHostCleanup(token.roomName);
  hostRoomsBySocket.set(socket.id, token.roomName);
  activeRooms.set(token.roomName, room);
  socket.join(token.roomName);
  for (const [socketId, pending] of pendingApprovals) {
    if (pending.roomName === token.roomName) {
      socket.emit('viewer:approval-requested', { socketId, ...pending });
    }
  }
  ack?.({ ok: true, roomName: token.roomName, entryMode: room.entryMode });
}

async function handleViewerJoin(socket: Socket, request: JoinRequest, ack?: (response: unknown) => void) {
  const token = request.token ? verifyRelayToken(request.token, tokenSecret) : undefined;
  if (!token || token.role !== 'viewer') {
    ack?.({ ok: false, reason: 'invalid-viewer-token' });
    return;
  }

  const room = await roomRegistry.getRoom(token.roomName);
  if (!room) {
    ack?.({ ok: false, reason: 'room-not-found' });
    return;
  }

  const connected = getConnectedCount(room.roomName);
  if (connected.viewers >= getRoomCapacity(room)) {
    ack?.({ ok: false, reason: 'room-full' });
    return;
  }

  const displayName = token.displayName ?? request.displayName;
  if (isViewerBlocked(token.roomName, displayName)) {
    ack?.({ ok: false, reason: 'blocked' });
    return;
  }

  if (room.entryMode === 'request') {
    if (isViewerApproved(token.roomName, displayName)) {
      attachViewerToRoom(socket, room.roomName, displayName);
      ack?.({ ok: true, roomName: room.roomName });
      return;
    }

    pendingApprovals.set(socket.id, {
      roomName: token.roomName,
      displayName
    });
    if (room.hostSocketId) io.to(room.hostSocketId).emit('viewer:approval-requested', {
      socketId: socket.id,
      displayName,
      roomName: token.roomName
    });
    ack?.({ ok: false, reason: 'approval-required', requestId: socket.id });
    return;
  }

  attachViewerToRoom(socket, room.roomName, displayName);
  ack?.({ ok: true, roomName: room.roomName });
}

function handleViewerApproval(socket: Socket, request: { socketId: string; approved: boolean }, ack?: (response: unknown) => void) {
  const roomName = hostRoomsBySocket.get(socket.id);
  const pending = pendingApprovals.get(request.socketId);
  if (!roomName || !pending || pending.roomName !== roomName) {
    ack?.({ ok: false, reason: 'approval-not-found' });
    return;
  }

  const viewerSocket = io.sockets.sockets.get(request.socketId);
  if (!viewerSocket) {
    pendingApprovals.delete(request.socketId);
    ack?.({ ok: false, reason: 'viewer-disconnected' });
    return;
  }

  pendingApprovals.delete(request.socketId);
  if (!request.approved) {
    viewerSocket.emit('viewer:rejected', { roomName });
    ack?.({ ok: true, approved: false });
    return;
  }

  const room = activeRooms.get(roomName);
  if (!room || getConnectedCount(roomName).viewers >= getRoomCapacity(room)) {
    viewerSocket.emit('viewer:rejected', { roomName, reason: 'room-full' });
    ack?.({ ok: false, reason: 'room-full' });
    return;
  }

  getApprovedViewers(roomName).add(normalizeViewerName(pending.displayName));
  attachViewerToRoom(viewerSocket, roomName, pending.displayName);
  viewerSocket.emit('viewer:approved', { roomName });
  ack?.({ ok: true, approved: true });
}

function handleViewerModeration(socket: Socket, request: { socketId: string; action: 'kick' | 'block' }, ack?: (response: unknown) => void) {
  const roomName = hostRoomsBySocket.get(socket.id);
  const session = viewerSessions.get(request.socketId);
  if (!roomName || !session || session.roomName !== roomName) {
    ack?.({ ok: false, reason: 'viewer-not-found' });
    return;
  }

  if (request.action === 'block') {
    getBlockedViewers(roomName).add(normalizeViewerName(session.displayName));
    approvedViewersByRoom.get(roomName)?.delete(normalizeViewerName(session.displayName));
  }

  const viewerSocket = io.sockets.sockets.get(request.socketId);
  viewerSocket?.leave(roomName);
  viewerSocket?.emit('viewer:removed', { roomName, reason: request.action });
  removeViewerSession(request.socketId);
  ack?.({ ok: true, action: request.action });
}

function handleEmergencyStop(socket: Socket, ack?: (response: unknown) => void) {
  const roomName = hostRoomsBySocket.get(socket.id);
  if (!roomName) {
    ack?.({ ok: false, reason: 'invalid-host-room' });
    return;
  }

  socket.to(roomName).volatile.compress(false).emit('room:stop', { roomName, timestamp: Date.now() });
  ack?.({ ok: true, roomName });
}

async function handleControlRequest(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Access-Control-Allow-Origin', corsOrigin);
  response.setHeader('Access-Control-Allow-Headers', 'content-type,authorization');
  response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  response.setHeader('Access-Control-Expose-Headers', 'retry-after,x-rate-limit-remaining');
  response.setHeader('Cache-Control', 'no-store');

  if (request.method === 'OPTIONS') {
    response.writeHead(204).end();
    return;
  }

  const url = new URL(request.url ?? '/', publicRelayUrl);
  if (request.method === 'GET' && url.pathname === '/healthz') {
    sendJson(response, 200, { ok: true, rooms: await roomRegistry.roomCount(), relayNodes: roomRegistry.listRelayNodes().length });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/metrics') {
    const metricsAccess = getMetricsAccess(metricsToken, firstHeader(request.headers.authorization));
    if (metricsAccess === 'disabled') {
      sendJson(response, 404, { ok: false, reason: 'not-found' });
      return;
    }
    if (metricsAccess === 'unauthorized') {
      response.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(response, 401, { ok: false, reason: 'unauthorized' });
      return;
    }

    sendJson(response, 200, {
      relayNodes: roomRegistry.listRelayNodes(),
      rooms: (await roomRegistry.listRooms()).map(room => {
        const activeRoom = activeRooms.get(room.roomName) ?? room;
        return {
          roomName: room.roomName,
          entryMode: room.entryMode,
          relayNodeId: room.relayNodeId,
          relayUrl: room.relayUrl,
          connected: getConnectedCount(room.roomName),
          pendingApprovals: [...pendingApprovals.values()].filter(request => request.roomName === room.roomName).length,
          blockedViewers: blockedViewersByRoom.get(room.roomName)?.size ?? 0,
          forwardedFrames: activeRoom.forwardedFrames,
          droppedFrames: activeRoom.droppedFrames,
          effectiveMaxHz: relayMaxHz
        };
      })
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/rooms') {
    const rooms = await roomRegistry.listRooms();
    const payload: RoomDirectoryResponse = {
      ok: true,
      rooms: rooms.map(room => ({
        roomName: room.roomName,
        entryMode: room.entryMode,
        passwordProtected: Boolean(room.password),
        viewerCount: getConnectedCount(room.roomName).viewers,
        maxViewers: getRoomCapacity(room),
        relayNodeId: room.relayNodeId,
        createdAt: room.createdAt
      }))
    };
    sendJson(response, 200, payload);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/rooms') {
    if (!consumeControlRateLimit(request, response, roomCreateRateLimiter)) return;
    const settings = await readJson<RoomSettings>(request);
    const roomName = settings.roomName?.trim();
    if (!roomName || roomName.length < 3) {
      sendJson(response, 400, { ok: false, reason: 'invalid-room-name' });
      return;
    }

    const room = await roomRegistry.createRoom({ ...settings, roomName, entryMode: settings.entryMode ?? 'open' });
    sendJson(response, 201, {
      ok: true,
      roomName,
      entryMode: room.entryMode,
      relayNodeId: room.relayNodeId,
      relayUrl: room.relayUrl,
      hostToken: createRelayToken({ role: 'host', roomName })
    });
    return;
  }

  const joinMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/join$/);
  if (request.method === 'POST' && joinMatch) {
    if (!consumeControlRateLimit(request, response, roomJoinRateLimiter)) return;
    const roomName = decodeURIComponent(joinMatch[1]);
    const requestBody = await readJson<JoinRequest>(request);
    const room = await roomRegistry.getRoom(roomName);
    if (!room) {
      sendJson(response, 404, { ok: false, reason: 'room-not-found' });
      return;
    }

    if (room.password && room.password !== requestBody.password) {
      sendJson(response, 403, { ok: false, reason: 'invalid-password' });
      return;
    }

    const connected = getConnectedCount(room.roomName);
    if (connected.viewers >= getRoomCapacity(room)) {
      sendJson(response, 409, { ok: false, reason: 'room-full' });
      return;
    }

    sendJson(response, 200, {
      ok: true,
      roomName,
      relayNodeId: room.relayNodeId,
      relayUrl: room.relayUrl,
      viewerToken: createRelayToken({
        role: 'viewer',
        roomName,
        displayName: requestBody.displayName?.trim() || 'viewer'
      })
    });
    return;
  }

  sendJson(response, 404, { ok: false, reason: 'not-found' });
}

function createRelayToken(payload: Omit<RelayTokenPayload, 'exp'>) {
  return signRelayToken({
    ...payload,
    exp: Date.now() + tokenTtlMs
  }, tokenSecret);
}

/**
 * 방장이 보낸 모션 한 프레임을 같은 방의 시청자 전원에게 뿌립니다.
 * 이 함수가 이 서버에서 가장 자주 실행되는 코드입니다(초당 수십 번 x 방 개수).
 */
async function forwardMotion(socket: Socket, roomName: string, frame: MotionFrame) {
  const room = activeRooms.get(roomName);
  // 이 소켓이 정말 그 방의 방장인지 확인합니다.
  // 이 한 줄이 없으면 아무 시청자나 남의 방에 모션을 쏠 수 있습니다.
  if (!room || room.hostSocketId !== socket.id) return;

  refillMotionTokens(room);
  if (room.motionTokens < 1) {
    room.droppedFrames += 1;
    return;
  }

  room.motionTokens -= 1;
  room.forwardedFrames += 1;

  const now = Date.now();
  const safeFrame = {
    intensity: clamp01(frame.intensity),
    position: clamp01(frame.position),
    timestamp: frame.sourceTimeMs ?? frame.timestamp ?? now,
    protocolVersion: frame.protocolVersion,
    flags: frame.flags,
    sequence: resolveForwardedSequence(roomName, frame.sequence),
    sourceTimeMs: frame.sourceTimeMs ?? frame.timestamp ?? now,
    durationMs: frame.durationMs ?? 0
  };

  // socket.to(방)  = 그 방의 "나를 뺀" 모두에게. io.to(방) 이면 방장 자신에게도 되돌아옵니다.
  // volatile       = 밀리면 쌓지 말고 버림. 오래된 모션은 늦게 도착해봐야 방해만 됩니다.
  socket.to(room.roomName).volatile.compress(false).emit('m', encodeMotionPacket(safeFrame));
}

function getConnectedCount(roomName: string) {
  const size = io.sockets.adapter.rooms.get(roomName)?.size ?? 0;
  const room = activeRooms.get(roomName);
  return {
    total: size,
    viewers: Math.max(0, size - (room?.hostSocketId ? 1 : 0))
  };
}

function attachViewerToRoom(socket: Socket, roomName: string, displayName: string) {
  const session = { socketId: socket.id, displayName, roomName };
  viewerSessions.set(socket.id, session);
  socket.join(roomName);
  emitViewerList(roomName);
}

function removeViewerSession(socketId: string) {
  const session = viewerSessions.get(socketId);
  if (!session) return;

  viewerSessions.delete(socketId);
  emitViewerList(session.roomName);
}

function scheduleHostCleanup(roomName: string, socketId: string) {
  activeRooms.delete(roomName);
  if (shuttingDown) return;

  cancelHostCleanup(roomName);
  const timer = setTimeout(() => {
    void finalizeHostCleanup(roomName, socketId, timer);
  }, hostReconnectGraceMs);
  timer.unref();
  hostCleanupTimers.set(roomName, timer);
}

function closeHostRoomImmediately(roomName: string, socketId: string) {
  activeRooms.delete(roomName);
  cancelHostCleanup(roomName);
  void removeHostedRoom(roomName, socketId).catch(error => {
    console.error('explicit host room cleanup failed', error);
  });
}

function cancelHostCleanup(roomName: string) {
  const timer = hostCleanupTimers.get(roomName);
  if (!timer) return;
  clearTimeout(timer);
  hostCleanupTimers.delete(roomName);
}

async function finalizeHostCleanup(roomName: string, socketId: string, timer: NodeJS.Timeout) {
  try {
    await removeHostedRoom(roomName, socketId);
  } catch (error) {
    console.error('host room cleanup failed', error);
  } finally {
    if (hostCleanupTimers.get(roomName) === timer) hostCleanupTimers.delete(roomName);
  }
}

function closeViewerSessions(roomName: string) {
  for (const [socketId, pending] of pendingApprovals) {
    if (pending.roomName === roomName) pendingApprovals.delete(socketId);
  }

  for (const [socketId, session] of viewerSessions) {
    if (session.roomName !== roomName) continue;
    const viewerSocket = io.sockets.sockets.get(socketId);
    viewerSocket?.leave(roomName);
    viewerSocket?.emit('viewer:removed', { roomName, reason: 'host-disconnected' });
    viewerSessions.delete(socketId);
  }

  blockedViewersByRoom.delete(roomName);
  approvedViewersByRoom.delete(roomName);
  lastForwardedSequenceByRoom.delete(roomName);
}

function getRoomViewers(roomName: string) {
  return [...viewerSessions.values()].filter(session => session.roomName === roomName);
}

function emitViewerList(roomName: string) {
  const room = activeRooms.get(roomName);
  if (!room?.hostSocketId) return;
  io.to(room.hostSocketId).emit('room:viewers', getRoomViewers(roomName));
}

function getBlockedViewers(roomName: string) {
  let blocked = blockedViewersByRoom.get(roomName);
  if (!blocked) {
    blocked = new Set<string>();
    blockedViewersByRoom.set(roomName, blocked);
  }
  return blocked;
}

function isViewerBlocked(roomName: string, displayName: string) {
  return getBlockedViewers(roomName).has(normalizeViewerName(displayName));
}

function getApprovedViewers(roomName: string) {
  let approved = approvedViewersByRoom.get(roomName);
  if (!approved) {
    approved = new Set<string>();
    approvedViewersByRoom.set(roomName, approved);
  }
  return approved;
}

function isViewerApproved(roomName: string, displayName: string) {
  return getApprovedViewers(roomName).has(normalizeViewerName(displayName));
}

function normalizeViewerName(displayName: string) {
  return displayName.trim().toLowerCase();
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown) {
  response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

async function readJson<T>(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as T;
}

function getRoomCapacity(room: RoomRecord) {
  return roomRegistry.listRelayNodes().find(node => node.id === room.relayNodeId)?.maxViewers ?? maxViewersPerRoom;
}

/**
 * [토큰 버킷] 방마다 "초당 몇 프레임까지 중계할지" 제한하는 장치입니다.
 *
 * 물통에 물이 일정 속도로 채워지고, 프레임 하나를 보낼 때마다 한 컵씩 퍼간다고 생각하면 됩니다.
 * 물이 없으면 그 프레임은 버립니다(droppedFrames).
 *
 * 왜 "1초에 N개까지"로 단순하게 세지 않나?
 *   타이머는 정확하지 않아서 60Hz 로 보내도 실제로는 61개가 몰릴 때가 있습니다.
 *   단순 카운트 방식이면 그때마다 멀쩡한 프레임을 버립니다.
 *   토큰 버킷은 burstFrames 만큼 여유분을 허용해서 이런 미세한 흔들림을 넘겨줍니다.
 */
function refillMotionTokens(room: RoomRecord) {
  const now = Date.now();
  const elapsedMs = now - room.lastTokenRefillAt;
  if (elapsedMs <= 0) return;

  // 지난 시간에 비례해 토큰을 채우되, 최대치(burstFrames)를 넘지 않게 합니다.
  // 이 상한이 없으면 오래 쉬었다가 한꺼번에 수백 개를 쏟아낼 수 있습니다.
  const refill = elapsedMs * (relayMaxHz / 1000);
  room.motionTokens = Math.min(burstFrames, room.motionTokens + refill);
  room.lastTokenRefillAt = now;
}

function consumeControlRateLimit(
  request: IncomingMessage,
  response: ServerResponse,
  limiter: FixedWindowRateLimiter
) {
  const clientAddress = getClientAddress(request, trustCloudflareAddress);
  const result = limiter.consume(clientAddress);
  response.setHeader('X-Rate-Limit-Remaining', String(result.remaining));
  if (result.allowed) return true;

  response.setHeader('Retry-After', String(result.retryAfterSeconds));
  sendJson(response, 429, { ok: false, reason: 'rate-limited' });
  return false;
}

function firstHeader(header: string | string[] | undefined) {
  return Array.isArray(header) ? header[0] : header;
}

function resolveForwardedSequence(roomName: string, suppliedSequence?: number) {
  const previousSequence = lastForwardedSequenceByRoom.get(roomName);
  if (suppliedSequence === undefined) {
    const nextSequence = previousSequence === undefined ? 0 : (previousSequence + 1) >>> 0;
    lastForwardedSequenceByRoom.set(roomName, nextSequence);
    return nextSequence;
  }

  const sequence = suppliedSequence >>> 0;
  if (previousSequence === undefined) {
    lastForwardedSequenceByRoom.set(roomName, sequence);
    return sequence;
  }

  const forwardDistance = (sequence - previousSequence) >>> 0;
  if (forwardDistance > 0 && forwardDistance < 0x8000_0000) {
    lastForwardedSequenceByRoom.set(roomName, sequence);
  }
  return sequence;
}

function validateRuntimeConfig() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('invalid-relay-port');
  }
  if (!Number.isFinite(tokenTtlMs) || tokenTtlMs <= 0) {
    throw new Error('invalid-token-ttl');
  }
  if (!Number.isFinite(maxViewersPerRoom) || maxViewersPerRoom < 1) {
    throw new Error('invalid-max-viewers');
  }
  if (!Number.isFinite(relayMaxHz) || relayMaxHz < 1 || relayMaxHz > 240) {
    throw new Error('invalid-relay-max-hz');
  }
  if (!Number.isFinite(burstFrames) || burstFrames < 1 || burstFrames > 10) {
    throw new Error('invalid-relay-burst-frames');
  }
  if (!Number.isFinite(hostReconnectGraceMs) || hostReconnectGraceMs < 0 || hostReconnectGraceMs > 300_000) {
    throw new Error('invalid-host-reconnect-grace');
  }
  if (!Number.isInteger(controlRateWindowMs) || controlRateWindowMs < 1_000 || controlRateWindowMs > 3_600_000) {
    throw new Error('invalid-control-rate-window');
  }
  if (!Number.isInteger(roomCreateRateLimit) || roomCreateRateLimit < 1 || roomCreateRateLimit > 10_000) {
    throw new Error('invalid-room-create-rate-limit');
  }
  if (!Number.isInteger(roomJoinRateLimit) || roomJoinRateLimit < 1 || roomJoinRateLimit > 100_000) {
    throw new Error('invalid-room-join-rate-limit');
  }

  if (process.env.NODE_ENV === 'production') {
    if (tokenSecret === 'dev-only-change-me' || tokenSecret === 'change-me-before-production' || tokenSecret.length < 32) {
      throw new Error('insecure-production-token-secret');
    }
    if (publicRelayUrl.startsWith('http://localhost') || publicRelayUrl.startsWith('http://127.0.0.1')) {
      throw new Error('invalid-production-public-relay-url');
    }
    if (metricsToken && metricsToken.length < 32) {
      throw new Error('insecure-production-metrics-token');
    }
  }
}

async function removeHostedRoom(roomName: string, socketId: string) {
  const room = await roomRegistry.getRoom(roomName);
  if (!room || room.hostSocketId !== socketId) return;

  closeViewerSessions(roomName);
  await roomRegistry.removeHostSocket(socketId);
}
