import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  computeNonCombatOutingDurationMs,
  ECONOMY,
  EXPEDITION,
  MAP_TILE_IDS,
  NON_COMBAT_OUTING_CONFIG,
} from '../src/core/config.ts';
import { newGame, idleWorkers, productionWorkers } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import {
  claimFirstAmmoTask,
  dispatchExpedition,
  dispatchNonCombatOuting,
  isNonCombatTile,
  previewNonCombatOuting,
  recruit,
  researchWorkbench,
  stepExpedition,
} from '../src/core/actions.ts';
import {
  diagnoseWorkshopGrid,
  getWorkshopStaffSnapshot,
  placeWorkshopCell,
} from '../src/core/workshopGrid.ts';
import { evaluateTaskBoard, partitionTaskItems } from '../src/core/tasks.ts';
import { evaluateOnboarding, markTipSeen } from '../src/core/onboarding.ts';
import { guideCue, nextBuild } from '../src/ui/guidedTour.ts';
import { findTile } from '../src/core/world.ts';
import { emptyReport } from '../src/core/report.ts';

function buildCustomLayoutA(s: ReturnType<typeof newGame>) {
  // 自由布局 A（底排横向折行，与旧默认格位不同，每段含真实输送带）
  s.workshop.layout = {};
  assert.equal(placeWorkshopCell(s, '0,3', 'source', 0, null).ok, true);
  assert.equal(placeWorkshopCell(s, '1,3', 'belt', 0, null).ok, true);
  assert.equal(placeWorkshopCell(s, '2,3', 'loader', 0, null).ok, true);
  assert.equal(placeWorkshopCell(s, '3,3', 'belt', 0, null).ok, true);
  assert.equal(placeWorkshopCell(s, '4,3', 'press', 3, null).ok, true);
  assert.equal(placeWorkshopCell(s, '4,2', 'belt', 3, null).ok, true);
  assert.equal(placeWorkshopCell(s, '4,1', 'bin', 0, null).ok, true);
}

function buildCustomLayoutB(s: ReturnType<typeof newGame>) {
  // 自由布局 B（中列向下折行，每段含真实输送带）
  s.workshop.layout = {};
  assert.equal(placeWorkshopCell(s, '2,0', 'source', 1, null).ok, true);
  assert.equal(placeWorkshopCell(s, '2,1', 'belt', 1, null).ok, true);
  assert.equal(placeWorkshopCell(s, '2,2', 'loader', 0, null).ok, true);
  assert.equal(placeWorkshopCell(s, '3,2', 'belt', 0, null).ok, true);
  assert.equal(placeWorkshopCell(s, '4,2', 'press', 1, null).ok, true);
  assert.equal(placeWorkshopCell(s, '4,3', 'belt', 0, null).ok, true);
  assert.equal(placeWorkshopCell(s, '5,3', 'bin', 0, null).ok, true);
}

test('V0.1.9 version bump matches package.json and package-lock.json', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as {
    version: string;
    packages: Record<string, { version: string }>;
  };
  assert.equal(pkg.version, '0.1.9');
  assert.equal(lock.version, '0.1.9');
  assert.equal(lock.packages['']?.version, '0.1.9');
});

