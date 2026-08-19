// =============================================================================
// [주의] 이 파일은 src/shared/protocol.ts 의 복사본입니다.
// =============================================================================
// main 프로세스는 이 파일을, 렌더러와 릴레이 서버는 src/shared/ 쪽을 import 합니다.
// (완전히 같지는 않습니다. PortInfo 처럼 한쪽에만 있는 타입이 있습니다.)
//
// 타입을 추가/변경할 때 한쪽만 고치면 빌드는 통과하는데 실제 값이 안 넘어옵니다.
// 두 파일을 함께 확인하세요.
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
