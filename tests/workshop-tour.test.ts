import { MAP_TILE_IDS } from '../src/core/config.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimFirstAmmoTask } from '../src/core/actions.ts';
import { newGame } from '../src/core/state.ts';
import { serialize, deserialize } from '../src/core/save.ts';
import { advance } from '../src/core/sim.ts';
import { evaluateWorkshopAlerts } from '../src/core/workshopVisual.ts';
import { setPressAutomation, subscribeWorkshopFlowEvents } from '../src/core/workshopGrid.ts';
import { markTipSeen } from '../src/core/onboarding.ts';
import { guideCue } from '../src/ui/guidedTour.ts';

test('两人装料、三人加工，自动补料不因产能差而报警，实际出弹不加速', () => {
  const s = newGame(0);
  s.workshop.active = true;
  s.money = 205023;
  s.flags.firstAmmoTaskPaid = true;
  s.proficiency.pistol1 = 400;
  s.workers = 4;
  s.materials = 0;
  Object.assign(s.workshop.layout['2,1']!, { autoBuyMaterials: true, autoSellAmmo: true, staff: 3 });
  s.workshop.layout['0,1']!.staff = 2;
  const events: number[] = [];
  const unsub = subscribeWorkshopFlowEvents(e => {
    if (e.kind === 'produce') events.push(e.atClockMs ?? e.clockMs);
  });
  try {
    for (let i = 0; i < 600; i++) {
      advance(s, 100);
      assert.equal(evaluateWorkshopAlerts(s).count, 0);
    }
    assert.equal(events.length, 31);
    assert.deepEqual(events.slice(0, 3), [3115, 4990, 6865]);
    assert.ok(events.slice(1).every((v, i) => v - events[i]! === 1875));
  } finally { unsub(); }
});

test('已付料的首批不误报，耗尽且未开启自动买料后报缺料', () => {
  const s = newGame(0);
  s.materials = 2; // 从最后一批料开始测耗尽缺料告警
  s.workshop.active = true;
  for (let i = 0; i < 89; i++) {
    advance(s, 100);
    assert.equal(evaluateWorkshopAlerts(s).count, 0);
  }
  advance(s, 100);
  assert.equal(evaluateWorkshopAlerts(s).byCell['2,1']?.kind, 'starved');
});

test('首批到账、关页读档、返航均不替玩家点击引导确认', () => {
  const s = newGame(0);
  s.workshop.active = true;
  markTipSeen(s, 'tour_started');
  const ui = {tab: 'workshop', room: 'deck', selected: null, tile: '', dispatch: null};
  const first = guideCue(s, ui);
  advance(s, 30000);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(s.flags.firstAmmoTaskPaid, false);
  assert.equal(s.money, 0);
  assert.deepEqual(guideCue(deserialize(serialize(s)), ui), first);
  ui.room = 'line';
  // V0.1.9：完成 3 批后直接指向任务框手动领取
  assert.equal(guideCue(s, ui)?.target, '[data-act="open-tasks"]');
  markTipSeen(s, 'tour_inspected');
  assert.equal(guideCue(deserialize(serialize(s)), ui)?.target, '[data-act="open-tasks"]');
  assert.equal(claimFirstAmmoTask(s).ok, true);
  assert.equal(s.flags.firstAmmoTaskPaid, true);
  assert.equal(s.money, 40);
  assert.equal(guideCue(deserialize(serialize(s)), ui)?.action, 'first');
  markTipSeen(s, 'step1_first_batch');
  assert.equal(guideCue(s, ui)?.target, '[data-ws-cell="2,1"]');
  markTipSeen(s, 'tour_dispatched');
  s.world.tutorialWreckClaimed = true;
  assert.equal(guideCue(deserialize(serialize(s)), ui)?.action, 'return');
  markTipSeen(s, 'step3_safe_wreck');
  assert.equal(guideCue(s, ui)?.target, '[data-act="go-deck"]');
});

