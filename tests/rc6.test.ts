import assert from 'node:assert/strict';
import test from 'node:test';
import * as act from '../src/core/actions.ts';
import { evaluateOfflineProfitability } from '../src/core/preview.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance } from '../src/core/sim.ts';
import { newGame } from '../src/core/state.ts';
import {
  LOADER_BASE_MS,
  PRESS_BUFFER_CAP,
  WORKSHOP_SCHEMA_VERSION,
  getTotalQueuedRawMaterials,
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

  // 再推进 3s（总 9s）：0 雇佣工完成第 1 批手枪弹（V0.1.9 需满 3 批才可领首批任务金）
  const rep = advance(s, 3000);
  assert.equal(rep.batchesCompleted, 1);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.flags.firstAmmoTaskCompleted, false);
  // 再推进 18s 完成第 2、3 批：解锁可领任务（手动领取 +40 金）
  advance(s, 18000);
  assert.equal(s.ammo.pistol1, 36);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(s.flags.firstAmmoTaskPaid, false);
  assert.equal(s.money, 0);
  assert.equal(act.claimFirstAmmoTask(s).ok, true);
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

  // t = 6000ms：加工台推进到一半（3000ms/6000ms），仍为 0 发；第 2 批半成品已入 (2,1) 独立缓冲
  advance(s, 3000);
  assert.equal(s.workshop.layout['2,1']?.inProgress, true);
  assert.equal(s.workshop.layout['2,1']?.progressMs, 3000);
  assert.equal(s.workshop.layout['2,1']?.inputBuffer, 1);
  assert.equal(s.ammo.pistol1, 0);

  // t = 9000ms：第 1 批 12 发成品完工，加工台立即从自身缓冲领第 2 批开工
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
  s.workers = 4;

  const bal1 = evaluateWorkshopBalance(s);
  assert.equal(bal1.overallStatus, 'jammed');
  assert.equal(Math.round(bal1.effectiveBatchesPerMin), 10);
  assert.equal(Math.round(evaluateWorkshopForecast(s).roundsPerMin.pistol1), 120);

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

  assert.equal(setMachineStaff(s, '2,1', 2).ok, true);
  assert.equal(setMachineStaff(s, '2,0', 2).ok, true);
  const balStarved = evaluateWorkshopBalance(s);
  assert.equal(balStarved.overallStatus, 'starved');
  assert.equal(Math.round(evaluateWorkshopForecast(s).roundsPerMin.pistol1), 240);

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

  const rep = advance(s, 12_000);
  assert.equal(rep.batchesCompleted, 0);
  assert.equal(evaluateOfflineProfitability(s).isLoss, true);
});

test('RC6 Issue#16-1 独立双线严禁跨线串料：A 线装料停机后仅 B 线运转，9s/12s/15s 产量精确为 12/12/24', () => {
  let s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.workers = 3;
  s.materials = 50;

  // 独立 B 线：(5,0) 原料架↓ → (5,1) 输送带↓ → (5,2) 装料台← → (4,2) 输送带← → (3,2) 加工台← → (2,2) 输送带← → (1,2) 收货箱
  assert.equal(placeWorkshopCell(s, '5,0', 'source', 1).ok, true);
  assert.equal(placeWorkshopCell(s, '5,1', 'belt', 1).ok, true);
  assert.equal(placeWorkshopCell(s, '5,2', 'loader', 2).ok, true);
  assert.equal(placeWorkshopCell(s, '4,2', 'belt', 2).ok, true);
  assert.equal(placeWorkshopCell(s, '3,2', 'press', 2).ok, true);
  assert.equal(placeWorkshopCell(s, '2,2', 'belt', 2).ok, true);
  assert.equal(placeWorkshopCell(s, '1,2', 'bin', 0).ok, true);

  // 停掉 A 线装料台 (0,1)
  assert.equal(setMachineStaff(s, '0,1', 0).ok, true);

  // t = 3s：仅 B 线加工台 (3,2) 开工，A 线加工台 (2,1) 全程缺料空闲
  advance(s, 3000);
  assert.equal(s.workshop.layout['2,1']?.inProgress, false, 'A 线加工台不可跨线拿到 B 线半成品');
  assert.equal(s.workshop.layout['2,1']?.inputBuffer ?? 0, 0);
  assert.equal(s.workshop.layout['3,2']?.inProgress, true, 'B 线加工台应在 3s 开工');
  assert.equal(s.ammo.pistol1, 0);

  // t = 6s：仍 0 发，A 线仍空闲
  advance(s, 3000);
  assert.equal(s.workshop.layout['2,1']?.inProgress, false);
  assert.equal(s.ammo.pistol1, 0);

  // t = 9s：累计 12 发，保存重载后继续分段推进
  advance(s, 3000);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.workshop.layout['2,1']?.inProgress, false);
  s = deserialize(serialize(s));

  // t = 12s：累计仍 12 发
  advance(s, 3000);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.workshop.layout['2,1']?.inProgress, false);

  // t = 15s：累计精确 24 发
  advance(s, 3000);
  assert.equal(s.ammo.pistol1, 24);
  assert.equal(s.workshop.layout['2,1']?.inProgress, false);

  // 切换停线：恢复 A 线装料台 (0,1)=1 人，停掉 B 线装料台 (5,2)=0 人
  assert.equal(setMachineStaff(s, '5,2', 0).ok, true);
  assert.equal(setMachineStaff(s, '0,1', 1).ok, true);
  advance(s, 3000);
  assert.equal(s.workshop.layout['2,1']?.inProgress, true, '恢复 A 线装料台 3s 后 A 线加工台应正常开工');
});

