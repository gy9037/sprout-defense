import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import {
  RAW_PARCEL_DURATION_MS,
  diagnoseSplitterCell,
  setMachineStaff,
  subscribeWorkshopFlowEvents,
} from '../src/core/workshopGrid.ts';
import { WorkshopCargoTracker } from '../src/core/workshopVisual.ts';

function setupNorthSplitterLine() {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workers = 1;
  s.deployed = 0;
  s.captain = { kind: 'idle' };
  s.materials = 20;
  s.ammo.pistol1 = 0;
  s.workshop.layout['0,2'] = { type: 'splitter', dir: 3 };
  return s;
}

test('SD-8085106179 #2-1: 真实领料后在途亮 1/3，推进至 1107ms（inProgress=true 且原料箱已消失）及时回落 0/3', () => {
  const s = setupNorthSplitterLine();
  const tracker = new WorkshopCargoTracker();
  let wallNow = 1000;
  let pickups = 0;
  const unsub = subscribeWorkshopFlowEvents((ev) => {
    if (ev.kind === 'pickup') pickups += 1;
    tracker.onFlowEvent(s.workshop, ev, wallNow);
  });

  try {
    // 1) 真实推进 1ms 触发装料台领料（产生真实 pickup 事件与原料箱）
    advance(s, 1);
    tracker.sync(s, 1, wallNow);
    assert.equal(pickups, 1, '首帧应真实领料 1 次');
    assert.equal(s.workshop.layout['0,1']!.inProgress, true);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length);

    const d0 = diagnoseSplitterCell(s.workshop, '0,2', s);
    assert.ok(d0);
    assert.equal(d0.outlets.find((o) => o.dir === 3)?.feedingNow, true);
    assert.equal(d0.feedingCount, 1);
    assert.match(d0.summary, /本批供料 1\/3/);

    // 2) 在途 800ms（仍小于 850ms）保持北口 1/3
    advance(s, 800);
    wallNow += 800;
    tracker.sync(s, 800, wallNow);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length);
    const d800 = diagnoseSplitterCell(s.workshop, '0,2', s);
    assert.ok(d800);
    assert.equal(d800.outlets.find((o) => o.dir === 3)?.feedingNow, true);
    assert.equal(d800.feedingCount, 1);

    // 3) 真实推进至领料后 1107ms（绝不手动清除 inProgress）
    const remainTo1107 = 1107 - 801;
    advance(s, remainTo1107);
    wallNow += remainTo1107;
    tracker.sync(s, remainTo1107, wallNow);
    assert.equal(pickups, 1, '1107ms 时无第二批领料');
    assert.equal(s.workshop.layout['0,1']!.inProgress, true, '1107ms 时装料台仍为 inProgress=true');
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length);

    const d1107 = diagnoseSplitterCell(s.workshop, '0,2', s);
    assert.ok(d1107);
    assert.equal(d1107.outlets.find((o) => o.dir === 3)?.feedingNow, false, '1107ms 时北口必须已清回 0/3');
    assert.equal(d1107.feedingCount, 0);
    assert.match(d1107.summary, /本批供料 0\/3/);

    // 4) 推进至下一批真正领料时（约 3000ms），北口必须重新点亮 1/3
    advance(s, 1892);
    wallNow += 1892;
    tracker.sync(s, 1892, wallNow);
    advance(s, 108);
    wallNow += 108;
    tracker.sync(s, 108, wallNow);
    assert.equal(pickups, 2, '应真正产生第二批领料');
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length);
    const dNext = diagnoseSplitterCell(s.workshop, '0,2', s);
    assert.ok(dNext);
    assert.equal(dNext.outlets.find((o) => o.dir === 3)?.feedingNow, true);
    assert.equal(dNext.feedingCount, 1);
    assert.match(dNext.summary, /本批供料 1\/3/);
  } finally {
    unsub();
  }
});

test('SD-8085106179 #2-2: 撤岗后快速复岗、短冷启动/读档与待交付无人在岗（无新领料）绝不重亮 1/3', () => {
  const s = setupNorthSplitterLine();
  const tracker = new WorkshopCargoTracker();
  let wallNow = 1000;
  let pickups = 0;
  const unsub = subscribeWorkshopFlowEvents((ev) => {
    if (ev.kind === 'pickup') pickups += 1;
    tracker.onFlowEvent(s.workshop, ev, wallNow);
  });

  try {
    // 真实领料并在途
    advance(s, 100);
    wallNow += 100;
    tracker.sync(s, 100, wallNow);
    assert.equal(pickups, 1);
    assert.equal(diagnoseSplitterCell(s.workshop, '0,2', s)?.feedingCount, 1);

    // 撤人：原料箱立即清除，北口回落 0/3
    assert.equal(setMachineStaff(s, '0,1', 0).ok, true);
    tracker.sync(s, 10, wallNow + 10);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length);
    assert.equal(diagnoseSplitterCell(s.workshop, '0,2', s)?.feedingCount, 0);

    // 快速复岗（距首领料仅 120ms < 850ms，且 inProgress 仍为 true），无新领料不得重亮 1/3
    assert.equal(setMachineStaff(s, '0,1', 1).ok, true);
    wallNow += 20;
    tracker.sync(s, 10, wallNow);
    assert.equal(pickups, 1);
    assert.equal(s.workshop.layout['0,1']!.inProgress, true);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length);
    assert.equal(diagnoseSplitterCell(s.workshop, '0,2', s)?.feedingCount, 0, '快速复岗无新领料不得重亮 1/3');

    // 待交付半成品且无人值守时，不得亮 1/3
    s.workshop.layout['0,1']!.inProgress = false;
    s.workshop.layout['0,1']!.pendingDeliveryRecipe = 'pistol1';
    assert.equal(setMachineStaff(s, '0,1', 0).ok, true);
    assert.equal(diagnoseSplitterCell(s.workshop, '0,2', s)?.feedingCount, 0, '待交付无人值守不得亮 1/3');

    // 短冷启动 / 读档（仅带 inProgress=true 与 progressMs=100，无实际在途原料箱）不得亮 1/3
    const cold = deserialize(serialize(s));
    cold.workshop.layout['0,1']!.staff = 1;
    cold.workshop.layout['0,1']!.inProgress = true;
    cold.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
    cold.workshop.layout['0,1']!.targetPressId = '2,1';
    cold.workshop.layout['0,1']!.progressMs = 100;
    cold.workshop.layout['0,1']!.pendingDeliveryRecipe = null;
    assert.ok(RAW_PARCEL_DURATION_MS === 850);
    assert.equal(diagnoseSplitterCell(cold.workshop, '0,2', cold)?.feedingCount, 0, '读档冷启动无在途原料箱不得亮 1/3');
  } finally {
    unsub();
  }
});