test('提前开启直售后，引导玩家手动留弹，库存足够才回到出征', () => {
  const s = newGame(0);
  s.workshop.active = true;
  markTipSeen(s, 'tour_started');
  advance(s, 1500);
  const press = s.workshop.layout['2,1']!;
  setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true });
  advance(s, 9000);
  markTipSeen(s, 'tour_inspected');
  markTipSeen(s, 'step1_first_batch');
  s.workers = 1;
  const ui = { tab: 'workshop', room: 'line', selected: '2,1', tile: '', dispatch: null };
  assert.equal(s.ammo.pistol1, 0);
  assert.equal(guideCue(s, { ...ui, selected: null })?.target, '[data-ws-cell="2,1"]');
  assert.equal(guideCue(deserialize(serialize(s)), ui)?.target, '[data-press-auto-sell="2,1"]');
  assert.equal(press.autoSellAmmo, true);
  setPressAutomation(s, '2,1', { autoSellAmmo: false });
  assert.equal(guideCue(s, ui)?.title, '等手枪弹入库');
  for (let i = 0; i < 100 && s.ammo.pistol1 < 12; i++) advance(s, 100);
  assert.equal(s.ammo.pistol1, 12);
  // V0.1.9：留足 12 发后先回甲板看整备台缺口
  assert.equal(guideCue(s, ui)?.target, '[data-act="go-deck"]');
  setPressAutomation(s, '2,1', { autoSellAmmo: true });
  // V0.1.1：先去整备台看清图纸/金币缺口，再引导去区域图残骸
  assert.equal(guideCue(s, ui)?.target, '[data-act="go-deck"]');
  assert.equal(guideCue(s, { ...ui, room: 'deck' })?.target, '[data-deck-hot="workbench"]');
  assert.equal(guideCue(s, { ...ui, room: 'workbench' })?.target, '[data-act="go-wreck"]');
  markTipSeen(s, 'tour_bench_gap_seen');
  assert.equal(guideCue(s, ui)?.target, '[data-tab="region"]');
});

test('出征引导跟随实际配装校验，零库存旧档和空小队不指向禁用按钮', () => {
  const s = newGame(0);
  s.workers = 1;
  const ui = { tab: 'region', room: 'line', selected: null, tile: MAP_TILE_IDS.tutorialWreck,
    dispatch: MAP_TILE_IDS.tutorialWreck, canDispatch: false };
  s.ammo.pistol1 = 0;
  assert.equal(guideCue(s, ui)?.target, '[data-act="close-dispatch-modal"]');
  s.ammo.pistol1 = 12;
  assert.equal(guideCue(s, ui)?.target, '[data-gun="pistol"]');
  assert.equal(guideCue(s, { ...ui, canDispatch: true })?.target, '[data-act="confirm-dispatch"]');
  s.loadoutPresets.find(p => p.id === 'preset-pistol')!.ammo = 24;
  assert.match(guideCue(s, ui)!.body, /24 发/);
});

test('首批手动售空或手枪配套调到两夹，缺原料时先引导单独买料', () => {
  for (const rounds of [12, 24]) {
    const s = newGame(0);
    s.workshop.active = true;
    advance(s, 30000);
    assert.equal(claimFirstAmmoTask(s).ok, true);
    markTipSeen(s, 'step1_first_batch');
    s.ammo.pistol1 = rounds - 12;
    s.loadoutPresets.find(p => p.id === 'preset-pistol')!.ammo = rounds;
    const ui = { tab: 'workshop', room: 'line', selected: '2,1', tile: '', dispatch: null };
    assert.equal(guideCue(deserialize(serialize(s)), ui)?.target, '[data-press-auto-buy="2,1"]');
    setPressAutomation(s, '2,1', { autoBuyMaterials: true });
    assert.equal(s.workshop.layout['2,1']!.autoSellAmmo, false);
    advance(s, 15000);
    assert.ok(s.ammo.pistol1 >= rounds);
    assert.equal(guideCue(s, ui)?.target, '[data-act="recruit"]');
  }
});

import { nextBuild } from '../src/ui/guidedTour.ts';
import { placeWorkshopCell, undoWorkshopLayout, expandWorkshopGrid, rotateWorkshopCell } from '../src/core/workshopGrid.ts';