test('RC6 Issue#16-2 多装料台并发供同一加工台：严格在途预留、缓冲始终 ≤ 2 且原料守恒', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.workers = 2;
  const startMaterials = 50;
  s.materials = startMaterials;

  // 第二路装料台并入 (1,1) 给同一台加工台 (2,1) 供料：
  // (3,3) 原料架← → (2,3) 输送带← → (1,3) 装料台↑ → (1,2) 输送带↑ → (1,1) 输送带→ → (2,1) 加工台
  assert.equal(placeWorkshopCell(s, '3,3', 'source', 2).ok, true);
  assert.equal(placeWorkshopCell(s, '2,3', 'belt', 2).ok, true);
  assert.equal(placeWorkshopCell(s, '1,3', 'loader', 3).ok, true);
  assert.equal(placeWorkshopCell(s, '1,2', 'belt', 3).ok, true);

  const assertInvariants = (label: string) => {
    const press = s.workshop.layout['2,1']!;
    const l1 = s.workshop.layout['0,1']!;
    const l2 = s.workshop.layout['1,3']!;
    const buf = press.inputBuffer ?? 0;
    assert.ok(buf <= PRESS_BUFFER_CAP, `${label}: 加工台缓冲 ${buf} 不可超过上限 ${PRESS_BUFFER_CAP}`);
    const inFlight = (l1.inProgress ? 1 : 0) + (l2.inProgress ? 1 : 0);
    const pending = (l1.pendingDeliveryRecipe ? 1 : 0) + (l2.pendingDeliveryRecipe ? 1 : 0);
    const inPress = press.inProgress ? 1 : 0;
    const completed = s.ammo.pistol1 / 12;
    assert.ok(buf + inFlight + pending <= PRESS_BUFFER_CAP, `${label}: 缓冲(${buf})+在途(${inFlight})+待交(${pending}) 不可超上限`);
    // 严格原料守恒：已耗原料 == 2 × (已完工 + 加工中 + 缓冲 + 在途装料 + 待交货)
    assert.equal(
      startMaterials - (s.materials + getTotalQueuedRawMaterials(s.workshop)),
      2 * (completed + inPress + buf + inFlight + pending),
      `${label}: 原料消耗必须严格守恒`,
    );
  };

  for (const sec of [1, 3, 6, 9, 12, 15]) {
    const delta = sec === 1 ? 1000 : sec === 3 ? 2000 : 3000;
    advance(s, delta);
    assertInvariants(`t=${sec}s`);
    if (sec === 6 || sec === 12) {
      assert.equal(s.workshop.layout['2,1']?.inputBuffer, PRESS_BUFFER_CAP, `t=${sec}s 缓冲恰好满载为 2（绝不超限到 3）`);
    }
  }
  // t=15s 加工台刚领走 1 批开第 3 批，当前缓冲 1 + 在途 1 = 2
  assert.equal(s.workshop.layout['2,1']?.inputBuffer, 1);
});

