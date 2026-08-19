// =============================================================================
// [preload = 안전한 다리] 화면(React)과 Electron main 프로세스를 잇는 유일한 통로
// =============================================================================
// Electron은 프로세스가 두 개입니다.
//   - main 프로세스 : Node.js. 파일, 시리얼포트, 네트워크 등 "위험한" 일을 담당
//   - 렌더러        : 크롬 브라우저. 화면(React)만 담당. Node 기능이 차단돼 있음
//
// 렌더러에서 직접 시리얼포트를 열 수 없습니다(보안). 그래서 이 파일이 필요합니다.
// contextBridge.exposeInMainWorld 로 "이 함수들만 써도 된다"는 목록을 만들어 둡니다.
// 렌더러에서는 window.hapticRelay.listPorts() 처럼 부르면 됩니다.
//
// 패턴은 두 가지뿐입니다.
//   ipcRenderer.invoke('채널', 인자)  -> main 에 요청하고 결과를 Promise 로 받음 (요청/응답)
//   ipcRenderer.on('채널', 핸들러)    -> main 이 보내주는 것을 계속 받음 (구독)
//
// on 으로 등록한 것은 반드시 해제 함수를 돌려줘야 합니다. 안 그러면 화면을 다시 그릴 때마다
// 핸들러가 쌓여서 같은 이벤트가 여러 번 처리됩니다. 아래 on* 함수들이 전부
// `return () => ipcRenderer.removeListener(...)` 로 끝나는 이유입니다.
//
// 중요: 이 파일은 확장자가 .cts 입니다(.ts 가 아님).
//       sandbox: true 인 Electron 창은 CommonJS preload 만 읽습니다.
//       .ts 로 바꾸면 ESM 으로 빌드돼 preload 가 통째로 실패하고 화면이 흰색으로 뜹니다.
// =============================================================================

import { contextBridge, ipcRenderer } from 'electron';
import type { AppLogEntry, AppSettings, ApprovalRequest, HardwareOutputSnapshot, HardwareProfile, HardwareProtection, MotionDemoSnapshot, MotionMonitorSnapshot, MotionPatternConfig, RoomSettings, ViewerSession } from './protocol.js';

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

contextBridge.exposeInMainWorld('hapticRelay', {
  listPorts: () => ipcRenderer.invoke('hardware:list'),
  connectHardware: (pathName: string, profile: HardwareProfile) => ipcRenderer.invoke('hardware:connect', pathName, profile),
  disconnectHardware: () => ipcRenderer.invoke('hardware:disconnect'),
  stopHardware: () => ipcRenderer.invoke('hardware:emergency-stop'),
  testHardware: () => ipcRenderer.invoke('hardware:test'),
  sendMotion: (intensity: number, position: number) => ipcRenderer.invoke('hardware:send', intensity, position),
  startMotionDemo: (intensity: number, position: number) => ipcRenderer.invoke('motion-demo:start', intensity, position),
  updateMotionDemo: (intensity: number, position: number) => ipcRenderer.send('motion-demo:update', intensity, position),
  startMotionPattern: (config: MotionPatternConfig) => ipcRenderer.invoke('motion-demo:start-pattern', config),
  updateMotionPattern: (config: MotionPatternConfig) => ipcRenderer.send('motion-demo:update-pattern', config),
  stopMotionDemo: () => ipcRenderer.invoke('motion-demo:stop'),
  setHardwareProtection: (protection: HardwareProtection) => ipcRenderer.invoke('hardware:set-protection', protection),
  startHostRoom: (relayUrl: string, settings: RoomSettings) => ipcRenderer.invoke('room:start-host', relayUrl, settings),
  listRooms: (relayUrl: string) => ipcRenderer.invoke('room:list', relayUrl),
  checkServer: (relayUrl: string) => ipcRenderer.invoke('server:check', relayUrl),
  joinRoom: (relayUrl: string, request: { displayName: string; roomName: string; password?: string }) => ipcRenderer.invoke('room:join', relayUrl, request),
  approveViewer: (socketId: string, approved: boolean) => ipcRenderer.invoke('room:approve', socketId, approved),
  moderateViewer: (socketId: string, action: 'kick' | 'block') => ipcRenderer.invoke('room:moderate-viewer', socketId, action),
  listViewers: () => ipcRenderer.invoke('room:list-viewers'),
  emergencyStop: () => ipcRenderer.invoke('room:emergency-stop'),
  onApprovalRequest: (listener: (request: ApprovalRequest) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: ApprovalRequest) => listener(request);
    ipcRenderer.on('room:approval-requested', handler);
    return () => ipcRenderer.removeListener('room:approval-requested', handler);
  },
  onViewerStatus: (listener: (status: ViewerStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: ViewerStatus) => listener(status);
    ipcRenderer.on('room:viewer-status', handler);
    return () => ipcRenderer.removeListener('room:viewer-status', handler);
  },
  onViewerList: (listener: (viewers: ViewerSession[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, viewers: ViewerSession[]) => listener(viewers);
    ipcRenderer.on('room:viewers', handler);
    return () => ipcRenderer.removeListener('room:viewers', handler);
  },
  onEmergencyStop: (listener: (signal: StopSignal) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, signal: StopSignal) => listener(signal);
    ipcRenderer.on('room:emergency-stop', handler);
    return () => ipcRenderer.removeListener('room:emergency-stop', handler);
  },
  onConnectionStatus: (listener: (status: RelayConnectionStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: RelayConnectionStatus) => listener(status);
    ipcRenderer.on('room:connection-status', handler);
    return () => ipcRenderer.removeListener('room:connection-status', handler);
  },
  onMotionDemoFrame: (listener: (snapshot: MotionDemoSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: MotionDemoSnapshot) => listener(snapshot);
    ipcRenderer.on('motion-demo:frame', handler);
    return () => ipcRenderer.removeListener('motion-demo:frame', handler);
  },
  onMotionReceived: (listener: (snapshot: MotionMonitorSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: MotionMonitorSnapshot) => listener(snapshot);
    ipcRenderer.on('motion:received', handler);
    return () => ipcRenderer.removeListener('motion:received', handler);
  },
  onHardwareOutput: (listener: (snapshot: HardwareOutputSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: HardwareOutputSnapshot) => listener(snapshot);
    ipcRenderer.on('hardware:output', handler);
    return () => ipcRenderer.removeListener('hardware:output', handler);
  },
  getLogs: () => ipcRenderer.invoke('app:logs'),
  exportLogs: () => ipcRenderer.invoke('app:export-logs'),
  copyText: (text: string) => ipcRenderer.invoke('app:copy-text', text),
  getSettings: () => ipcRenderer.invoke('app:get-settings'),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke('app:save-settings', settings),
  setMotionDelay: (delayMs: number) => ipcRenderer.invoke('viewer:set-motion-delay', delayMs),
  onLog: (listener: (entry: AppLogEntry) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, entry: AppLogEntry) => listener(entry);
    ipcRenderer.on('app:log', handler);
    return () => ipcRenderer.removeListener('app:log', handler);
  },
  disconnectRoom: () => ipcRenderer.invoke('room:disconnect')
});
