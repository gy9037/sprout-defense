import assert from 'node:assert/strict';
import test from 'node:test';
import * as act from '../src/core/actions.ts';
import {
  commandAttackEnemy,
  commandMove,
  stepBattle,
} from '../src/core/battle.ts';
import { BATTLE, MAP_TILE_IDS, MINUTE_MS, OFFLINE_CAP_MS } from '../src/core/config.ts';
import { loadAndSync, register, save, type KV } from '../src/core/save.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import { newGame } from '../src/core/state.ts';
import { findTile } from '../src/core/world.ts';

function memKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

test('A12 离线超 8 小时仅结 480 分钟、先收后付、库存不折现、账单含资源点与停工原因且刷新幂等', () => {
  const kv = memKV();
  const t0 = 1_700_000_000_000;
  const s = newGame(t0);
  s.mechanicLevel = 3;
  s.workers = 5;
  s.money = 0;
  s.materials = 0;
  s.ammo.pistol1 = 24; // 库存不自动折算为金币
  s.captain = { kind: 'contract' }; // +4 金/分（每 30s +2 金）
  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)!;
  yard.resourcePoint!.owner = 'player';
  yard.resourcePoint!.captureProgress = 100;
  yard.resourcePoint!.lastYieldClockMs = 0;
  // 基础线开着步枪弹（未选原料或无人），检验停工原因
  s.lines[0]!.recipe = 'pistol1';
  s.lines[0]!.active = true;
  save(kv, s);

  // 离线 9 小时返回
  const loaded = loadAndSync(kv, t0 + 9 * 3_600_000);
  assert.ok(loaded);
  const { state: s1, report: r1 } = loaded;
  assert.equal(r1.elapsedMs, OFFLINE_CAP_MS, '仅按 8 小时（480 分钟）结算');
  assert.equal(r1.cappedByOfflineLimit, true);
  assert.equal(r1.rawGapMs, 9 * 3_600_000);
  assert.equal(r1.contractsCompleted, 960, '480 分钟完成 960 单代加工');
  assert.equal(r1.income, 1920, '代加工收入 1920 金');
  assert.equal(r1.resourceMaterialsGained, 1440, '资源点 480 分钟产出 1440 份原料');
  assert.equal(s1.ammo.pistol1, 24, '库存成品不自动折现');
  // 第 1 分钟：先收 +4 再付 5 → 实付 4 欠 1，遣散 1 名待命队员（5→4）；之后 479 分钟每分钟 +4 付 4，余额 0，累计欠薪 1
  assert.equal(s1.workers, 4);
  assert.equal(r1.dismissedIdle, 1);
  assert.equal(s1.wageDebt, 1);
  assert.equal(s1.money, 0);
  assert.ok(r1.stopReasons.some((x) => x.includes('无人停工')), `应记录产线停工原因，实际：${r1.stopReasons.join(';')}`);

  // 立即刷新：不重复记账、不产出第二份离线账单
  const reloaded = loadAndSync(kv, t0 + 9 * 3_600_000 + 200);
  assert.ok(reloaded);
  assert.equal(reloaded.report.elapsedMs, 200);
  assert.equal(reloaded.report.wagesDue, 0);
  assert.equal(reloaded.report.resourceMaterialsGained, 0);
  assert.equal(reloaded.state.materials, s1.materials);
  assert.equal(reloaded.state.money, s1.money);
});

