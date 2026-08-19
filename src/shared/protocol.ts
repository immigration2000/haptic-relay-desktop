// =============================================================================
// [공용 타입 사전] 앱 전체가 주고받는 데이터의 "모양"을 정의한 파일
// =============================================================================
// TypeScript의 `type`은 실행되는 코드가 아니라 "이 값은 이렇게 생겼다"는 약속입니다.
// 빌드하면 전부 지워지므로 실행 속도에는 영향이 없습니다.
//
// 여기 있는 타입은 세 곳에서 함께 씁니다.
//   1) 렌더러(React 화면)   2) Electron main 프로세스   3) 릴레이 서버
// 그래서 이 파일을 고치면 세 곳이 동시에 영향을 받습니다.
//
// 주의: 거의 같은 내용의 electron/protocol.ts 가 따로 있습니다.
//       main 프로세스는 그쪽을, 렌더러와 서버는 이 파일을 import 합니다.
//       타입을 추가할 때 한쪽만 고치면 빌드는 통과하는데 실제 값이 안 넘어옵니다.
// =============================================================================

export type EntryMode = 'open' | 'request';

export type RoomSettings = {
  roomName: string;
  password?: string;
  entryMode: EntryMode;
};

export type RoomDirectoryEntry = {
  roomName: string;
  entryMode: EntryMode;
  passwordProtected: boolean;
  viewerCount: number;
  maxViewers: number;
  relayNodeId: string;
  createdAt: number;
};

export type RoomDirectoryResponse = {
  ok: true;
  rooms: RoomDirectoryEntry[];
};

export type MotionFrame = {
  intensity: number;
  position: number;
  timestamp: number;
  protocolVersion?: 1 | 2;
  flags?: number;
  sequence?: number;
  sourceTimeMs?: number;
  durationMs?: number;
};

export type MotionPattern = 'sine' | 'triangle' | 'pulse' | 'sawtooth';

export type MotionPatternConfig = {
  pattern: MotionPattern;
  periodMs: number;
  positionMin: number;
  positionMax: number;
  intensity: number;
};

export type MotionDemoMode = 'manual' | 'pattern';

export type MotionDemoSnapshot = {
  mode: MotionDemoMode;
  frame: MotionFrame;
};

export type MotionMonitorSnapshot = {
  frame: MotionFrame;
  receivedAt: number;
  receivedFrames: number;
  hardware: {
    queued: boolean;
    reason?: string;
  };
};

export type HardwareProfile = {
  baudRate: number;
  linearAxis: string;
  vibrationAxis?: string;
  strokeMin: number;
  strokeMax: number;
  invertPosition: boolean;
};

export type HardwareProtection = {
  intensityLimit: number;
  positionMin: number;
  positionMax: number;
  paused: boolean;
};

export type HardwareOutputSnapshot = {
  kind: 'motion' | 'test' | 'stop';
  command: string;
  completedAt: number;
  portPath: string;
  baudRate: number;
};

export type PlaybackSettings = {
  motionDelayMs: number;
};

export type AppLogEntry = {
  id: number;
  timestamp: number;
  level: 'info' | 'warning' | 'error';
  source: 'hardware' | 'relay' | 'room' | 'protection' | 'app';
  message: string;
  details?: string;
};

export type AppSettings = {
  schemaVersion: 2;
  hardwareProfile: HardwareProfile;
  hardwareProtection: HardwareProtection;
  playback: PlaybackSettings;
};

export type PortInfo = {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  vendorId?: string;
  productId?: string;
};

export type ApprovalRequest = {
  socketId: string;
  displayName: string;
  roomName: string;
};

export type ViewerSession = {
  socketId: string;
  displayName: string;
  roomName: string;
};
