import test from 'node:test';
import assert from 'node:assert/strict';
import { MINUTE_MS, RECIPES } from '../src/core/config.ts';
import { newGame } from '../src/core/state.ts';
import { collectPressReturnStatuses, syncToReal } from '../src/core/sim.ts';
import { loadAndSync, save, type KV } from '../src/core/save.ts';
import {
  placeWorkshopCell,
  setPressAutomation,
  setPressRecipe,
  setPressStaff,
} from '../src/core/workshopGrid.ts';

function memKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => {
      m.set(k, v);
    },
    removeItem: (k) => {
      m.delete(k);
    },
  };
}

function buildDualPressState(opts: {
  money: number;
  materials: number;
  recipe1?: 'pistol1' | 'rifle1';
  recipe2?: 'pistol1' | 'rifle1';
  autoBuy1?: boolean;
  autoSell1?: boolean;
  autoBuy2?: boolean;
  autoSell2?: boolean;
  workers?: number;
  staff1?: number;
  staff2?: number;
}) {
  const t0 = new Date(2026, 11, 29, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.guideSkipped = true;
  s.flags.firstAmmoTaskPaid = true;
  s.learned.rifle1 = true;
  s.workers = opts.workers ?? 2;

  // (0,1) loader -> (1,1) splitter -> upper (1,0)->(2,0)->(3,0)->(4,0) & lower (2,1)->(3,1)->(4,1)
  s.workshop.layout['1,1'] = { type: 'splitter', dir: 0 };
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);

  setPressRecipe(s, '2,0', opts.recipe1 ?? 'pistol1');
  setPressRecipe(s, '2,1', opts.recipe2 ?? 'rifle1');
  setPressStaff(s, '2,0', opts.staff1 ?? 1);
  setPressStaff(s, '2,1', opts.staff2 ?? 1);
  setPressAutomation(s, '2,0', {
    autoBuyMaterials: opts.autoBuy1 ?? true,
    autoSellAmmo: opts.autoSell1 ?? false,
  });
  setPressAutomation(s, '2,1', {
    autoBuyMaterials: opts.autoBuy2 ?? true,
    autoSellAmmo: opts.autoSell2 ?? false,
  });

  s.money = opts.money;
  s.materials = opts.materials;
  return { s, t0 };
}

function assertConservation(r: ReturnType<typeof syncToReal>) {
  // 资金守恒（非冻结时）：分项收入 === income，且 income - (autoSpentMoney + wagesPaid) === endMoney - startMoney
  const incSum = r.autoSoldIncome + r.contractIncome + r.resourceMoneyGained + r.taskRewardIncome;
  assert.equal(incSum, r.income, '分项收入之和必须等于总收入');
  if (!r.offlineFrozenForLoss) {
    assert.equal(
      r.income - (r.autoSpentMoney + r.wagesPaid),
      r.endMoney - r.startMoney,
      '现金收入 - 支出必须等于余额净变化',
    );
  }
  // 弹药守恒：各弹种 完工批数 × roundsPerBatch === ammoProduced，且 生产 - 直售 === 净入库
  let totalBatches = 0;
  for (const rec of ['pistol1', 'rifle1'] as const) {
    const b = r.batchesCompletedByRecipe[rec] ?? 0;
    totalBatches += b;
    assert.equal(b * RECIPES[rec].roundsPerBatch, r.ammoProduced[rec], `${rec} 完工批数必须与产出一致`);
    assert.equal(
      r.ammoProduced[rec] - r.autoSoldRounds[rec],
      r.endAmmo[rec] - r.startAmmo[rec],
      `${rec} 生产 - 直售必须等于净入库`,
    );
  }
  assert.equal(totalBatches, r.batchesCompleted, '分弹种批数之和必须等于总完工批数');
}

