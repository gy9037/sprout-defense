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
  recipe1: 'pistol1' | 'rifle1';
  recipe2: 'pistol1' | 'rifle1';
  autoBuy1: boolean;
  autoSell1: boolean;
  autoBuy2: boolean;
  autoSell2: boolean;
  workers: number;
  staff1: number;
  staff2: number;
}) {
  const t0 = new Date(2026, 11, 24, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.guideSkipped = true;
  s.flags.firstAmmoTaskPaid = true;
  s.learned.rifle1 = true;
  s.workers = opts.workers;

  s.workshop.layout['1,1'] = { type: 'splitter', dir: 0 };
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);

  setPressRecipe(s, '2,0', opts.recipe1);
  setPressRecipe(s, '2,1', opts.recipe2);
  setPressStaff(s, '2,0', opts.staff1);
  setPressStaff(s, '2,1', opts.staff2);
  setPressAutomation(s, '2,0', {
    autoBuyMaterials: opts.autoBuy1,
    autoSellAmmo: opts.autoSell1,
  });
  setPressAutomation(s, '2,1', {
    autoBuyMaterials: opts.autoBuy2,
    autoSellAmmo: opts.autoSell2,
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

/**
 * 构造在发薪时刻附近触发直售回款的场景：
 * - 装料台 0,1 在制一批，发薪后释放触发 2,0 下一笔 4 金自动买料
 * - 加工台 2,1 在制一批，按 saleAtMs 精确落在发薪前 1ms (59_999)、同刻 (60_000) 或发薪后 1ms (60_001)
 */
function setupSaleAroundPaydayCase(opts: {
  startMs: number;
  saleAtMs: number;
  loaderRecipe: 'pistol1' | 'rifle1';
  press2Recipe: 'pistol1' | 'rifle1';
  press2BaseMs: number;
  autoSell2: boolean;
  startMoney: number;
}) {
  const { s, t0 } = buildDualPressState({
    money: opts.startMoney,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: opts.press2Recipe,
    autoBuy1: false,
    autoSell1: false,
    autoBuy2: false,
    autoSell2: false,
    workers: 4,
    staff1: 1,
    staff2: 1,
  });
  advance(s, opts.startMs);
  setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
  setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: opts.autoSell2 });
  s.money = opts.startMoney;
  s.materials = 0;

  const loaderCell = s.workshop.layout['0,1']!;
  loaderCell.inProgress = true;
  loaderCell.inProgressRecipe = opts.loaderRecipe;
  loaderCell.progressMs = 0;

  const remainingMs = opts.saleAtMs - opts.startMs;
  const p2 = s.workshop.layout['2,1']!;
  p2.inProgress = true;
  p2.inProgressRecipe = opts.press2Recipe;
  p2.progressMs = Math.max(0, opts.press2BaseMs - remainingMs);
  p2.inProgressDirectSell = opts.autoSell2;
  return { s, t0 };
}

test('SD-8002873458 ①-A 步枪档：59.999s 与 60.000s 先售得 11 金扣薪余 7 金直接付 4 金，60.001s 与关直售对照', () => {
  // 59.999s 发薪前 1ms 售出步枪弹得 11 金 -> 60s 扣薪 4 金余 7 金 >= 4 金
  const pre = setupSaleAroundPaydayCase({
    startMs: 58_000,
    saleAtMs: 59_999,
    loaderRecipe: 'pistol1',
    press2Recipe: 'rifle1',
    press2BaseMs: 9_000,
    autoSell2: true,
    startMoney: 0,
  });
  const fPre = assertNoMutationAndReload(pre.s, pre.t0, 'rifle-58000-sale-59999');
  assert.equal(fPre.nextAutoBuy?.crossedPayday, true);
  assert.equal(fPre.nextAutoBuy?.postPaydayMoney, 7);
  assert.equal(fPre.nextAutoBuy?.cost, 6);
  assert.equal(fPre.nextAutoBuy?.awaitingSaleProceeds, false);
  assert.equal(fPre.nextAutoBuy?.affordable, true);
  assert.equal(fPre.nextAutoBuy?.eventOrderStatus, 'post_payday_affordable');
  assert.doesNotMatch(fPre.supplyNote ?? '', /须等售弹到账|等待回款/);
  assert.match(fPre.supplyNote ?? '', /扣薪后仍可支付/);

  // 60.000s 与发薪同刻先售得 11 金 -> 扣薪 4 金余 7 金 >= 4 金
  const same = setupSaleAroundPaydayCase({
    startMs: 58_000,
    saleAtMs: 60_000,
    loaderRecipe: 'pistol1',
    press2Recipe: 'rifle1',
    press2BaseMs: 9_000,
    autoSell2: true,
    startMoney: 0,
  });
  const fSame = assertNoMutationAndReload(same.s, same.t0, 'rifle-58000-sale-60000');
  assert.equal(fSame.nextAutoBuy?.crossedPayday, true);
  assert.equal(fSame.nextAutoBuy?.postPaydayMoney, 7);
  assert.equal(fSame.nextAutoBuy?.cost, 6);
  assert.equal(fSame.nextAutoBuy?.awaitingSaleProceeds, false);
  assert.equal(fSame.nextAutoBuy?.affordable, true);
  assert.equal(fSame.nextAutoBuy?.eventOrderStatus, 'post_payday_affordable');
  assert.doesNotMatch(fSame.supplyNote ?? '', /须等售弹到账|等待回款/);
  assert.match(fSame.supplyNote ?? '', /扣薪后仍可支付/);

  // 60.001s 发薪后 1ms 才售出 -> 扣薪 4 金时仍只有 0 金，必须等待售弹回款
  const post = setupSaleAroundPaydayCase({
    startMs: 58_000,
    saleAtMs: 60_001,
    loaderRecipe: 'pistol1',
    press2Recipe: 'rifle1',
    press2BaseMs: 9_000,
    autoSell2: true,
    startMoney: 4,
  });
  const fPost = assertNoMutationAndReload(post.s, post.t0, 'rifle-58000-sale-60001');
  assert.equal(fPost.nextAutoBuy?.crossedPayday, true);
  assert.equal(fPost.nextAutoBuy?.postPaydayMoney, 0);
  assert.equal(fPost.nextAutoBuy?.awaitingSaleProceeds, true);
  assert.equal(fPost.nextAutoBuy?.affordable, false);
  assert.equal(fPost.nextAutoBuy?.eventOrderStatus, 'awaiting_sale_proceeds');
  assert.match(fPost.supplyNote ?? '', /须等售弹到账后才可付/);

  // 关直售对照：4 金扣薪后余 0 金，无回款 -> insufficient_no_proceeds
  const off = setupSaleAroundPaydayCase({
    startMs: 58_000,
    saleAtMs: 60_001,
    loaderRecipe: 'pistol1',
    press2Recipe: 'rifle1',
    press2BaseMs: 9_000,
    autoSell2: false,
    startMoney: 4,
  });
  const fOff = assertNoMutationAndReload(off.s, off.t0, 'rifle-58000-sell-off');
  assert.equal(fOff.nextAutoBuy?.awaitingSaleProceeds, false);
  assert.equal(fOff.nextAutoBuy?.affordable, false);
  assert.equal(fOff.nextAutoBuy?.eventOrderStatus, 'insufficient_no_proceeds');
});

test('SD-8002873458 ①-B 手枪档发薪前 1ms / 同刻 / 发薪后 1ms 与关直售对称对照', () => {
  const pre = setupSaleAroundPaydayCase({
    startMs: 58_000,
    saleAtMs: 59_999,
    loaderRecipe: 'pistol1',
    press2Recipe: 'pistol1',
    press2BaseMs: 6_000,
    autoSell2: true,
    startMoney: 0,
  });
  const fPre = assertNoMutationAndReload(pre.s, pre.t0, 'pistol-sale-59999');
  assert.equal(fPre.nextAutoBuy?.crossedPayday, true);
  assert.equal(fPre.nextAutoBuy?.postPaydayMoney, 4);
  assert.equal(fPre.nextAutoBuy?.cost, 4);
  assert.equal(fPre.nextAutoBuy?.awaitingSaleProceeds, false);
  assert.equal(fPre.nextAutoBuy?.affordable, true);
  assert.equal(fPre.nextAutoBuy?.eventOrderStatus, 'post_payday_affordable');
  assert.doesNotMatch(fPre.supplyNote ?? '', /须等售弹到账|等待回款/);

  const same = setupSaleAroundPaydayCase({
    startMs: 58_000,
    saleAtMs: 60_000,
    loaderRecipe: 'pistol1',
    press2Recipe: 'pistol1',
    press2BaseMs: 6_000,
    autoSell2: true,
    startMoney: 0,
  });
  const fSame = assertNoMutationAndReload(same.s, same.t0, 'pistol-sale-60000');
  assert.equal(fSame.nextAutoBuy?.crossedPayday, true);
  assert.equal(fSame.nextAutoBuy?.postPaydayMoney, 4);
  assert.equal(fSame.nextAutoBuy?.awaitingSaleProceeds, false);
  assert.equal(fSame.nextAutoBuy?.affordable, true);
  assert.equal(fSame.nextAutoBuy?.eventOrderStatus, 'post_payday_affordable');

  const post = setupSaleAroundPaydayCase({
    startMs: 58_000,
    saleAtMs: 60_001,
    loaderRecipe: 'pistol1',
    press2Recipe: 'pistol1',
    press2BaseMs: 6_000,
    autoSell2: true,
    startMoney: 4,
  });
  const fPost = assertNoMutationAndReload(post.s, post.t0, 'pistol-sale-60001');
  assert.equal(fPost.nextAutoBuy?.crossedPayday, true);
  assert.equal(fPost.nextAutoBuy?.postPaydayMoney, 0);
  assert.equal(fPost.nextAutoBuy?.awaitingSaleProceeds, true);
  assert.equal(fPost.nextAutoBuy?.affordable, false);
  assert.equal(fPost.nextAutoBuy?.eventOrderStatus, 'awaiting_sale_proceeds');

  const off = setupSaleAroundPaydayCase({
    startMs: 58_000,
    saleAtMs: 60_001,
    loaderRecipe: 'pistol1',
    press2Recipe: 'pistol1',
    press2BaseMs: 6_000,
    autoSell2: false,
    startMoney: 4,
  });
  const fOff = assertNoMutationAndReload(off.s, off.t0, 'pistol-sell-off');
  assert.equal(fOff.nextAutoBuy?.awaitingSaleProceeds, false);
  assert.equal(fOff.nextAutoBuy?.affordable, false);
  assert.equal(fOff.nextAutoBuy?.eventOrderStatus, 'insufficient_no_proceeds');
});

test('SD-8002873458 ② 手枪档 54.272/54.273s 双买：双台当前均在岗产出时严禁误报缺人堵死/零产出，仅区分未来发薪遣散风险', () => {
  for (const startMs of [54_272, 54_273]) {
    const { s, t0 } = buildDualPressState({
      money: 8,
      materials: 0,
      recipe1: 'pistol1',
      recipe2: 'pistol1',
      autoBuy1: true,
      autoSell1: false,
      autoBuy2: true,
      autoSell2: true,
      workers: 4,
      staff1: 1,
      staff2: 1,
    });
    advance(s, startMs);
    assert.ok((s.workshop.layout['2,0']?.staff ?? 0) >= 1, '2,0 当前应有在岗人员');
    assert.ok((s.workshop.layout['2,1']?.staff ?? 0) >= 1, '2,1 当前应有在岗人员');
    s.workshop.layout['0,1']!.pendingDeliveryRecipe = 'pistol1';
    s.workshop.layout['0,1']!.pendingDeliveryTarget = '2,0';

    s.money = 0;
    s.materials = 0;

    const f = assertNoMutationAndReload(s, t0, `pistol-staffed-${startMs}`);
    assert.doesNotMatch(f.supplyNote ?? '', /缺人堵死|零产出/);
  }
});