test('空舱自由布线含图示引导，中途读档和撤销后均可继续，接通前没有产弹或发奖', () => {
  let s = newGame(0);
  s.workshop.layout = {};
  s.workshop.active = true;
  markTipSeen(s,'tour_started');
  markTipSeen(s,'tour_build');
  const ui = {tab:'workshop',room:'line',selected:null,tile:'',dispatch:null};
  // V0.1.9: nextBuild 恒返回 undefined，不锁定格位、不代摆或自动转向；引导附带真实格图示
  assert.equal(nextBuild(s), undefined);
  const startCue = guideCue(s, ui);
  assert.equal(startCue?.target, '[data-k="ws-board"]');
  assert.ok(startCue?.diagramHtml?.includes('tour-wiring-diagram'));
  const starterCells = [
    ['0,3', 'source', 3], ['0,2', 'belt', 3], ['0,1', 'loader', 0],
    ['1,1', 'belt', 0], ['2,1', 'press', 0], ['3,1', 'belt', 0], ['4,1', 'bin', 0],
  ] as const;
  for (const [id, type, dir] of starterCells) {
    s = deserialize(serialize(s));
    advance(s, 12000);
    assert.equal(s.money, 0);
    assert.equal(s.ammo.pistol1, 0);
    assert.equal(nextBuild(s), undefined);
    assert.ok(placeWorkshopCell(s, id, type, dir).ok);
  }
  assert.ok(undoWorkshopLayout(s).ok);
  assert.ok(placeWorkshopCell(s, '4,1', 'bin', 0).ok);
  assert.ok(rotateWorkshopCell(s, '0,2', 0).ok);
  assert.equal(guideCue(s, ui)?.target, '[data-k="ws-board"]');
  assert.ok(rotateWorkshopCell(s, '0,2', 3).ok);
  advance(s, 30000);
  assert.equal(s.ammo.pistol1, 36);
  assert.equal(s.money, 0);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(s.flags.firstAmmoTaskPaid, false);
  markTipSeen(s, 'tour_inspected');
  assert.equal(guideCue(deserialize(serialize(s)), ui)?.target, '[data-act="open-tasks"]');
  assert.equal(claimFirstAmmoTask(s).ok, true);
  assert.equal(s.money, 40);
  assert.equal(guideCue(deserialize(serialize(s)), ui)?.target, '[data-act="guide-first"]');
});

test('首航先选人后配装，缺弹时返回补给，出征确认由可用库存决定', () => {
  const s = newGame(0);
  s.workers = 1;
  const ui = {tab:'region',room:'deck',selected:null,tile:'2,2',dispatch:'2,2',crewChosen:false,canDispatch:false};
  assert.equal(guideCue(s,ui)?.target,'[data-act="close-dispatch-modal"]');
  s.ammo.pistol1=12;
  assert.equal(guideCue(s,ui)?.target,'[data-act="choose-crew"]');
  ui.crewChosen=true;
  assert.equal(guideCue(s,ui)?.target,'[data-gun="pistol"]');
  assert.equal(guideCue(s,{...ui,gun:'pistol'})?.target,'[data-act="load-mag"]');
  ui.canDispatch=true;
  assert.equal(guideCue(s,ui)?.target,'[data-act="confirm-dispatch"]');
});

test('每级扩舱保留设备、方向和库存，旧版稍后提示不阻止按条件扩建', () => {
  const s = newGame(0);
  s.workshop.active = true;
  s.workbench.firstRifleRepaired = true;
  markTipSeen(s,'step6_expand_door');
  const ui = {tab:'workshop',room:'line',selected:null,tile:'',dispatch:null};
  const original=structuredClone(s.workshop.layout);
  for (const [level,cols,rows] of [[2,8,4],[3,10,5],[4,12,5]] as const) {
    s.mechanicLevel=level;
    assert.equal(guideCue(s,ui)?.target,'[data-ws-act="expand"]');
    assert.ok(expandWorkshopGrid(s).ok);
    assert.deepEqual([s.workshop.cols,s.workshop.rows],[cols,rows]);
    assert.deepEqual(s.workshop.layout,original);
    assert.equal(s.materials,6);
    // V0.1.1：结束引导前须先实际打开任务框查看下一步目标（独立 postExpandTaskSeen 标志）
    assert.equal(guideCue(s,ui)?.target,'[data-act="open-tasks"]');
    s.flags.postExpandTaskSeen = true;
    assert.equal(guideCue(s,ui),null);
    s.flags.postExpandTaskSeen = false;
  }
});

import { dispatchExpedition } from '../src/core/expedition.ts';
test('普通搜救清单随实际入库变化，重读不重复结算或额外发放图纸', () => {
  const s = newGame(0);
  s.money=80;
  s.workers=1;
  s.ammo.pistol1=12;
  s.workshop.active=true;
  s.workshop.layout={};
  const spot=MAP_TILE_IDS.exploreNorth;
  const start=s.materials;
  for (let i=0;i<2;i++) {
    assert.ok(dispatchExpedition(s,spot,[{weapon:'pistol',ammo:12}]).ok);
    const report=advance(s,8100);
    assert.deepEqual(report.salvage,i===0?{materials:2}:{deviceParts:1});
    assert.equal(s.workbenchBlueprint,0);
    const reloaded=deserialize(serialize(s));
    assert.equal(advance(reloaded,500).salvage,undefined);
    assert.equal(reloaded.materials,start+2);
    assert.equal(reloaded.deviceParts,i);
  }
});
