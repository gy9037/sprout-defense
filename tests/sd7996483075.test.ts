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

  // Standard starter line has loader at (0,1), belt at (1,1), press at (2,1), belt at (3,1), bin at (4,1).
  // Replace (1,1) with splitter and build parallel upper line: (1,0) belt -> (2,0) press -> (3,0) belt -> (4,0) bin.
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

test('SD-7996483075 ①-1 刚好够：8 金双台第 1 秒开首台余 4 金，不误报下一批买不起且重载一致', () => {
  const { s, t0 } = buildDualPressState({
    money: 8,
    materials: 0,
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
  advance(s, 1000);
  assert.equal(s.money, 4);
  const wf = evaluateWorkshopForecast(s, t0 + 1000);
  assert.equal(wf.supplyStatus, 'low_cash');
  assert.match(wf.supplyNote ?? '', /可支付下一笔补料（4 金）/);
  assert.doesNotMatch(wf.supplyNote ?? '', /金币不足以补齐首批原料/);

  const reloaded = deserialize(serialize(s));
  const wfAfter = evaluateWorkshopForecast(reloaded, t0 + 1000);
  assert.equal(wfAfter.supplyStatus, wf.supplyStatus);
  assert.equal(wfAfter.supplyNote, wf.supplyNote);

  // Remaining 4g really buys 2 mats for second batch -> money hits 0
  advance(s, 3000);
  assert.equal(s.money, 0);
});

test('SD-7996483075 ①-2 不足：有在制批且余额 2 金不足以支付 4 金补料，明确提示完批后停开新批', () => {
  const { s, t0 } = buildDualPressState({
    money: 6,
    materials: 0,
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
  advance(s, 1000);
  assert.equal(s.money, 2);
  const wf = evaluateWorkshopForecast(s, t0 + 1000);
  assert.equal(wf.supplyStatus, 'low_cash');
  assert.match(wf.supplyNote ?? '', /当前有在制批.*余额不足以支付下一笔补料（需 4 金）/);

  const reloaded = deserialize(serialize(s));
  const wfAfter = evaluateWorkshopForecast(reloaded, t0 + 1000);
  assert.equal(wfAfter.supplyStatus, wf.supplyStatus);
  assert.equal(wfAfter.supplyNote, wf.supplyNote);
});

test('SD-7996483075 ①-3 零金：0 金 0 料且无在制批，严格保留 RC9-01 零金停产提示', () => {
  const { s, t0 } = buildDualPressState({
    money: 0,
    materials: 0,
    recipe1: 'pistol1',
    recipe2: 'rifle1',
    autoBuy1: true,
    autoSell1: true,
    autoBuy2: true,
    autoSell2: true,
    workers: 2,
    staff1: 1,
    staff2: 1,
  });
  const wf = evaluateWorkshopForecast(s, t0);
  assert.equal(wf.supplyStatus, 'low_cash');
  assert.equal(wf.supplyNote, '金币不足以补齐首批原料，停开新批（仅计工资）');

  const reloaded = deserialize(serialize(s));
  const wfAfter = evaluateWorkshopForecast(reloaded, t0);
  assert.equal(wfAfter.supplyNote, wf.supplyNote);
});

test('SD-7996483075 ①-4 错相：双台交替相位在制与余料变化下，准确区分可支付/不可支付且重载一致', () => {
  const { s, t0 } = buildDualPressState({
    money: 8,
    materials: 0,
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
  s.workshop.layout['2,0']!.inProgress = true;
  s.workshop.layout['2,0']!.progressMs = 3000;
  s.materials = 1;
  s.money = 2;
  const wf1 = evaluateWorkshopForecast(s, t0);
  assert.equal(wf1.supplyStatus, 'low_cash');
  assert.match(wf1.supplyNote ?? '', /当前有在制批且余额可支付下一笔补料（2 金）/);

  const reloaded1 = deserialize(serialize(s));
  assert.equal(evaluateWorkshopForecast(reloaded1, t0).supplyNote, wf1.supplyNote);

  s.money = 0;
  const wf2 = evaluateWorkshopForecast(s, t0);
  assert.match(wf2.supplyNote ?? '', /当前有在制批，但余额不足以支付下一笔补料（需 2 金）/);

  const reloaded2 = deserialize(serialize(s));
  assert.equal(evaluateWorkshopForecast(reloaded2, t0).supplyNote, wf2.supplyNote);
});
