import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { newGame } from '../src/core/state.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import {
  RAW_PARCEL_DURATION_MS,
  diagnoseSplitterCell,
  recordWorkshopRawTransit,
  setPressRecipe,
  subscribeWorkshopFlowEvents,
} from '../src/core/workshopGrid.ts';
import { WorkshopCargoTracker } from '../src/core/workshopVisual.ts';

function setupNorthSplitterLine() {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.learned.rifle1 = true;
  s.workers = 1;
  s.deployed = 0;
  s.captain = { kind: 'idle' };
  s.materials = 20;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.workshop.layout['0,2'] = { type: 'splitter', dir: 3 };
  return s;
}

test('SD-8086188768 #2-1: 双原料架仅下路经输送带有效且原料箱真实越过北口时，必须报 1/3', () => {
  const s = setupNorthSplitterLine();
  // 新增上侧紧邻装料台的原料架 0,0（无输送带直连），下路 0,3 -> 0,2(分流器朝北) -> 0,1(装料台) 为唯一经输送带路径
  s.workshop.layout['0,0'] = { type: 'source', dir: 1 };

  const tracker = new WorkshopCargoTracker();
  let wallNow = 1000;
  let pickups = 0;
  let lastPickupFrom = '';
  const unsub = subscribeWorkshopFlowEvents((ev) => {
    if (ev.kind === 'pickup') {
      pickups += 1;
      lastPickupFrom = ev.fromId;
    }
    tracker.onFlowEvent(s.workshop, ev, wallNow);
  });

  try {
    const t0 = performance.now();
    advance(s, 1);
    tracker.sync(s, 1, wallNow);
    const diag1 = diagnoseSplitterCell(s.workshop, '0,2', s);
    const uiDeltaMs = +(performance.now() - t0).toFixed(3);

    assert.equal(pickups, 1, '首帧应真实领料 1 次');
    assert.equal(lastPickupFrom, '0,3', '真实领料必须来自经输送带连接的下路原料架 0,3');
    const rawParcels = tracker.getParcels().filter((p) => p.kind === 'raw');
    const qLen = (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length;
    assert.equal(rawParcels.length, qLen, '在途原料箱数量必须严格等于 #91 rawQueues');
    assert.ok(rawParcels.length >= 1, '应有真实在途原料箱');
    assert.deepEqual(rawParcels[0]!.path, ['0,3', '0,2', '0,1'], '原料箱路径必须真实越过分流器 0,2 北口');
    assert.ok(diag1);
    assert.equal(diag1.outlets.find((o) => o.dir === 3)?.feedingNow, true, '北口必须亮起');
    assert.equal(diag1.feedingCount, 1);
    assert.match(diag1.summary, /本批供料 1\/3/);

    console.log(
      JSON.stringify({
        case: 'SD-8086188768 #2-1 dual-source',
        batch: 1,
        pickupFrom: lastPickupFrom,
        parcelPath: rawParcels[0]!.path,
        panelSummary: diag1.summary,
        materials: s.materials,
        uiRefreshDeltaMs: uiDeltaMs,
      }),
    );

    // 推进至 800ms 仍在途，北口保持 1/3
    advance(s, 800);
    wallNow += 800;
    tracker.sync(s, 800, wallNow);
    const diag800 = diagnoseSplitterCell(s.workshop, '0,2', s);
    assert.ok(diag800);
    assert.equal(diag800.feedingCount, 1);

    // 推进至 1107ms 已到达，北口清回 0/3
    const remain = 1107 - 801;
    advance(s, remain);
    wallNow += remain;
    tracker.sync(s, remain, wallNow);
    const diag1107 = diagnoseSplitterCell(s.workshop, '0,2', s);
    assert.ok(diag1107);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length);
    assert.equal(diag1107.feedingCount, 0);
    assert.match(diag1107.summary, /本批供料 0\/3/);
  } finally {
    unsub();
  }
});

