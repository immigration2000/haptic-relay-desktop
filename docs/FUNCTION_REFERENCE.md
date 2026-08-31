# 함수 레퍼런스 — 영역별 실행 순서

각 영역이 **어떤 순서로 무슨 함수를 부르는지** 정리한 문서입니다.
전체 구조와 프로세스 관계는 [CODE_TOUR.md](CODE_TOUR.md)를 먼저 보세요.

영역은 넷으로 나눕니다.

| 영역 | 위치 | 담당 |
| --- | --- | --- |
| A. 클라이언트 | `src/` | 화면, 사용자 입력, 상태 |
| B. 모션 생성·재생 | `electron/services/demo-*` | 수동/자동 패턴 모션 만들기 |
| C. 서버 통신 | `electron/services/relay-client.ts` + `server/src/` | 방 관리, 모션 중계 |
| D. 하드웨어 출력 | `electron/services/hardware-*`, `tcode-encoder.ts` | 시리얼 포트로 장비 구동 |

```mermaid
flowchart LR
    subgraph A["A · 클라이언트 (src/)"]
        A1["화면 · 슬라이더 · 패턴 설정"]
    end
    subgraph B["B · 모션 생성 (demo-motion-*)"]
        B1["DemoMotionStream<br/>33ms 타이머"]
    end
    subgraph C["C · 서버 통신 (relay-client + server/)"]
        C1["RelayClient"]
        C2["릴레이 서버"]
    end
    subgraph D["D · 하드웨어 출력 (hardware-controller)"]
        D1["보호 · 프로필 · T-Code"]
    end

    A1 -->|preload IPC| B1
    B1 --> D1
    B1 --> C1
    C1 <-->|WebSocket| C2
```

> **먼저 짚을 것 — "스크립트 재생"의 현재 상태**
> 파일로 된 스크립트(funscript 등)를 읽어 재생하는 기능은 **아직 없습니다.**
> 지금 있는 것은 **수식으로 파형을 생성해 재생하는** 자동 패턴입니다(사인/삼각/펄스/톱니).
> 아래 B 영역이 그 부분이고, 나중에 파일 재생을 붙인다면 같은 자리에 들어갑니다.
> `protocol.ts`의 `PlaybackSettings`는 재생 스크립트가 아니라 **시청자 모션 지연 설정**입니다.

---

## A. 클라이언트 (렌더러)

### A-1. 앱이 뜨는 순서

| 순서 | 함수 / 파일 | 하는 일 |
| --- | --- | --- |
| 1 | `src/main.tsx` | `createRoot(root).render(<App />)`. React를 화면에 붙이는 유일한 지점 |
| 2 | `App()` 의 `useState` 묶음 | 역할, 방 정보, 하드웨어 프로필, 보호 설정 등 모든 상태 선언 |
| 3 | `useEffect` #1 | `loadSettings()` + `refreshPorts(true)` — 저장된 설정과 포트 목록 |
| 4 | `useEffect` #2 | `window.hapticRelay.on*(...)` 구독 등록. 반환된 해제 함수를 cleanup에 모음 |
| 5 | `readDemoSession()` | 이전 로그인 정보 복원 |

### A-2. 상태를 다루는 함수

| 함수 | 설명 |
| --- | --- |
| `setStatusMessage(tone, message)` | 화면 하단 상태줄 갱신. 거의 모든 동작이 이걸로 끝맺음 |
| `runAction(action, busyMessage, task)` | **모든 비동기 동작의 공통 껍데기.** busy 표시 → `task()` 실행 → 실패 시 에러 문구 → busy 해제. 새 기능을 추가할 때도 이 안에 넣습니다 |
| `updateHardwareProfile(patch)` / `updateHardwareProtection(patch)` | 일부 필드만 바꿔 상태에 반영 |
| `loadSettings()` / `saveSettings()` | main의 `app:get-settings` / `app:save-settings` 호출 |

### A-3. 화면 구성

