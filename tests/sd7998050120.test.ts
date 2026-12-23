import test from 'node:test';
import assert from 'node:assert/strict';
import { newGame } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import {
  evaluateWorkshopForecast,
  placeWorkshopCell,
  setPressAutomation,
  setPressRecipe,
  setPressStaff,
} from '../src/core/workshopGrid.ts';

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
  const t0 = new Date(2026, 11, 23, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.guideSkipped = true;
  s.flags.firstAmmoTaskPaid = true;
  s.learned.rifle1 = true;
  s.workers = opts.workers ?? 0;

  s.workshop.layout['1,1'] = { type: 'splitter', dir: 0 };
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);

  setPressRecipe(s, '2,0', opts.recipe1 ?? 'pistol1');
  setPressRecipe(s, '2,1', opts.recipe2 ?? 'rifle1');
  if (opts.staff1 !== undefined) setPressStaff(s, '2,0', opts.staff1);
  if (opts.staff2 !== undefined) setPressStaff(s, '2,1', opts.staff2);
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

function assertReloadForecastMatches(s: ReturnType<typeof newGame>, t0: number, label: string) {
  const before = evaluateWorkshopForecast(s, t0);
  const reloaded = deserialize(serialize(s))!;
  const after = evaluateWorkshopForecast(reloaded, t0);
  assert.equal(after.supplyStatus, before.supplyStatus, `${label}: supplyStatus 重载应一致`);
  assert.equal(after.supplyNote, before.supplyNote, `${label}: supplyNote 重载应一致`);
  assert.equal(after.netGoldPerMin, before.netGoldPerMin, `${label}: netGoldPerMin 重载应一致`);
  return before;
}

test('SD-7998050120 ① 双台交换配方后：报价 6 金与实际首扣 6 金一致且重载一致', () => {
  const { s, t0 } = buildDualPressState({
    money: 8,
    materials: 0,
    recipe1: 'rifle1',
    recipe2: 'pistol1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: true,
    autoSell2: false,
    workers: 2,
    staff1: 1,
    staff2: 1,
  });

  const f0 = assertReloadForecastMatches(s, t0, '①-t=0s');
  assert.equal(f0.supplyStatus, 'low_cash');
  assert.match(f0.supplyNote ?? '', /可支付下一笔补料（6 金）/);
  assert.doesNotMatch(f0.supplyNote ?? '', /4 金/);

  const r1 = advance(s, 1000);
  assert.equal(r1.autoBoughtMaterials, 3);
  assert.equal(r1.autoSpentMoney, 6);
  assert.equal(s.money, 2);

  const f1 = assertReloadForecastMatches(s, t0, '①-t=1s');
  assert.equal(f1.supplyStatus, 'low_cash');
  assert.match(f1.supplyNote ?? '', /当前有在制批，但余额不足以支付下一笔补料（需 4 金）/);
});

test('SD-7998050120 ② 原配方关下台直售 16 金：t=1s 预报 6 金与 t=3s 实扣 6 金逐秒吻合', () => {
  const { s, t0 } = buildDualPressState({
    money: 16,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: true,
    autoSell2: false,
    workers: 2,
    staff1: 1,
    staff2: 1,
  });

  const f0 = assertReloadForecastMatches(s, t0, '②-t=0s');
  assert.match(f0.supplyNote ?? '', /可支付下一笔补料（4 金）/);

  const r01 = advance(s, 1000);
  assert.equal(r01.autoSpentMoney, 4);
  assert.equal(s.money, 12);

  const f1 = assertReloadForecastMatches(s, t0, '②-t=1s');
  assert.match(f1.supplyNote ?? '', /当前有在制批且余额可支付下一笔补料（6 金）/);
  const r12 = advance(s, 1000);
  assert.equal(r12.autoSpentMoney, 0);

  const f2 = assertReloadForecastMatches(s, t0, '②-t=2s');
  assert.match(f2.supplyNote ?? '', /当前有在制批且余额可支付下一笔补料（6 金）/);
  const r23 = advance(s, 1000);
  assert.equal(r23.autoBoughtMaterials, 3);
  assert.equal(r23.autoSpentMoney, 6);
  assert.equal(s.money, 6);

  const f3 = assertReloadForecastMatches(s, t0, '②-t=3s');
  assert.match(f3.supplyNote ?? '', /当前有在制批且余额可支付下一笔补料（4 金）/);
  advance(s, 2000);
  const r56 = advance(s, 1000);
  assert.equal(r56.autoSpentMoney, 4);
  assert.equal(s.money, 2);

  const f6 = assertReloadForecastMatches(s, t0, '②-t=6s');
  assert.match(f6.supplyNote ?? '', /当前有在制批，但余额不足以支付下一笔补料（需 4 金）/);
});

