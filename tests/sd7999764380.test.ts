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

function assertNoMutationAndReload(s: ReturnType<typeof newGame>, t0: number, label: string) {
  const beforeJson = serialize(s);
  const f = evaluateWorkshopForecast(s, t0);
  const afterJson = serialize(s);
  assert.equal(afterJson, beforeJson, `${label}: 预测绝不可修改状态`);

  const reloaded = deserialize(beforeJson)!;
  const fr = evaluateWorkshopForecast(reloaded, t0);
  assert.equal(fr.supplyStatus, f.supplyStatus, `${label}: supplyStatus 重载一致`);
  assert.equal(fr.supplyNote, f.supplyNote, `${label}: supplyNote 重载一致`);
  assert.deepEqual(fr.nextAutoBuy, f.nextAutoBuy, `${label}: nextAutoBuy 重载一致`);
  return f;
}

test('SD-7999764380 ① 余额为零（等待售弹回款）：显式标 awaitingSaleProceeds 且绝不报可支付', () => {
  const { s, t0 } = buildDualPressState({
    money: 0,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: false,
    autoSell1: true,
    autoBuy2: true,
    autoSell2: false,
    workers: 4,
    staff1: 1,
    staff2: 1,
  });
  s.workshop.layout['2,0']!.inProgress = true;
  s.workshop.layout['2,0']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['2,0']!.progressMs = 5000;

  const f = assertNoMutationAndReload(s, t0, '①-0g-等待售弹回款');
  assert.equal(f.supplyStatus, 'low_cash');
  assert.equal(f.nextAutoBuy?.awaitingSaleProceeds, true);
  assert.equal(f.nextAutoBuy?.affordable, false);
  assert.match(f.supplyNote ?? '', /等待售弹回款/);
  assert.doesNotMatch(f.supplyNote ?? '', /可支付|可续买/);
});

test('SD-7999764380 ② 第 59 秒余 6 金 vs 余 8 金：显式发薪因果字段与文案对比', () => {
  const setup59 = (money: number) => {
    const { s, t0 } = buildDualPressState({
      money,
      materials: 0,
      recipe1: 'pistol1',
      recipe2: 'rifle1',
      autoBuy1: false,
      autoBuy2: false,
      workers: 4,
      staff1: 1,
      staff2: 1,
    });
    advance(s, 58_000);
    setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
    setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false });
    advance(s, 1_000);
    s.money = money;
    s.materials = 0;
    s.workshop.layout['0,1']!.inProgress = true;
    s.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
    s.workshop.layout['0,1']!.progressMs = 1500;
    s.workshop.layout['2,1']!.inProgress = true;
    s.workshop.layout['2,1']!.inProgressRecipe = 'rifle1';
    s.workshop.layout['2,1']!.progressMs = 1000;
    return { s, t0 };
  };

  const c6 = setup59(6);
  const f6 = assertNoMutationAndReload(c6.s, c6.t0, '②-t59-6g');
  assert.equal(f6.supplyStatus, 'low_cash');
  assert.equal(f6.nextAutoBuy?.crossedPayday, true);
  assert.equal(f6.nextAutoBuy?.paydayCountdownSec, 1);
  assert.equal(f6.nextAutoBuy?.paydayDue, 4);
  assert.equal(f6.nextAutoBuy?.postPaydayMoney, 2);
  assert.equal(f6.nextAutoBuy?.affordable, false);
  assert.match(f6.supplyNote ?? '', /1 秒后扣薪 4 金/);
  assert.match(f6.supplyNote ?? '', /当前 6 金 → 薪后余 2 金/);
  assert.match(f6.supplyNote ?? '', /扣薪后余额不足以支付下一笔补料（需 4 金）/);

  const c8 = setup59(8);
  const f8 = assertNoMutationAndReload(c8.s, c8.t0, '②-t59-8g');
  assert.equal(f8.supplyStatus, 'low_cash');
  assert.equal(f8.nextAutoBuy?.crossedPayday, true);
  assert.equal(f8.nextAutoBuy?.paydayCountdownSec, 1);
  assert.equal(f8.nextAutoBuy?.paydayDue, 4);
  assert.equal(f8.nextAutoBuy?.postPaydayMoney, 4);
  assert.equal(f8.nextAutoBuy?.affordable, true);
  assert.match(f8.supplyNote ?? '', /扣薪后仍可支付下一笔补料（4 金）/);
  assert.match(f8.supplyNote ?? '', /1 秒后扣薪 4 金，当前 8 金 → 薪后余 4 金/);
});