| 파일 | 역할 |
| --- | --- |
| `src/ui/model.ts` | `AppScreen`, `RelayServerOption` 등 화면 전환용 타입 |
| `AppShell.tsx` | 좌측 사이드바 + 상단 상태 + 본문 슬롯. 모든 화면의 바깥 틀 |
| `LoginView.tsx` | 표시 이름 입력 |
| `RoomBrowserView.tsx` | 방 목록. `mapDirectoryRoom()`으로 서버 응답을 카드용 데이터로 변환 |
| `RoomSessionView.tsx` | 방 안 화면. 탭(`overview`/`demo`/`receive`/`delay`/`hardware`/`safety`/`logs`) 관리 |
| `MotionDemoPanel.tsx` | **B 영역의 조작 UI.** 수동/패턴 모드 전환, 파형 선택, 시작·중지 |
| `HardwareOutputMonitor.tsx` | 장비로 나간 T-Code 명령 표시 |
| `HardwareView` / `SafetyView` / `LogsView` | 제목만 있는 얇은 래퍼 |
| `Modal.tsx`, `StatusBadge.tsx` | 공용 조각 |

### A-4. 유틸 함수 (App.tsx 하단)

| 함수 | 설명 |
| --- | --- |
| `encodeInviteCode()` / `decodeInviteCode()` | `HRS1.` 초대 코드 생성·해석 |
| `base64UrlEncode()` / `base64UrlDecode()` | 위 코드의 인코딩. 암호화가 아니라 인코딩입니다 |
| `normalizeRelayUrl()` | 끝 슬래시 제거 등 URL 정리 |
| `formatReason(reason)` | `'invalid-relay-url'` 같은 코드 → 한국어 문장. **문구를 바꾸려면 여기** |
| `formatLogMessage()` / `formatTime()` | 로그 표시용 |
| `MotionGauge` | 위치·강도 막대 표시 |

---

## B. 모션 생성·재생 (지금의 "스크립트 재생")

### B-1. 두 가지 모드

| 모드 | 시작 함수 | 동작 |
| --- | --- | --- |
| `manual` | `startMotionDemo(intensity, position)` | 슬라이더 값을 그대로 30Hz로 반복 전송 |
| `pattern` | `startMotionPattern(config)` | 수식으로 파형을 만들어 30Hz로 전송 |

### B-2. 시작 → 재생 → 중지 순서

```mermaid
flowchart TD
    Btn["MotionDemoPanel · 시작 버튼"]
    Toggle["App.tsx · toggleMotionDemo()"]
    Valid["validateMotionPatternConfig()<br/>실패하면 여기서 끊김"]
    Start["DemoMotionStream.startPattern()<br/>safeTransition → ensureTimer"]
    Tick{"33ms 타이머<br/>(30Hz)"}
    Calc["calculatePatternPosition()<br/>phase → 파형 → 범위 매핑"]
    Ramp["진입 램프 300ms<br/>이전 위치에서 부드럽게"]
    Pub["main.ts · publishMotion(frame)"]
    HW["D · 내 장비"]
    RC["C · 릴레이"]
    Stop["stop() · clearTimer<br/>+ publishSafeStop (강도 0)"]

    Btn --> Toggle --> Valid --> Start --> Tick
    Tick --> Calc --> Ramp --> Pub
    Pub --> HW
    Pub --> RC
    Tick -.중지.-> Stop
```


```
[화면] MotionDemoPanel 시작 버튼
  └ App.tsx  toggleMotionDemo()
      ├ 패턴 모드면  window.hapticRelay.startMotionPattern(motionPattern)
      └ 수동 모드면  window.hapticRelay.startMotionDemo(intensity, position)

[main] ipcMain.handle('motion-demo:start-pattern')
  └ validateMotionPatternConfig(config)      ← 값 검증. 실패하면 여기서 끊김
  └ DemoMotionStream.startPattern(config)
        ├ safeTransition('pattern')  모드가 바뀌면 이전 타이머를 끄고 안전 정지 프레임을 한 번 보냄
        ├ patternStartedAt = performance.now()
        ├ patternRampFrom = 현재 위치        ← 갑자기 튀지 않게 시작점 기억
        └ ensureTimer()                      33ms(30Hz) 간격 타이머 시작

[매 33ms] DemoMotionStream 내부
  └ publishPattern()
        ├ calculatePatternPosition(config, 경과시간)   ← 파형 계산 (아래 B-3)
        ├ 진입 램프 300ms 동안 이전 위치에서 목표로 부드럽게 이동
        └ publishLatest() → publish 콜백
              └ main.ts publishMotion(frame)
                    ├ hardware.queueMotion(frame)   내 장비로   (D 영역)
                    └ relay.publishMotion(frame)    릴레이로    (C 영역)

[중지] ipcMain.handle('motion-demo:stop')
  └ DemoMotionStream.stop()
        ├ clearTimer()
        └ publishSafeStop()   강도 0, 위치는 그대로인 프레임을 마지막으로 한 번 전송
```

