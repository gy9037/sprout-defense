import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateOfflineProfitability } from '../src/core/preview.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance } from '../src/core/sim.ts';
import { newGame } from '../src/core/state.ts';
import {
  LOADER_BASE_MS,
  WORKSHOP_SCHEMA_VERSION,
  diagnoseWorkshopGrid,
  evaluateWorkshopBalance,
  evaluateWorkshopForecast,
  getWorkshopStaffSnapshot,
  loaderTargetMs,
  placeWorkshopCell,
  removeWorkshopCell,
  setMachineStaff,
} from '../src/core/workshopGrid.ts';

test('RC6 A01 新档 0 雇佣工可通过默认两工序（装料台 3s + 加工台 6s）在 9s 产出首批并领任务金', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  assert.equal(s.workers, 0);
  assert.equal(s.workshop.schemaVersion, WORKSHOP_SCHEMA_VERSION);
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

  // 第 6s 仍在加工台压制中（0~3s 装料，3~9s 加工），不可提前出货
  advance(s, 6000);
  assert.equal(s.ammo.pistol1, 0);
  assert.equal(s.flags.firstAmmoTaskPaid, false);

  // 再推进 3s（总 9s）：0 雇佣工完成首批手枪弹并触发启动任务金 +40 金
  const rep = advance(s, 3000);
  assert.equal(rep.batchesCompleted, 1);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.flags.firstAmmoTaskPaid, true);
  assert.equal(s.money, 40);
});

test('RC6 两工序精确时序（1ms/2999ms/3000ms/6000ms/9000ms/15000ms）与切片推进一致性', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.materials = 50;

  // t = 1ms：装料台开工推进 1ms，加工台等待半成品未开工
  advance(s, 1);
  assert.equal(s.workshop.layout['0,1']?.inProgress, true);
  assert.equal(s.workshop.layout['0,1']?.progressMs, 1);
  assert.equal(s.workshop.layout['2,1']?.inProgress, false);
  assert.equal(s.ammo.pistol1, 0);

  // t = 2999ms：装料台差 1ms 完工，加工台仍未开工
  advance(s, 2998);
  assert.equal(s.workshop.layout['0,1']?.inProgress, true);
  assert.equal(s.workshop.layout['0,1']?.progressMs, 2999);
  assert.equal(s.workshop.layout['2,1']?.inProgress, false);
  assert.equal(s.ammo.pistol1, 0);

  // t = 3000ms：装料台产出第 1 批半成品，加工台立即领料开工，装料台并行开始第 2 批
  advance(s, 1);
  assert.equal(s.workshop.layout['2,1']?.inProgress, true);
  assert.equal(s.workshop.layout['2,1']?.progressMs, 0);
  assert.equal(s.workshop.layout['0,1']?.inProgress, true);
  assert.equal(s.workshop.layout['0,1']?.progressMs, 0);
  assert.equal(s.ammo.pistol1, 0);

  // t = 6000ms：加工台推进到一半（3000ms/6000ms），仍为 0 发；装料台已备好第 2 批半成品入缓冲
  advance(s, 3000);
  assert.equal(s.workshop.layout['2,1']?.inProgress, true);
  assert.equal(s.workshop.layout['2,1']?.progressMs, 3000);
  assert.equal(s.workshop.semiFinished.pistol1, 1);
  assert.equal(s.ammo.pistol1, 0);

  // t = 9000ms：第 1 批 12 发成品完工，加工台立即从缓冲领第 2 批开工
  advance(s, 3000);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.workshop.layout['2,1']?.inProgress, true);
  assert.equal(s.workshop.layout['2,1']?.progressMs, 0);

  // t = 15000ms：第 2 批 12 发成品完工（间隔 6000ms 稳态并行），累计 24 发
  advance(s, 6000);
  assert.equal(s.ammo.pistol1, 24);

  // 切片一致性验证：整段 advance(15000) 与 7ms 逐段切片结果完全一致
  const sWhole = newGame(1_700_000_000_000);
  sWhole.workshop.active = true;
  sWhole.materials = 50;
  advance(sWhole, 15_000);

  const sSliced = newGame(1_700_000_000_000);
  sSliced.workshop.active = true;
  sSliced.materials = 50;
  let rem = 15_000;
  while (rem > 0) {
    const step = Math.min(7, rem);
    advance(sSliced, step);
    rem -= step;
  }
  assert.equal(serialize(sWhole), serialize(sSliced));
  assert.equal(serialize(s), serialize(sWhole));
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

test('RC6 存档架构版本迁移与手铺布局严格保留（老档升级 / 清空装料台+手铺(5,2) / 多次重载幂等）', () => {
  // 场景 1：RC4/RC5 老存档（无 schemaVersion 且无 loader）首次升级迁移并保留资产
  const legacy = newGame(1_700_000_000_000);
  legacy.workshop.active = true;
  legacy.money = 88;
  legacy.materials = 15;
  legacy.workers = 3;
  legacy.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 2 },
    '3,1': { type: 'belt', dir: 0 },
    '4,1': { type: 'bin', dir: 0 },
  };
  const legacyObj = JSON.parse(serialize(legacy));
  delete legacyObj.workshop.schemaVersion;
  delete legacyObj.workshop.semiFinished;

  const migrated = deserialize(JSON.stringify(legacyObj));
  assert.equal(migrated.workshop.schemaVersion, WORKSHOP_SCHEMA_VERSION);
  assert.equal(migrated.money, 88);
  assert.equal(migrated.materials, 15);
  assert.equal(migrated.workers, 3);
  const diag = diagnoseWorkshopGrid(migrated.workshop);
  assert.equal(diag.ok, true);
  assert.ok(diag.connectedLoaderIds.length >= 1, '老存档首次迁移后应包含连通装料台');
  assert.ok(diag.connectedPressIds.length >= 1, '老存档首次迁移后应包含连通加工台');

  // 场景 2：RC6 存档（schemaVersion === 2）收回全部 loader 并在 (5,2) 手铺输送带，保存重载后逐格完整保留
  const custom = newGame(1_700_000_000_000);
  custom.workshop.active = true;
  assert.equal(removeWorkshopCell(custom, '0,1').ok, true);
  assert.equal(placeWorkshopCell(custom, '5,2', 'belt', 2).ok, true);
  const expectedLayout = structuredClone(custom.workshop.layout);
  assert.equal(
    Object.values(expectedLayout).some((c) => c.type === 'loader'),
    false,
    '前置确认：当前布局确实已清空全部装料台',
  );
  assert.deepEqual(expectedLayout['5,2'], { type: 'belt', dir: 2 });

  const reloaded1 = deserialize(serialize(custom));
  assert.equal(reloaded1.workshop.schemaVersion, WORKSHOP_SCHEMA_VERSION);
  assert.deepEqual(reloaded1.workshop.layout, expectedLayout, 'RC6 存档清空装料台并手铺 (5,2) 后重载不可重置布局');

  // 场景 3：连续多次保存重载 100% 幂等
  const reloaded2 = deserialize(serialize(reloaded1));
  const reloaded3 = deserialize(serialize(reloaded2));
  assert.deepEqual(reloaded2.workshop.layout, expectedLayout);
  assert.deepEqual(reloaded3.workshop.layout, expectedLayout);
  assert.equal(serialize(reloaded1), serialize(reloaded3));
});
