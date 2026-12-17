import * as act from '../src/core/actions.ts';
import { dispatchExpedition } from '../src/core/expedition.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BATTLE, MAP_TILE_IDS, MINUTE_MS } from '../src/core/config.ts';
import { idleWorkers, newGame } from '../src/core/state.ts';
import { createSalvageYardBattle, stepBattle } from '../src/core/battle.ts';
import { evaluateDispatchAddShortage, evaluatePresetStock, updateLoadoutPreset } from '../src/core/loadout.ts';
import { recruit } from '../src/core/actions.ts';
import { evaluateOfflineProfitability } from '../src/core/preview.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance, evaluateOfflineLampHint, summarizeRecentCashflow, syncToReal } from '../src/core/sim.ts';
import {
  adjustMachineStaff,
  diagnoseSplitterCell,
  getWorkshopStaffSnapshot,
  removeWorkshopCell,
  placeWorkshopCell,
  setPressAutomation,
  setPressRecipe,
  setPressStaff,
  setWorkshopAutomation,
  undoWorkshopLayout,
} from '../src/core/workshopGrid.ts';

test('RC7 #21：离线账单总收入-总支出严格等于 endMoney-startMoney，且 1h/3h/8h 在线=离线', () => {
  for (const hours of [1, 3, 8]) {
    const ms = hours * 3600_000;
    const on = newGame(1700000000000);
    on.workshop.active = true;
    on.money = 200;
    on.materials = 100;
    on.captain = { kind: 'idle' };
    setPressAutomation(on, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 24 });

    const off = deserialize(serialize(on));
    const chunk = 5 * 60_000;
    for (let t = 0; t < ms; t += chunk) advance(on, chunk);
    const rep = syncToReal(off, off.lastRealMs + ms);

    assert.equal(rep.cappedByOfflineLimit, false);
    assert.equal(rep.offlineFrozenForLoss, false);
    assert.equal(rep.endMoney - rep.startMoney, off.money - 200);
    const totalIncome = rep.autoSoldIncome + rep.contractIncome + rep.resourceMoneyGained + rep.taskRewardIncome;
    const totalExpense = rep.autoSpentMoney + rep.wagesPaid;
    assert.equal(totalIncome - totalExpense, rep.endMoney - rep.startMoney);
    assert.equal(off.money, on.money);
    assert.equal(off.ammo.pistol1, on.ammo.pistol1);
    assert.equal(off.materials, on.materials);
    assert.equal(rep.endAmmo.pistol1 - rep.startAmmo.pistol1, off.ammo.pistol1 - rep.startAmmo.pistol1);
  }
});

test('RC7 #21：超过 8 小时上限标记 cappedByOfflineLimit，亏损态离线冻结并记录账单字段', () => {
  const s = newGame(1700000000000);
  s.workshop.active = true;
  s.money = 10;
  s.materials = 0;
  s.workers = 3;
  s.captain = { kind: 'idle' };
  setPressStaff(s, '0,1', 0);
  setPressStaff(s, '2,1', 0);
  assert.equal(evaluateOfflineProfitability(s).isLoss, true);
  const rep = syncToReal(s, s.lastRealMs + 9 * 3600_000);
  assert.equal(rep.cappedByOfflineLimit, true);
  assert.equal(rep.offlineFrozenForLoss, true);
  assert.equal(rep.elapsedMs, 0);
  assert.equal(rep.endMoney, rep.startMoney);
});

test('RC7 #22：双加工台独立自动买料（仅开步枪台只供步枪台；互换后严格反转）', () => {
  const s = newGame(1700000000000);
  s.workshop.active = true;
  s.learned.rifle1 = true;
  s.money = 500;
  s.materials = 0;
  s.workers = 4;
  s.deviceParts += 20;
  // Dir: 0=右, 1=下, 2=左, 3=上
  // 独立第二条产线（每台设备间由输送带连通）：(1,3)source→(2,3)belt→(2,2)loader→(3,2)belt→(4,2)press→(5,2)belt→(5,3)bin
  assert.equal(placeWorkshopCell(s, '1,3', 'source', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,3', 'belt', 3).ok, true);
  assert.equal(placeWorkshopCell(s, '2,2', 'loader', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,2', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,2', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '5,2', 'belt', 1).ok, true);
  assert.equal(placeWorkshopCell(s, '5,3', 'bin', 0).ok, true);
  setPressRecipe(s, '4,2', 'rifle1');
  setPressStaff(s, '0,1', 1);
  setPressStaff(s, '2,1', 1);
  setPressStaff(s, '2,2', 1);
  setPressStaff(s, '4,2', 1);

  setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: false });
  setPressAutomation(s, '4,2', { autoBuyMaterials: true, autoSellAmmo: false });

  advance(s, 20_000);
  assert.ok(s.ammo.rifle1 > 0);
  assert.equal(s.ammo.pistol1, 0);

  setPressAutomation(s, '4,2', { autoBuyMaterials: false });
  setPressAutomation(s, '2,1', { autoBuyMaterials: true });
  // 先排空步枪线已购入的在制半成品
  advance(s, 45_000);
  const rifleAfterDrain = s.ammo.rifle1;
  const pistolBefore = s.ammo.pistol1;
  assert.ok(pistolBefore > 0);
  // 排空后再推进 30s：步枪线必须严格 0 产出，手枪线持续买料产出
  advance(s, 30_000);
  assert.equal(s.ammo.rifle1, rifleAfterDrain);
  assert.ok(s.ammo.pistol1 > pistolBefore);
});

test('RC7 #22：同弹种多台加工台自动卖弹按最高保留阈值保护库存', () => {
  const s = newGame(1700000000000);
  s.workshop.active = true;
  s.money = 100;
  s.materials = 200;
  s.workers = 4;
  s.deviceParts += 20;
  placeWorkshopCell(s, '0,3', 'source', 0);
  placeWorkshopCell(s, '1,3', 'loader', 0);
  placeWorkshopCell(s, '2,3', 'press', 0);
  placeWorkshopCell(s, '3,3', 'bin', 0);
  setPressRecipe(s, '2,1', 'pistol1');
  setPressRecipe(s, '2,3', 'pistol1');
  setPressAutomation(s, '2,1', { autoSellAmmo: true, autoSellKeepRounds: 24 });
  setPressAutomation(s, '2,3', { autoSellAmmo: true, autoSellKeepRounds: 72 });
  s.ammo.pistol1 = 60;
  advance(s, 30_000);
  assert.ok(s.ammo.pistol1 >= 72);
});

test('RC7 #22：旧版 07733ad 全局自动化存档一次性迁移到各台 press 且重载幂等', () => {
  const s = newGame(1700000000000);
  s.workshop.active = true;
  const raw = JSON.parse(serialize(s));
  raw.workshop.autoBuyMaterials = true;
  raw.workshop.autoSellAmmo = true;
  raw.workshop.autoSellKeepRounds = 48;
  delete raw.workshop.layout['2,1'].autoBuyMaterials;
  delete raw.workshop.layout['2,1'].autoSellAmmo;
  delete raw.workshop.layout['2,1'].autoSellKeepRounds;

  const migrated = deserialize(JSON.stringify(raw));
  assert.equal(migrated.workshop.layout['2,1']?.autoBuyMaterials, true);
  assert.equal(migrated.workshop.layout['2,1']?.autoSellAmmo, true);
  assert.equal(migrated.workshop.layout['2,1']?.autoSellKeepRounds, 48);

  setPressAutomation(migrated, '2,1', { autoBuyMaterials: false, autoSellKeepRounds: 12 });
  const reloaded = deserialize(serialize(migrated));
  assert.equal(reloaded.workshop.layout['2,1']?.autoBuyMaterials, false);
  assert.equal(reloaded.workshop.layout['2,1']?.autoSellKeepRounds, 12);

  setWorkshopAutomation(reloaded, { autoBuyMaterials: true });
  assert.equal(reloaded.workshop.layout['2,1']?.autoBuyMaterials, true);
});

test('RC7 #22：分流器诊断正确识别 0/1/2/3 路接通与反向下游输送带告警', () => {
  const s = newGame(1700000000000);
  s.workshop.active = true;
  s.workshop.layout = {};
  placeWorkshopCell(s, '3,2', 'splitter', 0);
  let d = diagnoseSplitterCell(s.workshop, '3,2');
  assert.equal(d?.connectedCount, 0);
  assert.equal(d?.reversedOutlets.length, 0);

  placeWorkshopCell(s, '3,1', 'belt', 3);
  placeWorkshopCell(s, '4,2', 'belt', 2);
  d = diagnoseSplitterCell(s.workshop, '3,2');
  assert.equal(d?.connectedCount, 1);
  assert.equal(d?.reversedOutlets.length, 1);

  placeWorkshopCell(s, '4,2', 'belt', 0);
  placeWorkshopCell(s, '3,3', 'belt', 1);
  d = diagnoseSplitterCell(s.workshop, '3,2');
  assert.equal(d?.connectedCount, 3);
  assert.equal(d?.reversedOutlets.length, 0);
});

test('RC7 #22：撤销布局保留物料守恒且恢复单台自动化设置', () => {
  const s = newGame(1700000000000);
  s.workshop.active = true;
  s.materials = 50;
  setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 48 });
  advance(s, 3500);
  const matBefore = s.materials;
  placeWorkshopCell(s, '4,2', 'belt', 0);
  assert.equal(undoWorkshopLayout(s).ok, true);
  assert.equal(s.workshop.layout['2,1']?.autoSellKeepRounds, 48);
  assert.ok(s.materials >= matBefore);
});

test('RC7 #23 & #25：区域图出征多方案合并缺口计算与备战库存保存重载一致', () => {
  const s = newGame(1700000000000);
  s.workshop.active = true;
  setPressStaff(s, '0,1', 1);
  setPressStaff(s, '2,1', 0);

  // 初始：0 雇工(idle=0)、1 把手枪、0 发手枪弹
  const res1 = evaluateDispatchAddShortage(s, {}, 'preset-pistol');
  assert.equal(res1.canAdd, false);
  assert.equal(res1.shortages.some((x) => x.kind === 'worker' && x.missing === 1), true);
  assert.equal(res1.shortages.some((x) => x.kind === 'pistol1' && x.missing === 12), true);
  assert.equal(res1.shortages.length, 2);

  // 步枪兵：同时缺人、缺步枪、缺步枪弹（3 项）
  const rifleNeed = s.loadoutPresets.find((p) => p.id === 'preset-rifle')!.ammo;
  const resRifle = evaluateDispatchAddShortage(s, {}, 'preset-rifle');
  assert.equal(resRifle.canAdd, false);
  assert.equal(resRifle.shortages.some((x) => x.kind === 'worker' && x.missing === 1), true);
  assert.equal(resRifle.shortages.some((x) => x.kind === 'ak47' && x.missing === 1), true);
  assert.equal(resRifle.shortages.some((x) => x.kind === 'rifle1' && x.missing === rifleNeed), true);
  assert.equal(resRifle.shortages.length, 3);

  // 补齐 1 名待命雇工 + 12 发手枪弹 -> 可加 1 人
  s.money = 100;
  recruit(s);
  s.ammo.pistol1 = 12;
  const res2 = evaluateDispatchAddShortage(s, {}, 'preset-pistol');
  assert.equal(res2.canAdd, true);
  assert.equal(res2.shortages.length, 0);

  // 已选 1 名手枪兵后再点 +1 -> 缺 1 人 + 缺 1 把手枪 + 缺 12 发手枪弹
  const res3 = evaluateDispatchAddShortage(s, { 'preset-pistol': 1 }, 'preset-pistol');
  assert.equal(res3.canAdd, false);
  assert.equal(res3.shortages.length, 3);

  s.pistols = 2;
  s.ammo.pistol1 = 48;
  updateLoadoutPreset(s, 'preset-pistol', { ammo: 24 });
  assert.equal(evaluatePresetStock(s, s.loadoutPresets[0]).maxSets, 2);
  const reloaded = deserialize(serialize(s));
  assert.equal(reloaded.loadoutPresets[0].ammo, 24);
  assert.equal(evaluatePresetStock(reloaded, reloaded.loadoutPresets[0]).maxSets, 2);
});

