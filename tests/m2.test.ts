// M2 验收项自动化测试：A04 A05 A06 A18、5×5 区域图、切片一致性与存档兼容（PRD v1.1 第 02–06、08–11 节）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAP_TILE_IDS, RECIPES, WORKBENCH } from '../src/core/config.ts';
import { idleWorkers, newGame, productionWorkers } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import * as act from '../src/core/actions.ts';
import { findPreset } from '../src/core/presets.ts';
import { deserialize, loadAndSync, save, type KV } from '../src/core/save.ts';
import { findTile, totalQuotaRemaining } from '../src/core/world.ts';

const S = 1000;
const MIN = 60 * S;

function memKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

test('5×5 近海地图结构：25 格配比正确，普通点带明确测试用分品级配额', () => {
  const s = newGame(0);
  assert.equal(s.world.width, 5);
  assert.equal(s.world.height, 5);
  assert.equal(s.world.tiles.length, 25);

  const count = (kind: string) => s.world.tiles.filter((t) => t.kind === kind).length;
  assert.equal(count('ark'), 1);
  assert.equal(count('tutorial_wreck'), 1);
  assert.equal(count('resource_point'), 1);
  assert.equal(count('explore_spot'), 2);
  assert.equal(count('fog'), 20);

  const north = findTile(s.world, MAP_TILE_IDS.exploreNorth)!;
  const south = findTile(s.world, MAP_TILE_IDS.exploreSouth)!;
  assert.equal(north.testQuota?.isTestQuota, true);
  assert.equal(south.testQuota?.isTestQuota, true);
  assert.ok(totalQuotaRemaining(north.testQuota!) > 0);
  assert.ok(totalQuotaRemaining(south.testQuota!) > 0);

  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)!;
  assert.equal(yard.resourcePoint?.owner, 'neutral');
  assert.equal(yard.resourcePoint?.yieldMaterialsPerMin, 3);
});

test('A04 队长不可出征、岗位互斥、配装与余弹校验、出发快照锁定不可增援或调回', () => {
  const s = findPreset('A04')!.make(0);

  // 无普通队员时，即使有队长、有枪有弹也不可出发
  const pv0 = act.previewExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(pv0.canDispatch, false);
  assert.match(pv0.blockReason!, /待命普通队员不足/);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]).ok, false);

  // 招募 1 人后派上产线：制造中不可直接出征（岗位互斥）
  assert.equal(act.recruit(s).ok, true);
  assert.equal(s.workers, 1);
  assert.equal(idleWorkers(s), 1);
  assert.equal(act.setLineStaff(s, 'base', 1).ok, true);
  assert.equal(idleWorkers(s), 0);
  assert.equal(productionWorkers(s), 1);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]).ok, false);

  // 调回待命，但余弹不足或未配弹会被拒且不扣库存
  assert.equal(act.setLineStaff(s, 'base', 0).ok, true);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 0 }]).ok, false);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 13 }]).ok, false);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'ak47', ammo: 12 }]).ok, false);
  assert.equal(s.pistols, 1);
  assert.equal(s.ammo.pistol1, 12);

  // 正确配装预览与出发
  const pv = act.previewExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(pv.canDispatch, true);
  assert.deepEqual(pv.rolesBefore, { idle: 1, production: 0, deployed: 0 });
  assert.deepEqual(pv.rolesAfter, { idle: 0, production: 0, deployed: 1 });
  assert.equal(pv.netPerMinuteBefore, -1);
  assert.equal(pv.netPerMinuteAfter, -1);

  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]).ok, true);
  assert.equal(idleWorkers(s), 0);
  assert.equal(productionWorkers(s), 0);
  assert.equal(s.deployed, 1);
  assert.equal(idleWorkers(s) + productionWorkers(s) + s.deployed, s.workers);
  assert.equal(s.pistols, 0, '出发后武器锁定在快照中');
  assert.equal(s.ammo.pistol1, 0, '出发后余弹锁定在快照中');

  // 出发后不可增援、不可调回、不可把出征队员派去产线
  assert.equal(act.reinforceExpedition(s).ok, false);
  assert.equal(act.recallExpedition(s).ok, false);
  assert.equal(act.setLineStaff(s, 'base', 1).ok, false);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]).ok, false);
});