### B-3. 파형 계산 — `calculatePatternPosition(config, elapsedMs)`

`demo-motion-pattern.ts`에 있습니다. 순서는 세 단계입니다.

1. `positiveModulo(elapsedMs, periodMs) / periodMs` → **phase** (0~1, 주기 안 진행률)
2. `calculateUnitPosition(pattern, phase)` → 0~1 파형 값

   | 패턴 | 수식 | 느낌 |
   | --- | --- | --- |
   | `sine` | `(1 - cos(2πφ)) / 2` | 부드러운 왕복 |
   | `triangle` | `φ<0.5 ? 2φ : 2(1-φ)` | 일정 속도 왕복 |
   | `sawtooth` | `φ` | 끝까지 갔다가 뚝 복귀 |
   | `pulse` | 5% 상승 → 45% 유지 → 5% 하강 → 나머지 0 | 두드리는 느낌 |

3. `positionMin + 값 × (positionMax - positionMin)` → 사용자가 정한 범위로 매핑

### B-4. 재생 타이밍 관련 함수

| 함수 | 설명 |
| --- | --- |
| `ensureTimer()` | 이미 돌고 있으면 새로 만들지 않음. `timerGeneration`으로 옛 타이머의 늦은 콜백을 무시 |
| `clearTimer()` | 타이머 정지 + generation 증가 |
| `safeTransition(nextMode)` | 모드가 바뀔 때만 이전 타이머를 끄고 안전 정지를 한 번 보냄 |
| `publishSafeStop()` | 강도 0으로 마무리. 위치는 유지해 급격한 이동을 막음 |
| `update()` / `updatePattern()` | 재생 중 값만 교체. 타이머는 그대로 |

### B-5. 값 검증 — `validateMotionPatternConfig(value)`

| 항목 | 허용 범위 | 실패 시 |
| --- | --- | --- |
| `pattern` | 네 가지 중 하나 | `invalid-motion-pattern` |
| `periodMs` | 500 ~ 5000 | `invalid-pattern-period` |
| `positionMin/Max` | 0~1, min ≤ max | `invalid-pattern-range` |
| `intensity` | 0~1 | `invalid-pattern-intensity` |

---

## C. 서버 통신

```mermaid
sequenceDiagram
    participant H as 방장 앱
    participant S as 릴레이 서버
    participant V as 시청자 앱

    H->>S: POST /api/rooms (방이름·비번·입장방식)
    S-->>H: hostToken
    H->>S: WebSocket 접속 + room:create(hostToken)
    Note over S: 토큰 검증 후 이 소켓을 방장으로 등록

    V->>S: GET /api/rooms
    S-->>V: 방 목록 (비번 제외)
    V->>S: POST /api/rooms/:name/join
    Note over S: 비번·정원·차단 확인
    S-->>V: viewerToken
    V->>S: WebSocket 접속 + viewer:join(viewerToken)

    alt 신청입장 방
        S->>H: viewer:approval-requested
        H->>S: viewer:approve
    end
    S-->>V: 방 합류 완료

    loop 시연 중 (최대 60Hz)
        H->>S: m (20바이트 모션 패킷)
        S->>V: m (토큰버킷 통과분만)
    end
```

### C-1. 앱 쪽 — `RelayClient` (`electron/services/relay-client.ts`)

**연결과 방**

