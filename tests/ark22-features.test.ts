import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import { serialize, deserialize } from '../src/core/save.ts';
import {
  createDefaultWorkshopGrid,
  diagnoseSplitterCell,
  getPressAutomationSummary,
  getWorkshopStaffSnapshot,
  setMachineStaff,
  setPressAutomation,
  subscribeWorkshopFlowEvents,
  syncWorkshopStaffToBaseLine,
  type WorkshopFlowEvent,
} from '../src/core/workshopGrid.ts';
import { WorkshopCargoTracker, evaluateWorkshopAlerts } from '../src/core/workshopVisual.ts';

function setupDefaultWorkshop() {
  const s = newGame(10_000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.learned.rifle1 = true;
  s.materials = 40;
  s.money = 500;
  syncWorkshopStaffToBaseLine(s);
  return s;
}

test('ARK-22 Group 1: 有状态自动买卖总控（空/全关/混合/全开）与关停不回滚在制批', () => {
  const s = setupDefaultWorkshop();
  // 1. 无加工台时禁用并解释
  const emptyWs = createDefaultWorkshopGrid();
  delete emptyWs.layout['2,1'];
  const emptySum = getPressAutomationSummary(emptyWs);
  assert.equal(emptySum.state, 'empty');
  assert.equal(emptySum.pressCount, 0);
  assert.match(emptySum.label, /无加工台/);

  // 2. 默认单台全关
  const offSum = getPressAutomationSummary(s.workshop);
  assert.equal(offSum.state, 'off');
  assert.equal(offSum.onCount, 0);
  assert.equal(offSum.totalSwitches, 2);
  assert.equal(offSum.label, '全部开启');

  // 3. 单台仅开买料 → 混合态
  setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellKeepRounds: 24 });
  const mixedSum = getPressAutomationSummary(s.workshop);
  assert.equal(mixedSum.state, 'mixed');
  assert.equal(mixedSum.onCount, 1);
  assert.equal(mixedSum.totalSwitches, 2);
  assert.equal(mixedSum.label, '已开 1/2');

  // 4. 再开卖弹 → 全开
  setPressAutomation(s, '2,1', { autoSellAmmo: true });
  const onSum = getPressAutomationSummary(s.workshop);
  assert.equal(onSum.state, 'on');
  assert.equal(onSum.onCount, 2);
  assert.equal(onSum.label, '全部关闭');

  // 5. 在制批次推进期间全关：不回滚、不重复扣料、不清库存、保留留弹量，且不再自动买卖
  s.materials = 2;
  advance(s, 500);
  const matsAfterStart = s.materials;
  assert.equal(matsAfterStart, 0);
  setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: false });
  assert.equal(s.workshop.layout['2,1']?.autoSellKeepRounds, 24);
  assert.equal(getPressAutomationSummary(s.workshop).state, 'off');
  advance(s, 15_000);
  assert.equal(s.ammo.pistol1, 12, '已付料在制批照常完工入库');
  assert.equal(s.materials, 0, '全关后不再自动买料');
  assert.equal(s.money, 500, '全关后不触发自动卖弹或额外扣费');
});

test('ARK-22 Group 2: 船员与核心技师兼岗去重（实际 4 人 · 覆盖 5 岗）', () => {
  const s = setupDefaultWorkshop();
  s.workers = 3;
  s.deployed = 0;
  s.captain = { kind: 'line', lineId: 'base' };
  assert.equal(setMachineStaff(s, '2,1', 3).ok, true);
  assert.equal(setMachineStaff(s, '0,1', 2).ok, true);

  const snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.pressStaff['2,1'], 3);
  assert.equal(snap.loaderStaff['0,1'], 2);
  assert.equal(snap.coveredSlots, 5);
  assert.equal(snap.totalStaffAssigned, 4);
  assert.equal(snap.hiredUsedInWorkshop, 3);
  assert.equal(snap.idlePersons, 0);
  assert.equal(snap.overlapSlots, 1);
  assert.equal(snap.coreBonusLoaderId, '0,1');

  // 存档重载保持去重结果一致
  const reloaded = deserialize(serialize(s))!;
  const snapReloaded = getWorkshopStaffSnapshot(reloaded);
  assert.equal(snapReloaded.coveredSlots, 5);
  assert.equal(snapReloaded.totalStaffAssigned, 4);
  assert.equal(snapReloaded.overlapSlots, 1);
  assert.equal(snapReloaded.coreBonusLoaderId, '0,1');

  // 核心技师离岗代加工时不计兼岗覆盖，也不虚增可用人数
  s.captain = { kind: 'contract', startedAtMs: s.clockMs };
  const snapAway = getWorkshopStaffSnapshot(s);
  assert.equal(snapAway.coreBonusLoaderId, null);
  assert.equal(snapAway.overlapSlots, 0);
  assert.equal(snapAway.coreStatusLabel, '代加工中');
});