test('RC7 #24：感染体 130 血、未命中耗弹与冷却且 0 伤害无掉落、多单位独立判定且固定种子可复现', () => {
  assert.equal(BATTLE.mutant.maxHp, 130);
  assert.equal(BATTLE.hitChanceStationary, 1.0);
  assert.equal(BATTLE.hitChanceMoving, 0.55);

  const b = createSalvageYardBattle('3,2', '近郊废料场', [{ weapon: 'pistol', ammo: 12 }], 0, 1, 0, 1, 12345);
  b.phase = 'active';
  const u = b.units[0];
  const e = b.enemies[0];
  assert.equal(e.maxHp, 130);
  // 避开地图中央铁皮棚障碍物，放在开阔上半区 y=2
  u.x = 10;
  u.y = 2;
  u.moveTarget = { x: 2, y: 2 };
  e.x = 13;
  e.y = 2;
  b.hitChanceOverride = { moving: 0, stationary: 1 };

  const ammoBefore = u.ammo;
  const hpBefore = e.hp;
  stepBattle(b, 200);
  assert.equal(u.isMoving, true);
  assert.equal(b.shotsFired.moving, 1);
  assert.equal(b.shotsMissed.moving, 1);
  assert.equal(b.shotsHit.moving, 0);
  assert.equal(u.ammo, ammoBefore - 1);
  assert.ok(u.cooldownMs > 0);
  assert.equal(e.hp, hpBefore);
  assert.equal(b.enemies.filter((x) => !x.alive).length, 0);
  assert.equal(b.missPops.length, 1);

  u.moveTarget = null;
  stepBattle(b, 1000);
  assert.equal(u.isMoving, false);
  assert.ok(b.shotsHit.stationary >= 1);
  assert.ok(e.hp < hpBefore);

  const runOnce = () => {
    const b2 = createSalvageYardBattle(
      '3,2',
      '近郊废料场',
      [
        { weapon: 'pistol', ammo: 24 },
        { weapon: 'pistol', ammo: 24 },
      ],
      0,
      1,
      0,
      1,
      777,
    );
    b2.phase = 'active';
    b2.units[0].x = 10;
    b2.units[0].y = 1.5;
    b2.units[0].moveTarget = { x: 1, y: 1.5 };
    b2.units[1].x = 10;
    b2.units[1].y = 2.5;
    b2.units[1].moveTarget = null;
    b2.enemies[0].x = 13;
    b2.enemies[0].y = 2.0;
    b2.hitChanceOverride = { moving: 0, stationary: 1 };
    stepBattle(b2, 200);
    return {
      aMoving: b2.units[0].isMoving,
      bMoving: b2.units[1].isMoving,
      firedMoving: b2.shotsFired.moving,
      firedStationary: b2.shotsFired.stationary,
      hitStationary: b2.shotsHit.stationary,
      missedMoving: b2.shotsMissed.moving,
      enemyHp: b2.enemies[0].hp,
    };
  };
  const r1 = runOnce();
  const r2 = runOnce();
  assert.deepEqual(r1, r2);
  assert.equal(r1.aMoving, true);
  assert.equal(r1.bMoving, false);
  assert.equal(r1.firedMoving, 1);
  assert.equal(r1.firedStationary, 1);
  assert.equal(r1.hitStationary, 1);
  assert.equal(r1.missedMoving, 1);
  assert.equal(r1.enemyHp, 130 - BATTLE.weapons.pistol.damage);
});


test('RC7-fix1 #21：跨午夜（23:00→次日 01:00）每秒在线与单次离线对账完全一致（产量、日计数、库存、余额全相等）', () => {
  // 构造本地时区 2026-12-16 23:00:00 的时间戳，确保跨越本地 00:00:00 午夜
  const tStart = new Date(2026, 11, 16, 23, 0, 0, 0).getTime();
  const tEnd = tStart + 2 * 3600 * 1000;

  const makeBaseline = () => {
    const s = newGame(tStart);
    s.workshop.active = true;
    s.money = 500;
    s.materials = 0;
    s.workers = 0;
    s.flags.firstAmmoTaskPaid = true;
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 24 }).ok, true);
    return s;
  };

  // 每秒在线推进 2 小时
  const online = makeBaseline();
  let onlineBatches = 0;
  for (let t = tStart + 1000; t <= tEnd; t += 1000) {
    const rep = syncToReal(online, t, { isOffline: false });
    onlineBatches += rep.batchesCompleted;
  }

  // 单次离线结算 2 小时
  const offline = makeBaseline();
  const offRep = syncToReal(offline, tEnd, { isOffline: true });

  assert.equal(offRep.offlineFrozenForLoss, false);
  assert.equal(offRep.batchesCompleted, onlineBatches, '跨午夜完工批数必须严格一致');
  assert.equal(offline.ammo.pistol1, online.ammo.pistol1, '跨午夜剩余库存必须严格一致');
  assert.equal(offline.dailySales.dayKey, online.dailySales.dayKey, '次日 dayKey 必须一致');
  assert.equal(offline.dailySales.batchesSold.pistol1, online.dailySales.batchesSold.pistol1, '次日累计售出批数必须严格一致');
  assert.equal(offline.money, online.money, '跨午夜期末金币必须严格一致，绝不少结');
  assert.equal(offRep.autoSoldIncome - offRep.autoSpentMoney, offRep.endMoney - offRep.startMoney);

  // 重复读档幂等
  const reloaded = deserialize(serialize(offline));
  const repeatRep = syncToReal(reloaded, tEnd, { isOffline: true });
  assert.equal(repeatRep.elapsedMs, 0);
  assert.equal(reloaded.money, offline.money);
});

test('RC7-fix1 #21：缺料停产、只买不卖、保留量不足均触发离线防亏并记录停工原因，盈利态正常结算', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  const makeCase = (autoBuy: boolean, autoSell: boolean, money = 100, keep = 96) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.money = money;
    s.materials = 0;
    s.workers = 1;
    s.flags.firstAmmoTaskPaid = true;
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: autoBuy, autoSellAmmo: autoSell, autoSellKeepRounds: keep }).ok, true);
    return s;
  };

  // 1) 缺料 + 关买开卖：实际 0 产出却扣薪 -> 必须判亏冻结，且 stopReasons 写明缺原料
  const sStarved = makeCase(false, true, 100, 96);
  const pStarved = evaluateOfflineProfitability(sStarved, t0);
  assert.equal(pStarved.isLoss, true);
  assert.ok(pStarved.stopReason && pStarved.stopReason.includes('缺原料'));
  const rStarved = syncToReal(sStarved, t0 + 10 * MINUTE_MS, { isOffline: true });
  assert.equal(rStarved.offlineFrozenForLoss, true);
  assert.equal(sStarved.money, 100);
  assert.ok(rStarved.stopReasons.length > 0);

  // 2) 开买关卖（只花钱买料不卖弹）：持续烧现金 -> 必须判亏冻结，绝不买空余额致欠薪遣散
  const sBurn = makeCase(true, false, 100, 96);
  const pBurn = evaluateOfflineProfitability(sBurn, t0);
  assert.equal(pBurn.isLoss, true);
  assert.ok(pBurn.actualCashNetPerMin < 0);
  const rBurn = syncToReal(sBurn, t0 + 10 * MINUTE_MS, { isOffline: true });
  assert.equal(rBurn.offlineFrozenForLoss, true);
  assert.equal(sBurn.money, 100);
  assert.equal(sBurn.wageDebt, 0);
  assert.equal(sBurn.workers, 1);

  // 3) 开买开卖但余额 20 不足以补齐 96 发保留量前首笔售出 -> 必须判亏冻结
  const sKeepShort = makeCase(true, true, 20, 96);
  assert.equal(evaluateOfflineProfitability(sKeepShort, t0).isLoss, true);

  // 4) 开买开卖且余额 100 足以跨过 96 发保留量 -> 正常盈利结算
  const sProfit = makeCase(true, true, 100, 96);
  assert.equal(evaluateOfflineProfitability(sProfit, t0).isLoss, false);
  const rProfit = syncToReal(sProfit, t0 + 10 * MINUTE_MS, { isOffline: true });
  assert.equal(rProfit.offlineFrozenForLoss, false);
  assert.ok(rProfit.batchesCompleted > 0);
  assert.ok(sProfit.money > 100);
});

test('RC7-fix1 #22：RC6 升级后撤销布局与 RC5 直升 RC7 均完整继承旧全局自动买卖设置，新档显式关闭仍保留', () => {
  // 1) RC6 (07733ad) 存档：全局开/开/96，且 history 含无单台字段的旧快照 -> 升级后撤销仍保留 开/开/96
  const rc6 = newGame(1_700_000_000_000);
  rc6.workshop.active = true;
  rc6.money = 500;
  rc6.materials = 0;
  rc6.workshop.autoBuyMaterials = true;
  rc6.workshop.autoSellAmmo = true;
  rc6.workshop.autoSellKeepRounds = 96;
  const legacySnap = JSON.parse(JSON.stringify(rc6.workshop.layout));
  delete legacySnap['2,1'].autoBuyMaterials;
  delete legacySnap['2,1'].autoSellAmmo;
  delete legacySnap['2,1'].autoSellKeepRounds;
  rc6.workshop.history = [legacySnap];
  rc6.workshop.layout['4,2'] = { type: 'belt', dir: 0 };
  delete rc6.workshop.layout['2,1'].autoBuyMaterials;
  delete rc6.workshop.layout['2,1'].autoSellAmmo;
  delete rc6.workshop.layout['2,1'].autoSellKeepRounds;

  const upRc6 = deserialize(serialize(rc6));
  assert.equal(upRc6.workshop.layout['2,1']?.autoBuyMaterials, true);
  assert.equal(upRc6.workshop.layout['2,1']?.autoSellAmmo, true);
  assert.equal(upRc6.workshop.layout['2,1']?.autoSellKeepRounds, 96);
  assert.equal(undoWorkshopLayout(upRc6).ok, true);
  assert.equal(upRc6.workshop.layout['2,1']?.autoBuyMaterials, true, '撤销旧历史后自动买料必须保留为开');
  assert.equal(upRc6.workshop.layout['2,1']?.autoSellAmmo, true, '撤销旧历史后自动卖弹必须保留为开');
  assert.equal(upRc6.workshop.layout['2,1']?.autoSellKeepRounds, 96, '撤销旧历史后保留量必须保持 96');
  const repRc6 = advance(upRc6, 120_000);
  assert.ok(repRc6.batchesCompleted > 0, '撤销后 0 原料应继续自动买料生产');

  // 2) RC5 直升 RC7：无 schemaVersion、无 loader，全局开/开/96 -> 替换默认格后 press 必须继承 开/开/96
  const rc5 = newGame(1_700_000_000_000);
  rc5.workshop.active = true;
  rc5.money = 500;
  rc5.materials = 0;
  rc5.workshop.autoBuyMaterials = true;
  rc5.workshop.autoSellAmmo = true;
  rc5.workshop.autoSellKeepRounds = 96;
  const rc5Obj = JSON.parse(serialize(rc5));
  delete rc5Obj.workshop.schemaVersion;
  delete rc5Obj.workshop.layout['0,1']; // 无 loader 触发 RC5 -> schemaV2 迁移
  const upRc5 = deserialize(JSON.stringify(rc5Obj));
  assert.equal(upRc5.workshop.layout['2,1']?.autoBuyMaterials, true, 'RC5 直升必须继承自动买料');
  assert.equal(upRc5.workshop.layout['2,1']?.autoSellAmmo, true, 'RC5 直升必须继承自动卖弹');
  assert.equal(upRc5.workshop.layout['2,1']?.autoSellKeepRounds, 96, 'RC5 直升必须继承保留 96 发');
  const repRc5 = advance(upRc5, 120_000);
  assert.ok(repRc5.batchesCompleted > 0 && upRc5.money > 500);

  // 3) 新档中显式关闭的单台设置，二次保存重载仍保持关闭
  assert.equal(setPressAutomation(upRc5, '2,1', { autoBuyMaterials: false, autoSellAmmo: false, autoSellKeepRounds: 24 }).ok, true);
  const reloaded = deserialize(serialize(upRc5));
  assert.equal(reloaded.workshop.layout['2,1']?.autoBuyMaterials, false);
  assert.equal(reloaded.workshop.layout['2,1']?.autoSellAmmo, false);
  assert.equal(reloaded.workshop.layout['2,1']?.autoSellKeepRounds, 24);
});