test('RC6 Issue#16-3 搬移正在工作的步枪弹装料台与保存重载均完整保留当前批次配方与进度', () => {
  let s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.learned.rifle1 = true;
  s.materials = 30;
  assert.equal(act.setPressRecipe(s, '2,1', 'rifle1').ok, true);

  // 推进 1500ms：装料台 (0,1) 消耗 3 份原料正在制作 rifle1 半成品
  advance(s, 1500);
  assert.equal(s.materials + getTotalQueuedRawMaterials(s.workshop), 27);
  assert.equal(s.workshop.layout['0,1']?.inProgress, true);
  assert.equal(s.workshop.layout['0,1']?.inProgressRecipe, 'rifle1');
  assert.equal(s.workshop.layout['0,1']?.progressMs, 1500);

  // 中途搬移 (0,1) → (1,0)，保存重载，再移回 (0,1)
  assert.equal(placeWorkshopCell(s, '1,0', 'loader', 0, '0,1').ok, true);
  assert.equal(s.workshop.layout['1,0']?.inProgressRecipe, 'rifle1');
  assert.equal(s.workshop.layout['1,0']?.progressMs, 1500);

  s = deserialize(serialize(s));
  assert.equal(s.workshop.layout['1,0']?.inProgressRecipe, 'rifle1');
  assert.equal(s.workshop.layout['1,0']?.progressMs, 1500);

  assert.equal(placeWorkshopCell(s, '0,1', 'loader', 0, '1,0').ok, true);
  assert.equal(s.workshop.layout['0,1']?.inProgressRecipe, 'rifle1');
  assert.equal(s.workshop.layout['0,1']?.progressMs, 1500);

  // 再推进 1500ms（累计 3000ms）：装料台按 rifle1 交货，步枪弹加工台 (2,1) 立即开工
  advance(s, 1500);
  assert.equal(s.workshop.layout['2,1']?.inProgress, true, '步枪弹加工台应在 3s 收到 rifle1 半成品开工');
  assert.equal(s.workshop.layout['2,1']?.inProgressRecipe, 'rifle1');

  // 再推进 9000ms（累计 12000ms）：产出首批 12 发步枪弹，绝不退化为手枪弹
  advance(s, 9000);
  assert.equal(s.ammo.rifle1, 12);
  assert.equal(s.ammo.pistol1, 0);
});

test('RC6 存档架构版本迁移与手铺布局严格保留（RC4/RC5 老档 / #14 预览档 / 清空装料台+手铺(5,2) / 多次重载幂等）', () => {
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

  const migrated = deserialize(JSON.stringify(legacyObj));
  assert.equal(migrated.workshop.schemaVersion, WORKSHOP_SCHEMA_VERSION);
  assert.equal(migrated.money, 88);
  assert.equal(migrated.materials, 15);
  assert.equal(migrated.workers, 3);
  const diag = diagnoseWorkshopGrid(migrated.workshop);
  assert.equal(diag.ok, true);
  assert.ok(diag.connectedLoaderIds.length >= 1, '老存档首次迁移后应包含连通装料台');

  // 场景 2：PR #14 预览版存档（缺少 schemaVersion 但布局中已有 loader + 手铺 (5,2) 输送带）升级时直接保留原布局
  const pr14 = newGame(1_700_000_000_000);
  pr14.workshop.active = true;
  assert.equal(placeWorkshopCell(pr14, '5,2', 'belt', 1).ok, true);
  const pr14Expected = structuredClone(pr14.workshop.layout);
  const pr14Obj = JSON.parse(serialize(pr14));
  delete pr14Obj.workshop.schemaVersion;

  const pr14Loaded = deserialize(JSON.stringify(pr14Obj));
  assert.equal(pr14Loaded.workshop.schemaVersion, WORKSHOP_SCHEMA_VERSION);
  assert.deepEqual(pr14Loaded.workshop.layout, pr14Expected, 'PR #14 已有 loader 的预览档升级时不可覆盖玩家手铺布局');

  // 场景 3：RC6 存档（schemaVersion === 2）收回全部 loader 并在 (5,2) 手铺输送带，保存重载后逐格完整保留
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

  // 场景 4：连续多次保存重载 100% 幂等
  const reloaded2 = deserialize(serialize(reloaded1));
  const reloaded3 = deserialize(serialize(reloaded2));
  assert.deepEqual(reloaded2.workshop.layout, expectedLayout);
  assert.deepEqual(reloaded3.workshop.layout, expectedLayout);
  assert.equal(serialize(reloaded1), serialize(reloaded3));
});