test('V0.1.9 #49-1: 6 start mats, 3-batch pistol ammo task, no cell lock, two free layouts', () => {
  for (const build of [buildCustomLayoutA, buildCustomLayoutB]) {
    const s = newGame(1000);
    assert.equal(s.materials, 6);
    assert.equal(s.money, 0);
    assert.equal(s.proficiency.pistol1, 0);

    markTipSeen(s, 'tour_started');
    markTipSeen(s, 'tour_build');
    assert.equal(nextBuild(s), undefined);

    build(s);
    assert.equal(diagnoseWorkshopGrid(s.workshop).ok, true);

    // Run 1 batch (9s) -> 1/3, NOT claimable yet
    advance(s, 10_000, emptyReport());
    assert.equal(s.proficiency.pistol1 >= 1 && s.proficiency.pistol1 < 3, true);
    assert.equal(Boolean(s.flags.firstAmmoTaskCompleted), false);

    // Finish all 3 batches (total 6 mats -> 36 rounds)
    advance(s, 30_000, emptyReport());
    assert.equal(s.proficiency.pistol1 >= ECONOMY.firstAmmoTaskTargetBatches, true);
    assert.equal(s.flags.firstAmmoTaskCompleted, true);
    assert.equal(s.flags.firstAmmoTaskPaid, false);
    assert.equal(s.money, 0);
    assert.equal(s.ammo.pistol1, 36);

    // Manual claim grants +40 gold exactly once
    assert.equal(claimFirstAmmoTask(s).ok, true);
    assert.equal(s.money, ECONOMY.firstAmmoTaskReward);
    assert.equal(claimFirstAmmoTask(s).ok, false);
    assert.equal(s.money, ECONOMY.firstAmmoTaskReward);
  }
});

test('V0.1.9 #49-1: reversed belt and missing belt diagnosed cleanly without locking player', () => {
  const s = newGame(1000);
  s.workshop.layout = {};
  placeWorkshopCell(s, '0,0', 'source', 0, null);
  placeWorkshopCell(s, '1,0', 'loader', 2, null); // reversed
  placeWorkshopCell(s, '2,0', 'press', 0, null);
  placeWorkshopCell(s, '3,0', 'bin', 0, null);
  assert.equal(diagnoseWorkshopGrid(s.workshop).ok, false);
  assert.equal(nextBuild(s), undefined);

  // Step 2 auto-buy cue leaves autoSell untouched
  const s2 = newGame(1000);
  buildCustomLayoutA(s2);
  s2.flags.firstAmmoTaskCompleted = true;
  s2.flags.firstAmmoTaskPaid = true;
  const ob = evaluateOnboarding(s2, { activeTab: 'production', inProductionBay: true });
  assert.ok(ob.activeTip?.title.includes('缺料自动买料'));
  const pressCell = s2.workshop.layout['4,3']!;
  assert.equal(Boolean(pressCell.autoSellAmmo), false);

  // Pre-enabled autoBuy skips the auto-buy step in guideCue
  pressCell.autoBuyMaterials = true;
  s2.money = 10;
  const c = guideCue(s2, {
    tab: 'workshop',
    room: 'line',
    selected: '4,3',
    tile: MAP_TILE_IDS.tutorialWreck,
    dispatch: null,
  });
  assert.notEqual(c?.title, '勾选「缺料自动买料」');
});

test('V0.1.9 #49-2: claimable pinned at top with strict 领取 label & 持有/所需 format', () => {
  const s = newGame(1000);
  s.flags.firstAmmoTaskCompleted = true;
  const board = evaluateTaskBoard(s);
  const { activeItems } = partitionTaskItems(board.items);
  assert.equal(activeItems[0]?.id, 'first_ammo');
  assert.equal(activeItems[0]?.status, 'claimable');
  assert.equal(activeItems[0]?.ctaLabel, '领取');

  // Workbench material format (source check): 持有/所需, single CTA when missing blueprint
  const fvSrc = readFileSync('src/ui/firstVoyage.ts', 'utf8');
  assert.match(fvSrc, /\$\{have\}\/\$\{cost\}\$\{ok\?' ✓':''\}/);
  assert.match(fvSrc, /去探索找图纸/);
  assert.doesNotMatch(fvSrc, /还缺/);

  // Surplus preserved & double research guarded
  s.money = 34;
  s.workbenchBlueprint = 2;
  assert.equal(researchWorkbench(s).ok, true);
  assert.equal(s.workbenchBlueprint, 1);
  assert.equal(s.money, 30);
  assert.equal(researchWorkbench(s).ok, false);
  assert.equal(s.workbenchBlueprint, 1);
  assert.equal(s.money, 30);
});

