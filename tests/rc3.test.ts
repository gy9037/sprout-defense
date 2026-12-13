// 首测 RC3 核心规则自动化测试：
// 1) 安排人手自动开工（Bug#1）
// 2) 产线缺料自动买料 & 自动卖弹保留阈值
// 3) 24 小时自然日分弹种独立分段累进阶梯收购与跨日重置
// 4) 高人力上限 5/8/12/18、统一工资、免费遣散闲置人员
// 5) 离线盈利正常结算（8h 上限）vs 离线亏损冻结保护（0 收益 0 扣薪），且在线照常扣薪
// 6) 废料场 6 守军（4 巡逻 + 2 增援）持久消耗、强退回滚不留击杀、每小时恢复 1 只（先补巢穴再补巡逻）
import assert from 'node:assert/strict';
import test from 'node:test';
import * as act from '../src/core/actions.ts';
import { BATTLE, MAP_TILE_IDS, MINUTE_MS, OFFLINE_CAP_MS } from '../src/core/config.ts';
import { evaluateOfflineProfitability } from '../src/core/preview.ts';
import { loadAndSync, register, save, type KV } from '../src/core/save.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import { idleWorkers, newGame } from '../src/core/state.ts';
import { findTile } from '../src/core/world.ts';

function memKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

test('RC3 Bug#1 安排人手自动开工：已选配方且未运行时 +1 人立即开工，仅手动点暂停才停工', () => {
  const s = newGame(0);
  s.workers = 1;
  s.materials = 4;
  s.captain = { kind: 'idle' };
  assert.equal(act.setLineRecipe(s, 'base', 'pistol1').ok, true);
  assert.equal(s.lines[0]!.active, false);

  // 通过 setLineStaff(+1) 派人 -> 自动开工并扣料进入工位 0
  assert.equal(act.setLineStaff(s, 'base', 1).ok, true);
  assert.equal(s.lines[0]!.active, true);
  assert.equal(s.materials, 2);
  assert.ok(s.lines[0]!.stations[0], '派人后立即开工进入领料工位');

  // 手动点暂停停工
  assert.equal(act.setLineActive(s, 'base', false).ok, true);
  assert.equal(s.lines[0]!.active, false);

  // 再通过 addLineWorkforce(+1) 派入核心技师 -> 自动重新开工
  assert.equal(act.addLineWorkforce(s, 'base').ok, true);
  assert.equal(s.lines[0]!.active, true);
});

test('RC3 产线自动买料与自动卖弹（保留阈值）：缺料有钱自动买料、没钱静默等待；超阈值自动按阶梯价卖出', () => {
  const s = newGame(0);
  s.captain = { kind: 'line', lineId: 'base' };
  s.materials = 0;
  s.money = 2; // 不够 2 份原料（需 4 金）
  assert.equal(act.selectLineRecipeAuto(s, 'base', 'pistol1').ok, true);
  assert.equal(act.setLineAutomation(s, 'base', { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 24 }).ok, true);

  // 金币不足时静默等待不报错
  advance(s, 30_000);
  assert.equal(s.money, 2);
  assert.equal(s.ammo.pistol1, 0);

  // 补足金币至 12 金并已有 24 发库存 -> 自动买 2 份原料（-4 金）→ 30 秒完工 12 发（超出 24 保留阈值）→ 自动卖 1 批（+8 金）+ 首次制弹任务 +40 金
  s.money = 12;
  s.ammo.pistol1 = 24;
  s.flags.firstAmmoTaskPaid = true; // 排除首次任务金干扰，纯测自动买卖
  const rep = advance(s, 30_000);
  assert.equal(rep.autoBoughtMaterials, 4, '完工后立即再买下一批原料（共 2 批 × 2 = 4 份）');
  assert.equal(rep.autoSoldBatches.pistol1, 1);
  assert.equal(rep.autoSoldIncome, 8);
  assert.equal(s.ammo.pistol1, 24, '严格保留 24 发阈值');
  // 资金账：12 - 4(首批料) + 8(卖首批) - 4(次批料) = 12
  assert.equal(s.money, 12);
});

