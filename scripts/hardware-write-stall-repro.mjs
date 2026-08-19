// =============================================================================
// [버그 재현] 시리얼 쓰기가 멈추면 하드웨어가 조용히 영구 정지하는 문제
// =============================================================================
// 실행:
//   npm run build:electron
//   node scripts/hardware-write-stall-repro.mjs
//
// 실제 장비는 필요 없습니다. 가짜 시리얼 포트로 "장비가 write 응답을 안 돌려주는"
// 상황만 만들어 HardwareController 가 어떤 상태로 남는지 확인합니다.
//
// 확인하는 것
//   1) 정상 상황에서는 stop -> 재시작이 잘 되는가            (대조군)
//   2) write 콜백이 안 돌아오면 emergencyStop 이 끝나는가
//   3) 그 상태에서 이후 모션이 어떻게 되는가 (에러는 남는가)
//   4) 장비가 복귀하면 스스로 회복되는가
// =============================================================================

import { EventEmitter } from 'node:events';

const { HardwareController } = await import('../dist-electron/services/hardware-controller.js');
const tuning = await import('../dist-electron/tuning.js');

const PROFILE = { baudRate: 115200, linearAxis: 'L0', strokeMin: 0, strokeMax: 1, invertPosition: false };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const failures = [];

/** 가짜 시리얼 포트. holdWrites 를 켜면 write 콜백을 붙잡아 둡니다. */
class FakePort extends EventEmitter {
  constructor(path) {
    super();
    this.path = path;
    this.isOpen = false;
    this.writes = [];
    this.holdWrites = false;
    this.held = [];
  }

  open(callback) { this.isOpen = true; callback(null); }
  close(callback) { this.isOpen = false; callback(null); }

  write(payload, callback) {
    this.writes.push(payload);
    if (this.holdWrites) {
      this.held.push(callback);   // 콜백을 안 부른다 = 장비가 응답을 안 준 상태
      return true;
    }
    queueMicrotask(() => callback(null));
    return true;
  }

  releaseHeld() {
    const pending = this.held;
    this.held = [];
    for (const callback of pending) callback(null);
  }
}

async function makeController(port) {
  const logs = [];
  const outputs = [];
  const controller = new HardwareController({
    onLog: entry => logs.push(entry),
    onOutput: output => outputs.push(output),
    createPort: () => port,
    probeTimeoutMs: 0
  });
  await controller.connect(port.path, PROFILE);
  return { controller, logs, outputs };
}

async function streamMotion(controller, count) {
  for (let index = 0; index < count; index++) {
    controller.queueMotion({ position: 0.4 + (index % 10) * 0.03, intensity: 0.3, timestamp: Date.now() });
    await delay(33);
  }
  await delay(150);
}

function check(label, condition, detail) {
  console.log(`  ${condition ? 'OK  ' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!condition) failures.push(label);
}

console.log(`safety timeout = ${tuning.HARDWARE_SAFETY_TIMEOUT_MS}ms, hardware max = ${tuning.HARDWARE_MAX_HZ}Hz`);

// ---------------------------------------------------------------------------
console.log('');
console.log('[대조군] 장비가 정상일 때: 시연 -> 긴급정지 -> 시연 재시작');
{
  const port = new FakePort('COM-OK');
  const { controller, outputs } = await makeController(port);

  await streamMotion(controller, 10);
  const first = outputs.filter(output => output.kind === 'motion').length;
  check('1차 시연에서 모션이 출력된다', first > 0, `${first}건`);

  await controller.emergencyStop();

  await streamMotion(controller, 10);
  const second = outputs.filter(output => output.kind === 'motion').length - first;
  check('긴급정지 후 시연을 재시작하면 다시 출력된다', second > 0, `${second}건`);

  await controller.disconnect();
}

// ---------------------------------------------------------------------------
console.log('');
console.log('[재현] 장비가 write 응답을 안 줄 때');
{
  const port = new FakePort('COM-STALL');
  const { controller, outputs, logs } = await makeController(port);

  await streamMotion(controller, 5);
  const baseline = outputs.filter(output => output.kind === 'motion').length;
  check('시작 시점에는 정상 출력된다', baseline > 0, `${baseline}건`);

  // 여기서부터 장비가 응답을 멈춘 상황
  port.holdWrites = true;
  controller.queueMotion({ position: 0.7, intensity: 0.3, timestamp: Date.now() });
  await delay(60);

  let stopSettled = false;
  const stopPromise = controller.emergencyStop().then(result => { stopSettled = true; return result; });
  await delay(300);
  check('긴급정지가 300ms 안에 끝난다', stopSettled, stopSettled ? '' : '무한 대기 — 화면이 "긴급 정지 처리 중"에서 멈춘다');

  const beforeMotion = outputs.filter(output => output.kind === 'motion').length;
  const beforeErrors = logs.filter(entry => entry.level === 'error').length;
  await streamMotion(controller, 15);
  const producedMotion = outputs.filter(output => output.kind === 'motion').length - beforeMotion;
  const producedErrors = logs.filter(entry => entry.level === 'error').length - beforeErrors;

  check('멈춘 뒤에도 모션이 출력된다', producedMotion > 0, `${producedMotion}건 / queueMotion 15회`);
  check('출력이 막혔다면 최소한 에러 로그는 남는다', producedMotion > 0 || producedErrors > 0, `error 로그 ${producedErrors}건`);

  // 장비가 정상 복귀
  port.holdWrites = false;
  port.releaseHeld();
  await delay(200);

  const beforeRecovery = outputs.filter(output => output.kind === 'motion').length;
  await streamMotion(controller, 10);
  const recovered = outputs.filter(output => output.kind === 'motion').length - beforeRecovery;
  check('장비가 응답을 재개하면 회복된다', recovered > 0, `${recovered}건`);

  await stopPromise.catch(() => {});
  await controller.disconnect();
}

console.log('');
if (failures.length === 0) {
  console.log('모든 항목 통과 — 버그가 수정된 상태입니다.');
} else {
  console.log(`재현됨: ${failures.length}개 항목 실패`);
  for (const failure of failures) console.log(`  - ${failure}`);
}

process.exit(0);