test('RC7-fix1 #23：新档缺口提示不误报可出征，且工坊产线抽调 1 人在推进与重载后稳定保持待命', () => {
  // 1) 新档待命 0、手枪 1、弹药 0，即使预选 1 人也绝不误报「当前 1 人可出征」或「1/0 已分配」
  const fresh = newGame(1_700_000_000_000);
  const chkFresh = evaluateDispatchAddShortage(fresh, { 'preset-pistol': 1 }, 'preset-pistol');
  assert.equal(chkFresh.currentReady, false);
  assert.equal(chkFresh.canAdd, false);
  assert.ok(!chkFresh.reasonText.includes('人可出征') && chkFresh.reasonText.includes('暂不可出征'), `不应误报可出征: ${chkFresh.reasonText}`);
  assert.ok(!chkFresh.reasonText.includes('1/0 已分配'), `不应出现 1/0 已分配: ${chkFresh.reasonText}`);

  // 2) 启用默认工坊，2 雇工全在机台（(0,1)=2、(2,1)=2 -> 待命 0、制造 2），抽调 1 人后推进 1s 与重载仍保持待命 1
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.workers = 2;
  s.pistols = 1;
  s.ammo.pistol1 = 24;
  assert.equal(setPressStaff(s, '0,1', 2).ok, true);
  assert.equal(setPressStaff(s, '2,1', 2).ok, true);
  assert.equal(idleWorkers(s), 0);

  assert.equal(act.pullWorkerFromProduction(s).ok, true);
  assert.equal(idleWorkers(s), 1, '抽调后应立即变为待命 1 人');

  // 推进 1000ms（覆盖 200ms 刷新）并保存重载，待命人数不得弹回 0
  advance(s, 1000);
  assert.equal(idleWorkers(s), 1, '推进 1000ms 后待命人数必须仍为 1');
  const reloaded = deserialize(serialize(s));
  advance(reloaded, 1000);
  assert.equal(idleWorkers(reloaded), 1, '保存重载后再推进，待命人数必须仍为 1');

  // 库存足够时可真正出征，且补第 2 把手枪后可增加到 2 人
  const chk1 = evaluateDispatchAddShortage(reloaded, { 'preset-pistol': 1 }, 'preset-pistol');
  assert.equal(chk1.currentReady, true);
  assert.equal(chk1.canAdd, false);
  assert.ok(chk1.reasonText.includes('当前 1 人可出征'));
});