test('RC6 Issue#18-1 运行中切配方（1500ms / 3001ms / 6001ms）绝不死锁，连续产出步枪弹且原料严格守恒', () => {
  for (const switchAtMs of [1500, 3001, 6001]) {
    let s = newGame(1_700_000_000_000);
    s.workshop.active = true;
    s.workers = 0;
    const startMaterials = 100;
    s.materials = startMaterials;
    s.learned.rifle1 = true;

    const assertConservation = (tag: string) => {
      const p = s.workshop.layout['2,1']!;
      const l = s.workshop.layout['0,1']!;
      const pistolBatches = s.ammo.pistol1 / 12;
      const rifleBatches = s.ammo.rifle1 / 12;
      const inPressMats = p.inProgress ? ((p.inProgressRecipe ?? p.recipe ?? 'pistol1') === 'rifle1' ? 3 : 2) : 0;
      const bufMats = (p.inputBuffer ?? 0) * ((p.recipe ?? 'pistol1') === 'rifle1' ? 3 : 2);
      const inLoaderMats = l.inProgress ? ((l.inProgressRecipe ?? 'pistol1') === 'rifle1' ? 3 : 2) : 0;
      const pendMats = l.pendingDeliveryRecipe ? (l.pendingDeliveryRecipe === 'rifle1' ? 3 : 2) : 0;
      assert.equal(
        s.materials + getTotalQueuedRawMaterials(s.workshop) + pistolBatches * 2 + rifleBatches * 3 + inPressMats + bufMats + inLoaderMats + pendMats,
        startMaterials,
        `switch@${switchAtMs}ms ${tag}: 原料+产出+在制品必须严格守恒`,
      );
    };

    advance(s, switchAtMs);
    assertConservation('before-switch');
    assert.equal(act.setPressRecipe(s, '2,1', 'rifle1').ok, true);
    assertConservation('right-after-switch');

    // 切配方后推进 30s：3s 装料 + 3×9s 加工 = 30s，精确产出 3 批（36 发）步枪弹，绝不死锁
    advance(s, 30_000);
    assert.equal(s.ammo.rifle1, 36, `switch@${switchAtMs}ms 切配方后 30s 应连续产出 36 发步枪弹`);
    assertConservation('after-30s');

    // 保存重载后再推进 60s：继续稳定产出步枪弹
    s = deserialize(serialize(s));
    advance(s, 60_000);
    assert.ok(s.ammo.rifle1 >= 108, `switch@${switchAtMs}ms 重载续跑 60s 应累计 ≥108 发步枪弹，实际 ${s.ammo.rifle1}`);
    assertConservation('after-reload-60s');
  }
});

test('RC6 Issue#18-2 兼容迁移 #15 预览档（存档 A 续跑 60s 精确 72 发；存档 B 续跑 60s 精确 48 发，重载幂等）', () => {
  // 存档 A：#15 格式，默认手枪弹运行 12000ms（初始 12 料：已出 12 发、加工中 1 批、旧 semiFinished.pistol1 = 2、余料 4）
  const baseA = newGame(1_700_000_000_000);
  baseA.workshop.active = true;
  baseA.workers = 0;
  baseA.learned.rifle1 = true;
  baseA.materials = 4;
  baseA.ammo.pistol1 = 12;
  baseA.flags.firstAmmoTaskPaid = true;
  baseA.money = 40;
  baseA.workshop.layout['2,1'] = { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inProgress: true, progressMs: 3000 };
  baseA.workshop.layout['0,1'] = { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 };
  const rawAObj = JSON.parse(serialize(baseA));
  rawAObj.workshop.semiFinished = { pistol1: 2, rifle1: 0 };
  delete rawAObj.workshop.layout['2,1'].inputBuffer;

  const loadedA1 = deserialize(JSON.stringify(rawAObj));
  assert.equal((loadedA1.workshop as { semiFinished?: unknown }).semiFinished, undefined, '旧 semiFinished 迁完后应清除');
  assert.equal(loadedA1.workshop.layout['2,1']?.inputBuffer, 2, '旧 semiFinished=2 应无损迁入加工台 inputBuffer');
  // 重复保存重载幂等（不会重复迁入或退料）
  const loadedA2 = deserialize(serialize(loadedA1));
  assert.equal(serialize(loadedA1), serialize(loadedA2));

  advance(loadedA2, 60_000);
  assert.equal(loadedA2.ammo.pistol1, 72, '存档 A 续跑 60s 应精确累计 72 发手枪弹');

  // 存档 B：#15 格式，开工前选 rifle1 运行 1500ms（初始 12 料已扣 3 料余 9 料，loader.inProgress=true 但缺 inProgressRecipe）
  const baseB = newGame(1_700_000_000_000);
  baseB.workshop.active = true;
  baseB.workers = 0;
  baseB.learned.rifle1 = true;
  baseB.materials = 9;
  baseB.workshop.layout['2,1'] = { type: 'press', dir: 0, recipe: 'rifle1', staff: 1, inProgress: false, progressMs: 0 };
  baseB.workshop.layout['0,1'] = { type: 'loader', dir: 0, staff: 1, inProgress: true, progressMs: 1500 };
  const rawBObj = JSON.parse(serialize(baseB));
  rawBObj.workshop.semiFinished = { pistol1: 0, rifle1: 0 };
  delete rawBObj.workshop.layout['0,1'].inProgressRecipe;
  delete rawBObj.workshop.layout['0,1'].recipe;
  delete rawBObj.workshop.layout['2,1'].inputBuffer;

  const loadedB1 = deserialize(JSON.stringify(rawBObj));
  assert.equal(loadedB1.workshop.layout['0,1']?.inProgressRecipe, 'rifle1', '缺 inProgressRecipe 时应由下游加工台推导为 rifle1');
  const loadedB2 = deserialize(serialize(loadedB1));
  assert.equal(serialize(loadedB1), serialize(loadedB2));

  advance(loadedB2, 60_000);
  assert.equal(loadedB2.ammo.rifle1, 48, '存档 B 续跑 60s 应精确产出 48 发步枪弹');
  assert.equal(loadedB2.ammo.pistol1, 0);
});

