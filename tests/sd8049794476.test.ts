import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ECONOMY, WORKBENCH } from '../src/core/config.ts';
import { evaluateDebtRecovery, evaluateProductionReadiness } from '../src/core/debtGuide.ts';
import { newGame } from '../src/core/state.ts';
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

test('SD-8049794476-1: 边界A 0金2料装料台(0,1)无人/加工台(2,1)有人 → 定位(0,1)不误导直接产弹', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.cols = 6;
  s.workshop.rows = 4;
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: 0, inProgress: false, progressMs: 0 },
    '3,1': { type: 'belt', dir: 0 },
    '4,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '5,1': { type: 'belt', dir: 0 },
    '6,1': { type: 'bin', dir: 0 },
  };
  s.captain.kind = 'idle';
  s.workers = 1;
  s.money = 0;
  s.materials = 2;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.wageDebt = 0;
  s.workbenchBlueprint = 1;
  s.workbench.researched = false;
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;

  const prod = evaluateProductionReadiness(s);
  assert.equal(prod.canProduce, false, '装料台无人时不应报告可直接产弹');
  assert.equal(prod.needRestaffLoader, true);
  assert.equal(prod.targetCellId, '2,1');

  const fvSrc = fs.readFileSync('src/ui/firstVoyage.ts', 'utf8');
  assert.match(fvSrc, /const targetAttr = prod\.targetCellId \? ` data-target-cell="\$\{prod\.targetCellId\}"` : '';/);
  assert.match(fvSrc, /装料台无人在岗，产线无法开工/);
});

test('SD-8049794476-1: 边界B 仅步枪台(需3料)有人、无人手枪台(需2料)、当前2料0金 → 不可开工，走可执行筹资路径', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
    '3,1': { type: 'splitter', dir: 0 },
    '3,0': { type: 'belt', dir: 0 },
    '3,2': { type: 'belt', dir: 0 },
    '4,0': { type: 'press', dir: 0, recipe: 'rifle1', staff: 1, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '4,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 0, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '5,0': { type: 'belt', dir: 0 },
    '5,2': { type: 'belt', dir: 0 },
    '6,0': { type: 'bin', dir: 0 },
    '6,2': { type: 'bin', dir: 0 },
  };
  s.workshop.active = true;
  s.learned.rifle1 = true;
  s.captain.kind = 'idle';
  s.workers = 2;
  s.money = 0;
  s.materials = 2;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.deviceParts = 0;
  s.gunParts = 0;
  s.wageDebt = 0;
  s.workbenchBlueprint = 1;
  s.workbench.researched = false;
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;

  const prod = evaluateProductionReadiness(s);
  assert.equal(prod.canProduce, false, '不能借用无人手枪台的 2 料需求误判步枪台可开工');
  assert.equal(prod.minMatCost, 3);

  const cueBench = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.equal(cueBench?.target, '[data-act="contract-on"]');
  const cue = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.equal(cue?.target, '[data-act="contract-on"]');
});

test('SD-8049794476-2: 欠薪栏复员按钮必须携带 data-target-cell（覆盖双线可达4,0而非4,2）', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  // 两条独立同配方产线：装料台(2,0)仅连(4,0)，装料台(2,2)连(4,2)
  s.workshop.layout = {
    '0,0': { type: 'source', dir: 0 },
    '1,0': { type: 'belt', dir: 0 },
    '2,0': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0, pendingDeliveryRecipe: 'pistol1' },
    '3,0': { type: 'belt', dir: 0 },
    '4,0': { type: 'press', dir: 0, recipe: 'pistol1', staff: 0, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '5,0': { type: 'belt', dir: 0 },
    '6,0': { type: 'bin', dir: 0 },
    '0,2': { type: 'source', dir: 0 },
    '1,2': { type: 'belt', dir: 0 },
    '2,2': { type: 'loader', dir: 0, staff: 0, inProgress: false, progressMs: 0 },
    '3,2': { type: 'belt', dir: 0 },
    '4,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 0, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '5,2': { type: 'belt', dir: 0 },
    '6,2': { type: 'bin', dir: 0 },
  };
  s.wageDebt = 8;
  s.money = 0;
  s.materials = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.captain.kind = 'idle';

  const plan = evaluateDebtRecovery(s);
  const goProd = plan.actions.find((a) => a.id === 'go-production');
  assert.ok(goProd);
  assert.equal(goProd.targetCellId, '4,0');

  const v17Src = fs.readFileSync('src/ui/v17Views.ts', 'utf8');
  assert.match(v17Src, /data-act="\$\{a\.id\}"\$\{a\.targetCellId \? ` data-target-cell="\$\{esc\(a\.targetCellId\)\}"` : ''\}/);
});