test('RC7-fix2 #21：生产中途离线（已付费在制品）不误冻，有限原料无法成交按防亏保护', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();

  // Case A: 40 金、0 原料、开买开卖、留 96 发，在线跑 4 秒（已付 8 金形成 2 批在制，剩 32 金）
  const sA = newGame(t0);
  sA.workshop.active = true;
  sA.money = 40;
  sA.materials = 0;
  sA.workers = 1;
  sA.flags.firstAmmoTaskPaid = true;
  assert.equal(setPressAutomation(sA, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  for (let i = 1; i <= 4; i++) syncToReal(sA, t0 + i * 1000, { isOffline: false });
  assert.equal(sA.money, 32);

  const onlineA = deserialize(serialize(sA));
  const offlineA = deserialize(serialize(sA));
  assert.equal(evaluateOfflineProfitability(offlineA, offlineA.lastRealMs).isLoss, false, '已付费在制品计入保留进度后 32 金足够盈利，绝不能误冻');

  const tEnd = offlineA.lastRealMs + 10 * MINUTE_MS;
  for (let t = onlineA.lastRealMs + 1000; t <= tEnd; t += 1000) {
    syncToReal(onlineA, t, { isOffline: false });
  }
  const offRepA = syncToReal(offlineA, tEnd, { isOffline: true });
  assert.equal(offRepA.offlineFrozenForLoss, false);
  assert.equal(offlineA.money, onlineA.money, '中途离线与在线 10 分钟余额必须完全一致');
  assert.ok(offlineA.money > 400, `盈利档应正常产出，当前 ${offlineA.money}`);
  assert.equal(offlineA.wageDebt, 0);
  assert.equal(offlineA.workers, 1);

  // Case B: 100 金、2 份原料、关买开卖、留 96 发，跑 4 秒后仅 1 批在制且永远无法跨过 96 发成交 -> 必须防亏冻结
  const sB = newGame(t0);
  sB.workshop.active = true;
  sB.money = 100;
  sB.materials = 2;
  sB.workers = 1;
  sB.flags.firstAmmoTaskPaid = true;
  assert.equal(setPressAutomation(sB, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  for (let i = 1; i <= 4; i++) syncToReal(sB, t0 + i * 1000, { isOffline: false });
  assert.equal(evaluateOfflineProfitability(sB, sB.lastRealMs).isLoss, true, '仅够 1 批无法成交必须判定亏损保护');
  const offRepB = syncToReal(sB, sB.lastRealMs + 10 * MINUTE_MS, { isOffline: true });
  assert.equal(offRepB.offlineFrozenForLoss, true);
  assert.equal(sB.money, 100, '防亏冻结后余额保持 100 不扣薪');
});

test('RC7-fix2 #22：近 60 秒滚动实收净额与真实余额变化严格一致（未达保留量/稳态成交/断料），不把预测当实收', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.money = 100;
  s.materials = 0;
  s.workers = 1;
  s.flags.firstAmmoTaskPaid = true;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);

  // 刚开工时 0 秒窗口实收为 0（不是预测的 +39）
  assert.equal(summarizeRecentCashflow(s).net, 0);

  // 首分钟：100 → 63（实收净额 −37 金，与收入 − 采购 − 工资完全一致）
  for (let i = 1; i <= 60; i++) syncToReal(s, t0 + i * 1000, { isOffline: false });
  const m1 = summarizeRecentCashflow(s);
  assert.equal(m1.net, s.money - 100);
  assert.equal(m1.income - m1.autoBuy - m1.wages, m1.net);
  assert.ok(m1.net < 0, `首分钟补保留量阶段实收应为负，当前 ${m1.net}`);

  // 第二分钟：进入稳态成交，近 60 秒实收转正且与第二分钟余额净变化一致
  const moneyAt60 = s.money;
  for (let i = 61; i <= 120; i++) syncToReal(s, t0 + i * 1000, { isOffline: false });
  const m2 = summarizeRecentCashflow(s);
  assert.equal(m2.net, s.money - moneyAt60);
  assert.ok(m2.net > 0, `稳态成交后近 60 秒实收应转正，当前 ${m2.net}`);

  // 断料关买开卖 1 分钟：仅扣工资 1 金，实收净额精确为 −1，未售库存不计现金
  const s2 = newGame(t0);
  s2.workshop.active = true;
  s2.money = 100;
  s2.materials = 2;
  s2.workers = 1;
  s2.flags.firstAmmoTaskPaid = true;
  assert.equal(setPressAutomation(s2, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  for (let i = 1; i <= 60; i++) syncToReal(s2, t0 + i * 1000, { isOffline: false });
  const mStarved = summarizeRecentCashflow(s2);
  assert.equal(mStarved.income, 0);
  assert.equal(mStarved.wages, 1);
  assert.equal(mStarved.net, -1);
  assert.equal(s2.money, 99);
});

test('RC7-fix2 #23：队长代加工时抽调唯一雇工必须净增 1 名待命且真正可出征；多人连续抽调均生效', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  // 1) 队长代加工 + 1 雇工 + 默认两台各设 1 人（装料台 0 实配、加工台 1 实配）
  const s = newGame(t0);
  s.workshop.active = true;
  s.money = 100;
  s.workers = 1;
  s.ammo.pistol1 = 12;
  assert.equal(act.toggleCaptainContract(s, true).ok, true);
  advance(s, 100);
  assert.equal(idleWorkers(s), 0);

  assert.equal(act.pullWorkerFromProduction(s).ok, true);
  assert.equal(idleWorkers(s), 1, '队长代加工时抽调唯一雇工后待命必须立即为 1');
  advance(s, 500);
  assert.equal(idleWorkers(s), 1, '推进 500ms 后待命必须仍为 1');
  const reloaded = deserialize(serialize(s));
  advance(reloaded, 500);
  assert.equal(idleWorkers(reloaded), 1, '保存重载后待命必须仍为 1');

  // 真正派遣单人前往教学残骸必须成功
  const disp = dispatchExpedition(reloaded, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(disp.ok, true, `抽调后应能正常出征，失败原因: ${disp.ok ? '' : disp.reason}`);

  // 2) 2+2 配置（队长在岗 + 2 雇工）连续抽调 2 次净增待命 0→1→2，第 3 次拒绝并保留队长在岗
  const s2 = newGame(t0);
  s2.workshop.active = true;
  s2.workers = 2;
  assert.equal(setPressStaff(s2, '0,1', 2).ok, true);
  assert.equal(setPressStaff(s2, '2,1', 2).ok, true);
  assert.equal(idleWorkers(s2), 0);
  assert.equal(act.pullWorkerFromProduction(s2).ok, true);
  assert.equal(idleWorkers(s2), 1);
  assert.equal(act.pullWorkerFromProduction(s2).ok, true);
  assert.equal(idleWorkers(s2), 2);
  assert.equal(act.pullWorkerFromProduction(s2).ok, false, '仅剩免费队长时不应再抽调');
  assert.equal(idleWorkers(s2), 2);
});

test('RC7-fix3 #21：断线加工台在制品严禁计入可售量（保护 28 金与雇工），仅装料台已付费 0 金不误冻（546 金）', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();

  // 1) 断线加工台场景：36 金、0 料、1 雇工、留 96 发，在线 4 秒余 28 金后把 (2,1) 搬至断线 (4,3)，原位放同设置新台
  const s1 = newGame(t0);
  s1.workshop.active = true;
  s1.flags.firstAmmoTaskPaid = true;
  s1.money = 36;
  s1.materials = 0;
  s1.workers = 1;
  assert.equal(
    setPressAutomation(s1, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok,
    true,
  );
  syncToReal(s1, t0 + 4_000, { isOffline: false });
  assert.equal(s1.money, 28);
  assert.equal(s1.workshop.layout['2,1']?.inProgress, true);
  // 将加工中的 (2,1) 搬移至断线格 (4,3)，并在 (2,1) 放回同设置空加工台
  s1.workshop.layout['4,3'] = { ...s1.workshop.layout['2,1']! }; delete s1.workshop.layout['2,1'];
  assert.equal(placeWorkshopCell(s1, '2,1', 'press', 0).ok, true);
  assert.equal(
    setPressAutomation(s1, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok,
    true,
  );
  const rep1 = syncToReal(s1, t0 + 4_000 + 10 * 60_000, { isOffline: true });
  assert.equal(rep1.offlineFrozenForLoss, true, '断线机台在制品不可售，剩余 28 金无法跨过 96 发保留量，必须防亏冻结');
  assert.equal(s1.money, 28, '冻结后余额应保持 28 金不被耗尽');
  assert.equal(s1.workers, 1, '冻结后唯一雇工不得被遣散');
  assert.equal(s1.wageDebt, 0);
  assert.ok(rep1.stopReasons.length > 0, '冻结报告必须带明确停工/锁定原因');

  // 2) 仅装料台已付费场景：4 金、0 料、1 雇工、开买开卖留 0 发，在线 1 秒余 0 金，10 分钟在线与离线均应为 546 金
  const s2 = newGame(t0);
  s2.workshop.active = true;
  s2.flags.firstAmmoTaskPaid = true;
  s2.money = 4;
  s2.materials = 0;
  s2.workers = 1;
  assert.equal(
    setPressAutomation(s2, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 0 }).ok,
    true,
  );
  syncToReal(s2, t0 + 1_000, { isOffline: false });
  assert.equal(s2.money, 0);
  assert.equal(s2.workshop.layout['0,1']?.inProgress, true);

  const online2 = deserialize(serialize(s2));
  const offline2 = deserialize(serialize(s2));
  for (let i = 1; i <= 600; i++) {
    syncToReal(online2, t0 + 1_000 + i * 1_000, { isOffline: false });
  }
  const rep2 = syncToReal(offline2, t0 + 1_000 + 600_000, { isOffline: true });
  assert.equal(rep2.offlineFrozenForLoss, false, '已有已付费装料台在制且留 0 发可续产盈利，不得误冻');
  assert.equal(online2.money, 546);
  assert.equal(offline2.money, online2.money, '离线 10 分钟必须与在线 10 分钟完全一致');
  assert.equal(offline2.ammo.pistol1, online2.ammo.pistol1);

  // 3) 缺料关买离线 9 小时：冻结且报告同时标记 8 小时上限与具体停工原因
  const s3 = newGame(t0);
  s3.workshop.active = true;
  s3.flags.firstAmmoTaskPaid = true;
  s3.money = 100;
  s3.materials = 0;
  s3.workers = 1;
  const rep3 = syncToReal(s3, t0 + 9 * 3_600_000, { isOffline: true });
  assert.equal(rep3.offlineFrozenForLoss, true);
  assert.equal(rep3.cappedByOfflineLimit, true);
  assert.ok(rep3.stopReasons.length > 0);
});

test('RC7-fix3 #22：离线冻结跨过真实时间后清空过期 60 秒实收账本（显示 0 金），复产后正常滚动计数', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 100;
  s.materials = 0;
  s.workers = 1;
  assert.equal(
    setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok,
    true,
  );
  // 在线 120 秒产生正实收流水
  for (let i = 1; i <= 120; i++) {
    syncToReal(s, t0 + i * 1_000, { isOffline: false });
  }
  const beforeFreeze = summarizeRecentCashflow(s);
  assert.ok(beforeFreeze.net > 0, `冻结前应有正实收流水，实际=${beforeFreeze.net}`);
  const moneyBeforeFreeze = s.money;

  // 关停两台机台并离线 10 分钟（触发防亏冻结）
  assert.equal(setPressStaff(s, '0,1', 0).ok, true);
  assert.equal(setPressStaff(s, '2,1', 0).ok, true);
  const repFreeze = syncToReal(s, t0 + 120_000 + 10 * 60_000, { isOffline: true });
  assert.equal(repFreeze.offlineFrozenForLoss, true);
  assert.equal(s.money, moneyBeforeFreeze);

  // 再在线 1 秒，余额未变，近 60 秒实收净额必须为 0（不可残留冻结前的 +47 金）
  syncToReal(s, t0 + 120_000 + 10 * 60_000 + 1_000, { isOffline: false });
  const afterFreeze = summarizeRecentCashflow(s);
  assert.equal(afterFreeze.income, 0);
  assert.equal(afterFreeze.autoBuy, 0);
  assert.equal(afterFreeze.wages, 0);
  assert.equal(afterFreeze.net, 0);

  // 恢复两台生产 65 秒，账本应仅统计复产后的近 60 秒流水且稳定滚出旧项
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  const tResume = t0 + 120_000 + 10 * 60_000 + 1_000;
  for (let i = 1; i <= 65; i++) {
    syncToReal(s, tResume + i * 1_000, { isOffline: false });
  }
  const afterResume = summarizeRecentCashflow(s);
  assert.ok(afterResume.income > 0 && afterResume.net > 0);
});

test('RC7-fix3 #23：抽调不改动无关断线台与暂时缺员台编制，出征返航并结束代工后自动恢复生产', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();

  // 1) 装料 1 人、加工 2 人、雇工 2 人，另在断线格 (4,3) 放编制 1 的加工台；抽调 1 人不得清空 (4,3) 编制
  const s1 = newGame(t0);
  s1.workshop.active = true;
  s1.workers = 2;
  assert.equal(setPressStaff(s1, '2,1', 2).ok, true);
  assert.equal(placeWorkshopCell(s1, '4,3', 'press', 0).ok, true);
  assert.equal(s1.workshop.layout['4,3']?.staff, 1);
  const idleBefore1 = idleWorkers(s1);
  assert.equal(act.pullWorkerFromProduction(s1).ok, true);
  assert.equal(idleWorkers(s1), idleBefore1 + 1);
  assert.equal(s1.workshop.layout['4,3']?.staff, 1, '无关断线加工台编制不得被清零');
  assert.equal(s1.workshop.layout['2,1']?.staff, 2, '原机台编制保留');
  assert.equal(s1.workshop.layout['0,1']?.staff, 1, '原装料台编制保留');

  // 2) 默认两台各设 1 人、队长代工、雇工 1 人 -> 抽调 -> 重载 -> 出征 -> 返航 -> 结束代工 -> 60 秒自动恢复产出
  const s2 = newGame(t0);
  s2.workshop.active = true;
  s2.flags.firstAmmoTaskPaid = true;
  s2.money = 100;
  s2.materials = 40;
  s2.workers = 1;
  s2.pistols = 1;
  s2.ammo.pistol1 = 12;
  assert.equal(act.toggleCaptainContract(s2, true).ok, true);
  advance(s2, 100);
  assert.equal(idleWorkers(s2), 0);

  assert.equal(act.pullWorkerFromProduction(s2).ok, true);
  assert.equal(idleWorkers(s2), 1);
  assert.equal(s2.workshop.layout['0,1']?.staff, 1, '装料台编制不得被清零');
  assert.equal(s2.workshop.layout['2,1']?.staff, 1, '加工台编制不得被清零');

  // 保存重载后仍保持待命 1 且可正常出征
  const r2 = deserialize(serialize(s2));
  advance(r2, 200);
  assert.equal(idleWorkers(r2), 1);
  const disp = dispatchExpedition(r2, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(disp.ok, true);
  assert.equal(r2.deployed, 1);

  // 推进至出征返航完成，再结束队长代加工
  advance(r2, 20_000);
  assert.equal(r2.expedition, null);
  assert.equal(r2.deployed, 0);
  assert.equal(act.toggleCaptainContract(r2, false).ok, true);

  // 无需手动恢复编制，推进 60 秒应自动恢复生产（产出 > 0 发）
  const ammoBefore = r2.ammo.pistol1;
  const rep60 = advance(r2, 60_000);
  assert.ok(rep60.ammoProduced.pistol1 > 0 && r2.ammo.pistol1 > ammoBefore, '返航并结束代工后 60 秒必须自动恢复生产');

  // 抽调失败时保留原排班不变
  const s3 = newGame(t0);
  s3.workshop.active = true;
  s3.workers = 0;
  assert.equal(act.pullWorkerFromProduction(s3).ok, false);
  assert.equal(s3.workshop.layout['0,1']?.staff, 1);
  assert.equal(s3.workshop.layout['2,1']?.staff, 1);
});

test('RC7-fix4 #21/#22：双台分流改开关离线不得欠薪遣散（含互换与 0 金 2 料）；单台可卖精确 546 金', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();

  const buildDualSplitter = (money: number, materials: number, aOn: boolean, bOn: boolean) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = money;
    s.materials = materials;
    s.workers = 1;
    // (0,1) loader -> (1,1) splitter -> (1,0)->(2,0) press A -> (3,0)->(4,0) bin
    //                                -> (2,1) press B -> (3,1)->(4,1) bin
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: aOn, autoSellAmmo: aOn, autoSellKeepRounds: 0 }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: bOn, autoSellAmmo: bOn, autoSellKeepRounds: 0 }).ok, true);
    return s;
  };

  // 1a) A 先开买卖跑 1s（4 金花完，装料指向 A），再关 A 开 B，离线 10 分钟必须保住 1 人且 0 欠薪
  const s1 = buildDualSplitter(4, 0, true, false);
  syncToReal(s1, t0 + 1_000, { isOffline: false });
  assert.equal(s1.money, 0);
  assert.equal(setPressAutomation(s1, '2,0', { autoBuyMaterials: false, autoSellAmmo: false, autoSellKeepRounds: 0 }).ok, true);
  assert.equal(setPressAutomation(s1, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 0 }).ok, true);
  const rep1 = syncToReal(s1, t0 + 1_000 + 10 * 60_000, { isOffline: true });
  assert.equal(rep1.offlineFrozenForLoss, true);
  assert.equal(s1.workers, 1);
  assert.equal(s1.wageDebt, 0);

  // 1b) 互换：B 先开买卖跑 1s，再关 B 开 A，离线 10 分钟同样保住 1 人且 0 欠薪
  const s2 = buildDualSplitter(4, 0, false, true);
  syncToReal(s2, t0 + 1_000, { isOffline: false });
  assert.equal(s2.money, 0);
  assert.equal(setPressAutomation(s2, '2,1', { autoBuyMaterials: false, autoSellAmmo: false, autoSellKeepRounds: 0 }).ok, true);
  assert.equal(setPressAutomation(s2, '2,0', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 0 }).ok, true);
  const rep2 = syncToReal(s2, t0 + 1_000 + 10 * 60_000, { isOffline: true });
  assert.equal(rep2.offlineFrozenForLoss, true);
  assert.equal(s2.workers, 1);
  assert.equal(s2.wageDebt, 0);

  // 1c) 0 金 2 料，直接 A 关 B 开，跑 1s 后离线 10 分钟，同样保住 1 人且 0 欠薪
  const s3 = buildDualSplitter(0, 2, false, true);
  syncToReal(s3, t0 + 1_000, { isOffline: false });
  const rep3 = syncToReal(s3, t0 + 1_000 + 10 * 60_000, { isOffline: true });
  assert.equal(rep3.offlineFrozenForLoss, true);
  assert.equal(s3.workers, 1);
  assert.equal(s3.wageDebt, 0);
});

