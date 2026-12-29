import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import { serialize, deserialize } from '../src/core/save.ts';
import { pullWorkerFromProduction } from '../src/core/actions.ts';
import {
  PRESS_BUFFER_CAP,
  diagnoseSplitterCell,
  recordWorkshopRawTransit,
  getWorkshopStaffSnapshot,
  setMachineStaff,
  syncWorkshopStaffToBaseLine,
} from '../src/core/workshopGrid.ts';
import {
  WorkshopCargoTracker,
  findConnectedPathFromSource,
} from '../src/core/workshopVisual.ts';

test('SD-8066312097 #4a: 技师独岗装料台（加工台 0 人）准确暴露 coreSoloLoaderId 且不误报兼岗重叠', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workers = 0;
  s.deployed = 0;
  s.captain = { kind: 'idle' };

  assert.equal(setMachineStaff(s, '2,1', 0).ok, true);
  assert.equal(setMachineStaff(s, '0,1', 1).ok, true);

  const snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.coreSoloLoaderId, '0,1');
  assert.equal(snap.coreBonusLoaderId, null);
  assert.equal(snap.totalStaffAssigned, 1);
  assert.equal(snap.hiredUsedInWorkshop, 0);
  assert.equal(snap.idlePersons, 0);
  assert.equal(snap.coveredSlots, 1);
  assert.equal(snap.overlapSlots, 0);
  assert.equal(snap.coreStatusLabel, '工坊在岗');
});

test('SD-8066312097 #4b: 撤岗后在 0 雇工 0 待命下可直接恢复免费兼岗（装料↔加工台）', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workers = 0;
  s.deployed = 0;
  s.captain = { kind: 'idle' };

  // 场景 1：仅装料台由核心技师独岗，直接恢复加工台 0→1 应免费切为双岗兼顾
  assert.equal(setMachineStaff(s, '2,1', 0).ok, true);
  assert.equal(setMachineStaff(s, '0,1', 1).ok, true);
  assert.equal(getWorkshopStaffSnapshot(s).coreSoloLoaderId, '0,1');
  assert.equal(getWorkshopStaffSnapshot(s).idlePersons, 0);

  const restorePress = setMachineStaff(s, '2,1', 1);
  assert.equal(restorePress.ok, true);
  const snapDual = getWorkshopStaffSnapshot(s);
  assert.equal(snapDual.coreBonusLoaderId, '0,1');
  assert.equal(snapDual.coreSoloLoaderId, null);
  assert.equal(snapDual.loaderStaff['0,1'], 1);
  assert.equal(snapDual.pressStaff['2,1'], 1);
  assert.equal(snapDual.totalStaffAssigned, 1);
  assert.equal(snapDual.coveredSlots, 2);
  assert.equal(snapDual.overlapSlots, 1);
  assert.equal(snapDual.coreStatusLabel, '工坊兼顾');

  // 场景 2：加工台保持在岗，撤掉装料台 1→0 后再恢复 0→1 仍可免费兼顾
  assert.equal(setMachineStaff(s, '0,1', 0).ok, true);
  assert.equal(getWorkshopStaffSnapshot(s).coreBonusLoaderId, null);
  assert.equal(setMachineStaff(s, '0,1', 1).ok, true);
  assert.equal(getWorkshopStaffSnapshot(s).coreBonusLoaderId, '0,1');
});