test('SD-8049794476-3: 首航 0人1金36发在甲板/整备台/残骸页均指向可见黑市页签；返航1/3金先引导免费拆解', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workbench.researched = true;
  s.workbench.deployed = true;
  s.world.tutorialWreckClaimed = false;
  s.damagedTutorialAk47 = 0;
  s.workbench.firstRifleRepaired = false;
  s.workers = 0;
  s.money = 1;
  s.ammo.pistol1 = 36;
  s.wageDebt = 0;

  for (const ui of [
    baseUi({ tab: 'workshop', room: 'deck' }),
    baseUi({ tab: 'workshop', room: 'workbench' }),
    baseUi({ tab: 'region', room: 'deck', tile: 'tile_wreck' }),
  ]) {
    const cue = guideCue(s, ui);
    assert.ok(cue);
    assert.equal(cue.target, '[data-tab="market"]');
  }

  // 返航后有待拆坏枪 + 待修 AK + 仅 1 或 3 金（小于修枪费）→ 先引导免费拆解
  s.world.tutorialWreckClaimed = true;
  s.damagedWeapons = 1;
  s.damagedTutorialAk47 = 1;
  s.gunParts = 0;
  for (const gold of [1, 3]) {
    s.money = gold;
    assert.ok(gold < WORKBENCH.repairMoneyCost);
    const cue = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
    assert.ok(cue);
    assert.equal(cue.target, '[data-act="wb-dismantle-scrap"]');
  }

  // 拆解完成后（枪件足、仅 1/3 金），应引导筹集差额
  s.damagedWeapons = 0;
  s.gunParts = WORKBENCH.repairGunPartsCost;
  s.money = 1;
  s.ammo.pistol1 = 24;
  const fundCue = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.ok(fundCue);
  assert.equal(fundCue.target, '[data-tab="market"]');
  assert.match(fundCue.title, new RegExp(`差 ${WORKBENCH.repairMoneyCost - 1} 金`));
  assert.ok(ECONOMY.recruitFee > 0);
});

test('SD-8049794476-4: 离线账单折叠时隐藏 off-rp-summary 来源行，展开后唯一保留', () => {
  const mainSrc = fs.readFileSync('src/main.ts', 'utf8');
  const billIdx = mainSrc.indexOf('function billDetails(r: Report)');
  assert.ok(billIdx > 0);
  const billSlice = mainSrc.slice(billIdx, billIdx + 4200);
  const detailsPos = billSlice.indexOf('<details class="off-more">');
  assert.ok(detailsPos > 0);
  const beforeDetails = billSlice.slice(0, detailsPos);
  const insideDetails = billSlice.slice(detailsPos);

  assert.doesNotMatch(beforeDetails, /data-k="off-rp-summary"/, '折叠态明细外不得显示资源点来源行');
  assert.equal((insideDetails.match(/data-k="off-rp-summary"/g) ?? []).length, 1, '展开明细内须唯一保留一次资源点原料产出');
  assert.doesNotMatch(insideDetails, /资源点原料入库/, '折叠明细内不得重复显示同一笔资源点原料入库');
  assert.match(beforeDetails, /filteredEvents = r\.events\.filter\(\(e\) => !e\.includes\('周期产出'\)\)/);
});