test('SD-7998050120 ③ 12 金关双买至 t=58s 开启：t=59s 结合发薪预报薪后仍可支付（2人6金 / 4人4金）', () => {
  // workers=2：t=58s 扣 4 -> 8；t=60s 发薪 2 -> 6；t=61s 实扣 6 -> 0
  const c2 = buildDualPressState({
    money: 12,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: false,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
    workers: 2,
    staff1: 1,
    staff2: 1,
  });
  advance(c2.s, 58_000);
  setPressAutomation(c2.s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
  setPressAutomation(c2.s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false });

  assert.match(assertReloadForecastMatches(c2.s, c2.t0, '③-w2-t=58s').supplyNote ?? '', /可支付下一笔补料（4 金）/);
  assert.equal(advance(c2.s, 1000).autoSpentMoney, 4);
  assert.equal(c2.s.money, 8);

  const f59w2 = assertReloadForecastMatches(c2.s, c2.t0, '③-w2-t=59s');
  assert.match(f59w2.supplyNote ?? '', /扣薪后仍可支付下一笔补料（6 金）/);
  assert.equal(advance(c2.s, 1000).wagesPaid, 2);
  assert.equal(c2.s.money, 6);
  const r61w2 = advance(c2.s, 1000);
  assert.equal(r61w2.autoSpentMoney, 6);
  assert.equal(c2.s.money, 0);

  // workers=4：t=58s 扣 4 -> 8；t=60s 发薪 4 -> 4；t=61s 实扣 4（2料） -> 0
  const c4 = buildDualPressState({
    money: 12,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: false,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
    workers: 4,
    staff1: 1,
    staff2: 1,
  });
  advance(c4.s, 58_000);
  setPressAutomation(c4.s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
  setPressAutomation(c4.s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false });

  assert.equal(advance(c4.s, 1000).autoSpentMoney, 4);
  assert.equal(c4.s.money, 8);

  const f59w4 = assertReloadForecastMatches(c4.s, c4.t0, '③-w4-t=59s');
  assert.match(f59w4.supplyNote ?? '', /扣薪后仍可支付下一笔补料（4 金）/);
  assert.equal(advance(c4.s, 1000).wagesPaid, 4);
  assert.equal(c4.s.money, 4);
  const r61w4 = advance(c4.s, 1000);
  assert.equal(r61w4.autoBoughtMaterials, 2);
  assert.equal(r61w4.autoSpentMoney, 4);
  assert.equal(c4.s.money, 0);
});

test('SD-7998050120 ④ 顺延：装料在制占用下准确预报顺延后的下一笔扣费', () => {
  const { s, t0 } = buildDualPressState({
    money: 12,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: true,
    autoSell2: false,
    workers: 2,
    staff1: 1,
    staff2: 1,
  });

  // t=0->1s 开启第一批手枪弹（扣 4 余 8），装料台仍在制
  assert.equal(advance(s, 1000).autoSpentMoney, 4);
  const f1 = assertReloadForecastMatches(s, t0, '④-顺延-t=1s');
  assert.equal(f1.supplyStatus, 'low_cash');
  assert.match(f1.supplyNote ?? '', /当前有在制批且余额可支付下一笔补料（6 金）/);

  // 顺延期间 1->2s 不扣费，直到 2->3s 才实际扣 6 金
  assert.equal(advance(s, 1000).autoSpentMoney, 0);
  const r23 = advance(s, 1000);
  assert.equal(r23.autoSpentMoney, 6);
  assert.equal(s.money, 2);
});

