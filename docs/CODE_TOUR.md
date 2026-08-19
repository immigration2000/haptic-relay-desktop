# 코드 투어 — 전체 워크플로우 한눈에 보기

처음 이 코드를 만지는 사람이 "어디부터 봐야 하는지" 알 수 있도록 만든 문서입니다.
각 소스 파일 맨 위에도 같은 취지의 설명 주석이 달려 있습니다.

---

## 1. 프로세스가 세 개다 — 이것부터 이해해야 합니다

이 프로젝트가 헷갈리는 가장 큰 이유는 **동시에 도는 프로그램이 3개**이기 때문입니다.

```
┌─────────────────────────────────────────────────────────────┐
│  1) 릴레이 서버        server/src/**       Node.js 단독 프로세스 │
│     npm run server:dev 로 따로 띄웁니다. 앱과 완전히 별개입니다. │
└─────────────────────────────────────────────────────────────┘
                              ▲
                              │ HTTP(방 생성/입장) + WebSocket(모션)
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  데스크톱 앱 (Electron) — 이 안에 또 프로세스가 둘             │
│                                                             │
│  2) main 프로세스     electron/**                            │
│     Node.js. 시리얼포트, 파일 저장, 네트워크 담당              │
│                    ▲                                        │
│                    │ IPC (preload.cts 를 통해서만)            │
│                    ▼                                        │
│  3) 렌더러          src/**                                   │
│     크롬. React 화면만 담당. Node 기능 차단됨                  │
└─────────────────────────────────────────────────────────────┘
```

**왜 이렇게 나눴나?**
렌더러(화면)에서 시리얼포트를 직접 열 수 있으면, 악성 스크립트가 페이지에 끼어들었을 때
사용자 장비를 마음대로 조작할 수 있습니다. 그래서 위험한 기능은 전부 main 에 두고,
화면은 `preload.cts` 에 정의된 함수만 호출할 수 있게 막아뒀습니다.

---

## 2. 폴더 지도

| 폴더 | 어느 프로세스 | 무엇이 들어있나 |
| --- | --- | --- |
| `server/src/` | 릴레이 서버 | 방 관리, 입장 통제, 모션 중계 |
| `electron/` | main | 창 생성, IPC 배선, 하드웨어 제어, 릴레이 접속 |
| `electron/services/` | main | 실제 일을 하는 클래스들 (하드웨어, 릴레이, 지연버퍼) |
| `src/` | 렌더러 | React 화면 |
| `src/ui/` | 렌더러 | 화면을 쪼갠 컴포넌트와 뷰 |
| `src/shared/` | 렌더러 + 서버 | 양쪽이 함께 쓰는 타입과 패킷 코드 |
| `scripts/` | - | 테스트/실행 스크립트 (`npm run test:*`) |

### 먼저 읽으면 좋은 순서

1. `src/shared/protocol.ts` — 앱에서 쓰는 **단어들의 정의**. 여기부터 봐야 나머지가 읽힙니다.
2. `src/shared/motion-packet.ts` — 모션 하나가 네트워크에서 어떤 바이트가 되는지
3. `electron/preload.cts` — 화면과 main 을 잇는 **모든 통로 목록**. 이 앱의 기능 목차입니다.
4. `electron/services/hardware-controller.ts` — 실제 장비를 움직이는 마지막 단계
5. `server/src/relay-server.ts` — 서버 쪽 전체 흐름
6. `src/App.tsx` — 화면. 가장 큰 파일이라 마지막에 보는 게 낫습니다.

---

## 3. 핵심 흐름 ① 방을 만들고 입장하기