function totalWorkshopMaterialsEquivalent(s: ReturnType<typeof newGame>): number {
  let wip = 0;
  for (const c of Object.values(s.workshop.layout)) {
    if (c.type === 'press') {
      const rec = c.recipe ?? 'pistol1';
      const cost = rec === 'rifle1' ? 3 : 2;
      wip += Math.max(0, Math.floor(c.inputBuffer ?? 0)) * cost;
      if (c.inProgress) {
        const r = c.inProgressRecipe ?? rec;
        wip += r === 'rifle1' ? 3 : 2;
      }
    } else if (c.type === 'loader') {
      if (c.pendingDeliveryRecipe) {
        wip += c.pendingDeliveryRecipe === 'rifle1' ? 3 : 2;
      }
      if (c.inProgress) {
        const r = c.inProgressRecipe ?? 'pistol1';
        wip += r === 'rifle1' ? 3 : 2;
      }
    }
  }
  const ammoMat = (s.ammo.pistol1 / 12) * 2 + (s.ammo.rifle1 / 12) * 3;
  return s.materials + getTotalQueuedRawMaterials(s.workshop) + wip + ammoMat;
}

test('RC6 Issue#18-3 切配方后撤销（4 轮/立即/延时/读档后撤销/连续切换/拆除）全程物料守恒 100', () => {
  // 场景 A：Issue #18 评论原样复现（连续 4 轮 切配方→500ms→撤销→500ms，及每轮撤销前保存重载）
  for (const reloadBeforeUndo of [false, true]) {
    let s = newGame(1_700_000_000_000);
    s.workshop.active = true;
    s.workers = 0;
    s.materials = 100;
    s.learned.rifle1 = true;

    advance(s, 6001);
    assert.equal(totalWorkshopMaterialsEquivalent(s), 100, '初始 6001ms 守恒');

    for (let round = 1; round <= 4; round++) {
      assert.equal(act.setPressRecipe(s, '2,1', 'rifle1').ok, true);
      assert.equal(totalWorkshopMaterialsEquivalent(s), 100, `round ${round} 切配方后守恒`);
      advance(s, 500);
      assert.equal(totalWorkshopMaterialsEquivalent(s), 100, `round ${round} 切后 500ms 守恒`);
      if (reloadBeforeUndo) {
        s = deserialize(serialize(s));
        assert.equal(totalWorkshopMaterialsEquivalent(s), 100, `round ${round} 撤销前重载守恒`);
      }
      assert.equal(act.undoWorkshopLayout(s).ok, true);
      assert.equal(totalWorkshopMaterialsEquivalent(s), 100, `round ${round} 撤销后守恒（严禁重复退料）`);
      advance(s, 500);
      assert.equal(totalWorkshopMaterialsEquivalent(s), 100, `round ${round} 撤销后 500ms 守恒`);
    }
    assert.ok(s.materials <= 100, `4 轮后库存绝不可超 100，实际 ${s.materials}`);
  }

  // 场景 B：立即撤销、延时撤销（已有成品产出后撤销不重复结算）、连续来回切配方
  const s2 = newGame(1_700_000_000_000);
  s2.workshop.active = true;
  s2.materials = 100;
  s2.learned.rifle1 = true;

  advance(s2, 15_000); // 已产出 24 发手枪弹
  const pistolBefore = s2.ammo.pistol1;
  assert.equal(pistolBefore, 24);
  assert.equal(totalWorkshopMaterialsEquivalent(s2), 100);

  // 立即切配方 + 立即撤销
  assert.equal(act.setPressRecipe(s2, '2,1', 'rifle1').ok, true);
  assert.equal(act.undoWorkshopLayout(s2).ok, true);
  assert.equal(s2.ammo.pistol1, pistolBefore, '立即撤销不可重复结算或回滚已产成品');
  assert.equal(totalWorkshopMaterialsEquivalent(s2), 100);

  // 连续切换 + 延时推进产步枪弹 + 撤销
  assert.equal(act.setPressRecipe(s2, '2,1', 'rifle1').ok, true);
  advance(s2, 12_000); // 产出 12 发步枪弹
  assert.equal(s2.ammo.rifle1, 12);
  assert.equal(totalWorkshopMaterialsEquivalent(s2), 100);
  assert.equal(act.undoWorkshopLayout(s2).ok, true);
  assert.equal(s2.ammo.rifle1, 12, '延时撤销后已产出步枪弹必须保留且不重复计入');
  assert.equal(s2.ammo.pistol1, 24);
  assert.equal(totalWorkshopMaterialsEquivalent(s2), 100);

  // 拆除运转中的加工台与装料台 + 撤销，全程守恒
  advance(s2, 4500);
  assert.equal(removeWorkshopCell(s2, '2,1').ok, true);
  assert.equal(totalWorkshopMaterialsEquivalent(s2), 100, '拆除加工台应退还在制品料');
  assert.equal(removeWorkshopCell(s2, '0,1').ok, true);
  assert.equal(totalWorkshopMaterialsEquivalent(s2), 100, '拆除装料台应退还在制品料');
  assert.equal(act.undoWorkshopLayout(s2).ok, true);
  assert.equal(act.undoWorkshopLayout(s2).ok, true);
  assert.equal(totalWorkshopMaterialsEquivalent(s2), 100, '撤销拆除后全程严格守恒');
});