test('SD-7998050120 ⑤ 库存足：余料足够开下一批时提示库存够用而非误报扣金', () => {
  const { s, t0 } = buildDualPressState({
    money: 0,
    materials: 5,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: true,
    autoSell2: false,
    workers: 2,
    staff1: 1,
    staff2: 1,
  });

  const f0 = assertReloadForecastMatches(s, t0, '⑤-库存足');
  assert.equal(f0.supplyStatus, 'low_cash');
  assert.match(f0.supplyNote ?? '', /下一批原料（库存够用）/);
});

test('SD-7998050120 ⑥ 错相：双台交替相位推进中每笔报价与下一实扣严格吻合', () => {
  const { s, t0 } = buildDualPressState({
    money: 16,
    materials: 0,
    recipe1: 'rifle1',
    recipe2: 'pistol1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: true,
    autoSell2: false,
    workers: 1,
    staff1: 1,
    staff2: 1,
  });

  // t=0->1s rifle1 扣 6 余 10
  assert.match(assertReloadForecastMatches(s, t0, '⑥-t=0s').supplyNote ?? '', /6 金/);
  assert.equal(advance(s, 1000).autoSpentMoney, 6);
  assert.equal(s.money, 10);

  // t=1->3s pistol1 扣 4 余 6
  assert.match(assertReloadForecastMatches(s, t0, '⑥-t=1s').supplyNote ?? '', /4 金/);
  advance(s, 1000);
  const r23 = advance(s, 1000);
  assert.equal(r23.autoSpentMoney, 4);
  assert.equal(s.money, 6);

  // t=3->6s rifle1 扣 6 余 0
  assert.match(assertReloadForecastMatches(s, t0, '⑥-t=3s').supplyNote ?? '', /6 金/);
  advance(s, 2000);
  const r56 = advance(s, 1000);
  assert.equal(r56.autoSpentMoney, 6);
  assert.equal(s.money, 0);
});

test('SD-7998050120 ⑦ 薪后刚够：发薪前 1 秒余 8 金薪 4 金，薪后恰余 4 金仍可支付下一笔补料', () => {
  const { s, t0 } = buildDualPressState({
    money: 12,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'pistol1',
    autoBuy1: false,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
    workers: 4,
    staff1: 1,
    staff2: 1,
  });
  advance(s, 58_000);
  setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
  setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false });
  assert.equal(advance(s, 1000).autoSpentMoney, 4);
  assert.equal(s.money, 8);

  const f59 = assertReloadForecastMatches(s, t0, '⑦-薪后刚够-t=59s');
  assert.match(f59.supplyNote ?? '', /扣薪后仍可支付下一笔补料（4 金）/);
  assert.equal(advance(s, 1000).wagesPaid, 4);
  assert.equal(s.money, 4);
  const r61 = advance(s, 1000);
  assert.equal(r61.autoSpentMoney, 4);
  assert.equal(s.money, 0);
});

test('SD-7998050120 ⑧ 薪后不足：发薪前 1 秒余 6 金薪 4 金，薪后余 2 金明确报扣薪后余额不足', () => {
  const { s, t0 } = buildDualPressState({
    money: 10,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'pistol1',
    autoBuy1: false,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
    workers: 4,
    staff1: 1,
    staff2: 1,
  });
  advance(s, 58_000);
  setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
  setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false });
  assert.equal(advance(s, 1000).autoSpentMoney, 4);
  assert.equal(s.money, 6);

  const f59 = assertReloadForecastMatches(s, t0, '⑧-薪后不足-t=59s');
  assert.equal(f59.supplyStatus, 'low_cash');
  assert.match(f59.supplyNote ?? '', /扣薪后余额不足以支付下一笔补料（需 4 金）/);

  assert.equal(advance(s, 1000).wagesPaid, 4);
  assert.equal(s.money, 2);
  const r61 = advance(s, 1000);
  assert.equal(r61.autoSpentMoney, 0);
});