test('RC7-fix4 #21：未领首奖（firstAmmoTaskPaid=false）留 96 发 4 金→0 金在线离线同为 522 金/96 发，且断线/装料无人带精确停工原因', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();

  // 1) 未领首奖：4 金、0 料、1 雇工、开买卖留 96 发，跑 1s 后余额 0
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = false;
  s.money = 4;
  s.materials = 0;
  s.workers = 1;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  syncToReal(s, t0 + 1_000, { isOffline: false });
  assert.equal(s.money, 0);

  const on = deserialize(serialize(s));
  const off = deserialize(serialize(s));
  for (let i = 1; i <= 600; i++) {
    syncToReal(on, t0 + 1_000 + i * 1_000, { isOffline: false });
  }
  const repOff = syncToReal(off, t0 + 1_000 + 600_000, { isOffline: true });
  assert.equal(repOff.offlineFrozenForLoss, false);
  assert.equal(on.money, 522);
  assert.equal(off.money, 522);
  assert.equal(on.ammo.pistol1, 96);
  assert.equal(off.ammo.pistol1, 96);
  assert.equal(off.flags.firstAmmoTaskPaid, true);
  // 重载再同步不重复发首奖
  const reloaded = deserialize(serialize(off));
  syncToReal(reloaded, t0 + 1_000 + 600_000, { isOffline: true });
  assert.equal(reloaded.money, 522);

  // 2) 移除 (1,1) 断开整线 -> 冻结且明确提示线路不通
  const disc = newGame(t0);
  disc.workshop.active = true;
  disc.flags.firstAmmoTaskPaid = true;
  disc.money = 100;
  disc.materials = 0;
  disc.workers = 1;
  assert.equal(setPressAutomation(disc, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 24 }).ok, true);
  assert.equal(removeWorkshopCell(disc, '1,1').ok, true);
  const repDisc = syncToReal(disc, t0 + 10 * 60_000, { isOffline: true });
  assert.equal(repDisc.offlineFrozenForLoss, true);
  assert.equal(disc.money, 100);
  assert.ok(repDisc.stopReasons.some((r) => r.includes('未连通')), `应提示未连通，实际=${repDisc.stopReasons.join(';')}`);

  // 3) 装料台设为 0、加工台留 1 -> 冻结且明确提示装料台无人
  const noLoader = newGame(t0);
  noLoader.workshop.active = true;
  noLoader.flags.firstAmmoTaskPaid = true;
  noLoader.money = 100;
  noLoader.materials = 0;
  noLoader.workers = 1;
  assert.equal(setPressAutomation(noLoader, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 24 }).ok, true);
  assert.equal(setPressStaff(noLoader, '0,1', 0).ok, true);
  const repNL = syncToReal(noLoader, t0 + 10 * 60_000, { isOffline: true });
  assert.equal(repNL.offlineFrozenForLoss, true);
  assert.equal(noLoader.money, 100);
  assert.ok(repNL.stopReasons.some((r) => r.includes('装料台无人')), `应提示装料台无人，实际=${repNL.stopReasons.join(';')}`);
});

test('RC7-fix4 #23：抽调后回工坊点装料台「＋」必须准确派驻装料台（1/3）且加工台 0/3，重载保持且结束代工后自动复产', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 100;
  s.materials = 20;
  s.workers = 1;
  assert.equal(act.toggleCaptainContract(s, true).ok, true);
  advance(s, 100);
  assert.equal(idleWorkers(s), 0);

  // 区域图抽调 1 人 -> 待命 1
  assert.equal(act.pullWorkerFromProduction(s).ok, true);
  assert.equal(idleWorkers(s), 1);

  // 回工坊点装料台「+」 -> 必须准确落到装料台 1/3、加工台 0/3
  const res = adjustMachineStaff(s, '0,1', 1);
  assert.equal(res.ok, true);
  assert.ok(res.message?.includes('1/3'), `提示应为 1/3，实际=${res.message}`);
  const snap1 = getWorkshopStaffSnapshot(s);
  assert.equal(snap1.loaderStaff['0,1'], 1, '装料台实配必须为 1/3');
  assert.equal(snap1.pressStaff['2,1'], 0, '加工台实配必须为 0/3');

  // 重载后仍保持装料 1/3、加工 0/3
  const reloaded = deserialize(serialize(s));
  const snap2 = getWorkshopStaffSnapshot(reloaded);
  assert.equal(snap2.loaderStaff['0,1'], 1, '重载后装料台实配仍须为 1/3');
  assert.equal(snap2.pressStaff['2,1'], 0, '重载后加工台实配仍须为 0/3');

  // 结束队长代工后，两台编制仍在，自动复产
  assert.equal(act.toggleCaptainContract(reloaded, false).ok, true);
  const rep60 = advance(reloaded, 60_000);
  assert.ok(rep60.ammoProduced.pistol1 > 0, '结束代工后 60 秒必须自动复产');
});

test('RC7-fix4 组合矩阵对抗压测：离线防亏与真实模拟 100% 等价（零漏冻遣散、零误冻盈利）', () => {
  const t0 = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  const monies = [0, 4, 28, 100];
  const mats = [0, 2];
  const firstPaidOpts = [false, true];
  const keeps = [0, 96];
  const modes: Array<[boolean, boolean]> = [
    [true, true],
    [true, false],
    [false, true],
  ];

  let frozenCount = 0;
  let settledCount = 0;
  for (const money of monies) {
    for (const mat of mats) {
      for (const firstPaid of firstPaidOpts) {
        for (const keep of keeps) {
          for (const [autoBuy, autoSell] of modes) {
            const base = newGame(t0);
            base.workshop.active = true;
            base.flags.firstAmmoTaskPaid = firstPaid;
            base.money = money;
            base.materials = mat;
            base.workers = 1;
            setPressAutomation(base, '2,1', { autoBuyMaterials: autoBuy, autoSellAmmo: autoSell, autoSellKeepRounds: keep });
            syncToReal(base, t0 + 1_000, { isOffline: false });

            const on = deserialize(serialize(base));
            const off = deserialize(serialize(base));
            const onRep = advance(on, 10 * 60_000);
            const offRep = syncToReal(off, t0 + 1_000 + 10 * 60_000, { isOffline: true });

            const expectedFrozen =
              onRep.debtAdded > 0 ||
              onRep.dismissedIdle + onRep.dismissedProduction > 0 ||
              on.money < base.money;
            const label = `money=${money},mat=${mat},firstPaid=${firstPaid},keep=${keep},buy=${autoBuy},sell=${autoSell}`;
            assert.equal(offRep.offlineFrozenForLoss, expectedFrozen, `冻结判定不符: ${label}`);
            if (expectedFrozen) {
              frozenCount += 1;
              assert.equal(off.money, base.money, `冻结余额不变: ${label}`);
              assert.equal(off.ammo.pistol1, base.ammo.pistol1, `冻结库存不变: ${label}`);
              assert.equal(off.materials, base.materials, `冻结原料不变: ${label}`);
              assert.equal(off.workers, base.workers, `冻结人数不变: ${label}`);
              assert.equal(offRep.income, 0, `冻结实收为 0: ${label}`);
              assert.equal(offRep.wagesPaid, 0, `冻结扣薪为 0: ${label}`);
              assert.equal(offRep.debtAdded, 0, `冻结欠薪为 0: ${label}`);
            } else {
              settledCount += 1;
              assert.equal(off.money, on.money, `结算余额一致: ${label}`);
              assert.equal(off.ammo.pistol1, on.ammo.pistol1, `结算库存一致: ${label}`);
              assert.equal(off.materials, on.materials, `结算原料一致: ${label}`);
              assert.equal(off.workers, on.workers, `结算人数一致: ${label}`);
              assert.equal(offRep.income, onRep.income, `结算实收一致: ${label}`);
              assert.equal(offRep.wagesPaid, onRep.wagesPaid, `结算扣薪一致: ${label}`);
              assert.equal(offRep.debtAdded, 0, `结算欠薪为 0: ${label}`);
              assert.equal(off.wageDebt, 0, `结算总欠薪为 0: ${label}`);
            }
          }
        }
      }
    }
  }
  assert.ok(frozenCount > 0 && settledCount > 0 && frozenCount + settledCount === 96);
});

test('RC7-fix5 #21：无法成交且无其他收入时（2/4 料、开工前后、离线 1/10 分钟）全部冻结保住 100 金；可成交对照正常结算', () => {
  const t0 = new Date(2026, 11, 17, 8, 0, 0, 0).getTime();
  for (const mat of [2, 4]) {
    for (const preOnlineMs of [0, 4_000]) {
      for (const offMin of [1, 10]) {
        const s = newGame(t0);
        s.workshop.active = true;
        s.flags.firstAmmoTaskPaid = true;
        s.money = 100;
        s.materials = mat;
        s.workers = 1;
        setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 96 });
        if (preOnlineMs > 0) syncToReal(s, t0 + preOnlineMs, { isOffline: false });

        const snapMoney = s.money;
        const snapAmmo = s.ammo.pistol1;
        const rep = syncToReal(s, s.lastRealMs + offMin * 60_000, { isOffline: true });
        const tag = `mat=${mat},pre=${preOnlineMs}ms,off=${offMin}m`;
        assert.equal(rep.offlineFrozenForLoss, true, `必须冻结: ${tag}`);
        assert.equal(s.money, 100, `必须保住 100 金: ${tag}`);
        assert.equal(s.money, snapMoney);
        assert.equal(s.ammo.pistol1, snapAmmo, `冻结不增发弹药: ${tag}`);
        assert.equal(rep.wagesPaid, 0, `冻结 0 扣薪: ${tag}`);
        assert.equal(rep.income, 0, `冻结 0 收入: ${tag}`);
        assert.equal(s.workers, 1);
      }
    }
  }

  // 可成交对照（留 0 发，4 料，离开 1 分钟）：售出 2 批 +16，扣薪 1，余 115 金
  const ctrl = newGame(t0);
  ctrl.workshop.active = true;
  ctrl.flags.firstAmmoTaskPaid = true;
  ctrl.money = 100;
  ctrl.materials = 4;
  ctrl.workers = 1;
  setPressAutomation(ctrl, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 0 });
  const ctrlRep = syncToReal(ctrl, t0 + 60_000, { isOffline: true });
  assert.equal(ctrlRep.offlineFrozenForLoss, false);
  assert.equal(ctrlRep.autoSoldIncome, 16);
  assert.equal(ctrlRep.wagesPaid, 1);
  assert.equal(ctrl.money, 115);
  assert.equal(ctrl.ammo.pistol1, 0);
});