test('RC6 独立对抗性压测：300 步随机混合切配方/撤销/拆除/转向/调人/重载/推进全程物料严格守恒', () => {
  let s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.workers = 3;
  s.money = 500;
  s.materials = 200;
  s.learned.rifle1 = true;

  // 确定性伪随机生成器
  let seed = 20261216;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  for (let step = 0; step < 300; step++) {
    const r = rand();
    if (r < 0.30) {
      advance(s, 300 + Math.floor(rand() * 3200));
    } else if (r < 0.48) {
      const targetRec = rand() < 0.5 ? 'pistol1' : 'rifle1';
      act.setPressRecipe(s, '2,1', targetRec);
    } else if (r < 0.64) {
      act.undoWorkshopLayout(s);
    } else if (r < 0.74) {
      s = deserialize(serialize(s));
    } else if (r < 0.82) {
      const cellId = rand() < 0.5 ? '0,1' : '2,1';
      setMachineStaff(s, cellId, Math.floor(rand() * 4));
    } else if (r < 0.90) {
      act.rotateWorkshopCell(s, '1,1');
    } else if (r < 0.95) {
      if (s.workshop.layout['5,2']) {
        removeWorkshopCell(s, '5,2');
      } else {
        placeWorkshopCell(s, '5,2', 'belt', 2);
      }
    } else {
      if (s.workshop.layout['2,1']) {
        removeWorkshopCell(s, '2,1');
      } else {
        placeWorkshopCell(s, '2,1', 'press', 0);
      }
    }

    assert.equal(
      totalWorkshopMaterialsEquivalent(s),
      200,
      `第 ${step} 步后物料不守恒：实际 ${totalWorkshopMaterialsEquivalent(s)}`,
    );
    assert.ok(s.materials >= 0, `第 ${step} 步后原料为负：${s.materials}`);
    for (const c of Object.values(s.workshop.layout)) {
      if (c.type === 'press') {
        assert.ok((c.inputBuffer ?? 0) <= PRESS_BUFFER_CAP, `第 ${step} 步加工台缓冲超上限`);
      }
    }
  }
});