test('RC3 24 小时自然日分弹种独立分段累进阶梯收购与跨日重置', () => {
  const day1 = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const day2 = new Date(2026, 11, 14, 0, 1, 0).getTime();
  const s = newGame(day1);
  s.money = 0;
  s.ammo.pistol1 = 1600 * 12;
  s.ammo.rifle1 = 1500 * 12;

  // 手枪弹跨档累进测试：先卖 598 批（全 8 金）
  const r1 = act.sellAmmoBatches(s, 'pistol1', 598, day1);
  assert.equal(r1.ok, true);
  if (r1.ok) assert.equal(r1.revenue, 598 * 8);

  // 再卖 5 批：前 2 批按 8 金，后 3 批按 6 金 = 16 + 18 = 34 金
  const qCross = act.quoteAmmoSale(s, 'pistol1', 5, day1);
  assert.equal(qCross.totalRevenue, 2 * 8 + 3 * 6);
  const r2 = act.sellAmmoBatches(s, 'pistol1', 5, day1);
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.revenue, 34);

  // 步枪弹完全独立计数：此时仍处于第 1 档 11 金/批
  const rfInfo = act.getAmmoSellTierInfo(s, 'rifle1', day1);
  assert.equal(rfInfo.tierIndex, 1);
  assert.equal(rfInfo.unitPrice, 11);
  assert.equal(rfInfo.remainingInTier, 600);

  // 步枪弹一次性卖 1405 批：600×11 + 800×9 + 5×8 = 6600 + 7200 + 40 = 13840
  const rfRes = act.sellAmmoBatches(s, 'rifle1', 1405, day1);
  assert.equal(rfRes.ok, true);
  if (rfRes.ok) assert.equal(rfRes.revenue, 600 * 11 + 800 * 9 + 5 * 8);
  const rfFloor = act.getAmmoSellTierInfo(s, 'rifle1', day1);
  assert.equal(rfFloor.tierIndex, 3);
  assert.equal(rfFloor.unitPrice, 8, '步枪弹兜底 8 金/批，扣 6 金原料 + 1 金人工仍净赚 +1 金');

  // 跨自然日 00:00 自动重置回第 1 档
  const nextDayPistol = act.getAmmoSellTierInfo(s, 'pistol1', day2);
  const nextDayRifle = act.getAmmoSellTierInfo(s, 'rifle1', day2);
  assert.equal(nextDayPistol.tierIndex, 1);
  assert.equal(nextDayPistol.unitPrice, 8);
  assert.equal(nextDayPistol.soldToday, 0);
  assert.equal(nextDayRifle.tierIndex, 1);
  assert.equal(nextDayRifle.unitPrice, 11);
});

test('RC3 人力上限 5/8/12/18、统一工资与免费遣散闲置人员', () => {
  const s = newGame(0);
  s.mechanicLevel = 1;
  assert.equal(act.workerCap(s), 5);
  s.mechanicLevel = 2;
  assert.equal(act.workerCap(s), 8);
  s.mechanicLevel = 3;
  assert.equal(act.workerCap(s), 12);
  s.mechanicLevel = 4;
  assert.equal(act.workerCap(s), 18);

  // 招募 2 人，1 人派上产线、1 人闲置；遣散闲置人员免费且只遣散闲置工
  s.mechanicLevel = 1;
  s.money = 100;
  assert.equal(act.recruit(s).ok, true);
  assert.equal(act.recruit(s).ok, true);
  assert.equal(act.setLineStaff(s, 'base', 1).ok, true);
  assert.equal(idleWorkers(s), 1);

  const moneyBefore = s.money;
  assert.equal(act.dismissIdleWorker(s, 1).ok, true);
  assert.equal(s.money, moneyBefore, '遣散闲置人员免费');
  assert.equal(s.workers, 1);
  assert.equal(idleWorkers(s), 0);
  assert.equal(act.dismissIdleWorker(s, 1).ok, false, '产线在岗人员不可被闲置遣散');
});

test('RC3 离线亏损冻结保护 vs 离线盈利正常结算（且在线照常扣薪）', () => {
  const kv = memKV();
  const t0 = 1_700_000_000_000;

  // 1. 净亏损场景（产出 0 < 工资 2）：离线 9 小时直接锁定冻结（0 收益、0 扣薪）
  const loss = register(kv, t0);
  loss.workers = 2;
  loss.money = 100;
  assert.equal(evaluateOfflineProfitability(loss).isLoss, true);
  save(kv, loss);

  const loadedLoss = loadAndSync(kv, t0 + 9 * 3_600_000)!;
  assert.equal(loadedLoss.report.offlineFrozenForLoss, true);
  assert.equal(loadedLoss.report.wagesDue, 0);
  assert.equal(loadedLoss.report.wagesPaid, 0);
  assert.equal(loadedLoss.report.income, 0);
  assert.equal(loadedLoss.state.money, 100, '离线冻结保持离线前金币不变');
  assert.equal(loadedLoss.state.workers, 2, '离线冻结不遣散人力');

  // 在线推进 1 分钟照常实扣工资（不冻结）
  const onlineRep = advance(loadedLoss.state, MINUTE_MS);
  assert.equal(onlineRep.wagesPaid, 2);
  assert.equal(loadedLoss.state.money, 98);

  // 2. 临界亏损场景（例如：代加工 4 + 资源点 6 = 10 金/分 < 11 人 11 金/分）-> 同样触发离线冻结
  const edgeLoss = register(kv, t0);
  edgeLoss.mechanicLevel = 3;
  edgeLoss.workers = 11;
  edgeLoss.money = 500;
  edgeLoss.captain = { kind: 'contract' }; // +4 金/分
  const yard = findTile(edgeLoss.world, MAP_TILE_IDS.salvageYard)!;
  yard.resourcePoint!.owner = 'player'; // +3 料/分 = +6 金/分，总 10 < 11
  yard.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(evaluateOfflineProfitability(edgeLoss).isLoss, true);
  const edgeRep = syncToReal(edgeLoss, t0 + 2 * 3_600_000);
  assert.equal(edgeRep.offlineFrozenForLoss, true);
  assert.equal(edgeLoss.money, 500);

  // 3. 净盈利场景（资源点 +6 金/分 >= 2 人 2 金/分）：正常结算并保留 8 小时上限
  const profit = register(kv, t0);
  profit.workers = 2;
  profit.money = 1000;
  const yardP = findTile(profit.world, MAP_TILE_IDS.salvageYard)!;
  yardP.resourcePoint!.owner = 'player';
  yardP.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(evaluateOfflineProfitability(profit).isLoss, false);
  const profRep = syncToReal(profit, t0 + 9 * 3_600_000);
  assert.equal(profRep.offlineFrozenForLoss, false);
  assert.equal(profRep.elapsedMs, OFFLINE_CAP_MS);
  assert.equal(profRep.resourceMaterialsGained, 1440);
  assert.equal(profRep.wagesPaid, 960);
  assert.equal(profit.money, 40);
});

