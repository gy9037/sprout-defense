import assert from 'node:assert/strict';
import test from 'node:test';
import { researchWorkbench, sellAmmoBatch } from '../src/core/actions.ts';
import { RECIPES, WORKBENCH } from '../src/core/config.ts';
import { getAmmoSellTierInfo, localDayKey } from '../src/core/market.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { newGame } from '../src/core/state.ts';
import { createDefaultWorkshopGrid } from '../src/core/workshopGrid.ts';
import { guideCue } from '../src/ui/guidedTour.ts';

const DAY_0_MS = new Date(2026, 11, 25, 12, 0, 0, 0).getTime();
const DAY_1_MS = new Date(2026, 11, 26, 12, 0, 0, 0).getTime();

function baseUi(over: Partial<Parameters<typeof guideCue>[1]> = {}): Parameters<typeof guideCue>[1] {
  return {
    tab: 'market',
    room: 'deck',
    selected: null,
    tile: '',
    dispatch: null,
    marketFilter: 'all',
    ...over,
  };
}

function makeState(opts: {
  recipe: 'pistol1' | 'rifle1';
  soldToday: number;
  realMs?: number;
}) {
  const realMs = opts.realMs ?? DAY_0_MS;
  const s = newGame(realMs);
  s.lastRealMs = realMs;
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
    '3,1': { type: 'belt', dir: 0 },
    '4,1': {
      type: 'press',
      dir: 0,
      recipe: opts.recipe,
      staff: 1,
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
  s.workers = 2;
  s.money = 0;
  s.materials = 0;
  s.ammo.pistol1 = opts.recipe === 'pistol1' ? RECIPES.pistol1.roundsPerBatch : 0;
  s.ammo.rifle1 = opts.recipe === 'rifle1' ? RECIPES.rifle1.roundsPerBatch : 0;
  s.deviceParts = 0;
  s.gunParts = 0;
  s.wageDebt = 0;
  s.workbenchBlueprint = WORKBENCH.researchBlueprintCost;
  s.workbench.researched = false;
  s.workbench.deployed = false;
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;
  s.dailySales = {
    dayKey: localDayKey(realMs),
    batchesSold: {
      pistol1: opts.recipe === 'pistol1' ? opts.soldToday : 0,
      rifle1: opts.recipe === 'rifle1' ? opts.soldToday : 0,
    },
  };
  return s;
}

test('SD-8057388188-1: 黑市四分类下卖弹高亮不中断（过滤分类先切回弹药与原料）', () => {
  for (const recipe of ['pistol1', 'rifle1'] as const) {
    const s = makeState({ recipe, soldToday: 0 });
    const sellSel = `[data-act="sell-ammo"][data-recipe="${recipe}"]:not([data-batches]):not([data-keep])`;
    for (const f of ['all', 'ammo_mat'] as const) {
      const cue = guideCue(s, baseUi({ marketFilter: f }));
      assert.equal(cue?.target, sellSel);
    }
    for (const f of ['weapon_part', 'bp'] as const) {
      const cue = guideCue(s, baseUi({ marketFilter: f }));
      assert.equal(cue?.target, '[data-mk-filter="ammo_mat"]');
      assert.match(cue?.title ?? '', /弹药与原料/);
    }
  }
});

test('SD-8057388188-2: 筹资引导报价与阶梯收购价及研究后冷重载余额一致', () => {
  const cases: Array<{
    recipe: 'pistol1' | 'rifle1';
    soldToday: number;
    expectedQuote: number;
    expectedAfterResearch: number;
  }> = [
    { recipe: 'pistol1', soldToday: 599, expectedQuote: 8, expectedAfterResearch: 4 },
    { recipe: 'pistol1', soldToday: 600, expectedQuote: 6, expectedAfterResearch: 2 },
    { recipe: 'pistol1', soldToday: 1500, expectedQuote: 5, expectedAfterResearch: 1 },
    { recipe: 'rifle1', soldToday: 599, expectedQuote: 11, expectedAfterResearch: 7 },
    { recipe: 'rifle1', soldToday: 600, expectedQuote: 9, expectedAfterResearch: 5 },
    { recipe: 'rifle1', soldToday: 1400, expectedQuote: 8, expectedAfterResearch: 4 },
  ];

  for (const c of cases) {
    const s = makeState({ recipe: c.recipe, soldToday: c.soldToday });
    const tier = getAmmoSellTierInfo(s, c.recipe);
    assert.equal(tier.unitPrice, c.expectedQuote);

    const cueAll = guideCue(s, baseUi({ marketFilter: 'all' }));
    assert.match(cueAll?.body ?? '', new RegExp(`\\+${c.expectedQuote} 金`));

    const cueFiltered = guideCue(s, baseUi({ marketFilter: 'weapon_part' }));
    assert.equal(cueFiltered?.target, '[data-mk-filter="ammo_mat"]');
    assert.match(cueFiltered?.body ?? '', new RegExp(`\\+${c.expectedQuote} 金/批`));

    const ammoBefore = s.ammo[c.recipe];
    const sold = sellAmmoBatch(s, c.recipe, 1);
    assert.equal(sold.ok, true);
    assert.equal(ammoBefore - s.ammo[c.recipe], RECIPES[c.recipe].roundsPerBatch);
    assert.equal(s.money, c.expectedQuote);

    const res = researchWorkbench(s);
    assert.equal(res.ok, true);
    assert.equal(s.money, c.expectedAfterResearch);

    const reloaded = deserialize(serialize(s));
    assert.equal(reloaded.money, c.expectedAfterResearch);
  }
});

test('SD-8057388188-3: 跨日后引导报价与黑市阶梯价同步重置回第 1 档（8 / 11）', () => {
  const cases: Array<{ recipe: 'pistol1' | 'rifle1'; tier1: number }> = [
    { recipe: 'pistol1', tier1: 8 },
    { recipe: 'rifle1', tier1: 11 },
  ];
  for (const c of cases) {
    const s = makeState({ recipe: c.recipe, soldToday: 1500, realMs: DAY_0_MS });
    // 跨到次日
    s.lastRealMs = DAY_1_MS;
    const tierNext = getAmmoSellTierInfo(s, c.recipe);
    assert.equal(tierNext.unitPrice, c.tier1);
    const cueNext = guideCue(s, baseUi({ marketFilter: 'all' }));
    assert.match(cueNext?.body ?? '', new RegExp(`\\+${c.tier1} 金`));
  }
});