```
[방장 앱]                    [릴레이 서버]                    [시청자 앱]
    │                             │                              │
    │ ① POST /api/rooms           │                              │
    │   방이름/비번/입장방식        │                              │
    ├────────────────────────────>│                              │
    │                             │ 방 기록 저장 + hostToken 발급  │
    │<────────────────────────────┤                              │
    │   hostToken                 │                              │
    │                             │                              │
    │ ② WebSocket 접속 후          │                              │
    │   room:create (hostToken)   │                              │
    ├────────────────────────────>│ 토큰 검증 → 이 소켓을 방장으로  │
    │                             │                              │
    │                             │      ③ GET /api/rooms         │
    │                             │<─────────────────────────────┤
    │                             │  방 목록 (비번은 뺀 정보만)     │
    │                             ├─────────────────────────────>│
    │                             │                              │
    │                             │  ④ POST /api/rooms/:name/join │
    │                             │<─────────────────────────────┤
    │                             │  비번/정원 확인 → viewerToken  │
    │                             ├─────────────────────────────>│
    │                             │                              │
    │                             │  ⑤ WebSocket + viewer:join    │
    │                             │<─────────────────────────────┤
    │ ⑥ 신청입장이면 승인 요청 도착  │                              │
    │<────────────────────────────┤                              │
    │ viewer:approve              │                              │
    ├────────────────────────────>│  승인 → 방에 합류              │
```

**왜 HTTP 와 WebSocket 을 둘 다 쓰나?**
비밀번호 확인, 정원 확인 같은 검사는 입장할 때 **한 번만** 하면 됩니다. 그건 HTTP 로 처리하고
토큰을 발급합니다. 그 뒤 소켓은 토큰만 확인하고 중계에만 집중합니다.
모션이 올 때마다 비밀번호를 확인하면 초당 수십 번 낭비가 생깁니다.

관련 코드:
- 서버: `server/src/relay-server.ts` 의 `handleControlRequest`(HTTP), `handleHostRoomCreate`, `handleViewerJoin`
- 토큰: `server/src/control-token.ts`
- 앱: `electron/services/relay-client.ts` 의 `createRoom`, `joinRoom`

---

## 4. 핵심 흐름 ② 모션 한 번이 장비까지 가는 길

이 프로젝트에서 **가장 중요한 경로**입니다. 화면에서 슬라이더를 움직이면 이 순서로 흐릅니다.

```
[방장]
 ① 화면에서 슬라이더 조작
    src/App.tsx  →  window.hapticRelay.sendMotion(강도, 위치)
 ② preload 가 IPC 로 넘김
    electron/preload.cts  →  ipcRenderer.invoke('hardware:send', ...)
 ③ main 이 받아서 두 갈래로 보냄
    electron/main.ts  →  publishMotion()
        ├─ hardware.queueMotion(frame)   ← 내 장비에도 출력
        └─ relay.publishMotion(frame)    ← 릴레이로 전송
 ④ 최신 프레임만 골라 전송
    relay-client.ts  →  latestFrame 에 저장 → flushLatest() 에서 20바이트로 인코딩
                        socket.volatile.emit('m', packet)

[릴레이 서버]
 ⑤ 방장 확인 → 속도 제한 → 방 전체에 전달
    relay-server.ts  →  forwardMotion()
                        · hostSocketId 확인 (아무나 못 쏘게)
                        · refillMotionTokens() 로 초당 개수 제한
                        · socket.to(방).volatile.emit('m', packet)

[시청자]
 ⑥ 패킷 받음
    relay-client.ts  →  socket.on('m')
                        · decodeMotionPacket()      바이트 → 숫자
                        · sequenceTracker.accept()  중복/역순 걸러내기
                        · delayBuffer.enqueue()     영상 싱크용 지연
 ⑦ 지연이 끝나면 main 의 콜백으로
    electron/main.ts  →  hardware.queueMotion(frame)
 ⑧ 보호 설정 적용 후 장비로
    hardware-controller.ts
                        · applyProtection()  강도 상한, 위치 범위, 일시정지
                        · applyProfile()     내 장비의 스트로크 범위, 방향 반전
                        · encodeTCodeMotion() → "L04200I16"
                        · 시리얼 포트에 쓰기
```