| 함수 | 순서상 위치 | 설명 |
| --- | --- | --- |
| `checkHealth(url)` | 서버 고를 때 | `GET /healthz` + 응답 시간 측정 |
| `listRooms(url)` | 방 찾기 화면 | `GET /api/rooms`. 3초마다 갱신 |
| `createRoom(url, settings)` | 방장 | `POST /api/rooms` → hostToken → 소켓 연결 → `room:create` 제출 |
| `joinRoom(url, request)` | 시청자 | `POST /api/rooms/:name/join` → viewerToken → 소켓 연결 → `viewer:join` 제출 |
| `connect(url)` | 위 두 함수 내부 | WebSocket 전용 접속. 모든 `socket.on(...)` 핸들러 등록 |
| `rejoinSession()` | 재연결 시 자동 | 저장해둔 토큰으로 다시 바인딩. 사용자 재입력 불필요 |
| `disconnect()` | 방 나가기 | 소켓 종료 + 모든 내부 상태 초기화 |

**모션 송수신**

| 함수 | 설명 |
| --- | --- |
| `publishMotion(frame)` | `latestFrame`에 **덮어쓰고** 전송 예약만 함. 실제 전송은 아래 |
| `flushLatest()` | 예약이 만료되면 최신 프레임 하나만 `encodeMotionPacket`으로 인코딩해 `volatile` emit |
| `socket.on('m')` | 수신. `decodeMotionPacket` → `MotionSequenceTracker.accept` → `MotionDelayBuffer.enqueue` |
| `scheduleDelayedMotion()` | 지연 버퍼에서 다음 프레임이 나갈 시각에 타이머 하나만 예약 |
| `setMotionDelay(ms)` / `getMotionDelayStats()` | 시청자 지연 설정·조회 |
| `getMotionSequenceStats()` | 수신/중복/역순/유실 통계 |

**운영**

| 함수 | 설명 |
| --- | --- |
| `approveViewer(socketId, approved)` | 신청입장 승인·거절 |
| `moderateViewer(socketId, action)` | 강퇴(`kick`) 또는 차단(`block`) |
| `refreshViewers()` | 접속자 목록 재조회 |
| `emergencyStop()` | `room:stop` 전송 → 시청자 전원 정지. 방장 장비는 App이 `hardware.emergencyStop()`으로 따로 멈춤 |
| `emitWithAck(event, payload)` | 5초 타임아웃 붙은 요청·응답 헬퍼 |

### C-2. 서버 쪽 — HTTP Control API (`server/src/relay-server.ts`)

`handleControlRequest(request, response)` 하나가 모든 HTTP를 받아 경로별로 분기합니다.

| 경로 | 처리 순서 |
| --- | --- |
| `GET /healthz` | 방 개수, 릴레이 노드 수 반환 |
| `GET /metrics` | `getMetricsAccess()`로 Bearer 토큰 확인 → 방별 지표. 토큰 미설정이면 404 |
| `GET /api/rooms` | 공개 방 목록. **비밀번호는 빼고** `passwordProtected` 불리언만 |
| `POST /api/rooms` | `consumeControlRateLimit` → 방 생성 → `createRelayToken({role:'host'})` |
| `POST /api/rooms/:name/join` | 속도 제한 → 비밀번호·정원·차단 확인 → `createRelayToken({role:'viewer'})` |

**보조 함수** (`http-security.ts`)

| 함수 | 설명 |
| --- | --- |
| `FixedWindowRateLimiter` | 고정 시간창 요청 수 제한 |
| `getClientAddress(request, trustCF)` | 클라이언트 IP 판별. Cloudflare 헤더는 명시 설정일 때만 신뢰 |
| `getMetricsAccess(token, header)` | `disabled` / `unauthorized` / 허용 세 가지 판정 |

### C-3. 서버 쪽 — WebSocket 핸들러

| 이벤트 | 핸들러 | 순서 |
| --- | --- | --- |
| `room:create` | `handleHostRoomCreate` | 토큰 검증 → 예약된 정리 취소 → 방장 등록 → 대기 중 승인 요청 재전송 |
| `viewer:join` | `handleViewerJoin` | 토큰 검증 → 차단 확인 → 자유입장이면 즉시 합류, 신청입장이면 대기열 |
| `viewer:approve` | `handleViewerApproval` | 방장만 가능. 승인 시 방에 합류 |
| `viewer:moderate` | `handleViewerModeration` | 강퇴 / 차단 |
| `room:viewers` | 인라인 | 접속자 목록 반환 |
| `room:stop` | `handleEmergencyStop` | `socket.to(방)`이므로 **시청자에게만** 전달. 방장 자신은 앱이 로컬로 따로 정지 |
| `m` | `forwardMotion` | **가장 자주 실행됨.** 아래 참조 |
| `disconnect` | 인라인 | 명시적 종료면 즉시 정리, transport 끊김이면 유예 후 정리 |

