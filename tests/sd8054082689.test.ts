import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ECONOMY, RECIPES, WORKBENCH } from '../src/core/config.ts';
import { evaluateProductionReadiness } from '../src/core/debtGuide.ts';
import { idleWorkers, newGame } from '../src/core/state.ts';
import { createDefaultWorkshopGrid } from '../src/core/workshopGrid.ts';
import { guideCue } from '../src/ui/guidedTour.ts';

function baseUi(over: Partial<Parameters<typeof guideCue>[1]> = {}): Parameters<typeof guideCue>[1] {
  return {
    tab: 'workshop',
    room: 'deck',
    selected: null,
    tile: '',
    dispatch: null,
    ...over,
  };
}

function makeUnstaffedLoaderState(opts: { workers: number; loaderStaff?: number; pressStaff?: number; materials?: number; money?: number }) {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: opts.loaderStaff ?? 0, inProgress: false, progressMs: 0 },
    '3,1': { type: 'belt', dir: 0 },
    '4,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: opts.pressStaff ?? 1, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '5,1': { type: 'belt', dir: 0 },
    '6,1': { type: 'bin', dir: 0 },
  };
  s.workshop.active = true;
  s.captain.kind = 'idle';
  s.workers = opts.workers;
  s.money = opts.money ?? 0;
  s.materials = opts.materials ?? 2;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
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

test('SD-8054082689-1A: 未在岗可补工时，甲板与整备台入口统一指向生产间→(0,1)→＋按钮，绝不循环', () => {
  const s = makeUnstaffedLoaderState({ workers: 2, loaderStaff: 0, pressStaff: 1, materials: 2, money: 0 });
  assert.ok(idleWorkers(s) > 0);
  const prod = evaluateProductionReadiness(s);
  assert.equal(prod.needRestaffLoader, true);
  assert.equal(prod.targetCellId, '2,1');

  // 从整备台出发 -> 回甲板 -> 进生产间 -> 选 (0,1) -> 点「＋」
  const fromWb = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.equal(fromWb?.target, '[data-act="go-deck"]');

  const fromDeck = guideCue(s, baseUi({ tab: 'workshop', room: 'deck' }));
  assert.equal(fromDeck?.target, '[data-deck-hot="line"]', '甲板不得跳回整备台形成循环');

  const inLine = guideCue(s, baseUi({ tab: 'workshop', room: 'line', selected: null }));
  assert.equal(inLine?.target, '[data-ws-cell="2,1"]');

  const selectedLoader = guideCue(s, baseUi({ tab: 'workshop', room: 'line', selected: '2,1' }));
  assert.equal(selectedLoader?.target, '[data-ws-staff-delta="1"]');

  // firstVoyage.ts 普通按钮也检查 idleWorkers(s) > 0 并携带目标格
  const fvSrc = fs.readFileSync('src/ui/firstVoyage.ts', 'utf8');
  assert.match(fvSrc, /prod\.hasConnectedPress && \(prod\.needRestaffLoader \|\| prod\.needRestaffPress\) && getWorkshopStaffSnapshot\(s\)\.idlePersons > 0/);
  assert.match(fvSrc, /data-act="go-production"\$\{targetAttr\}>去生产间复员\/补工/);
});

test('SD-8054082689-1B: 有人对照（装料台与加工台均在岗）连续点击高亮不回整备台循环', () => {
  const s = makeUnstaffedLoaderState({ workers: 2, loaderStaff: 1, pressStaff: 1, materials: 2, money: 0 });
  const fromWb = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.equal(fromWb?.target, '[data-act="go-deck"]');

  const fromDeck = guideCue(s, baseUi({ tab: 'workshop', room: 'deck' }));
  assert.equal(fromDeck?.target, '[data-deck-hot="line"]');

  const inLine = guideCue(s, baseUi({ tab: 'workshop', room: 'line', selected: null }));
  assert.equal(inLine?.target, '[data-ws-cell="4,1"]');
});

test('SD-8054082689-1C: 零待命边界(idleWorkers===0)不推荐禁用的「＋」补工按钮', () => {
  const s = makeUnstaffedLoaderState({ workers: 0, loaderStaff: 0, pressStaff: 1, materials: 2, money: 0 });
  assert.equal(idleWorkers(s), 0);

  const fromDeck = guideCue(s, baseUi({ tab: 'workshop', room: 'deck' }));
  assert.equal(fromDeck?.target, '[data-deck-hot="workbench"]');

  const fromWb = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.equal(fromWb?.target, '[data-act="contract-on"]');

  const inLineSelected = guideCue(s, baseUi({ tab: 'workshop', room: 'line', selected: '2,1' }));
  assert.notEqual(inLineSelected?.target, '[data-ws-staff-delta="1"]', '零待命时不得高亮禁用加人按钮');

  const fvSrc = fs.readFileSync('src/ui/firstVoyage.ts', 'utf8');
  assert.match(fvSrc, /getWorkshopStaffSnapshot\(s\)\.idlePersons > 0/);
});

test('SD-8054082689-1D: 仅步枪线(需3料)在岗、余2料、4名雇员、0金 → 引导代加工且不循环；首批2金到账后可继续产弹', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: 2, inProgress: false, progressMs: 0 },
    '3,1': { type: 'belt', dir: 0 },
    '4,1': { type: 'press', dir: 0, recipe: 'rifle1', staff: 2, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '5,1': { type: 'belt', dir: 0 },
    '6,1': { type: 'bin', dir: 0 },
  };
  s.workshop.active = true;
  s.learned.rifle1 = true;
  s.captain.kind = 'idle';
  s.workers = 4;
  s.money = 0;
  s.materials = 2;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.deviceParts = 0;
  s.gunParts = 0;
  s.wageDebt = 0;
  s.workbenchBlueprint = WORKBENCH.researchBlueprintCost;
  s.workbench.researched = false;
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;

  assert.equal(evaluateProductionReadiness(s).canProduce, false);
  const fromDeck = guideCue(s, baseUi({ tab: 'workshop', room: 'deck' }));
  assert.equal(fromDeck?.target, '[data-deck-hot="workbench"]');
  const fromWb = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.equal(fromWb?.target, '[data-act="contract-on"]');

  // 首批 2 金到账后可买 1 份原料补齐步枪弹 3 料批次
  s.money = ECONOMY.contractPay;
  assert.equal(evaluateProductionReadiness(s).canProduce, true);
  assert.equal(RECIPES.rifle1.sellBatchPrice - WORKBENCH.researchMoneyCost, 7);
});

test('SD-8054082689-4: 折叠态隐藏资源点原料来源行，展开后唯一显示', () => {
  const mainSrc = fs.readFileSync('src/main.ts', 'utf8');
  const start = mainSrc.indexOf('function billDetails(r: Report)');
  const end = mainSrc.indexOf('function offlineView(r: Report)', start);
  assert.ok(start > 0 && end > start);
  const fnBody = mainSrc.slice(start, end);
  const detailsIdx = fnBody.indexOf('<details class="off-more">');
  const detailsCloseIdx = fnBody.indexOf('</details>', detailsIdx);
  assert.ok(detailsIdx > 0 && detailsCloseIdx > detailsIdx);

  const outside = fnBody.slice(0, detailsIdx);
  const inside = fnBody.slice(detailsIdx, detailsCloseIdx);
  assert.equal((outside.match(/data-k="off-rp-summary"/g) ?? []).length, 0);
  assert.equal((inside.match(/data-k="off-rp-summary"/g) ?? []).length, 1);
});