test('SD-7999764380 ③ 同刻先付 4 金再付 6 金：禁止把合计 10 金当单笔', () => {
  const { s, t0 } = buildDualPressState({
    money: 12,
    materials: 0,
    recipe1: 'rifle1',
    recipe2: 'pistol1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: true,
    autoSell2: false,
    workers: 4,
    staff1: 1,
    staff2: 1,
  });
  // 复用仓库多装料台标准布局：0,1 与 1,3 均并入分流器 1,1，同刻按顺序先买 pistol1(4金) 再买 rifle1(6金)
  assert.equal(placeWorkshopCell(s, '3,3', 'source', 2).ok, true);
  assert.equal(placeWorkshopCell(s, '2,3', 'belt', 2).ok, true);
  assert.equal(placeWorkshopCell(s, '1,3', 'loader', 3).ok, true);
  assert.equal(placeWorkshopCell(s, '1,2', 'belt', 3).ok, true);
  setPressRecipe(s, '2,0', 'pistol1');
  setPressRecipe(s, '2,1', 'rifle1');
  setPressStaff(s, '0,1', 1);
  setPressStaff(s, '1,3', 1);

  s.workshop.layout['0,1']!.inProgress = false;
  s.workshop.layout['1,3']!.inProgress = false;

  const f = assertNoMutationAndReload(s, t0, '③-same-tick-4-6');
  assert.equal(f.supplyStatus, 'low_cash');
  assert.deepEqual(f.nextAutoBuy?.sameTickCosts, [4, 6]);
  assert.equal(f.nextAutoBuy?.sameTickTotal, 10);
  assert.equal(f.nextAutoBuy?.cost, 4);
  assert.match(f.supplyNote ?? '', /先付 4 金，再付 6 金（合计 10 金）/);
  assert.doesNotMatch(f.supplyNote ?? '', /下一笔补料（10 金）/);
});

test('SD-7999764380 ④ 0 金 4 料两批用库存：显式标 usesStockOnly 且绝不报可续买', () => {
  const { s, t0 } = buildDualPressState({
    money: 0,
    materials: 4,
    recipe1: 'pistol1',
    recipe2: 'pistol1',
    autoBuy1: true,
    autoSell1: false,
    autoBuy2: true,
    autoSell2: false,
    workers: 2,
    staff1: 1,
    staff2: 1,
  });

  const f = assertNoMutationAndReload(s, t0, '④-0g-4m-stock-only');
  assert.equal(f.supplyStatus, 'low_cash');
  assert.equal(f.nextAutoBuy?.usesStockOnly, true);
  assert.equal(f.nextAutoBuy?.cost, 0);
  assert.match(f.supplyNote ?? '', /使用现有库存/);
  assert.doesNotMatch(f.supplyNote ?? '', /可续买|缺金停购/);
});

test('SD-7999764380 ⑤ 区分优先台需 6 金与顺延最低 4 金可复产', () => {
  const { s, t0 } = buildDualPressState({
    money: 2,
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

  const f = assertNoMutationAndReload(s, t0, '⑤-priority-6-fallback-4');
  assert.equal(f.supplyStatus, 'low_cash');
  assert.equal(f.nextAutoBuy?.affordable, false);
  assert.equal(f.nextAutoBuy?.priorityCost, 6);
  assert.equal(f.nextAutoBuy?.fallbackMinCost, 4);
  assert.equal(f.nextAutoBuy?.fallbackPressId, '2,1');
  assert.match(f.supplyNote ?? '', /优先台需 6 金/);
  assert.match(f.supplyNote ?? '', /顺延最低 4 金可复产/);
});
