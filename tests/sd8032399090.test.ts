import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { evaluateDebtRecovery } from '../src/core/debtGuide.ts';
import { newGame } from '../src/core/state.ts';
import { evaluateTaskBoard } from '../src/core/tasks.ts';
import { guideCue } from '../src/ui/guidedTour.ts';
import { createDefaultWorkshopGrid } from '../src/core/workshopGrid.ts';
import { WORKBENCH } from '../src/core/config.ts';

function readyWorkshopState() {
  const s = newGame(0);
  s.workshop = createDefaultWorkshopGrid();
  s.flags.guideSkipped = false;
  s.flags.firstAmmoTaskCompleted = false;
  s.flags.firstAmmoTaskPaid = false;
  s.captain.kind = 'permanent';
  s.workers = 1;
  s.deployed = 0;
  s.materials = 0;
  s.money = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.wageDebt = 1;
  return s;
}

test('debtGuide: paid 2-material in-progress press batch must NOT report no_path', () => {
  const s = readyWorkshopState();
  const press = Object.values(s.workshop.layout).find((c) => c.type === 'press')!;
  press.inProgress = true;
  press.recipe = 'pistol1';
  const plan = evaluateDebtRecovery(s);
  assert.notEqual(plan.status, 'no_path');
  assert.ok(plan.actions.some((a) => a.id === 'go-production'));
  assert.match(plan.actions.find((a) => a.id === 'go-production')!.label, /在制/);
});

test('debtGuide: in-progress loader batch (0 warehouse mat, 0 gold) must NOT report no_path', () => {
  const s = readyWorkshopState();
  const loader = Object.values(s.workshop.layout).find((c) => c.type === 'loader')!;
  loader.inProgress = true;
  const plan = evaluateDebtRecovery(s);
  assert.notEqual(plan.status, 'no_path');
  assert.ok(plan.actions.some((a) => a.id === 'go-production'));
});

test('debtGuide: 1 material + 2 gold can buy 1 missing material for pistol1 batch', () => {
  const s = readyWorkshopState();
  s.wageDebt = 5;
  s.materials = 1;
  s.money = 2;
  const plan = evaluateDebtRecovery(s);
  assert.notEqual(plan.status, 'no_path');
  assert.ok(plan.actions.some((a) => a.id === 'go-production'));
});

test('debtGuide: surplus 4th device part or 3rd gun part is sellable; protected counts are not', () => {
  const s = readyWorkshopState();
  s.world.tutorialWreckClaimed = true;
  s.damagedTutorialAk47 = 1;
  s.workbench.deployed = false;
  s.deviceParts = WORKBENCH.deployDevicePartsCost; // 3 hard-protected (不可售)
  s.gunParts = WORKBENCH.repairGunPartsCost; // 2 hard-protected (不可售)
  s.captain.kind = 'contract'; // 已开启代加工，排除主动开启按钮以测试纯无物资可售分支
  const pProtected = evaluateDebtRecovery(s);
  assert.equal(pProtected.actions.some((a) => a.id === 'go-market'), false);
  assert.equal(pProtected.status, 'no_path');

  s.deviceParts = WORKBENCH.deployDevicePartsCost + 1; // 4th part sellable
  const pDev = evaluateDebtRecovery(s);
  assert.ok(pDev.actions.some((a) => a.id === 'go-market'));
  assert.match(pDev.actions.find((a) => a.id === 'go-market')!.hint, /设备零件 1 个/);

  s.deviceParts = 0;
  s.workbench.deployed = true;
  s.workbench.firstRifleRepaired = false;
  s.gunParts = WORKBENCH.repairGunPartsCost + 1; // surplus gun part
  const pGun = evaluateDebtRecovery(s);
  assert.ok(pGun.actions.some((a) => a.id === 'go-market'));
  assert.match(pGun.actions.find((a) => a.id === 'go-market')!.hint, /枪械零件 1 个/);
});

test('debtGuide: contract captain 30s->2g is a real earning path; sole worker on expedition does not suggest go-production', () => {
  const s = readyWorkshopState();
  s.captain.kind = 'contract';
  s.workers = 1;
  s.deployed = 1;
  s.materials = 10;
  s.money = 0;
  const plan = evaluateDebtRecovery(s);
  assert.equal(plan.actions.some((a) => a.id === 'go-production'), false);
  assert.equal(plan.status, 'no_path');
  assert.match(plan.passiveIncomeHint ?? '', /30 秒入账 2 金/);
});

test('guidedTour: owned blueprint does not point back to map; fundraising on market/line does not bounce back to workbench', () => {
  const s = newGame(0);
  s.workshop = createDefaultWorkshopGrid();
  s.workbenchBlueprint = 1;
  s.world.tutorialWreckClaimed = false;
  s.workbench.researched = false;
  s.money = 1;
  s.ammo.pistol1 = 24;

  const cueOnDeck = guideCue(s, { tab: 'workshop', room: 'deck', selected: null, tile: '', dispatch: null });
  assert.equal(cueOnDeck?.target, '[data-tab="market"]');

  const cueOnBench = guideCue(s, { tab: 'workshop', room: 'workbench', selected: null, tile: '', dispatch: null });
  assert.equal(cueOnBench?.target, '[data-tab="market"]');

  const cueOnMarket = guideCue(s, { tab: 'market', room: 'workbench', selected: null, tile: '', dispatch: null });
  assert.equal(cueOnMarket?.target, '[data-act="sell-ammo"][data-recipe="pistol1"]:not([data-batches]):not([data-keep])');

  const cueOnLine = guideCue(s, { tab: 'workshop', room: 'line', selected: null, tile: '', dispatch: null });
  assert.equal(cueOnLine?.target, '[data-tab="market"]');
});

test('guidedTour: suppresses disabled recruit cue when in wage debt', () => {
  const s = newGame(0);
  s.workshop = createDefaultWorkshopGrid();
  s.flags.mainlineStepReached = 3;
  s.ammo.pistol1 = 24;
  s.workers = 0;
  s.wageDebt = 1;
  const cue = guideCue(s, { tab: 'workshop', room: 'line', selected: null, tile: '', dispatch: null });
  assert.notEqual(cue?.target, '[data-act="recruit"]');
});

test('tasks: first_ammo provides executable go-production CTA when not yet completed', () => {
  const s = newGame(0);
  s.flags.guideSkipped = true;
  const board = evaluateTaskBoard(s);
  const first = board.items.find((it) => it.id === 'first_ammo')!;
  assert.equal(first.ctaAct, 'go-production');
  assert.equal(first.ctaLabel, '去生产间');
});

test('package-lock.json root versions match package.json (0.1.6)', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.version, '0.1.6');
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
});