test('SD-8066312097 #4c: 装料 2 人抽调唯一雇工失败时严禁持久化脏 reservedIdleWorkers', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workers = 1;
  s.deployed = 0;
  s.captain = { kind: 'idle' };

  // 装料台设为 2 人（核心技师 + 1 唯一雇工），加工台 0 人
  assert.equal(setMachineStaff(s, '2,1', 0).ok, true);
  assert.equal(setMachineStaff(s, '0,1', 2).ok, true);
  delete s.workshop.reservedIdleWorkers;
  syncWorkshopStaffToBaseLine(s);

  const beforeReserved = s.workshop.reservedIdleWorkers;
  const beforeSnap = getWorkshopStaffSnapshot(s);

  // 构造抽调后无法净增待命的边界（例如已全部在待命上无雇工可抽）
  // 1) 当 base.staff === 0 时直接失败且不写入 reservedIdleWorkers
  s.workers = 0;
  syncWorkshopStaffToBaseLine(s);
  const r0 = pullWorkerFromProduction(s);
  assert.equal(r0.ok, false);
  assert.equal(s.workshop.reservedIdleWorkers, undefined);

  // 2) 当 base.staff > 0 但净抽调失败时必须回滚 reservedIdleWorkers（读档一致）
  s.workers = 1;
  s.workshop.reservedIdleWorkers = 0;
  syncWorkshopStaffToBaseLine(s);
  // 强制使非出征雇工等于 0 之外的常规抽调路径：若已达上限（reserved >= nonDeployed），再抽必须失败且不改原值
  const r1 = pullWorkerFromProduction(s);
  assert.equal(r1.ok, true);
  const reservedAfterR1 = s.workshop.reservedIdleWorkers;
  const r2 = pullWorkerFromProduction(s);
  assert.equal(r2.ok, false);
  assert.equal(s.workshop.reservedIdleWorkers, reservedAfterR1);

  const reloaded = deserialize(serialize(s));
  assert.equal(reloaded.workshop.reservedIdleWorkers, reservedAfterR1);
  assert.equal(beforeReserved, undefined);
  assert.equal(beforeSnap.loaderStaff['0,1'], 2);
});

test('SD-8066312097 #2a: 默认线 (0,2) 换朝北分流器时，原料从 (0,3) 经 (0,2) 进 (0,1) 必须报本批供料 1/3', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.materials = 20;
  s.workshop.layout['0,2'] = { type: 'splitter', dir: 3 };
  // 装料台 (0,1) 正在处理一批原料（原料来自 (0,3) 经朝北分流器 (0,2)）
  s.workshop.layout['0,1']!.inProgress = true;
  s.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['0,1']!.targetPressId = '2,1';
  s.workshop.layout['0,1']!.progressMs = 100;
  recordWorkshopRawTransit(s.workshop, '0,3', '0,1', s.clockMs);

  const diag = diagnoseSplitterCell(s.workshop, '0,2', s);
  assert.ok(diag);
  const northOutlet = diag.outlets.find((o) => o.dir === 3);
  assert.ok(northOutlet);
  assert.equal(northOutlet.feedingNow, true, '北出口应标记为正在供料');
  assert.equal(northOutlet.status, 'feeding');
  assert.equal(diag.feedingCount, 1, '原料段经过分流器必须显示本批供料 1/3');
  assert.match(diag.summary, /本批供料 1\/3/);
  assert.equal(diag.hasMergeWarning, false);
  assert.deepEqual(diag.incomingFeederDirs, [1]);
});

test('SD-8066312097 #2b: 汇流诊断仅在 incomingFeederDirs 标注实际指向分流器的来料方向', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workshop.layout['0,2'] = { type: 'splitter', dir: 3 };

  // 单路：仅南侧 (0,3) 指向 (0,2)，incomingFeederDirs 仅含 [1]
  const diagSingle = diagnoseSplitterCell(s.workshop, '0,2', s);
  assert.ok(diagSingle);
  assert.deepEqual(diagSingle.incomingFeederDirs, [1]);
  assert.equal(diagSingle.incomingFeederCount, 1);
  assert.equal(diagSingle.hasMergeWarning, false);

  // 双路汇流：新增东侧 (1,2) 指向 (0,2)，incomingFeederDirs 仅含 [0, 1] 且触发汇流告警
  s.workshop.layout['1,2'] = { type: 'belt', dir: 2 };
  const diagMerge = diagnoseSplitterCell(s.workshop, '0,2', s);
  assert.ok(diagMerge);
  assert.deepEqual(diagMerge.incomingFeederDirs, [0, 1]);
  assert.equal(diagMerge.incomingFeederCount, 2);
  assert.equal(diagMerge.hasMergeWarning, true);
});