test('V0.1.9 #22: technician primary/dual-role snapshot & wage invariant', () => {
  const s = newGame(1000);
  buildCustomLayoutA(s);
  s.money = 20;
  assert.equal(recruit(s).ok, true);
  const snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.coreInWorkshop, true);
  assert.equal(snap.coreBonusLoaderId, '2,3');
  assert.equal(idleWorkers(s) + productionWorkers(s) + s.deployed, s.workers);
  // 1 idle hired worker draws 1 gold/min; core technician is free
  assert.equal(snap.totalStaffAssigned, 1);
  assert.equal(snap.coveredSlots, 2);
});

test('V0.1.9 #25: non-combat outings require no weapon/ammo, scale duration by headcount, keep combat validation', () => {
  const s = newGame(1000);
  s.pistols = 0;
  s.rifles = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.money = 40;
  assert.equal(recruit(s).ok, true);
  assert.equal(recruit(s).ok, true);
  assert.equal(recruit(s).ok, true);

  const wreck = findTile(s.world, MAP_TILE_IDS.tutorialWreck)!;
  const explore = findTile(s.world, MAP_TILE_IDS.exploreNorth)!;
  const outpost = findTile(s.world, MAP_TILE_IDS.salvageYard)!;
  assert.equal(isNonCombatTile(wreck), true);
  assert.equal(isNonCombatTile(explore), true);
  assert.equal(isNonCombatTile(outpost), false);

  // 0 headcount blocked
  assert.equal(previewNonCombatOuting(s, wreck.id, 0).canDispatch, false);

  // 1-person baseline exact 10s / 8s
  assert.equal(computeNonCombatOutingDurationMs(EXPEDITION.tutorialWreckDurationMs, 1), 10_000);
  assert.equal(computeNonCombatOutingDurationMs(EXPEDITION.exploreSpotDurationMs, 1), 8_000);
  // Multi-person faster & respects floor/cap
  const d3 = computeNonCombatOutingDurationMs(EXPEDITION.tutorialWreckDurationMs, 3);
  assert.ok(d3 < 10_000 && d3 >= NON_COMBAT_OUTING_CONFIG.minDurationMs);

  // Dispatch wreck with 0 weapons & 0 ammo using 2 workers
  const pv = previewNonCombatOuting(s, wreck.id, 2);
  assert.equal(pv.canDispatch, true);
  assert.equal(dispatchNonCombatOuting(s, wreck.id, 2).ok, true);
  assert.equal(s.deployed, 2);
  assert.equal(idleWorkers(s), 1);

  // Double dispatch rejected while in transit
  assert.equal(dispatchNonCombatOuting(s, wreck.id, 1).ok, false);

  // Return cleanly & verify no duplicate settlement
  const rep = emptyReport();
  stepExpedition(s, s.expedition!.remainingMs, rep);
  assert.equal(s.expedition, null);
  assert.equal(s.deployed, 0);
  assert.equal(idleWorkers(s), 3);
  assert.equal(s.world.tutorialWreckClaimed, true);
  assert.equal(s.pistols, 0);
  assert.equal(s.ammo.pistol1, 0);

  // Legacy in-transit expedition with weapons preserves returned weapons
  s.deployed = 1;
  s.expedition = {
    targetTileId: explore.id,
    targetName: explore.name,
    startedAtClockMs: s.clockMs,
    durationMs: 8_000,
    remainingMs: 1_000,
    snapshot: { workers: 1, squad: [{ weapon: 'pistol', ammo: 12 }] },
  };
  stepExpedition(s, 1_000, emptyReport());
  assert.equal(s.pistols, 1);
  assert.equal(s.ammo.pistol1, 12);

  // Combat outpost STILL rejects no-weapon/no-ammo loadout
  const combatRes = dispatchExpedition(s, outpost.id, [{ weapon: 'pistol', ammo: 0 }]);
  assert.equal(combatRes.ok, false);
});