**`forwardMotion(socket, roomName, frame)` 내부 순서**

1. `room.hostSocketId !== socket.id` → 즉시 반환. 방장 아니면 못 쏨
2. `refillMotionTokens(room)` → 토큰 버킷 충전
3. 토큰 없으면 `droppedFrames++` 후 반환
4. `resolveForwardedSequence()` → 방 기준 순번 부여
5. `socket.to(방).volatile.emit('m', packet)` → 자신 제외 방 전체

**연결 정리 함수**

| 함수 | 설명 |
| --- | --- |
| `scheduleHostCleanup()` | transport 끊김 시 유예 타이머(기본 15초) |
| `cancelHostCleanup()` | 유예 안에 재접속하면 취소 |
| `closeHostRoomImmediately()` | 사용자가 `방 종료`를 누른 경우 즉시 삭제 |
| `finalizeHostCleanup()` | 유예 만료 → 시청자 세션 종료 + 방 제거 |

### C-4. 방 저장소 (`room-registry.ts`)

`RoomRegistry` 인터페이스: `createRoom` / `getRoom` / `attachHost` / `removeHostSocket` / `listRooms` / `roomCount` / `listRelayNodes` / `saveRoom` / `close`

구현은 둘입니다.

- `InMemoryRoomRegistry` — 기본. 프로세스 메모리
- `RedisRoomRegistry` — `HAPTIC_ROOM_REGISTRY_DRIVER=redis`일 때

`RelayDirectory.chooseNode(rooms)`가 여러 릴레이 노드 중 여유 있는 곳을 고릅니다.

> 모션은 Redis를 거치지 않습니다. `activeRooms` 메모리 캐시에서만 처리합니다.

### C-5. 토큰 (`control-token.ts`)

| 함수 | 설명 |
| --- | --- |
| `signRelayToken(payload, secret)` | `base64url(payload).HMAC서명` 생성 |
| `verifyRelayToken(token, secret)` | 서명 확인 → 만료 확인 → payload 반환. 실패 시 `undefined` |

### C-6. 패킷 (`motion-packet.ts`)

| 함수 | 설명 |
| --- | --- |
| `encodeMotionPacket(frame)` | 20바이트 v2 패킷 생성 |
| `decodeMotionPacket(payload)` | 4바이트(v1) / 20바이트(v2) 모두 해석 |

---

## D. 하드웨어 출력

### D-1. 연결

| 함수 | 순서 |
| --- | --- |
| `listPorts()` | `SerialPort.list()` |
| `connect(path, profile)` | 기존 연결 해제 → `normalizeProfile()` → 포트 열기 → `probeTCodeCapabilities()` |
| `probeTCodeCapabilities()` | `D1`/`D2` 전송 후 응답 수집 → `parseTCodeProbe()`. 응답 없어도 실패로 치지 않음 |
| `disconnect()` | 타이머 정리 후 포트 닫기 |

### D-2. 모션 한 프레임이 나가는 순서

```
queueMotion(frame)
  ├ 포트 안 열렸으면 { queued:false, reason:'hardware-not-connected' }
  ├ applyProtection(frame, protection)     시청자 한계 적용. 일시정지면 undefined
  ├ latestFrame = 결과                     ← 이전 값 덮어쓰기
  ├ scheduleSafetyStop()                   안전 타이머 재설정
  └ scheduleFlush()                        전송 예약

flushLatest()
  ├ writing = true
  ├ applyProfile(frame, profile)           장비 스트로크 범위·방향 반전
  ├ encodeTCodeMotion(...)                 "L04200I16"
  ├ writePayload(payload)                  시리얼 쓰기
  ├ reportOutput('motion', payload)        화면 모니터에 표시
  └ finally: writing = false, 밀린 프레임 있으면 다시 예약
```

### D-3. 보호와 프로필

