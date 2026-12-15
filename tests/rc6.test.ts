import assert from 'node:assert/strict';
import test from 'node:test';
import * as act from '../src/core/actions.ts';
import { evaluateOfflineProfitability } from '../src/core/preview.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance } from '../src/core/sim.ts';
import { newGame } from '../src/core/state.ts';
import {
  LOADER_BASE_MS,
  diagnoseWorkshopGrid,
  evaluateWorkshopBalance,
  evaluateWorkshopForecast,
  getWorkshopStaffSnapshot,
  loaderTargetMs,
  placeWorkshopCell,
  removeWorkshopCell,
  setMachineStaff,
} from '../src/core/workshopGrid.ts';

test('RC6 A01 新档 0 雇佣工可通过默认两工序（装料台 3s + 加工台 6s）正常产出首批并领任务金', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  assert.equal(s.workers, 0);
  assert.equal(LOADER_BASE_MS, 3000);
  assert.equal(loaderTargetMs(1), 3000);
  assert.equal(loaderTargetMs(2), 1875);
  assert.equal(loaderTargetMs(3), 1364);

  const diag = diagnoseWorkshopGrid(s.workshop);
  assert.equal(diag.ok, true);
  assert.deepEqual(diag.connectedLoaderIds, ['0,1']);
  assert.deepEqual(diag.connectedPressIds, ['2,1']);

  const snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.runningLoaderIds.length, 1);
  assert.equal(snap.runningPressIds.length, 1);
  assert.equal(snap.hiredUsedInWorkshop, 0);

  // 推进 6 秒：0 雇佣工完成首批手枪弹并触发启动任务金 +12 金
  const rep = advance(s, 6000);
  assert.equal(rep.batchesCompleted, 1);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.flags.firstAmmoTaskPaid, true);
  assert.equal(s.money, 40);
});

test('RC6 真实配比诊断：1:1 堵料 → 分流 1:2 平衡满载 → 1:3 缺半成品与装料台增员解堵', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.materials = 200;
  s.workers = 4; // 足够人力

  // 1) 初始 1 装料(20批/分) + 1 加工(10批/分) -> 堵料（jammed），实际吞吐 10 批/分（120 发/分）
  const bal1 = evaluateWorkshopBalance(s);
  assert.equal(bal1.overallStatus, 'jammed');
  assert.equal(Math.round(bal1.effectiveBatchesPerMin), 10);
  assert.equal(Math.round(evaluateWorkshopForecast(s).roundsPerMin.pistol1), 120);

  // 2) 在 (1,1) 改分流器并加第 2 台加工台 (2,0) -> 1 装料(20批/分) : 2 加工(20批/分) = 配比平衡（balanced）！
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'belt', 1).ok, true);

  const bal2 = evaluateWorkshopBalance(s);
  assert.equal(bal2.overallStatus, 'balanced');
  assert.equal(Math.round(bal2.effectiveBatchesPerMin), 20);
  assert.equal(Math.round(evaluateWorkshopForecast(s).roundsPerMin.pistol1), 240);

  // 3) 给 2 台加工台各加 1 人（共 32 批/分需求 > 1 装料 20 批/分）-> 缺半成品（starved），实际产量受装料台限制卡在 240 发/分
  assert.equal(setMachineStaff(s, '2,1', 2).ok, true);
  assert.equal(setMachineStaff(s, '2,0', 2).ok, true);
  const balStarved = evaluateWorkshopBalance(s);
  assert.equal(balStarved.overallStatus, 'starved');
  assert.equal(Math.round(evaluateWorkshopForecast(s).roundsPerMin.pistol1), 240);

  // 4) 再给装料台 (0,1) 增派至 2 人（装料升至 32 批/分）-> 重新达到 balanced，实际产量跃升至 384 发/分！
  s.workers = 6;
  assert.equal(setMachineStaff(s, '0,1', 2).ok, true);
  const balRecovered = evaluateWorkshopBalance(s);
  assert.equal(balRecovered.overallStatus, 'balanced');
  assert.equal(Math.round(evaluateWorkshopForecast(s).roundsPerMin.pistol1), 384);
});

test('RC6 装料台停机（0 人）导致下游加工台缺半成品且触发离线防亏保护', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.materials = 50;
  s.workers = 2;

  assert.equal(setMachineStaff(s, '0,1', 0).ok, true);
  const bal = evaluateWorkshopBalance(s);
  assert.equal(bal.overallStatus, 'starved');
  assert.equal(bal.effectiveBatchesPerMin, 0);

  // 推进 12 秒，因装料台停机，加工台 0 产出
  const rep = advance(s, 12_000);
  assert.equal(rep.batchesCompleted, 0);
  assert.equal(evaluateOfflineProfitability(s).isLoss, true);
});

test('RC6 兼容迁移 RC4/RC5 老存档（无 loader 时自动平滑补齐两工序连通布局且保留资产）', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.money = 88;
  s.materials = 15;
  s.workers = 3;
  // 模拟 RC4/RC5 老存档（仅有 source→belt→press→belt→bin，无 loader）
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 2 },
    '3,1': { type: 'belt', dir: 0 },
    '4,1': { type: 'bin', dir: 0 },
  };

  const raw = serialize(s);
  const migrated = deserialize(raw)!;
  assert.ok(migrated);
  assert.equal(migrated.money, 88);
  assert.equal(migrated.materials, 15);
  assert.equal(migrated.workers, 3);
  const diag = diagnoseWorkshopGrid(migrated.workshop);
  assert.equal(diag.ok, true);
  assert.ok(diag.connectedLoaderIds.length >= 1, '老存档迁移后应包含连通装料台');
  assert.ok(diag.connectedPressIds.length >= 1, '老存档迁移后应包含连通加工台');
});
