import test from 'node:test';
import assert from 'node:assert/strict';
import { BATTLE } from '../src/core/config.ts';
import { newGame } from '../src/core/state.ts';
import { createSalvageYardBattle, stepBattle } from '../src/core/battle.ts';
import { evaluateDispatchAddShortage, evaluatePresetStock, updateLoadoutPreset } from '../src/core/loadout.ts';
import { recruit } from '../src/core/actions.ts';
import { evaluateOfflineProfitability } from '../src/core/preview.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import {
  diagnoseSplitterCell,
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
