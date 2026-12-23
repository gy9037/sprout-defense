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
import { v17OpsFooterView, v17ProductionView } from '../src/ui/v17Views.ts';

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

function attachSpareUnstaffedPress(s: ReturnType<typeof newGame>, recipe: 'pistol1' | 'rifle1') {
  // 从分流器 1,1 向下经 1,2 接无人备用台 2,2
  assert.equal(placeWorkshopCell(s, '1,2', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,2', 'press', 0).ok, true);
  setPressRecipe(s, '2,2', recipe);
  setPressStaff(s, '2,2', 0);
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

function renderThreeSurfaces(s: ReturnType<typeof newGame>) {
  const topHtml = v17ProductionView(s, {
    wsBuildMode: false,
    wsTool: null,
    wsSelected: null,
    wsQuickBuildCell: null,
    wsDragFrom: null,
    wsDragOver: null,
    wsDir: 0,
    wsNotice: '',
    wsFloatPops: {},
    nowMs: s.lastRealMs,
    pulseCls: () => '',
  });
  const footerAndDrawerHtml = v17OpsFooterView(s, {
    opsDrawerOpen: true,
    ledger: [],
    buildId: 'test',
    mode: 'play',
    confirmingReset: false,
    pulseCls: () => '',
  });
  const topMatch = topHtml.match(/data-k="ws-top-supply-note"[^>]*>([^<]*)</);
  const drawerMatch = footerAndDrawerHtml.match(/data-k="drawer-supply-note">([^<]*)</);
  const footerMatch = footerAndDrawerHtml.match(/data-k="ws-stop-status"[^>]*>([^<]*)</);
  return {
    top: topMatch?.[1] ?? '',
    drawer: drawerMatch?.[1] ?? '',
    footer: footerMatch?.[1] ?? '',
  };
}

test('SD-8004617879 ① 手枪档 54.272/54.273s 接同配方无人备用台不误报缺人堵死，保留改配方与拆在产台人对照', () => {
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
    // 接同配方无人备用台 (2,2)，实际派料仍指向在产台 (2,0)
    attachSpareUnstaffedPress(s, 'pistol1');
    s.workshop.layout['0,1']!.pendingDeliveryRecipe = 'pistol1';
    s.workshop.layout['0,1']!.targetPressId = '2,0';
    s.money = 0;
    s.materials = 0;

    const fIdle = assertNoMutationAndReload(s, t0, `pistol-spare-idle-${startMs}`);
    assert.notEqual(fIdle.supplyStatus, 'blocked', `${startMs}ms 接无人备用台不得误报 blocked`);
    assert.deepEqual(fIdle.blockedPressIds, [], `${startMs}ms blockedPressIds 应为空`);
    assert.doesNotMatch(fIdle.supplyNote ?? '', /缺人堵死|真堵料|堵料受阻/);

    // 对照 (a)：仅改备用台 (2,2) 为步枪弹配方 -> 仍闲置、不误报堵料
    setPressRecipe(s, '2,2', 'rifle1');
    const fRecipeCtrl = assertNoMutationAndReload(s, t0, `pistol-spare-rifle-${startMs}`);
    assert.notEqual(fRecipeCtrl.supplyStatus, 'blocked', `${startMs}ms 备用台改配方仍不得误报 blocked`);
    assert.deepEqual(fRecipeCtrl.blockedPressIds, []);
    assert.doesNotMatch(fRecipeCtrl.supplyNote ?? '', /缺人堵死|真堵料|堵料受阻/);

    // 对照 (b)：撤掉实际受料台 (2,0) 的人（且 (2,1) 为步枪配方，无法转派手枪料）-> 必须报真堵料
    setPressRecipe(s, '2,2', 'pistol1');
    setPressRecipe(s, '2,1', 'rifle1');
    setPressStaff(s, '2,0', 0);
    s.workshop.layout['0,1']!.pendingDeliveryRecipe = 'pistol1';
    s.workshop.layout['0,1']!.targetPressId = '2,0';
    const fRealBlock = assertNoMutationAndReload(s, t0, `pistol-real-block-${startMs}`);
    assert.equal(fRealBlock.supplyStatus, 'blocked', `${startMs}ms 实际受料台无人必须报 blocked`);
    assert.ok(fRealBlock.blockedPressIds.includes('2,0'), `${startMs}ms blockedPressIds 应包含 2,0`);
    assert.match(fRealBlock.supplyNote ?? '', /堵死|堵料/);
  }
});

test('SD-8004617879 ② 步枪档薪前/同刻先收 11 金：暴露完整现金链字段且顶栏/抽屉/底栏三处同步显示', () => {
  for (const saleAtMs of [59_999, 60_000]) {
    const { s, t0 } = buildDualPressState({
      money: 0,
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
    const startMs = 58_000;
    advance(s, startMs);
    setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
    setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true });
    s.money = 0;
    s.materials = 0;

    const loaderCell = s.workshop.layout['0,1']!;
    loaderCell.inProgress = true;
    loaderCell.inProgressRecipe = 'pistol1';
    loaderCell.progressMs = 0;

    const p2 = s.workshop.layout['2,1']!;
    p2.inProgress = true;
    p2.inProgressRecipe = 'rifle1';
    p2.progressMs = Math.max(0, 9_000 - (saleAtMs - startMs));
    p2.inProgressDirectSell = true;

    const f = assertNoMutationAndReload(s, t0, `rifle-chain-${saleAtMs}`);
    const nb = f.nextAutoBuy;
    assert.ok(nb, 'nextAutoBuy 应存在');
    assert.equal(nb.eventOrderStatus, 'post_payday_affordable');
    assert.equal(nb.currentMoney, 0);
    assert.equal(nb.prePaydaySaleProceeds, 11);
    assert.equal(nb.prePaydayMoney, 11);
    assert.equal(nb.paydayDue, 4);
    assert.equal(nb.postPaydayMoney, 7);
    assert.equal(nb.nextAutoBuyCost, nb.cost);
    assert.ok((nb.nextAutoBuyCost ?? 0) > 0);

    const expectedChain = `当前 0 金 → 薪前或同刻预计先收 11 金 → 扣薪前有 11 金 → 扣薪 4 金余 7 金 → 可付料款 ${nb.nextAutoBuyCost} 金`;
    assert.ok((f.supplyNote ?? '').includes(expectedChain), `supplyNote 应含完整现金链: ${f.supplyNote}`);

    const surfaces = renderThreeSurfaces(s);
    assert.ok(surfaces.top.includes(expectedChain), `顶栏应含完整现金链: ${surfaces.top}`);
    assert.ok(surfaces.drawer.includes(expectedChain), `抽屉应含完整现金链: ${surfaces.drawer}`);
    assert.ok(surfaces.footer.includes(expectedChain), `底栏应含完整现金链: ${surfaces.footer}`);

    // 重载后三处文案完全一致
    const reloaded = deserialize(serialize(s))!;
    const rSurfaces = renderThreeSurfaces(reloaded);
    assert.equal(rSurfaces.top, surfaces.top, '顶栏重载一致');
    assert.equal(rSurfaces.drawer, surfaces.drawer, '抽屉重载一致');
    assert.equal(rSurfaces.footer, surfaces.footer, '底栏重载一致');
  }
});