test('RC3 废料场 6 守军持久消耗、强退回滚不留击杀、每小时恢复 1 只（先补巢穴再补巡逻）', () => {
  const s = newGame(0);
  s.workers = 2;
  s.pistols = 1;
  s.rifles = 1;
  s.ammo.pistol1 = 24;
  s.ammo.rifle1 = 24;
  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)!;
  assert.equal(yard.resourcePoint!.garrisonMax, 6);
  assert.equal(yard.resourcePoint!.patrolAlive, 4);
  assert.equal(yard.resourcePoint!.nestAlive, 2);
  assert.equal(yard.resourcePoint!.garrisonAlive, 6);

  const pair = [
    { weapon: 'pistol' as const, ammo: 12 },
    { weapon: 'ak47' as const, ammo: 12 },
  ];

  // 1. 强退/刷新回滚：击杀 2 只后中途强退，守军严格保持 6/6 不持久化
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, pair).ok, true);
  const bAbort = s.activeBattle!;
  assert.equal(bAbort.enemies.length, 4);
  assert.equal(bAbort.reinforcementsRemaining, 2);
  bAbort.enemies[0]!.alive = false;
  bAbort.enemies[1]!.alive = false;
  bAbort.enemiesKilled = 2;
  assert.equal(act.abortActiveBattle(s).ok, true);
  assert.equal(yard.resourcePoint!.garrisonAlive, 6, '中途强退不保留击杀进度');
  assert.equal(yard.resourcePoint!.patrolAlive, 4);
  assert.equal(yard.resourcePoint!.nestAlive, 2);

  // 2. 正式撤退结算：击杀 2 只巡逻怪 + 1 只增援怪 -> 剩余 3/6（2 巡逻 + 1 巢穴）写回节点
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, pair).ok, true);
  const bRet = s.activeBattle!;
  bRet.enemies[0]!.alive = false;
  bRet.enemies[1]!.alive = false;
  bRet.reinforcementsRemaining = 1; // 模拟已刷并击杀 1 只巢穴增援，余 1 只
  bRet.enemiesKilled = 3;
  bRet.outcome = 'retreat';
  const res = act.settleActiveBattle(s)!;
  assert.equal(res.enemiesKilled, 3);
  assert.equal(res.remainingGarrison, 3);
  assert.equal(yard.resourcePoint!.patrolAlive, 2);
  assert.equal(yard.resourcePoint!.nestAlive, 1);
  assert.equal(yard.resourcePoint!.garrisonAlive, 3);

  // 3. 再次进攻：只面对剩余 2 只巡逻怪 + 1 只巢穴增援
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, pair).ok, true);
  assert.equal(s.activeBattle!.enemies.length, 2);
  assert.equal(s.activeBattle!.reinforcementsRemaining, 1);
  assert.equal(act.abortActiveBattle(s).ok, true);

  // 4. 每小时恢复 1 只（优先补增援巢穴、再补巡逻守军，上限 6 只）
  s.workers = 0; // 免受工资干扰
  const rep1h = advance(s, BATTLE.garrisonRegenIntervalMs);
  assert.equal(rep1h.garrisonRecovered, 1);
  assert.equal(yard.resourcePoint!.nestAlive, 2, '第 1 小时优先补满增援巢穴 1→2');
  assert.equal(yard.resourcePoint!.patrolAlive, 2);
  assert.equal(yard.resourcePoint!.garrisonAlive, 4);

  const rep2h = advance(s, 2 * BATTLE.garrisonRegenIntervalMs);
  assert.equal(rep2h.garrisonRecovered, 2);
  assert.equal(yard.resourcePoint!.patrolAlive, 4, '后续 2 小时补满巡逻守军 2→4');
  assert.equal(yard.resourcePoint!.garrisonAlive, 6);
  assert.equal(yard.resourcePoint!.garrisonRegenMs, 0);
});