test('#21-1 混开互换：两台分别开关自动买卖，互换后会计守恒且按台位标出自动买料状态', () => {
  // 方向 A：(2,0) 买开卖关；(2,1) 买关卖开
  const a = buildDualPressState({
    money: 200,
    materials: 60,
    recipe1: 'pistol1',
    recipe2: 'pistol1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: true,
  });
  const ra = syncToReal(a.s, a.t0 + 2 * MINUTE_MS, { isOffline: true });
  assertConservation(ra);
  assert.equal(ra.offlineFrozenForLoss, false);
  const stA1 = ra.pressReturnStatuses.find((x) => x.cellId === '2,0');
  const stA2 = ra.pressReturnStatuses.find((x) => x.cellId === '2,1');
  assert.ok(stA1 && stA2);
  assert.equal(stA1.autoBuyMaterials, true);
  assert.equal(stA2.autoBuyMaterials, false);

  // 方向 B 互换：(2,0) 买关卖开；(2,1) 买开卖关
  const b = buildDualPressState({
    money: 200,
    materials: 60,
    recipe1: 'pistol1',
    recipe2: 'pistol1',
    autoBuy1: false,
    autoSell1: true,
    autoBuy2: true,
    autoSell2: false,
  });
  const rb = syncToReal(b.s, b.t0 + 2 * MINUTE_MS, { isOffline: true });
  assertConservation(rb);
  assert.equal(rb.offlineFrozenForLoss, false);
  const stB1 = rb.pressReturnStatuses.find((x) => x.cellId === '2,0');
  const stB2 = rb.pressReturnStatuses.find((x) => x.cellId === '2,1');
  assert.ok(stB1 && stB2);
  assert.equal(stB1.autoBuyMaterials, false);
  assert.equal(stB2.autoBuyMaterials, true);
});

test('#21-2 全开关：全开自动买卖盈利推进与全关自动买卖零产停开', () => {
  // 全开
  const on = buildDualPressState({
    money: 100,
    materials: 10,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: true,
    autoSell1: true,
    autoBuy2: true,
    autoSell2: true,
  });
  const rOn = syncToReal(on.s, on.t0 + 2 * MINUTE_MS, { isOffline: true });
  assertConservation(rOn);
  assert.equal(rOn.offlineFrozenForLoss, false);
  assert.ok(rOn.batchesCompleted > 0);
  assert.ok(rOn.autoSoldIncome > 0);
  assert.equal(rOn.endAmmo.pistol1 - rOn.startAmmo.pistol1, 0, '全开直售净入库应为 0');
  assert.equal(rOn.endAmmo.rifle1 - rOn.startAmmo.rifle1, 0, '全开直售净入库应为 0');
  assert.ok(rOn.pressReturnStatuses.every((st) => st.autoBuyMaterials === true));

  // 全关（0 料无买料）
  const off = buildDualPressState({
    money: 50,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: false,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
  });
  const rOff = syncToReal(off.s, off.t0 + 2 * MINUTE_MS, { isOffline: true });
  assertConservation(rOff);
  assert.equal(rOff.batchesCompleted, 0);
  assert.equal(rOff.batchesCompletedByRecipe.pistol1, 0);
  assert.equal(rOff.batchesCompletedByRecipe.rifle1, 0);
  assert.ok(rOff.pressReturnStatuses.every((st) => st.state === 'short_no_autobuy'));
  assert.equal(rOff.stopReasons.length, 1, '非冻结同因缺料只显示一次');
  assert.ok(rOff.stopReasons[0]!.includes('C1') && rOff.stopReasons[0]!.includes('C2') && rOff.stopReasons[0]!.includes('自动买料：关'));
});

test('#21-3 零产：余料充足但未完成首批时标为正常等料，不误报缺料停开', () => {
  const { s, t0 } = buildDualPressState({
    money: 100,
    materials: 10,
    recipe1: 'pistol1',
    recipe2: 'pistol1',
    autoBuy1: false,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
  });
  // 短时间推进 1 秒，尚未完工（零产），且余料充足 -> 正常等料不报停
  const r = syncToReal(s, t0 + 1000, { isOffline: false });
  assertConservation(r);
  assert.equal(r.batchesCompleted, 0);
  const statuses = collectPressReturnStatuses(s);
  assert.ok(statuses.every((st) => st.state === 'waiting' || st.state === 'running'));
  assert.equal(
    r.stopReasons.some((x) => x.includes('缺料') || x.includes('停开')),
    false,
    `余料充足等料不应报缺料停开，实际: ${r.stopReasons.join(' | ')}`,
  );
});