test('A20 战中跨工资时点、中途退出恢复战前装备、重进正式结算后工资唯一归属且首探不重发', () => {
  const kv = memKV();
  const t0 = 1_700_000_000_000;
  const s = newGame(t0);
  s.money = 3;
  s.workers = 2;
  s.mechanicLevel = 2;
  s.workbench.researched = true;
  s.workbench.deployed = true;
  s.workbench.firstRifleRepaired = true;
  s.world.tutorialWreckClaimed = true;
  s.pistols = 1;
  s.rifles = 1;
  s.ammo.pistol1 = 12;
  s.ammo.rifle1 = 12;
  s.materials = 0;
  s.captain = { kind: 'idle' };
  s.clockMs = MINUTE_MS - 5_000; // 距整分钟工资仅 5 秒

  const pair = [
    { weapon: 'pistol' as const, ammo: 12 },
    { weapon: 'ak47' as const, ammo: 12 },
  ];

  // 1. 派往沿岸回收场进入战斗
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, pair).ok, true);
  assert.equal(s.pistols, 0);
  assert.equal(s.rifles, 0);
  save(kv, s);

  // 2. 战中跨过一次工资时点（推进 10 秒：55s → 65s）
  const rMid = syncToReal(s, t0 + 10_000);
  assert.equal(rMid.wagesDue, 2);
  assert.equal(rMid.wagesPaid, 2);
  assert.equal(rMid.debtAdded, 0);
  assert.equal(rMid.dismissedIdle + rMid.dismissedProduction, 0);
  assert.equal(s.money, 1);
  assert.equal(s.wageDebt, 0);
  save(kv, s);

  // 3. 中途退出（或刷新）：恢复战前装备与余弹，但绝不回滚已结工资与首探标记
  const afterReload = loadAndSync(kv, t0 + 12_000);
  assert.ok(afterReload);
  assert.equal(afterReload.battleAbortedOnReload, true);
  const s2 = afterReload.state;
  assert.equal(s2.activeBattle, null);
  assert.equal(s2.pistols, 1);
  assert.equal(s2.rifles, 1);
  assert.equal(s2.ammo.pistol1, 12);
  assert.equal(s2.ammo.rifle1, 12);
  assert.equal(s2.money, 1, '已扣工资不回滚');
  assert.equal(s2.wageDebt, 0);
  assert.equal(s2.workers, 2, '中途无人被遣散');
  assert.equal(s2.world.tutorialWreckClaimed, true, '首探标记不回滚');
  assert.equal(s2.workbenchBlueprint, 0, '首探图纸不重发');

  // 4. 在下一工资时点前（clockMs = 67s < 120s）重进战斗并正式完成撤退结算（耗 8s → 75s）
  assert.equal(act.dispatchExpedition(s2, MAP_TILE_IDS.salvageYard, pair).ok, true);
  const b = s2.activeBattle!;
  // 模拟消耗部分弹药后请求撤退
  b.units[0]!.ammo = 9;
  b.units[1]!.ammo = 8;
  act.requestRetreat(b);
  stepBattle(b, BATTLE.retreatDurationMs);
  assert.equal(b.outcome, 'retreat');
  const rEnd = syncToReal(s2, t0 + 20_000);
  assert.equal(rEnd.wagesDue, 0, '未跨下一整分钟不重复扣薪');
  const settled = act.settleActiveBattle(s2);
  assert.ok(settled);
  assert.equal(settled.outcome, 'retreat');

  // 汇总校验：同一时间段总计应付 2、只付 2、余额 1、欠薪 0；装备按正式战果结算
  assert.equal(s2.money, 1);
  assert.equal(s2.wageDebt, 0);
  assert.equal(s2.workers, 2);
  assert.equal(s2.pistols, 1);
  assert.equal(s2.rifles, 1);
  assert.equal(s2.ammo.pistol1, 9, '按正式战果保留剩余手枪弹');
  assert.equal(s2.ammo.rifle1, 8, '按正式战果保留剩余步枪弹');
  assert.equal(s2.workbenchBlueprint, 0, '首探奖励不重发');
});