test('ARK-22 Group 3A: 分流器三层诊断区分邻接/可达/供料，单支路可用时不误报整机停机', () => {
  const s = setupDefaultWorkshop();
  // 在 (1,1) 右向装料台前移为 (0,1) 原料 -> (1,1) 分流 -> 右 (2,1) 接带 -> (3,1) 加工台；下 (1,2) 接死胡同带
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'splitter', dir: 0 },
    '2,1': { type: 'belt', dir: 0 },
    '3,1': { type: 'loader', dir: 0, staff: 1 },
    '4,1': { type: 'belt', dir: 0 },
    '5,1': { type: 'press', dir: 1, recipe: 'pistol1', staff: 1, inputBuffer: 0 },
    '5,2': { type: 'belt', dir: 1 },
    '5,3': { type: 'bin', dir: 0 },
    '1,2': { type: 'belt', dir: 1 },
  };
  const sd = diagnoseSplitterCell(s.workshop, '1,1', s)!;
  assert.equal(sd.connectedCount, 2, '右+下 均物理邻接');
  assert.equal(sd.reachableCount, 1, '仅右侧全链可达');
  assert.equal(sd.hasUsableBranch, true, '至少一路可用');
  assert.equal(sd.hasBranchWarning, true, '下侧死胡同有支路警告');
  const southOutlet = sd.outlets.find((o) => o.dir === 1)!;
  assert.equal(southOutlet.status, 'dead_end');
  assert.ok(southOutlet.fixHint.length > 0);

  const alerts = evaluateWorkshopAlerts(s);
  assert.equal(alerts.byCell['1,1']?.severity, 'amber', '单支路可用时仅标 amber 支路异常，绝不标 coral 整机断路');
});

test('ARK-22 Group 3B: 对称双台（同配方同人数）连续 10 批以上公平分流，两侧均获料不饿死', () => {
  const s = newGame(10_000);
  s.learned.pistol1 = true;
  s.materials = 100;
  s.money = 500;
  s.workers = 3;
  s.workshop = {
    schemaVersion: 2,
    active: true,
    cols: 6,
    rows: 4,
    layout: {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'loader', dir: 0, staff: 1 },
      '3,1': { type: 'splitter', dir: 0 },
      // 上支路 -> (4,0) 加工台
      '3,0': { type: 'belt', dir: 0 },
      '4,0': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0 },
      '5,0': { type: 'belt', dir: 1 },
      // 下支路 -> (4,2) 加工台
      '3,2': { type: 'belt', dir: 0 },
      '4,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0 },
      '5,2': { type: 'belt', dir: 3 },
      '5,1': { type: 'bin', dir: 0 },
    },
    history: [],
    autoBuyMaterials: false,
    autoSellAmmo: false,
    autoSellKeepRounds: 0,
  };
  syncWorkshopStaffToBaseLine(s);

  const destinations: string[] = [];
  const unsub = subscribeWorkshopFlowEvents((ev: WorkshopFlowEvent) => {
    if (ev.kind === 'assign' && ev.toId) {
      destinations.push(ev.toId);
    }
  });
  try {
    // 推进足够时间以触发 >= 12 批装料分流
    for (let i = 0; i < 400; i++) {
      advance(s, 100);
      if (destinations.length >= 12) break;
    }
  } finally {
    unsub();
  }

  assert.ok(destinations.length >= 10, `应至少记录 10 批，实际 ${destinations.length}`);
  const countTop = destinations.filter((d) => d === '4,0').length;
  const countBot = destinations.filter((d) => d === '4,2').length;
  assert.ok(countTop > 0 && countBot > 0, `双台均须获料，实际分布 4,0=${countTop}, 4,2=${countBot}: ${destinations.join(',')}`);
  assert.ok(Math.abs(countTop - countBot) <= 2, `分配应均衡，实际 4,0=${countTop}, 4,2=${countBot}`);
});

test('ARK-22 Group 3C: 原料架→装料台实物流原料箱由真实 pickup 事件驱动，到达消失且断料零假播', () => {
  const s = setupDefaultWorkshop();
  const tracker = new WorkshopCargoTracker();
  let wallNow = 1000;
  const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wallNow));
  try {
    advance(s, 200);
    wallNow += 200;
    tracker.sync(s, 200, wallNow);
    const rawStart = tracker.getParcels().filter((p) => p.kind === 'raw');
    const qStart = (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length;
    assert.equal(rawStart.length, qStart, '在途原料箱数量必须与 #91 rawQueues 严格 1:1 一致');
    if (qStart > 0) assert.equal(rawStart[0]!.path[0], '0,3');

    // 推进 900ms 后在途原料箱仍严格等于 #91 rawQueues
    advance(s, 900);
    wallNow += 900;
    tracker.sync(s, 900, wallNow);
    const qAfter = (s.workshop.rawQueues?.['0,3->0,1'] ?? []).length;
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, qAfter, '推进后原料箱必须与 #91 rawQueues 严格一致');
  } finally {
    unsub();
  }

  // 断料且关买料时不得生成任何原料箱
  const starved = setupDefaultWorkshop();
  starved.materials = 0;
  starved.money = 0;
  const starvedTracker = new WorkshopCargoTracker();
  const unsub2 = subscribeWorkshopFlowEvents((ev) => starvedTracker.onFlowEvent(starved.workshop, ev, 5000));
  try {
    advance(starved, 1000);
    starvedTracker.sync(starved, 1000, 6000);
    assert.equal(starvedTracker.getParcels().length, 0, '缺料停产零原料箱与零空播');
  } finally {
    unsub2();
  }
});