test('A05 教学残骸首探：无战斗、无控制权、不扣普通点配额、一次性入库且刷新/重访不重复发奖', () => {
  const kv = memKV();
  const s = findPreset('A05')!.make(0);
  const northBefore = totalQuotaRemaining(findTile(s.world, MAP_TILE_IDS.exploreNorth)!.testQuota!);
  const southBefore = totalQuotaRemaining(findTile(s.world, MAP_TILE_IDS.exploreSouth)!.testQuota!);

  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]).ok, true);
  save(kv, s);

  // 推进 10 秒完成首探（经由存档与真实时间对账）
  const first = loadAndSync(kv, 10 * S)!;
  const st = first.state;
  assert.equal(st.expedition, null);
  assert.equal(st.deployed, 0);
  assert.equal(idleWorkers(st), 1, '归来默认待命');
  assert.equal(st.pistols, 1, '无战斗损耗，手枪完好归还');
  assert.equal(st.ammo.pistol1, 12, '无战斗损耗，余弹归还');
  assert.equal(st.world.tutorialWreckClaimed, true);
  assert.equal(st.workbenchBlueprint, 1);
  assert.equal(st.deviceParts, 3);
  assert.equal(st.damagedTutorialAk47, 1);
  assert.equal(st.damagedWeapons, 1);
  assert.equal(st.materials, 3);

  // 不授予资源点控制权、不扣普通探索点配额
  assert.equal(findTile(st.world, MAP_TILE_IDS.salvageYard)!.resourcePoint!.owner, 'neutral');
  assert.equal(totalQuotaRemaining(findTile(st.world, MAP_TILE_IDS.exploreNorth)!.testQuota!), northBefore);
  assert.equal(totalQuotaRemaining(findTile(st.world, MAP_TILE_IDS.exploreSouth)!.testQuota!), southBefore);

  // 刷新不重复发奖
  const reloaded = loadAndSync(kv, 10 * S)!;
  assert.equal(reloaded.state.workbenchBlueprint, 1);
  assert.equal(reloaded.state.materials, 3);

  // 再次派遣访问教学残骸：顺利完成但绝不重复发奖
  assert.equal(act.dispatchExpedition(reloaded.state, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]).ok, true);
  save(kv, reloaded.state);
  const revisit = loadAndSync(kv, 20 * S)!;
  assert.equal(revisit.state.expedition, null);
  assert.equal(revisit.state.workbenchBlueprint, 1);
  assert.equal(revisit.state.deviceParts, 3);
  assert.equal(revisit.state.damagedTutorialAk47, 1);
  assert.equal(revisit.state.damagedWeapons, 1);
  assert.equal(revisit.state.materials, 3);
});