test('A21 整分钟边界占点后离线 9 小时与立即刷新幂等', () => {
  const kv = memKV();
  const t0 = 1_700_000_000_000;
  const s = newGame(t0);
  s.mechanicLevel = 2;
  s.workers = 2;
  s.money = 1000;
  const R = 7;
  s.materials = R;
  s.pistols = 1;
  s.rifles = 1;
  s.ammo.pistol1 = 12;
  s.ammo.rifle1 = 12;
  s.captain = { kind: 'idle' };
  s.clockMs = 120_000; // 整分钟边界

  const pair = [
    { weapon: 'pistol' as const, ammo: 12 },
    { weapon: 'ak47' as const, ammo: 12 },
  ];
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, pair).ok, true);
  const b = s.activeBattle!;
  b.outcome = 'victory';
  const res = act.settleActiveBattle(s);
  assert.ok(res && res.capturedControl);
  const postCaptureMaterials = s.materials; // R（本场无额外战利品，等于 R）
  assert.equal(postCaptureMaterials, R);
  assert.equal(s.money, 1000);
  assert.equal(s.workers, 2);
  save(kv, s);

  // 立即关闭，离线 9 小时登录
  const loaded = loadAndSync(kv, t0 + 9 * 3_600_000);
  assert.ok(loaded);
  const { state: s1, report: r1 } = loaded;
  assert.equal(r1.elapsedMs, 480 * MINUTE_MS, '有效 480 分钟');
  assert.equal(r1.resourceMaterialsGained, 1440, '新增原料 1440');
  assert.equal(s1.materials, postCaptureMaterials + 1440);
  assert.equal(r1.wagesDue, 960, '离线工资 960');
  assert.equal(r1.wagesPaid, 960);
  assert.equal(s1.money, 40, '余额 40');
  assert.equal(s1.wageDebt, 0, '欠薪 0');
  assert.equal(s1.mechanicLevel, 3);

  // 立即刷新：不重复结算，不新增第二份离线账单
  const reloaded = loadAndSync(kv, t0 + 9 * 3_600_000 + 300);
  assert.ok(reloaded);
  assert.equal(reloaded.report.elapsedMs, 300);
  assert.equal(reloaded.report.resourceMaterialsGained, 0);
  assert.equal(reloaded.report.wagesDue, 0);
  assert.equal(reloaded.state.materials, postCaptureMaterials + 1440);
  assert.equal(reloaded.state.money, 40);
  assert.equal(reloaded.state.wageDebt, 0);
});