### 이 경로에서 꼭 알아야 할 3가지

**(1) 모든 단계에서 "최신 것 하나"만 남깁니다**
`latestFrame` 이라는 변수가 relay-client 와 hardware-controller 양쪽에 있습니다.
초당 60번 들어오는 값을 전부 큐에 쌓으면 점점 밀려서 나중엔 몇 초 전 움직임이 나옵니다.
그래서 새 값이 오면 이전 값을 **덮어씁니다**. 모션은 최신 값만 의미가 있습니다.

**(2) `volatile` 은 "밀리면 버려라"는 뜻입니다**
일반 emit 은 못 보내면 큐에 쌓아뒀다가 나중에 보냅니다. 모션에는 해롭습니다.
늦게 도착한 옛날 움직임은 도움이 안 되고 오히려 방해가 됩니다.

**(3) 지연 버퍼는 시청자 쪽에만 있습니다**
방장은 즉시 보내고, 늦추는 건 받는 쪽이 각자 정합니다.
시청자마다 보고 있는 영상의 지연이 다르기 때문입니다.

---

## 5. 핵심 흐름 ③ 긴급 정지

사람 몸에 닿는 기기라 정지 경로는 **두 갈래로 동시에** 동작합니다.

```
방장이 [긴급 정지] 누름
   ├─ 내 장비 즉시 정지     hardware.emergencyStop()
   │     → "DSTOP" 전송 + 곧바로 "0 위치로" 명령 한 번 더
   │       (DSTOP 을 무시하는 펌웨어가 있어서 이중으로 보냅니다)
   │
   └─ 방 전체에 정지 신호    relay.emergencyStop() → 서버 → 모든 시청자
         → 각 시청자 앱이 자기 장비를 정지
```

추가로 **자동 안전장치**가 하나 더 있습니다.
`hardware-controller.ts` 의 safety timeout 은 새 모션이 일정 시간 안 오면 자동 정지합니다.
네트워크가 끊겼는데 장비가 마지막 자세로 계속 있는 상황을 막습니다.

**중요한 설계 하나**: `emergencyStop()` 은 시리얼 쓰기가 실패하면 `{ stopped: false }` 를 돌려줍니다.
"정지했다"고 거짓말하지 않습니다. 화면은 이 값을 받으면 "전원을 직접 차단하라"고 안내합니다.

---

## 6. 직접 고쳐보기 좋은 곳 (난이도 순)

### 쉬움 — 화면과 문구
- **에러 문구 바꾸기**: `src/App.tsx` 의 `formatReason` 함수.
  `'invalid-relay-url'` 같은 코드를 한국어 문장으로 바꾸는 표입니다. 여기에 한 줄 추가해보세요.
- **하드웨어 테스트 패턴 바꾸기**: `hardware-controller.ts` 의 `HARDWARE_TEST_POSITIONS`.
  현재 `[0.2, 0.5, 0.8, 0.5]` 입니다. 값을 바꾸면 테스트 버튼의 움직임이 달라집니다.

### 보통 — 설정값과 흐름
- **지연 버퍼 단위 바꾸기**: `motion-delay-buffer.ts` 의 `MOTION_DELAY_STEP_MS`(현재 100ms).
  단, 화면의 슬라이더도 같이 맞춰야 합니다.
- **새 T-Code 축 지원**: `tcode-encoder.ts` 의 `normalizeAxis` 정규식이 `[LRVA][0-9]` 만 허용합니다.
- **로그 이벤트 추가**: `addLog({ level, source, message })` 를 원하는 곳에서 부르면
  화면 이벤트 로그에 바로 나타납니다. 흐름을 눈으로 따라가기에 제일 좋은 방법입니다.