test('RC7-fix5 #21：降低保留量后真实盈利不得被误冻（3h 后 6102→6161/6180、8/6/5 三档价、1500 批关买开卖 100→149）', () => {
  const t0 = new Date(2026, 11, 17, 8, 0, 0, 0).getTime();

  // 场景 A：3 小时经营达 6,102 金、96 发、已售 3,522 批（现价 5 金/批），降留 0 后 60s=6161、120s=6180
  const base3h = newGame(t0);
  base3h.workshop.active = true;
  base3h.flags.firstAmmoTaskPaid = true;
  base3h.money = 100;
  base3h.materials = 0;
  base3h.workers = 1;
  setPressAutomation(base3h, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 });
  advance(base3h, 3 * 3600_000);
  assert.equal(base3h.money, 6102);
  assert.equal(base3h.ammo.pistol1, 96);
  assert.equal(base3h.dailySales.batchesSold.pistol1, 3522);

  setPressAutomation(base3h, '2,1', { autoSellKeepRounds: 0 });

  for (const [sec, expectMoney] of [[60, 6161], [120, 6180]] as const) {
    const on = deserialize(serialize(base3h));
    const off = deserialize(serialize(base3h));
    const onRep = advance(on, sec * 1_000);
    const offRep = syncToReal(off, off.lastRealMs + sec * 1_000, { isOffline: true });
    assert.equal(offRep.offlineFrozenForLoss, false, `${sec}s 盈利不得误冻`);
    assert.equal(on.money, expectMoney, `在线 ${sec}s 应为 ${expectMoney}`);
    assert.equal(off.money, expectMoney, `离线 ${sec}s 应为 ${expectMoney}`);
    assert.equal(off.ammo.pistol1, 0);
    assert.equal(offRep.autoSoldIncome, onRep.autoSoldIncome);
    assert.equal(offRep.autoSpentMoney, onRep.autoSpentMoney);
    assert.equal(offRep.wagesPaid, onRep.wagesPaid);
  }

  // 场景 B：覆盖 8、6、5 金三档阶梯价，降保留 96→0 离线 60 秒均与在线完全一致且不冻结
  const dayKey = `${new Date(t0).getFullYear()}-${String(new Date(t0).getMonth() + 1).padStart(2, '0')}-${String(new Date(t0).getDate()).padStart(2, '0')}`;
  for (const soldCount of [0, 600, 3522]) {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 200;
    s.materials = 0;
    s.ammo.pistol1 = 96;
    s.workers = 1;
    s.dailySales = { dayKey, batchesSold: { pistol1: soldCount, rifle1: 0 } };
    setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 0 });
    const on = deserialize(serialize(s));
    const off = deserialize(serialize(s));
    advance(on, 60_000);
    const offRep = syncToReal(off, off.lastRealMs + 60_000, { isOffline: true });
    assert.equal(offRep.offlineFrozenForLoss, false, `sold=${soldCount} 降留 0 盈利不得误冻`);
    assert.equal(off.money, on.money, `sold=${soldCount} 离线余额须等于在线`);
    assert.equal(off.ammo.pistol1, 0);
  }

  // 场景 C：当日已售 1,500 批（5 金/批）、100 金、4 料、96 发、1 雇工、已领首奖、关买开卖留 0，离线 60 秒售 50 扣薪 1 余 149 金
  const sC = newGame(t0);
  sC.workshop.active = true;
  sC.flags.firstAmmoTaskPaid = true;
  sC.money = 100;
  sC.materials = 4;
  sC.ammo.pistol1 = 96;
  sC.workers = 1;
  sC.dailySales = { dayKey, batchesSold: { pistol1: 1500, rifle1: 0 } };
  setPressAutomation(sC, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 0 });
  const repC = syncToReal(sC, t0 + 60_000, { isOffline: true });
  assert.equal(repC.offlineFrozenForLoss, false);
  assert.equal(repC.autoSoldIncome, 50);
  assert.equal(repC.wagesPaid, 1);
  assert.equal(sC.money, 149);
  assert.equal(sC.ammo.pistol1, 0);
});

test('RC7-fix5 #22：顶栏离线状态灯与实际结算一致（双台切换不可售显锁定、未领首奖显预计可收益、有限原料显按时长判定）', () => {
  const t0 = new Date(2026, 11, 17, 8, 0, 0, 0).getTime();

  // 1) 双台切换后无法成交：顶栏不得预告「可收益」，必须显示锁定防亏
  const dual = newGame(t0);
  dual.workshop.active = true;
  dual.flags.firstAmmoTaskPaid = true;
  dual.money = 4;
  dual.materials = 0;
  dual.workers = 1;
  assert.equal(removeWorkshopCell(dual, '1,1').ok, true);
  assert.equal(placeWorkshopCell(dual, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(dual, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(dual, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(dual, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(dual, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressAutomation(dual, '2,0', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 0 }).ok, true);
  assert.equal(setPressAutomation(dual, '2,1', { autoBuyMaterials: false, autoSellAmmo: false, autoSellKeepRounds: 0 }).ok, true);
  syncToReal(dual, t0 + 1_000, { isOffline: false });
  setPressAutomation(dual, '2,0', { autoBuyMaterials: false, autoSellAmmo: false });
  setPressAutomation(dual, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 0 });
  const dualHint = evaluateOfflineLampHint(dual, dual.lastRealMs);
  assert.equal(dualHint.status, 'locked');
  assert.ok(dualHint.label.includes('已锁定防亏'));

  // 2) 未领首奖留 96 发 4 金→0 金：顶栏不得预告「0 收益 0 扣薪」，应显示预计可收益
  const firstReward = newGame(t0);
  firstReward.workshop.active = true;
  firstReward.flags.firstAmmoTaskPaid = false;
  firstReward.money = 4;
  firstReward.materials = 0;
  firstReward.workers = 1;
  setPressAutomation(firstReward, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 });
  syncToReal(firstReward, t0 + 1_000, { isOffline: false });
  assert.equal(firstReward.money, 0);
  const firstHint = evaluateOfflineLampHint(firstReward, firstReward.lastRealMs);
  assert.equal(firstHint.status, 'ok');
  assert.ok(firstHint.label.includes('预计可收益'));

  // 3) 有限原料（100 金 2 料 留 0）：1 分钟盈利、10 分钟亏损，顶栏显示「按时长判定」不承诺固定结果
  const finite = newGame(t0);
  finite.workshop.active = true;
  finite.flags.firstAmmoTaskPaid = true;
  finite.money = 100;
  finite.materials = 2;
  finite.workers = 1;
  setPressAutomation(finite, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 0 });
  const finiteHint = evaluateOfflineLampHint(finite, finite.lastRealMs);
  assert.equal(finiteHint.status, 'conditional');
  assert.ok(finiteHint.label.includes('按时长判定'));
});

test('RC7-fix6 #22：步枪弹有限原料（1/2/5/10m 为 100/107/101/100）离线灯显「按时长判定」；零收支显「零收支平账」；未领首奖工坊与离线灯一致无误报', () => {
  const t0 = new Date(2026, 11, 17, 9, 0, 0, 0).getTime();

  // 1) 步枪弹线：100 金、28 料、2 雇工、首奖已领、关买开卖留 96 发
  //    离开 1/2/5/10 分钟分别实得 100(冻)/107/101/100(冻)，顶栏必须显示「按时长判定」而非「已锁定防亏」
  const rifleBase = newGame(t0);
  rifleBase.workshop.active = true;
  rifleBase.learned.rifle1 = true;
  rifleBase.flags.firstAmmoTaskPaid = true;
  rifleBase.money = 100;
  rifleBase.materials = 28;
  rifleBase.workers = 2;
  rifleBase.workshop.layout['2,1']!.recipe = 'rifle1';
  setPressAutomation(rifleBase, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 96 });

  const rifleHint = evaluateOfflineLampHint(rifleBase, t0);
  assert.equal(rifleHint.status, 'conditional', '1m/10m 亏损但 2m/5m 盈利，必须判定为按时长判定');
  assert.ok(rifleHint.label.includes('按时长判定'));

  const expectedByMin: Array<[number, number, boolean]> = [
    [1, 100, true],
    [2, 107, false],
    [5, 101, false],
    [10, 100, true],
  ];
  for (const [min, expMoney, expFrozen] of expectedByMin) {
    const s = deserialize(serialize(rifleBase));
    const rep = syncToReal(s, t0 + min * 60_000, { isOffline: true });
    assert.equal(rep.offlineFrozenForLoss, expFrozen, `步枪弹离线 ${min}m 冻结判定`);
    assert.equal(s.money, expMoney, `步枪弹离线 ${min}m 余额应为 ${expMoney}`);
  }

  // 2) 零收支平账：100 金、0 料、0 雇工、首奖已领、关买开卖留 96 发 -> 顶栏显「零收支平账」，绝不预告正收益
  const flatState = newGame(t0);
  flatState.workshop.active = true;
  flatState.flags.firstAmmoTaskPaid = true;
  flatState.money = 100;
  flatState.materials = 0;
  flatState.workers = 0;
  setPressAutomation(flatState, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 96 });

  const flatHint = evaluateOfflineLampHint(flatState, t0);
  assert.equal(flatHint.status, 'flat');
  assert.ok(flatHint.label.includes('零收支平账'));
  assert.ok(!flatHint.tooltip.includes('可正收益'));
  const flatRep = syncToReal(flatState, t0 + 10 * 60_000, { isOffline: true });
  assert.equal(flatRep.offlineFrozenForLoss, false);
  assert.equal(flatState.money, 100);
  assert.equal(flatRep.income, 0);
  assert.equal(flatRep.wagesPaid, 0);

  // 3) 未领首奖（4 金→0 金、0 料、1 雇工、开买开卖留 96 发）：离线灯与工坊状态均无误报，10m 实得 522 金/96 发且重载不重发首奖
  const firstS = newGame(t0);
  firstS.workshop.active = true;
  firstS.flags.firstAmmoTaskPaid = false;
  firstS.money = 4;
  firstS.materials = 0;
  firstS.workers = 1;
  setPressAutomation(firstS, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 });
  syncToReal(firstS, t0 + 1_000, { isOffline: false });
  assert.equal(firstS.money, 0);

  const firstProf = evaluateOfflineProfitability(firstS, firstS.lastRealMs);
  const firstHint = evaluateOfflineLampHint(firstS, firstS.lastRealMs);
  assert.equal(firstHint.status, 'ok');
  assert.equal(firstProf.stopReason, null, '首奖 40 金足够续产首卖，工坊不得误报无法首卖');
  assert.equal(firstProf.isLoss, false, '首奖足够续产时不得显示净耗告警');

  const firstRep = syncToReal(firstS, firstS.lastRealMs + 10 * 60_000, { isOffline: true });
  assert.equal(firstRep.offlineFrozenForLoss, false);
  assert.equal(firstRep.taskRewardIncome, 40);
  assert.equal(firstS.money, 522);
  assert.equal(firstS.ammo.pistol1, 96);

  // 重载不重复领首奖
  const reloaded = deserialize(serialize(firstS));
  const reloadRep = syncToReal(reloaded, reloaded.lastRealMs + 60_000, { isOffline: false });
  assert.equal(reloadRep.taskRewardIncome, 0);
  assert.equal(reloaded.flags.firstAmmoTaskPaid, true);
});