| 함수 | 적용 시점 | 내용 |
| --- | --- | --- |
| `applyProtection(frame, protection)` | 큐에 넣을 때 | 강도 상한, 위치 범위 재매핑. 일시정지면 `undefined` 반환 |
| `applyProfile(frame, profile)` | 실제 쓰기 직전 | 스트로크 min/max 매핑, 방향 반전 |
| `normalizeProtection()` / `normalizeProfile()` | 설정 변경 시 | 0~1 범위로 정리, 축 이름 대문자화 |
| `setProtection(protection)` | 사용자 조작 | 일시정지로 바꾸면 즉시 `emergencyStop()` |

### D-4. 정지

```mermaid
flowchart TD
    Btn["방장 · 긴급 정지 버튼"]
    L["hardware.emergencyStop()<br/>DSTOP + 0위치 명령"]
    R["relay.emergencyStop()<br/>room:stop 전송"]
    S["서버 handleEmergencyStop<br/>socket.to(방) = 방장 제외"]
    V["시청자 앱 onEmergencyStop"]
    VH["시청자 장비 정지"]
    HH["방장 장비 정지"]

    Btn --> L --> HH
    Btn --> R --> S --> V --> VH

    Timer["안전 타이머<br/>새 모션이 끊기면 자동 발동"] -.-> L
```


| 함수 | 설명 |
| --- | --- |
| `emergencyStop()` | 타이머 정리 → `encodeTCodeStop()` → `DSTOP` + 0 위치 명령. 쓰기 실패 시 `{ stopped:false }` |
| `scheduleSafetyStop()` | 새 모션이 올 때마다 재설정. 모션이 끊기면 자동 정지 |
| `runTestPattern()` | `0.2 → 0.5 → 0.8 → 0.5` 순서로 낮은 강도 출력 후 자동 정지. 릴레이로는 안 보냄 |

### D-5. T-Code 인코딩 (`tcode-encoder.ts`)

| 함수 | 설명 |
| --- | --- |
| `encodeTCodeMotion(frame, options)` | `L0` + 위치 4자리 + `I` 간격 |
| `encodeTCodeStop(options)` | `DSTOP` 다음 줄에 0 위치 명령. 이중으로 보내는 이유는 DSTOP을 무시하는 펌웨어 대비 |
| `encodeTCodeProbe()` | `D1\nD2\n` |
| `parseTCodeProbe(raw)` | 응답에서 버전과 지원 축 추출 |
| `normalizeAxis(axis)` | `[LRVA][0-9]` 형식만 허용 |

> 자릿수 규칙은 플랫폼 저장소와 표기가 다를 수 있습니다. 실장비로 비교 확인 전까지는 억지로 맞추지 마세요.

---

## 전체를 한 장으로

```mermaid
flowchart TD
    UI["<b>A</b> 화면 · 슬라이더 / 패턴 설정"]
    Demo["<b>B</b> DemoMotionStream<br/>33ms 마다 프레임 생성"]
    Pub["main.ts · publishMotion(frame)"]
    HW1["<b>D</b> 방장 장비 출력<br/>보호 → 프로필 → T-Code → 시리얼"]
    RC["<b>C</b> RelayClient.publishMotion<br/>latestFrame 에 덮어쓰기"]
    Flush["<b>C</b> flushLatest<br/>20바이트 인코딩 · volatile emit"]
    SRV["<b>C</b> 서버 forwardMotion<br/>방장 확인 → 토큰버킷 → 방에 중계"]
    RX["<b>C</b> 시청자 수신<br/>디코딩 → 순서검사 → 지연버퍼"]
    HW2["<b>D</b> 시청자 장비 출력"]

    UI -->|preload IPC| Demo --> Pub
    Pub --> HW1
    Pub --> RC --> Flush -->|WebSocket| SRV -->|WebSocket| RX --> HW2
```

각 단계에서 **최신 프레임 하나만 남기고 나머지는 버립니다.** `latestFrame`이 `RelayClient`와
`HardwareController` 양쪽에 따로 있는 이유이고, `volatile`을 쓰는 이유이기도 합니다.

## 알려진 결함

`writePayload`에 타임아웃이 없어 장비가 write 응답을 안 주면 `writing` 플래그가 고착되고,
이후 모든 모션이 **에러 로그 없이** 무시됩니다. `emergencyStop()`도 끝나지 않습니다.

재현: `node scripts/hardware-write-stall-repro.mjs`