### 어려움 — 프로토콜과 서버
- **모션 패킷에 필드 추가**: `motion-packet.ts` 를 고쳐야 하는데, **주의할 점이 있습니다.**
  `electron/motion-packet.ts` 와 `src/shared/motion-packet.ts` 가 같은 내용의 **복사본 두 개**입니다.
  한쪽만 고치면 빌드는 통과하는데 실제로는 값이 안 넘어옵니다. `protocol.ts` 도 마찬가지입니다.
- **서버 이벤트 추가**: `relay-server.ts` 의 `io.on('connection')` 안에 핸들러를 추가하고,
  `relay-client.ts` 에도 대응하는 코드를 넣어야 합니다.

---

## 7. 고칠 때 반드시 알아야 할 함정

프로젝트에서 실제로 사람을 오래 잡았던 것들입니다. 자세한 내용은 `docs/TROUBLESHOOTING.md`.

| 하면 안 되는 것 | 무슨 일이 일어나나 |
| --- | --- |
| `electron/preload.cts` 를 `.ts` 로 바꾸기 | preload 가 통째로 실패 → `window.hapticRelay` 가 사라짐 → **화면이 흰색** |
| `vite.config.ts` 의 `base: './'` 지우기 | dev 는 멀쩡한데 **빌드한 앱만** 흰 화면 |
| `src/main.tsx` 지우기 | React 가 아무 데도 안 붙어서 **화면이 흰색** |
| main 프로세스의 CSP 완화를 dev 밖으로 확장 | 배포 앱의 보안이 낮아짐 |
| `protocol.ts` / `motion-packet.ts` 를 한쪽만 수정 | 타입은 통과, 런타임에 값이 안 맞음 |

**흰 화면이 떴을 때 확인 순서** (개발자 도구 콘솔에서):
1. `document.getElementById('root').innerHTML.length` → 0 이면 React 마운트 실패
2. `typeof window.hapticRelay` → `undefined` 면 preload 문제
3. 콘솔에 에러도 없고 화면도 비었다면 → 스크립트 자체가 로드 안 된 것 (경로 문제)

---

## 8. 바꾼 뒤 확인하는 법

```bash
npm run lint          # 타입 오류 확인. 가장 빠릅니다. 저장할 때마다 돌려도 됩니다.
npm run test:motion   # 패킷 인코딩/디코딩, 순서 추적, 지연 버퍼
npm run test:electron # preload 형식, 설정 저장, T-Code 인코딩
npm run test:smoke    # 서버를 직접 띄워 방 생성~긴급정지까지 13개 항목
npm run build         # 전체 빌드
```

`test:smoke` 는 서버를 따로 띄울 필요 없이 스크립트가 알아서 올렸다 내립니다.

**하드웨어 없이 두 명 시연**하려면 터미널 3개를 씁니다.

```bash
npm run server:dev          # 터미널 1: 릴레이 서버
npm run electron:dev        # 터미널 2: 방장 앱
npm run electron:demo-client # 터미널 3: 시청자 앱
```

---

## 9. 용어 정리

| 용어 | 뜻 |
| --- | --- |
| **main 프로세스** | Electron 의 Node.js 쪽. 하드웨어/파일/네트워크 담당 |
| **렌더러** | Electron 의 크롬 쪽. React 화면만 담당 |
| **IPC** | 두 프로세스가 메시지를 주고받는 방식 |
| **preload** | 렌더러에 "허용된 함수 목록"만 노출하는 다리 |
| **relay** | 방장의 모션을 시청자들에게 나눠주는 중계 서버 |
| **host / viewer** | 방장 / 시청자 |
| **frame** | 모션 한 번 (위치 + 강도 + 시각) |
| **T-Code** | 햅틱 장비가 알아듣는 텍스트 명령 (`L04200I16`) |
| **token bucket** | 초당 처리량을 제한하는 방식. 물통에 물 채우고 퍼가는 비유 |
| **volatile** | "지금 못 보내면 버려라". 밀린 옛 데이터를 쌓지 않음 |
| **sequence** | 프레임 순번. 중복·유실·역순 판단에 씀 |