test('RC7-fix7 #22：新档队长代工开关成对对照（开代工第 76s 首卖/2m=20 金/10m=406 金且无误报；关代工保留风险提示且 10m 防亏冻结）', () => {
  const t0 = new Date(2026, 11, 17, 10, 0, 0, 0).getTime();
  const base = newGame(t0);
  base.workshop.active = true;
  assert.equal(act.toggleCaptainContract(base, true).ok, true);
  advance(base, 420_000);
  assert.equal(base.money, 28);
  assert.equal(base.materials, 2);

  assert.equal(act.buyRecipe(base, 'rifle1').ok, true);
  base.workshop.layout['2,1']!.recipe = 'rifle1';
  assert.equal(setPressAutomation(base, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  assert.equal(act.recruit(base).ok, true);
  assert.equal(act.recruit(base).ok, true);
  assert.equal(base.money, 8);

  // 开工 4 秒后余额与原料均为 0，首奖未领
  advance(base, 4_000);
  assert.equal(base.money, 0);
  assert.equal(base.materials, 0);
  assert.equal(base.flags.firstAmmoTaskPaid, false);

  // A) 继续代工：工坊不得报无法首卖，不得报亏损，离线灯显预计可收益；第 76s 首卖、2m=20 金、10m=406 金，重载不重奖
  const onContract = deserialize(serialize(base));
  const hintOn = evaluateOfflineLampHint(onContract, onContract.lastRealMs);
  assert.equal(hintOn.workshopStopReason, null, '开启代工后真实试跑第 76s 可首卖，顶栏不得报无法首卖');
  assert.equal(hintOn.workshopIsLoss, false);
  // 第 76 秒才完成首卖，1 分钟平账 0 金，2/5/10 分钟盈利 -> 离线灯准确提示「按时长判定」（不误锁防亏）
  assert.equal(hintOn.status, 'conditional');
  assert.ok(hintOn.label.includes('离线试算：按时长判定'));

  const s76 = deserialize(serialize(onContract));
  const rep75 = advance(s76, 75_000);
  assert.equal(rep75.autoSoldRounds.rifle1, 0);
  const rep76 = advance(s76, 1_000);
  assert.equal(rep76.autoSoldRounds.rifle1, 12);
  assert.equal(rep76.autoSoldIncome, 11);

  const s2m = deserialize(serialize(onContract));
  const rep2m = syncToReal(s2m, s2m.lastRealMs + 2 * 60_000, { isOffline: true });
  assert.equal(rep2m.offlineFrozenForLoss, false);
  assert.equal(s2m.money, 20);

  const s10m = deserialize(serialize(onContract));
  const rep10m = syncToReal(s10m, s10m.lastRealMs + 10 * 60_000, { isOffline: true });
  assert.equal(rep10m.offlineFrozenForLoss, false);
  assert.equal(rep10m.autoSoldIncome, 880);
  assert.equal(rep10m.taskRewardIncome, 40);
  assert.equal(rep10m.contractIncome, 40);
  assert.equal(rep10m.autoSpentMoney, 534);
  assert.equal(rep10m.wagesPaid, 20);
  assert.equal(s10m.money, 406);

  const reloaded = deserialize(serialize(s10m));
  const repReload = syncToReal(reloaded, reloaded.lastRealMs + 60_000, { isOffline: false });
  assert.equal(repReload.taskRewardIncome, 0);

  // B) 仅关闭代工：保留无法首卖提示与亏损锁定，2m 产 96 发售 0 发，10m 防亏冻结在 0 金
  const offContract = deserialize(serialize(base));
  assert.equal(act.toggleCaptainContract(offContract, false).ok, true);
  const profOff = evaluateOfflineProfitability(offContract, offContract.lastRealMs);
  const hintOff = evaluateOfflineLampHint(offContract, offContract.lastRealMs);
  assert.ok(profOff.stopReason?.includes('余额不足以在保留 96 发前完成首笔自动卖弹'));
  assert.equal(profOff.isLoss, true);
  // 关代工后 1 分钟尚有首奖结余 2 金、2 分钟平账、5/10 分钟亏损 -> 离线灯准确提示「按时长判定」，工坊保留无法首卖预警
  assert.equal(hintOff.status, 'conditional');
  assert.ok(hintOff.label.includes('离线试算：按时长判定'));

  const off2m = deserialize(serialize(offContract));
  const off2mOn = advance(off2m, 2 * 60_000);
  assert.equal(off2mOn.autoSoldRounds.rifle1, 0);
  assert.equal(off2m.ammo.rifle1, 96);
  assert.equal(off2m.money, 0);

  const off10m = deserialize(serialize(offContract));
  const off10mRep = syncToReal(off10m, off10m.lastRealMs + 10 * 60_000, { isOffline: true });
  assert.equal(off10mRep.offlineFrozenForLoss, true);
  assert.equal(off10m.money, 0);
});

test('RC7-fix8 #22：360s/2人 与 480s/3人 代工首卖前欠薪风险必须预警且防亏弹窗不得误报装料台无人（含 420s/2人 开关对照）', () => {
  const t0 = new Date(2026, 11, 17, 10, 30, 0, 0).getTime();

  const buildCohort = (contractSec: number, recruitCount: number) => {
    const s = newGame(t0);
    s.workshop.active = true;
    assert.equal(act.toggleCaptainContract(s, true).ok, true);
    advance(s, contractSec * 1_000);
    assert.equal(act.buyRecipe(s, 'rifle1').ok, true);
    s.workshop.layout['2,1']!.recipe = 'rifle1';
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
    for (let i = 0; i < recruitCount; i++) assert.equal(act.recruit(s).ok, true);
    advance(s, 4_000);
    return s;
  };

  // 1) 360 秒 / 2 人（存档余额 2 金）：发薪前必须有资金预警；在线 116s 欠薪 2 金遣散 2 人；离线 2/10m 冻结保 2 金 2 人且不报装料台无人
  const c360 = buildCohort(360, 2);
  assert.equal(c360.money, 2);
  assert.equal(c360.workers, 2);
  assert.equal(c360.flags.firstAmmoTaskPaid, false);

  const hint360 = evaluateOfflineLampHint(c360, c360.lastRealMs);
  assert.ok(hint360.workshopStopReason && (hint360.workshopStopReason.includes('余额不足') || hint360.workshopStopReason.includes('资金不足') || hint360.workshopStopReason.includes('欠薪') || hint360.workshopStopReason.includes('工资')), `360s/2人 必须预警首卖/发薪风险，实际=${hint360.workshopStopReason}`);
  assert.equal(hint360.workshopIsLoss, true);

  const on360 = deserialize(serialize(c360));
  const rep360_116 = advance(on360, 116_000);
  assert.equal(rep360_116.debtAdded, 2);
  assert.equal(rep360_116.dismissedIdle + rep360_116.dismissedProduction, 2);
  assert.equal(on360.workers, 0);

  for (const offMin of [2, 10]) {
    const off = deserialize(serialize(c360));
    const rep = syncToReal(off, off.lastRealMs + offMin * 60_000, { isOffline: true });
    assert.equal(rep.offlineFrozenForLoss, true);
    assert.equal(off.money, 2);
    assert.equal(off.workers, 2);
    assert.ok(!rep.stopReasons.some((r) => r.includes('装料台无人')), `360s/2人 离线 ${offMin}m 不得误报装料台无人，实际=${rep.stopReasons.join(';')}`);
    assert.ok(rep.stopReasons.some((r) => r.includes('余额不足') || r.includes('资金不足') || r.includes('欠薪') || r.includes('工资')), `360s/2人 离线 ${offMin}m 须提示资金/工资原因，实际=${rep.stopReasons.join(';')}`);
    const rel = deserialize(serialize(off));
    assert.equal(rel.money, 2);
    assert.equal(rel.workers, 2);
  }

  // 2) 480 秒 / 3 人（存档余额 4 金）：发薪前必须有资金预警；在线 56s 欠薪 3 金遣散 3 人；离线 2/10m 冻结保 4 金 3 人且不报装料台无人
  const c480 = buildCohort(480, 3);
  assert.equal(c480.money, 4);
  assert.equal(c480.workers, 3);
  assert.equal(c480.flags.firstAmmoTaskPaid, false);

  const hint480 = evaluateOfflineLampHint(c480, c480.lastRealMs);
  assert.ok(hint480.workshopStopReason && (hint480.workshopStopReason.includes('余额不足') || hint480.workshopStopReason.includes('资金不足') || hint480.workshopStopReason.includes('欠薪') || hint480.workshopStopReason.includes('工资')), `480s/3人 必须预警首卖/发薪风险，实际=${hint480.workshopStopReason}`);
  assert.equal(hint480.workshopIsLoss, true);

  const on480 = deserialize(serialize(c480));
  const rep480_56 = advance(on480, 56_000);
  assert.equal(rep480_56.debtAdded, 3);
  assert.equal(rep480_56.dismissedIdle + rep480_56.dismissedProduction, 3);
  assert.equal(on480.workers, 0);

  for (const offMin of [2, 10]) {
    const off = deserialize(serialize(c480));
    const rep = syncToReal(off, off.lastRealMs + offMin * 60_000, { isOffline: true });
    assert.equal(rep.offlineFrozenForLoss, true);
    assert.equal(off.money, 4);
    assert.equal(off.workers, 3);
    assert.ok(!rep.stopReasons.some((r) => r.includes('装料台无人')), `480s/3人 离线 ${offMin}m 不得误报装料台无人，实际=${rep.stopReasons.join(';')}`);
    assert.ok(rep.stopReasons.some((r) => r.includes('余额不足') || r.includes('资金不足') || r.includes('欠薪') || r.includes('工资')), `480s/3人 离线 ${offMin}m 须提示资金/工资原因，实际=${rep.stopReasons.join(';')}`);
    const rel = deserialize(serialize(off));
    assert.equal(rel.money, 4);
    assert.equal(rel.workers, 3);
  }
});

test('RC7-fix9 #22：420s/2人 开工 12~17 秒存档离开 2 分钟已成交净亏时须提示净亏保护（严禁报无法首卖/欠薪/无人），10 分钟正常结算 411 金', () => {
  const t0 = new Date(2026, 11, 17, 10, 45, 0, 0).getTime();
  const base = newGame(t0);
  base.workshop.active = true;
  assert.equal(act.toggleCaptainContract(base, true).ok, true);
  advance(base, 420_000);
  assert.equal(act.buyRecipe(base, 'rifle1').ok, true);
  base.workshop.layout['2,1']!.recipe = 'rifle1';
  assert.equal(setPressAutomation(base, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  assert.equal(act.recruit(base).ok, true);
  assert.equal(act.recruit(base).ok, true);

  for (const sec of [12, 13, 14, 15, 16, 17]) {
    const snap = deserialize(serialize(base));
    advance(snap, sec * 1_000);
    assert.equal(snap.flags.firstAmmoTaskPaid, true);
    const startMoney = snap.money;
    if (sec === 12) {
      assert.equal(startMoney, 34);
      assert.equal(snap.ammo.rifle1, 12);
    }

    // 离开 2 分钟：试算已成交但净亏 -> 防亏冻结保住原余额与 2 人，提示净亏保护，严禁报无法首卖/欠薪/无人
    const off2 = deserialize(serialize(snap));
    const rep2 = syncToReal(off2, off2.lastRealMs + 2 * 60_000, { isOffline: true });
    assert.equal(rep2.offlineFrozenForLoss, true, `sec=${sec} 离开 2m 应触发防亏保护`);
    assert.equal(off2.money, startMoney, `sec=${sec} 冻结必须保住原余额`);
    assert.equal(off2.workers, 2);
    assert.equal(rep2.income, 0);
    assert.equal(rep2.wagesPaid, 0);
    const reasonText = rep2.stopReasons.join('；');
    assert.ok(reasonText.includes('净亏'), `sec=${sec} 须提示净亏保护，实际=${reasonText}`);
    assert.ok(!reasonText.includes('首笔自动卖弹') && !reasonText.includes('首卖'), `sec=${sec} 已成交不得报无法首卖，实际=${reasonText}`);
    assert.ok(!reasonText.includes('欠薪') && !reasonText.includes('无人'), `sec=${sec} 无欠薪无人不得误报，实际=${reasonText}`);
    const rel2 = deserialize(serialize(off2));
    assert.equal(rel2.money, startMoney);
    assert.equal(rel2.workers, 2);

    // 离开 10 分钟：正常盈利结算（sec=12 精确 411 金），重载不重奖
    const off10 = deserialize(serialize(snap));
    const rep10 = syncToReal(off10, off10.lastRealMs + 10 * 60_000, { isOffline: true });
    assert.equal(rep10.offlineFrozenForLoss, false, `sec=${sec} 离开 10m 应正常结算`);
    if (sec === 12) assert.equal(off10.money, 411);
    assert.ok(off10.money > startMoney);
    const rel10 = deserialize(serialize(off10));
    const afterRel = syncToReal(rel10, rel10.lastRealMs + 60_000, { isOffline: false });
    assert.equal(afterRel.taskRewardIncome, 0);
  }
});

test('RC7-fix10 #22：420s/2人 开工 12~19 秒存档离开 60~67 秒尚在加工时严禁误报首卖资金不足，68/120 秒报净亏 29/9 金，600 秒结 411 金', () => {
  const t0 = new Date(2026, 11, 17, 11, 20, 0, 0).getTime();
  const base = newGame(t0);
  base.workshop.active = true;
  assert.equal(act.toggleCaptainContract(base, true).ok, true);
  advance(base, 420_000);
  assert.equal(act.buyRecipe(base, 'rifle1').ok, true);
  base.workshop.layout['2,1']!.recipe = 'rifle1';
  assert.equal(setPressAutomation(base, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  assert.equal(act.recruit(base).ok, true);
  assert.equal(act.recruit(base).ok, true);

  // 1) 开工第 12 秒档对照 60 / 67 / 68 / 120 / 600 秒
  const snap12 = deserialize(serialize(base));
  advance(snap12, 12_000);
  assert.equal(snap12.money, 34);
  assert.equal(snap12.ammo.rifle1, 12);
  assert.equal(snap12.flags.firstAmmoTaskPaid, true);

  for (const sec of [60, 67]) {
    const off = deserialize(serialize(snap12));
    const rep = syncToReal(off, off.lastRealMs + sec * 1_000, { isOffline: true });
    assert.equal(rep.offlineFrozenForLoss, true, `12s 档离开 ${sec}s 应触发防亏保护`);
    assert.equal(off.money, 34);
    assert.equal(off.workers, 2);
    assert.equal(rep.income, 0);
    assert.equal(rep.wagesPaid, 0);
    const reason = rep.stopReasons.join('；');
    assert.ok(reason.includes('尚在加工') && reason.includes('净亏'), `12s 档离开 ${sec}s 须提示尚在加工/净亏，实际=${reason}`);
    assert.ok(!reason.includes('余额不足') && !reason.includes('资金不足') && !reason.includes('无法完成首笔自动卖弹'), `12s 档离开 ${sec}s 不得误报首卖资金不足，实际=${reason}`);
    assert.ok(!reason.includes('欠薪') && !reason.includes('无人'), `12s 档离开 ${sec}s 不得误报欠薪/无人，实际=${reason}`);
    const rel = deserialize(serialize(off));
    assert.equal(rel.money, 34);
    assert.equal(rel.workers, 2);
  }

  for (const [sec, expectedLoss] of [[68, 29], [120, 9]] as const) {
    const off = deserialize(serialize(snap12));
    const rep = syncToReal(off, off.lastRealMs + sec * 1_000, { isOffline: true });
    assert.equal(rep.offlineFrozenForLoss, true);
    assert.equal(off.money, 34);
    assert.equal(off.workers, 2);
    assert.equal(rep.income, 0);
    assert.equal(rep.wagesPaid, 0);
    const reason = rep.stopReasons.join('；');
    assert.ok(reason.includes(`预计净亏 ${expectedLoss} 金`), `12s 档离开 ${sec}s 须提示预计净亏 ${expectedLoss} 金，实际=${reason}`);
    assert.ok(!reason.includes('余额不足') && !reason.includes('资金不足') && !reason.includes('无法完成首笔自动卖弹'), `12s 档离开 ${sec}s 不得误报资金不足，实际=${reason}`);
  }

  const off600 = deserialize(serialize(snap12));
  const rep600 = syncToReal(off600, off600.lastRealMs + 600_000, { isOffline: true });
  assert.equal(rep600.offlineFrozenForLoss, false);
  assert.equal(off600.money, 411);
  const rel600 = deserialize(serialize(off600));
  const after600 = syncToReal(rel600, rel600.lastRealMs + 60_000, { isOffline: false });
  assert.equal(after600.taskRewardIncome, 0);

  // 2) 第 60 秒试算副本关闭代工与自动买料，仅凭已付在制品再过 8 秒仍可首卖 11 金
  const probe60 = deserialize(serialize(snap12));
  advance(probe60, 60_000);
  assert.equal(act.toggleCaptainContract(probe60, false).ok, true);
  assert.equal(setPressAutomation(probe60, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  const rep8 = advance(probe60, 8_000);
  assert.equal(rep8.autoSoldIncome, 11);
  assert.equal(rep8.contractIncome, 0);
  assert.equal(rep8.autoSpentMoney, 0);

  // 3) 开工第 12~19 秒各存档离开 1 分钟均不得误报首卖资金不足
  for (let sec = 12; sec <= 19; sec++) {
    const snap = deserialize(serialize(base));
    advance(snap, sec * 1_000);
    const startMoney = snap.money;
    const off60 = deserialize(serialize(snap));
    const rep60 = syncToReal(off60, off60.lastRealMs + 60_000, { isOffline: true });
    assert.equal(rep60.offlineFrozenForLoss, true);
    assert.equal(off60.money, startMoney);
    assert.equal(off60.workers, 2);
    const reason = rep60.stopReasons.join('；');
    assert.ok(reason.includes('尚在加工') && reason.includes('净亏'), `sec=${sec} 离开 60s 须提示尚在加工/净亏，实际=${reason}`);
    assert.ok(!reason.includes('余额不足') && !reason.includes('资金不足') && !reason.includes('无法完成首笔自动卖弹'), `sec=${sec} 离开 60s 不得误报首卖资金不足，实际=${reason}`);
  }
});

test('RC7-fix11 #22：607s/4人 开工 12 秒档首卖(83s)早于欠薪(101s)时工坊与 60/82s 弹窗严禁误报无法首卖，82s 关代工买料 1 秒成交 11 金', () => {
  const t0 = new Date(2026, 11, 17, 11, 35, 0, 0).getTime();
  const base = newGame(t0);
  base.workshop.active = true;
  assert.equal(act.toggleCaptainContract(base, true).ok, true);
  advance(base, 607_000);
  assert.equal(act.buyRecipe(base, 'rifle1').ok, true);
  base.workshop.layout['2,1']!.recipe = 'rifle1';
  assert.equal(setPressAutomation(base, '2,1', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  for (let i = 0; i < 4; i++) assert.equal(act.recruit(base).ok, true);
  advance(base, 12_000);

  assert.equal(base.money, 34);
  assert.equal(base.ammo.rifle1, 12);
  assert.equal(base.workers, 4);
  assert.equal(base.flags.firstAmmoTaskPaid, true);

  // 1) 工坊预估可提示后续工资风险，严禁误报无法首卖
  const hint = evaluateOfflineLampHint(base, base.lastRealMs);
  assert.equal(hint.workshopIsLoss, true);
  assert.ok(hint.workshopStopReason && hint.workshopStopReason.includes('工资'), `工坊应提示后续工资风险，实际=${hint.workshopStopReason}`);
  assert.ok(!hint.workshopStopReason.includes('完成首笔自动卖弹') && !hint.workshopStopReason.includes('首卖'), `工坊不得误报无法首卖，实际=${hint.workshopStopReason}`);

  // 2) 离开 60 / 82 秒：首卖尚在加工，预计净亏 30 / 34 金，严禁断言无法首卖
  for (const [sec, expectedLoss] of [[60, 30], [82, 34]] as const) {
    const off = deserialize(serialize(base));
    const rep = syncToReal(off, off.lastRealMs + sec * 1_000, { isOffline: true });
    assert.equal(rep.offlineFrozenForLoss, true);
    assert.equal(off.money, 34);
    assert.equal(off.workers, 4);
    assert.equal(rep.income, 0);
    assert.equal(rep.wagesPaid, 0);
    const reason = rep.stopReasons.join('；');
    assert.ok(reason.includes('尚在加工') && reason.includes(`预计净亏 ${expectedLoss} 金`), `离开 ${sec}s 须提示尚在加工与净亏 ${expectedLoss} 金，实际=${reason}`);
    assert.ok(!reason.includes('余额不足') && !reason.includes('资金不足') && !reason.includes('无法完成首笔自动卖弹'), `离开 ${sec}s 不得误报无法首卖，实际=${reason}`);
    const rel = deserialize(serialize(off));
    assert.equal(rel.money, 34);
    assert.equal(rel.workers, 4);
  }

  // 3) 离开 83 / 94 / 100 秒：已成交但净亏 29 / 24 / 30 金；101 秒首次欠薪提示工资风险
  for (const [sec, expectedLoss] of [[83, 29], [94, 24], [100, 30]] as const) {
    const off = deserialize(serialize(base));
    const rep = syncToReal(off, off.lastRealMs + sec * 1_000, { isOffline: true });
    assert.equal(rep.offlineFrozenForLoss, true);
    assert.equal(off.money, 34);
    assert.equal(off.workers, 4);
    const reason = rep.stopReasons.join('；');
    assert.ok(reason.includes(`预计净亏 ${expectedLoss} 金`), `离开 ${sec}s 须提示预计净亏 ${expectedLoss} 金，实际=${reason}`);
    assert.ok(!reason.includes('无法完成首笔自动卖弹'), `离开 ${sec}s 不得误报无法首卖，实际=${reason}`);
  }
  {
    const off101 = deserialize(serialize(base));
    const rep101 = syncToReal(off101, off101.lastRealMs + 101_000, { isOffline: true });
    assert.equal(rep101.offlineFrozenForLoss, true);
    assert.equal(off101.money, 34);
    assert.equal(off101.workers, 4);
    const reason = rep101.stopReasons.join('；');
    assert.ok(reason.includes('工资'), `离开 101s 须提示工资风险，实际=${reason}`);
    assert.ok(!reason.includes('无法完成首笔自动卖弹'), `离开 101s 不得误报无法首卖，实际=${reason}`);
  }

  // 4) 第 82 秒试算副本关闭代工与自动买料，再过 1 秒即可首卖 11 金
  const probe82 = deserialize(serialize(base));
  advance(probe82, 82_000);
  assert.equal(probe82.money, 0);
  assert.equal(act.toggleCaptainContract(probe82, false).ok, true);
  assert.equal(setPressAutomation(probe82, '2,1', { autoBuyMaterials: false, autoSellAmmo: true, autoSellKeepRounds: 96 }).ok, true);
  const rep1 = advance(probe82, 1_000);
  assert.equal(rep1.autoSoldIncome, 11);
  assert.equal(rep1.contractIncome, 0);
  assert.equal(rep1.autoSpentMoney, 0);
  assert.equal(probe82.money, 11);
});