test('#21-4 双弹种：手枪弹与步枪弹同时生产时，按弹种独立统计批数/生产/直售/净入库', () => {
  const { s, t0 } = buildDualPressState({
    money: 200,
    materials: 10,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: true,
    autoSell1: true, // 手枪弹直售
    autoBuy2: true,
    autoSell2: false, // 步枪弹入库
  });
  const r = syncToReal(s, t0 + 3 * MINUTE_MS, { isOffline: true });
  assertConservation(r);
  assert.equal(r.offlineFrozenForLoss, false);
  assert.ok(r.batchesCompletedByRecipe.pistol1 > 0, '手枪弹应有完工批数');
  assert.ok(r.batchesCompletedByRecipe.rifle1 > 0, '步枪弹应有完工批数');
  assert.equal(r.autoSoldRounds.pistol1, r.ammoProduced.pistol1, '手枪弹应全部直售');
  assert.equal(r.endAmmo.pistol1 - r.startAmmo.pistol1, 0, '手枪弹净入库应为 0');
  assert.equal(r.autoSoldRounds.rifle1, 0, '步枪弹不应直售');
  assert.equal(r.endAmmo.rifle1 - r.startAmmo.rifle1, r.ammoProduced.rifle1, '步枪弹净入库应等于产量');
});

test('#21-5 欠薪：现金不足覆盖工资触发防亏保护，不扣款且不编造产量', () => {
  const { s, t0 } = buildDualPressState({
    money: 1,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'pistol1',
    autoBuy1: false,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
    workers: 2,
  });
  const r = syncToReal(s, t0 + 5 * MINUTE_MS, { isOffline: true });
  assert.equal(r.offlineFrozenForLoss, true);
  assert.equal(s.money, 1, '防亏冻结不得扣钱');
  assert.equal(r.batchesCompleted, 0);
  assert.equal(r.batchesCompletedByRecipe.pistol1, 0);
  assert.equal(r.batchesCompletedByRecipe.rifle1, 0);
  assert.ok(r.stopReasons.length > 0);
  assert.ok(r.pressReturnStatuses.length === 2);
});

test('#21-6 余额临界：恰好买不起下一批时区分「未开买料」与「自动买料开但金币不足」', () => {
  const { s, t0 } = buildDualPressState({
    money: 1, // 买 2 份料需 4 金，不足
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'pistol1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
  });
  const r = syncToReal(s, t0 + 2 * MINUTE_MS, { isOffline: true });
  assertConservation(r);
  const p1 = r.pressReturnStatuses.find((x) => x.cellId === '2,0');
  const p2 = r.pressReturnStatuses.find((x) => x.cellId === '2,1');
  assert.ok(p1 && p2);
  assert.equal(p1.state, 'short_no_money');
  assert.equal(p2.state, 'short_no_autobuy');
  assert.ok(r.stopReasons.some((x) => x.includes('加工台 (C1)') && x.includes('余额不足')));
  assert.ok(r.stopReasons.some((x) => x.includes('加工台 (C2)') && x.includes('自动买料：关')));
});

test('#21-7 跨发薪：离线跨越整分钟发薪时点，工资实付与产销现金流严格守恒', () => {
  const { s, t0 } = buildDualPressState({
    money: 50,
    materials: 20,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: true,
    autoSell1: true,
    autoBuy2: true,
    autoSell2: true,
    workers: 2,
  });
  // 从 :45 秒离开，跨越 2 个发薪整分点
  s.lastRealMs = t0 + 45_000;
  const r = syncToReal(s, t0 + 45_000 + 2 * MINUTE_MS, { isOffline: true });
  assertConservation(r);
  assert.equal(r.offlineFrozenForLoss, false);
  assert.ok(r.wagesPaid > 0, '跨发薪应有实际支付工资');
  assert.equal(r.debtAdded, 0, '盈利跨发薪不应欠薪');
});

test('#21-8 读档：经 save + loadAndSync 离线返回正常产出状态且二次读档幂等', () => {
  const kv = memKV();
  const { s, t0 } = buildDualPressState({
    money: 150,
    materials: 12,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: true,
    autoSell1: true,
    autoBuy2: false,
    autoSell2: false,
  });
  save(kv, s);

  const loaded1 = loadAndSync(kv, t0 + 2 * MINUTE_MS);
  assert.ok(loaded1);
  assertConservation(loaded1.report);
  assert.equal(loaded1.report.pressReturnStatuses.length, 2);
  assert.ok(loaded1.report.batchesCompleted > 0);
  const moneyAfter1 = loaded1.state.money;
  const ammoAfter1 = { ...loaded1.state.ammo };

  // 二次同刻读档幂等（不重复记账）
  const loaded2 = loadAndSync(kv, t0 + 2 * MINUTE_MS);
  assert.ok(loaded2);
  assert.equal(loaded2.report.batchesCompleted, 0);
  assert.equal(loaded2.state.money, moneyAfter1);
  assert.deepEqual(loaded2.state.ammo, ammoAfter1);
});
