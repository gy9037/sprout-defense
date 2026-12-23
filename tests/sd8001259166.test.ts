import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

test('SD-8001259166 ① 交换配方第 58s 余 6 金：扣薪 4 后余 2，须等售弹到账才可付 6 金', () => {
  const { s, t0 } = buildDualPressState({
    money: 6,
    materials: 0,
    recipe1: 'rifle1',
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
  setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true });
  s.money = 6;
  s.materials = 0;
  // 0,1 正在装料（扣薪后释放），2,1 在制手枪弹将在扣薪（60s）后售弹到账，使 2,0 可付 6 金
  s.workshop.layout['0,1']!.inProgress = true;
  s.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['0,1']!.progressMs = 0;
  s.workshop.layout['2,1']!.inProgress = true;
  s.workshop.layout['2,1']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['2,1']!.progressMs = 1_000;

  const f = assertNoMutationAndReload(s, t0, '①-swapped-58s-6g');
  assert.equal(f.supplyStatus, 'low_cash');
  assert.equal(f.nextAutoBuy?.crossedPayday, true);
  assert.equal(f.nextAutoBuy?.paydayCountdownSec, 2);
  assert.equal(f.nextAutoBuy?.paydayDue, 4);
  assert.equal(f.nextAutoBuy?.postPaydayMoney, 2);
  assert.equal(f.nextAutoBuy?.cost, 6);
  assert.equal(f.nextAutoBuy?.awaitingSaleProceeds, true);
  assert.equal(f.nextAutoBuy?.affordable, false);
  assert.equal(f.nextAutoBuy?.eventOrderStatus, 'awaiting_sale_proceeds');

  assert.match(f.supplyNote ?? '', /扣薪前 6 金/);
  assert.match(f.supplyNote ?? '', /扣薪 4 金/);
  assert.match(f.supplyNote ?? '', /扣薪后余 2 金/);
  assert.match(f.supplyNote ?? '', /须等售弹到账后才可付 6 金/);
  assert.doesNotMatch(f.supplyNote ?? '', /仍可支付|可续买/);
});

test('SD-8001259166 ② 原配方第 59s 余 4 金：开直售须等售弹到账才可付 4 金；关直售至 70s 无采购', () => {
  const setupOriginal59 = (autoSell2: boolean) => {
    const { s, t0 } = buildDualPressState({
      money: 4,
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
    advance(s, 58_000);
    setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
    setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: autoSell2 });
    advance(s, 1_000);
    s.money = 4;
    s.materials = 0;
    s.workshop.layout['0,1']!.inProgress = true;
    s.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
    s.workshop.layout['0,1']!.progressMs = 1_500;
    s.workshop.layout['2,1']!.inProgress = true;
    s.workshop.layout['2,1']!.inProgressRecipe = 'rifle1';
    s.workshop.layout['2,1']!.progressMs = 1_000;
    return { s, t0 };
  };

  // 开直售
  const on = setupOriginal59(true);
  const fOn = assertNoMutationAndReload(on.s, on.t0, '②-original-59s-4g-sell-on');
  assert.equal(fOn.supplyStatus, 'low_cash');
  assert.equal(fOn.nextAutoBuy?.crossedPayday, true);
  assert.equal(fOn.nextAutoBuy?.paydayCountdownSec, 1);
  assert.equal(fOn.nextAutoBuy?.paydayDue, 4);
  assert.equal(fOn.nextAutoBuy?.postPaydayMoney, 0);
  assert.equal(fOn.nextAutoBuy?.cost, 4);
  assert.equal(fOn.nextAutoBuy?.awaitingSaleProceeds, true);
  assert.equal(fOn.nextAutoBuy?.affordable, false);
  assert.equal(fOn.nextAutoBuy?.eventOrderStatus, 'awaiting_sale_proceeds');
  assert.match(fOn.supplyNote ?? '', /扣薪前 4 金/);
  assert.match(fOn.supplyNote ?? '', /扣薪 4 金/);
  assert.match(fOn.supplyNote ?? '', /扣薪后余 0 金/);
  assert.match(fOn.supplyNote ?? '', /须等售弹到账后才可付 4 金/);

  // 关直售对照：预测标 insufficient_no_proceeds，且实跑到 70s 无采购
  const off = setupOriginal59(false);
  const fOff = assertNoMutationAndReload(off.s, off.t0, '②-original-59s-4g-sell-off');
  assert.equal(fOff.supplyStatus, 'low_cash');
  assert.equal(fOff.nextAutoBuy?.awaitingSaleProceeds, false);
  assert.equal(fOff.nextAutoBuy?.affordable, false);
  assert.equal(fOff.nextAutoBuy?.eventOrderStatus, 'insufficient_no_proceeds');
  assert.match(fOff.supplyNote ?? '', /扣薪后余额不足以支付下一笔补料（需 4 金）/);
  assert.doesNotMatch(fOff.supplyNote ?? '', /须等售弹到账|仍可支付/);

  const offSim = deserialize(serialize(off.s))!;
  const rep = advance(offSim, 11_000); // 59s -> 70s
  assert.equal(rep.autoSpentMoney, 0, '关直售运行至 70s 应无自动采购');
  assert.equal(offSim.money, 0, '关直售运行至 70s 扣薪后应余 0 金');
});

test('SD-8001259166 ③ 薪后恰够对照（第 59s 余 8 金，扣薪 4 后余 4）与 v17Views 同刻空格修复', () => {
  const { s, t0 } = buildDualPressState({
    money: 8,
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
  advance(s, 58_000);
  setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false });
  setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false });
  advance(s, 1_000);
  s.money = 8;
  s.materials = 0;
  s.workshop.layout['0,1']!.inProgress = true;
  s.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['0,1']!.progressMs = 1_500;

  const f = assertNoMutationAndReload(s, t0, '③-post-payday-affordable-8g');
  assert.equal(f.supplyStatus, 'low_cash');
  assert.equal(f.nextAutoBuy?.crossedPayday, true);
  assert.equal(f.nextAutoBuy?.paydayDue, 4);
  assert.equal(f.nextAutoBuy?.postPaydayMoney, 4);
  assert.equal(f.nextAutoBuy?.cost, 4);
  assert.equal(f.nextAutoBuy?.awaitingSaleProceeds, false);
  assert.equal(f.nextAutoBuy?.affordable, true);
  assert.equal(f.nextAutoBuy?.eventOrderStatus, 'post_payday_affordable');
  assert.match(f.supplyNote ?? '', /扣薪后仍可支付/);

  // 确认 v17Views.ts 已修复 `6金` → `6 金` 空格，且三处均消费同一份 supplyNote/nextAutoBuy
  const v17Src = fs.readFileSync('src/ui/v17Views.ts', 'utf8');
  assert.doesNotMatch(v17Src, /\.join\('，'\)\}金（合计/);
  assert.match(v17Src, /\.join\('，'\)\} 金（合计/);
  assert.match(v17Src, /薪后余 \$\{wf\.nextAutoBuy\.postPaydayMoney\} 金·须等售弹到账付 \$\{wf\.nextAutoBuy\.cost\} 金/);
});