test('SD-8066312097 #3: 在途预留占满加工台缓冲时「可接」必须为 0 且单列于 summary', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workers = 2;
  // 布局：(0,1) loader → (1,1) splitter → (2,1) press (inputBuffer=0)
  //       (1,3) source → (1,2) belt → ... 另设两台装料台或直接将 2 批预留指向 (2,1)
  s.workshop.layout['1,1'] = { type: 'splitter', dir: 0 };
  s.workshop.layout['2,1']!.inputBuffer = 0;
  // 装料台 1（已连入分流器）正在向 (2,1) 供料第 1 批
  s.workshop.layout['0,1']!.inProgress = true;
  s.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['0,1']!.targetPressId = '2,1';
  // 装料台 2（在途待交付指向同一台加工台 (2,1)）占满第 2 批（PRESS_BUFFER_CAP = 2）
  s.workshop.layout['1,0'] = {
    type: 'loader',
    dir: 1,
    staff: 1,
    inProgress: false,
    progressMs: 0,
    pendingDeliveryRecipe: 'pistol1',
    targetPressId: '2,1',
  };
  assert.equal(PRESS_BUFFER_CAP, 2);

  const diag = diagnoseSplitterCell(s.workshop, '1,1', s);
  assert.ok(diag);
  const eastOutlet = diag.outlets.find((o) => o.dir === 0);
  assert.ok(eastOutlet);
  assert.equal(eastOutlet.feedingNow, true);
  assert.equal(eastOutlet.canAccept, false, '在途预留占满后该出口可接状态必须为 false');
  assert.equal(diag.acceptingCount, 0, '在途预留占满后可接数必须为 0');
  assert.match(diag.summary, /可接 0\/3/);
});

test('SD-8066312097 #5: 双料架布局严禁原料箱走无效直贴路径，断带即停', () => {
  const s = newGame(10_000);
  s.learned.pistol1 = true;
  s.materials = 20;
  s.workers = 2;
  s.workshop = {
    schemaVersion: 2,
    active: true,
    cols: 6,
    rows: 4,
    layout: {
      // 无效直贴原料架 (0,1) 直接顶向装料台 (1,1)（无输送带）
      '0,1': { type: 'source', dir: 0 },
      // 合法原料架 (1,3) 经输送带 (1,2) 连通装料台 (1,1)
      '1,3': { type: 'source', dir: 3 },
      '1,2': { type: 'belt', dir: 3 },
      '1,1': { type: 'loader', dir: 0, staff: 1, inProgress: true, progressMs: 0, inProgressRecipe: 'pistol1', targetPressId: '3,1' },
      '2,1': { type: 'belt', dir: 0 },
      '3,1': { type: 'press', dir: 0, recipe: 'pistol1', inputBuffer: 0, staff: 1, inProgress: false, progressMs: 0 },
      '4,1': { type: 'belt', dir: 0 },
      '5,1': { type: 'bin', dir: 0 },
    },
  };

  // 默认查找必须跳过直贴 (0,1)，返回合法经带路径 ['1,3', '1,2', '1,1']
  const path = findConnectedPathFromSource(s.workshop, '1,1');
  assert.deepEqual(path, ['1,3', '1,2', '1,1']);
  // 指定直贴料架 (0,1) 必须返回 null
  assert.equal(findConnectedPathFromSource(s.workshop, '1,1', '0,1'), null);

  // 触发真实 raw-enqueue 原料箱事件并验证断带立即停止渲染
  const tracker = new WorkshopCargoTracker();
  s.workshop.rawQueues = { '1,3->1,1': [{ seq: 1, enqueuedAtMs: s.clockMs, qty: 1 }] };
  tracker.onFlowEvent(s.workshop, {
    kind: 'raw-enqueue',
    fromId: '1,3',
    toId: '1,1',
    recipe: 'pistol1',
    pathKey: '1,3->1,1',
    seq: 1,
    qty: 1,
    clockMs: s.clockMs,
    atClockMs: s.clockMs,
  }, 100);
  tracker.sync(s, 16, 116);
  const rawBefore = tracker.getParcels().filter((p) => p.kind === 'raw');
  assert.equal(rawBefore.length, 1);
  assert.deepEqual(rawBefore[0]!.path, ['1,3', '1,2', '1,1']);

  // 断开合法带 (1,2)，即使直贴料架 (0,1) 仍在旁，原料箱也必须立即清除
  delete s.workshop.layout['1,2'];
  tracker.sync(s, 16, 132);
  const rawAfter = tracker.getParcels().filter((p) => p.kind === 'raw');
  assert.equal(rawAfter.length, 0);
});