test('A05 切片一致性：出征推进 10000ms 与 7ms 逐段推进状态完全一致', () => {
  const a = findPreset('A05')!.make(0);
  const b = findPreset('A05')!.make(0);
  act.dispatchExpedition(a, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  act.dispatchExpedition(b, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);

  advance(a, 10_000);
  for (let t = 0; t < 10_000; t += 7) advance(b, Math.min(7, 10_000 - t));
  assert.deepEqual(a, b);
});

test('A06 整备台研究部署、拆一修一、买步枪配方造首批步枪弹与两人配装，且符合 PRD 第 05 节资源账', () => {
  const s = findPreset('A06')!.make(0);
  assert.equal(s.money, 34);
  assert.equal(s.mechanicLevel, 1);
  assert.equal(act.workerCap(s), 3);

  // 未研究前不能部署
  assert.equal(act.deployWorkbench(s).ok, false);
  // 缺钱时研究失败不扣图纸
  s.money = 3;
  assert.equal(act.researchWorkbench(s).ok, false);
  assert.equal(s.workbenchBlueprint, 1);
  assert.equal(s.money, 3);
  s.money = 34;

  // 研究整备台（−1 图纸 −4 金）
  assert.equal(act.researchWorkbench(s).ok, true);
  assert.equal(s.workbenchBlueprint, 0);
  assert.equal(s.money, 30);
  assert.equal(s.workbench.researched, true);

  // 部署整备台（−3 设备零件），触发机械师 Ⅰ→Ⅱ，人力上限 3→5
  assert.equal(act.deployWorkbench(s).ok, true);
  assert.equal(s.deviceParts, 0);
  assert.equal(s.workbench.deployed, true);
  assert.equal(s.mechanicLevel, 2);
  assert.equal(act.workerCap(s), 5);

  // 设备零件不可替代枪械零件：哪怕临时有设备零件，无枪械零件仍不能修
  s.deviceParts = 5;
  const noParts = act.repairTutorialRifle(s);
  assert.equal(noParts.ok, false);
  assert.match(noParts.reason, /设备零件不可替代枪械零件/);
  assert.equal(s.money, 30);
  s.deviceParts = 0;

  // 拆待拆损坏武器得 2 枪械零件，再修教学待修 AK-47（−2 枪械零件 −4 金）
  assert.equal(act.dismantleWeapon(s, 'damaged_weapon').ok, true);
  assert.equal(s.damagedWeapons, 0);
  assert.equal(s.gunParts, WORKBENCH.dismantleGunPartsYield);

  assert.equal(act.repairTutorialRifle(s).ok, true);
  assert.equal(s.damagedTutorialAk47, 0);
  assert.equal(s.gunParts, 0);
  assert.equal(s.rifles, 1);
  assert.equal(s.money, 26);
  assert.equal(s.workbench.firstRifleRepaired, true);

  // 黑市购买一级步枪弹配方（−8 金）
  assert.equal(act.buyRecipe(s, 'rifle1').ok, true);
  assert.equal(s.learned.rifle1, true);
  assert.equal(s.money, 18);

  // 不占领任何资源点，直接用首探 3 份原料在 45 秒内制造首批 12 发一级步枪弹
  assert.equal(findTile(s.world, MAP_TILE_IDS.salvageYard)!.resourcePoint!.owner, 'neutral');
  assert.equal(act.assignCaptain(s, { kind: 'line', lineId: 'base' }).ok, true);
  assert.equal(act.setLineRecipe(s, 'base', 'rifle1').ok, true);
  assert.equal(act.setLineActive(s, 'base', true).ok, true);
  advance(s, 44.9 * S);
  assert.equal(s.ammo.rifle1, 0, '45 秒前不得入库');
  advance(s, 0.1 * S);
  assert.equal(s.ammo.rifle1, 12);
  assert.equal(s.materials, 0);
  assert.equal(s.proficiency.rifle1, 1);

  // 补招第 2 名普通队员（−6 金），核对 PRD §05 资源账：40 - 2*6 - 4 - 4 - 8 = 12 金
  assert.equal(act.recruit(s).ok, true);
  assert.equal(s.workers, 2);
  assert.equal(s.money, 12);

  // 为 2 名队员分别配装 手枪+12 手枪弹、AK-47+12 步枪弹，校验通过
  const twoSquad = [
    { weapon: 'pistol' as const, ammo: 12 },
    { weapon: 'ak47' as const, ammo: 12 },
  ];
  const pvYard = act.previewExpedition(s, MAP_TILE_IDS.salvageYard, twoSquad);
  assert.equal(pvYard.loadoutValid, true, '双人配装校验应通过');
  assert.equal(pvYard.loadoutIssues.length, 0);

  // 验证黑市一级步枪弹直买（14 金）与卖出（11 金）及缺钱不扣钱
  assert.equal(act.buyAmmoBatch(s, 'rifle1').ok, false, '余额 12 不足买 14 金步枪弹');
  assert.equal(s.money, 12);
  assert.equal(s.ammo.rifle1, 12);
  assert.equal(act.sellAmmoBatch(s, 'rifle1').ok, true);
  assert.equal(s.money, 12 + RECIPES.rifle1.sellBatchPrice);
  assert.equal(s.ammo.rifle1, 0);
  assert.equal(act.buyAmmoBatch(s, 'rifle1').ok, true);
  assert.equal(s.money, 12 + RECIPES.rifle1.sellBatchPrice - RECIPES.rifle1.buyBatchPrice);
  assert.equal(s.ammo.rifle1, 12);
});

test('A18 教学防误拆与防误卖保护：首修前阻止破坏必经材料，首修后解除保护正常交易余料', () => {
  const s = findPreset('A18')!.make(0);
  assert.equal(act.isTutorialProtectionActive(s), true);

  // 1. 尝试拆解或出售唯一待修 AK-47 -> 拒绝且库存/余额不变
  const rDismantle = act.dismantleWeapon(s, 'tutorial_ak47');
  assert.equal(rDismantle.ok, false);
  assert.match(rDismantle.reason, /教学保护/);
  assert.equal(s.damagedTutorialAk47, 1);
  assert.equal(s.gunParts, 0);
  assert.equal(s.money, 20);

  const rSellAk = act.sellDamagedWeapon(s, 'tutorial_ak47');
  assert.equal(rSellAk.ok, false);
  assert.match(rSellAk.reason, /教学保护/);
  assert.equal(s.damagedTutorialAk47, 1);
  assert.equal(s.money, 20);

  // 2. 尝试出售唯一可拆损坏武器（会导致凑不齐 2 个枪械零件）-> 拒绝且库存/余额不变
  const rSellScrap = act.sellDamagedWeapon(s, 'damaged_weapon');
  assert.equal(rSellScrap.ok, false);
  assert.match(rSellScrap.reason, /教学保护/);
  assert.equal(s.damagedWeapons, 1);
  assert.equal(s.money, 20);

  // 3. 正常拆解另一件损坏武器得 2 枪械零件
  assert.equal(act.dismantleWeapon(s, 'damaged_weapon').ok, true);
  assert.equal(s.damagedWeapons, 0);
  assert.equal(s.gunParts, 2);

  // 4. 尝试出售这 2 个必需维修枪械零件中的 1 个 -> 拒绝且库存/余额不变
  const rSellParts = act.sellGunParts(s, 1);
  assert.equal(rSellParts.ok, false);
  assert.match(rSellParts.reason, /教学保护/);
  assert.equal(s.gunParts, 2);
  assert.equal(s.money, 20);

  // 5. 正常修好首把 AK-47 -> 解除教学保护
  assert.equal(act.repairTutorialRifle(s).ok, true);
  assert.equal(s.rifles, 1);
  assert.equal(s.gunParts, 0);
  assert.equal(s.money, 16);
  assert.equal(act.isTutorialProtectionActive(s), false);

  // 6. 首修完成后，余料枪械零件按正常规则 2 金/件交易
  s.gunParts = 2;
  assert.equal(act.sellGunParts(s, 1).ok, true);
  assert.equal(s.gunParts, 1);
  assert.equal(s.money, 18);
  assert.equal(act.sellGunParts(s, 1).ok, true);
  assert.equal(s.gunParts, 0);
  assert.equal(s.money, 20);
});

test('出征中的队员在欠薪结算时受保护不被遣散', () => {
  const s = findPreset('A05')!.make(0);
  s.money = 0; // 余额 0，发工资时必然欠薪
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]).ok, true);
  s.clockMs = MIN - 5_000;
  advance(s, 5_000); // 触发整分钟发薪，但队伍仍在出征（剩余 5 秒）
  assert.equal(s.wageDebt, 1);
  assert.equal(s.workers, 1, '出征人力在行动中受保护不被遣散');
  assert.equal(s.deployed, 1);
});

test('M1 旧存档可无缝反序列化升级为 M2 状态', () => {
  const m1Raw = JSON.stringify({
    version: 1,
    clockMs: 30000,
    lastRealMs: 1000,
    money: 40,
    wageDebt: 0,
    materials: 0,
    ammo: { pistol1: 12, rifle1: 0 },
    learned: { pistol1: true, rifle1: false },
    proficiency: { pistol1: 1, rifle1: 0 },
    mechanicLevel: 1,
    workers: 0,
    deployed: 0,
    captain: { kind: 'idle' },
    contractProgressMs: 0,
    lines: [{ id: 'base', kind: 'base', recipe: 'pistol1', active: false, staff: 0, stations: [null, null, null, null, null] }],
    nextBatchId: 2,
    flags: { firstAmmoTaskPaid: true },
    pistols: 1,
  });
  const upgraded = deserialize(m1Raw);
  assert.equal(upgraded.money, 40);
  assert.equal(upgraded.rifles, 0);
  assert.equal(upgraded.workbench.deployed, false);
  assert.equal(upgraded.world.tiles.length, 25);
  assert.equal(upgraded.expedition, null);
});
