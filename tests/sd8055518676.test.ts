import assert from 'node:assert/strict';
import test from 'node:test';
import { ECONOMY, RECIPES, WORKBENCH } from '../src/core/config.ts';
import { evaluateProductionReadiness } from '../src/core/debtGuide.ts';
import { newGame } from '../src/core/state.ts';
import { createDefaultWorkshopGrid } from '../src/core/workshopGrid.ts';
import { guideCue } from '../src/ui/guidedTour.ts';

function baseUi(over: Partial<Parameters<typeof guideCue>[1]> = {}): Parameters<typeof guideCue>[1] {
  return {
    tab: 'workshop',
    room: 'line',
    selected: null,
    tile: '',
    dispatch: null,
    ...over,
  };
}

function makeBaseState(opts: {
  recipe?: 'pistol1' | 'rifle1';
  loaderStaff?: number;
  pressStaff?: number;
  workers?: number;
  materials?: number;
  money?: number;
  ammoPistol?: number;
  ammoRifle?: number;
}) {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: opts.loaderStaff ?? 1, inProgress: false, progressMs: 0 },
    '3,1': { type: 'belt', dir: 0 },
    '4,1': {
      type: 'press',
      dir: 0,
      recipe: opts.recipe ?? 'pistol1',
      staff: opts.pressStaff ?? 1,
      inProgress: false,
      progressMs: 0,
      inputBuffer: 0,
      autoBuyMaterials: false,
      autoSellAmmo: false,
    },
    '5,1': { type: 'belt', dir: 0 },
    '6,1': { type: 'bin', dir: 0 },
  };
  s.workshop.active = true;
  if (opts.recipe === 'rifle1') s.learned.rifle1 = true;
  s.captain.kind = 'idle';
  s.workers = opts.workers ?? 2;
  s.money = opts.money ?? 0;
  s.materials = opts.materials ?? 2;
  s.ammo.pistol1 = opts.ammoPistol ?? 0;
  s.ammo.rifle1 = opts.ammoRifle ?? 0;
  s.deviceParts = 0;
  s.gunParts = 0;
  s.wageDebt = 0;
  s.workbenchBlueprint = WORKBENCH.researchBlueprintCost;
  s.workbench.researched = false;
  s.workbench.deployed = false;
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;
  return s;
}

test('SD-8055518676-1: 产弹入库后机台详情仍开着时，引导先关闭浮层再去黑市', () => {
  const s = makeBaseState({ recipe: 'pistol1', money: 0, materials: 0, ammoPistol: RECIPES.pistol1.roundsPerBatch });
  const cueOpen = guideCue(s, baseUi({ tab: 'workshop', room: 'line', selected: '2,1' }));
  assert.equal(cueOpen?.target, '[data-ws-pop-close="1"]');
  assert.match(cueOpen?.title ?? '', /关闭/);

  const cueClosed = guideCue(s, baseUi({ tab: 'workshop', room: 'line', selected: null }));
  assert.equal(cueClosed?.target, '[data-tab="market"]');
});

test('SD-8055518676-2: 进入黑市后高亮对应可卖弹药批次按钮', () => {
  const pistolState = makeBaseState({ recipe: 'pistol1', money: 0, materials: 0, ammoPistol: 12 });
  const pCue = guideCue(pistolState, baseUi({ tab: 'market', room: 'deck', selected: null }));
  assert.equal(pCue?.target, '[data-act="sell-ammo"][data-recipe="pistol1"]:not([data-batches]):not([data-keep])');

  const rifleState = makeBaseState({ recipe: 'rifle1', money: 0, materials: 0, ammoRifle: 12 });
  const rCue = guideCue(rifleState, baseUi({ tab: 'market', room: 'deck', selected: null }));
  assert.equal(rCue?.target, '[data-act="sell-ammo"][data-recipe="rifle1"]:not([data-batches]):not([data-keep])');

  // 卖弹后研究整备台，余额正确
  const afterSell = RECIPES.pistol1.sellBatchPrice - WORKBENCH.researchMoneyCost;
  assert.equal(afterSell, 4);
  const afterRifleSell = RECIPES.rifle1.sellBatchPrice - WORKBENCH.researchMoneyCost;
  assert.equal(afterRifleSell, 7);
});

test('SD-8055518676-3: 4人步枪线余2料、代加工到账2金后，引导点选加工台并勾选缺料自动买料', () => {
  const s = makeBaseState({
    recipe: 'rifle1',
    loaderStaff: 2,
    pressStaff: 2,
    workers: 4,
    materials: 2,
    money: ECONOMY.contractPay,
    ammoRifle: 0,
  });
  assert.equal(evaluateProductionReadiness(s).canProduce, true);

  const cueNotSelected = guideCue(s, baseUi({ tab: 'workshop', room: 'line', selected: null }));
  assert.equal(cueNotSelected?.target, '[data-ws-cell="4,1"]');
  assert.match(cueNotSelected?.body ?? '', /缺料自动买料/);

  const cueSelected = guideCue(s, baseUi({ tab: 'workshop', room: 'line', selected: '4,1' }));
  assert.equal(cueSelected?.target, '[data-press-auto-buy="4,1"]');
  assert.match(cueSelected?.title ?? '', /缺料自动买料/);
});