test('SD-8086188768 #2-2: 切换配方退料后无真实运输，北口必须立即清回 0/3', () => {
  const s = setupNorthSplitterLine();
  const initialMats = s.materials;
  const tracker = new WorkshopCargoTracker();
  let wallNow = 1000;
  let pickups = 0;
  const unsub = subscribeWorkshopFlowEvents((ev) => {
    if (ev.kind === 'pickup') pickups += 1;
    tracker.onFlowEvent(s.workshop, ev, wallNow);
  });

  try {
    advance(s, 100);
    wallNow += 100;
    tracker.sync(s, 100, wallNow);
    assert.equal(pickups, 1);
    assert.ok(s.materials < initialMats, '领料后库存应已扣除');
    assert.equal(diagnoseSplitterCell(s.workshop, '0,2', s)?.feedingCount, 1);

    const t0 = performance.now();
    const res = setPressRecipe(s, '2,1', 'rifle1');
    assert.equal(res.ok, true);
    assert.equal(s.materials, initialMats, '切换配方后原料必须全额退还');
    assert.equal(s.workshop.layout['0,1']!.inProgress, false);
    assert.equal(s.workshop.layout['0,1']!.pendingDeliveryRecipe, null);

    // 切配方退料后（此时距领料仅 100ms < 850ms），必须立刻回到 0/3 且无在途原料箱
    tracker.sync(s, 0, wallNow);
    const diagAfter = diagnoseSplitterCell(s.workshop, '0,2', s);
    const uiDeltaMs = +(performance.now() - t0).toFixed(3);
    assert.ok(diagAfter);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, 0);
    assert.equal(diagAfter.outlets.find((o) => o.dir === 3)?.feedingNow, false);
    assert.equal(diagAfter.feedingCount, 0);
    assert.match(diagAfter.summary, /本批供料 0\/3/);

    console.log(
      JSON.stringify({
        case: 'SD-8086188768 #2-2 recipe-switch-refund',
        materialsAfterRefund: s.materials,
        rawParcels: tracker.getParcels().filter((p) => p.kind === 'raw').length,
        panelSummary: diagAfter.summary,
        uiRefreshDeltaMs: uiDeltaMs,
      }),
    );
  } finally {
    unsub();
  }
});

test('SD-8086188768 #2-3: 离线末批恢复首屏仅剩半成品时，北口必须为 0/3，待新原料真正领料才亮 1/3', () => {
  const s = setupNorthSplitterLine();
  const tracker = new WorkshopCargoTracker();
  let wallNow = 10_000;
  let pickups = 0;
  const unsub = subscribeWorkshopFlowEvents((ev) => {
    if (ev.kind === 'pickup') pickups += 1;
    tracker.onFlowEvent(s.workshop, ev, wallNow);
  });

  try {
    // 1) 先以读档态触发离线结算（gap=60_200ms，末批在离线窗口内发生）
    const offlineState = deserialize(serialize(s));
    offlineState.materials = 4;
    offlineState.lastRealMs = 10_000;
    const t0 = performance.now();
    syncToReal(offlineState, 10_000 + 60_200, { isOffline: true });
    tracker.sync(offlineState, 0, wallNow);
    const diagOffline = diagnoseSplitterCell(offlineState.workshop, '0,2', offlineState);
    const uiDeltaMs = +(performance.now() - t0).toFixed(3);

    assert.equal(pickups, 0, '离线结算期间不得向实时 UI 事件总线派发 pickup 事件');
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, 0);
    assert.ok(diagOffline);
    assert.equal(diagOffline.feedingCount, 0, '离线恢复首屏不得残留北口 1/3');
    assert.match(diagOffline.summary, /本批供料 0\/3/);

    // 2) 仅剩待交付半成品（inProgress=false, pendingDeliveryRecipe='pistol1'）且强行残留一条原料记录时，仍必须为 0/3
    offlineState.workshop.layout['0,1']!.inProgress = false;
    offlineState.workshop.layout['0,1']!.pendingDeliveryRecipe = 'pistol1';
    offlineState.workshop.layout['0,1']!.targetPressId = '2,1';
    recordWorkshopRawTransit(offlineState.workshop, '0,3', '0,1', offlineState.clockMs);
    tracker.sync(offlineState, 0, wallNow);
    const diagPending = diagnoseSplitterCell(offlineState.workshop, '0,2', offlineState);
    assert.ok(diagPending);
    assert.equal(diagPending.feedingCount, 0, '仅剩半成品待交付（inProgress=false）时北口必须为 0/3');
    assert.match(diagPending.summary, /本批供料 0\/3/);

    console.log(
      JSON.stringify({
        case: 'SD-8086188768 #2-3 offline-restore-semi-finished',
        offlineClockMs: offlineState.clockMs,
        offlinePanelSummary: diagOffline.summary,
        pendingOnlyPanelSummary: diagPending.summary,
        rawDurationMs: RAW_PARCEL_DURATION_MS,
        materials: offlineState.materials,
        uiRefreshDeltaMs: uiDeltaMs,
      }),
    );

    // 3) 清除挂起并补充原料，真正开启新一批领料后，北口重新亮 1/3
    offlineState.workshop.layout['0,1']!.pendingDeliveryRecipe = null;
    offlineState.workshop.layout['0,1']!.targetPressId = undefined;
    offlineState.materials = 20;
    advance(offlineState, 1);
    tracker.sync(offlineState, 1, wallNow + 1);
    assert.equal(pickups, 1, '新原料真正领料应触发 pickup');
    const diagNew = diagnoseSplitterCell(offlineState.workshop, '0,2', offlineState);
    assert.ok(diagNew);
    assert.equal(diagNew.feedingCount, 1);
    assert.match(diagNew.summary, /本批供料 1\/3/);
  } finally {
    unsub();
  }
});