test('A19 新档正常阅读与操作节奏全路径（A01→A04→A05→A06→A07→A08→A10）不因工资卡死', () => {
  const t0 = 1_700_000_000_000;
  const s = newGame(t0);
  const log: Array<{ step: string; sec: number; money: number; debt: number; workers: number }> = [];
  const snap = (step: string) =>
    log.push({
      step,
      sec: Math.round(s.clockMs / 1000),
      money: s.money,
      debt: s.wageDebt,
      workers: s.workers,
    });

  // 1. A01：阅读 15 秒后队长开机做首批 3 批手枪弹（90 秒完工 +40 任务金）
  advance(s, 15_000);
  assert.equal(act.assignCaptain(s, { kind: 'line', lineId: 'base' }).ok, true);
  assert.equal(act.setLineRecipe(s, 'base', 'pistol1').ok, true);
  assert.equal(act.setLineActive(s, 'base', true).ok, true);
  advance(s, 90_000);
  assert.equal(s.money, 0);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(act.claimFirstAmmoTask(s).ok, true);
  assert.equal(s.money, 40);
  assert.equal(s.ammo.pistol1, 36);

  assert.equal(act.setLineActive(s, 'base', false).ok, true);
  snap('A01 首批完工');

  // 2. A04：阅读 20 秒，招募第 1 名普通队员（−6 → 34 金），派往教学残骸
  advance(s, 20_000);
  assert.equal(act.recruit(s).ok, true);
  snap('A04 招第1人');
  advance(s, 15_000); // 配装阅读 15 秒
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]).ok, true);
  advance(s, 10_000); // A05 教学残骸 10 秒首探完成
  assert.equal(s.world.tutorialWreckClaimed, true);
  snap('A05 首探返航');

  // 3. A06：阅读 20 秒，研究整备台（−4）、部署整备台（Ⅱ级上限5）、拆一修一（−4）
  advance(s, 20_000);
  assert.equal(act.researchWorkbench(s).ok, true);
  assert.equal(act.deployWorkbench(s).ok, true);
  assert.equal(act.dismantleWeapon(s, 'damaged_weapon').ok, true);
  assert.equal(act.repairTutorialRifle(s).ok, true);
  snap('A06 修好AK-47');

  // 4. 购买一级步枪弹配方（−8），队长开机造首批步枪弹（45 秒）
  advance(s, 15_000);
  assert.equal(act.buyRecipe(s, 'rifle1').ok, true);
  snap('A06 购步枪配方');
  assert.equal(act.setLineRecipe(s, 'base', 'rifle1').ok, true);
  assert.equal(act.setLineActive(s, 'base', true).ok, true);
  advance(s, 45_000);
  assert.equal(s.ammo.rifle1, 12);
  assert.equal(act.buyMaterials(s, 3).ok, true);
  advance(s, 45_000);
  assert.equal(s.ammo.rifle1, 24);

  // 5. 核心技师暂转代加工补现金流缓冲，补招第 2 名普通队员（−6），派双人攻打沿岸回收场
  assert.equal(act.assignCaptain(s, { kind: 'contract' }).ok, true);
  advance(s, 30_000);
  assert.equal(act.recruit(s).ok, true);
  snap('A06 补招第2人');
  advance(s, 20_000);
  assert.equal(
    act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, [
      { weapon: 'pistol', ammo: 12 },
      { weapon: 'ak47', ammo: 24 },
    ]).ok,
    true,
  );

  // 6. A07/A08：真实走位入圈（验证双人编队错位不重叠）并集火占点 20 秒胜利
  const b = s.activeBattle!;
  act.startBattlePhase(b);
  commandMove(b, BATTLE.captureCircle.x, BATTLE.captureCircle.y);
  let battleElapsedMs = 0;
  for (let i = 0; i < 60 && !b.outcome; i++) {
    const aliveEnemy = b.enemies.find((e) => e.alive);
    if (aliveEnemy && b.captureMs < 18_000) {
      commandAttackEnemy(b, aliveEnemy.id);
    } else if (b.units.some((u) => u.alive && !u.moveTarget)) {
      commandMove(b, BATTLE.captureCircle.x, BATTLE.captureCircle.y);
    }
    stepBattle(b, 1_000);
    advance(s, 1_000);
    battleElapsedMs += 1_000;
  }
  assert.equal(b.outcome, 'victory', `A19 实战应稳定占点获胜（已耗时 ${battleElapsedMs}ms）`);
  // 校验双人编队防重叠分离生效
  const alive = b.units.filter((u) => u.alive);
  if (alive.length === 2) {
    const sep = Math.hypot(alive[0]!.x - alive[1]!.x, alive[0]!.y - alive[1]!.y);
    assert.ok(sep >= 0.9, `双人编队应保持可见间距防重叠，实际 ${sep.toFixed(2)}`);
  }
  const settled = act.settleActiveBattle(s);
  assert.ok(settled && settled.capturedControl);
  snap('A08 占领胜利');

  // 7. A10：占领后满 1 分钟自动收到首批 3 份周期原料
  const matBefore = s.materials;
  const rYield = advance(s, MINUTE_MS);
  assert.equal(rYield.resourceMaterialsGained, 3);
  assert.ok(s.materials >= matBefore + 3 || s.lines[0]!.stations.some((st) => st !== null));
  snap('A10 首次周期入库');

  // 核心结论：全流程欠薪始终为 0，余额始终 > 0，从未卡死或被迫挂机还薪
  const minMoney = Math.min(...log.map((x) => x.money));
  assert.equal(s.wageDebt, 0, `A19 全路径欠薪必须为 0：${JSON.stringify(log)}`);
  assert.ok(minMoney >= 5, `A19 全路径最低余额应留足安全余量，实际最低 ${minMoney}：${JSON.stringify(log)}`);
  assert.equal(s.mechanicLevel, 3);
  assert.equal(s.workers, 2);
});
