import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import {
  diagnoseSplitterCell,
  getWorkshopStaffSnapshot,
  removeWorkshopCell,
  setMachineStaff,
  subscribeWorkshopFlowEvents,
  syncWorkshopStaffToBaseLine,
  type WorkshopFlowEvent,
} from '../src/core/workshopGrid.ts';
import {
  WorkshopCargoTracker,
  evaluateWorkshopAlerts,
  findConnectedPathFromSource,
} from '../src/core/workshopVisual.ts';

function makeDualPressGame(eastSellOnly: boolean) {
  const s = newGame(10_000);
  s.learned.pistol1 = true;
  s.money = 500;
  s.materials = 0;
  s.ammo.pistol1 = 60; // 旧库存 60 发，用于校验自动卖弹只售当批新产
  s.workers = 3;
  s.deployed = 0;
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
      // 北/上支路 -> (4,0) 加工台（入库）
      '3,0': { type: 'belt', dir: 0 },
      '4,0': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
      '5,0': { type: 'belt', dir: 1 },
      // 南/下支路 -> (4,2) 加工台（对照：关闭或仅东/南台直售）
      '3,2': { type: 'belt', dir: 0 },
      '4,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: eastSellOnly },
      '5,2': { type: 'belt', dir: 3 },
      '5,1': { type: 'bin', dir: 0 },
    },
    history: [],
    autoBuyMaterials: false,
    autoSellAmmo: eastSellOnly,
    autoSellKeepRounds: 0,
  };
  syncWorkshopStaffToBaseLine(s);
  return s;
}

function runManual12Batches(eastSellOnly: boolean) {
  const s = makeDualPressGame(eastSellOnly);
  const delivered: Record<string, number> = { '4,0': 0, '4,2': 0 };
  const completed: Record<string, number> = { '4,0': 0, '4,2': 0 };
  let totalSoldRounds = 0;
  let totalSoldIncome = 0;

  const unsub = subscribeWorkshopFlowEvents((ev: WorkshopFlowEvent) => {
    if (ev.kind === 'deliver' && ev.toId && ev.toId in delivered) {
      delivered[ev.toId] = (delivered[ev.toId] ?? 0) + 1;
    }
  });
  try {
    for (let batch = 0; batch < 12; batch++) {
      // 逐批手动购入 1 批（2 份）原料，等待该批完整装料→加工→完工，确保每次启批时双台均为空闲
      s.materials += 2;
      for (let i = 0; i < 150; i++) {
        const rep = advance(s, 100);
        if (rep.producedByPress) {
          for (const [pid, rounds] of Object.entries(rep.producedByPress)) {
            if (rounds > 0) completed[pid] = (completed[pid] ?? 0) + 1;
          }
        }
        totalSoldRounds += Object.values(rep.autoSoldRounds ?? {}).reduce((a, b) => a + b, 0);
        totalSoldIncome += rep.autoSoldIncome;
        const p0 = s.workshop.layout['4,0']!;
        const p1 = s.workshop.layout['4,2']!;
        const ld = s.workshop.layout['2,1']!;
        if (!ld.inProgress && !ld.pendingDeliveryRecipe && !p0.inProgress && !p1.inProgress && (p0.inputBuffer ?? 0) === 0 && (p1.inputBuffer ?? 0) === 0) {
          break;
        }
      }
    }
  } finally {
    unsub();
  }
  return { delivered, completed, totalSoldRounds, totalSoldIncome, finalAmmo: s.ammo.pistol1, finalMats: s.materials };
}

test('SD-8064496973 #1: 双台空闲逐批手购 12 批：双关 6/6、仅单台直售 6/6 且旧库存 60 发完整保留', () => {
  const dualOff = runManual12Batches(false);
  assert.deepEqual(dualOff.delivered, { '4,0': 6, '4,2': 6 }, '双关自动买卖应公平交付 6/6');
  assert.deepEqual(dualOff.completed, { '4,0': 6, '4,2': 6 }, '双关自动买卖应公平完工 6/6');
  assert.equal(dualOff.totalSoldRounds, 0);
  assert.equal(dualOff.finalAmmo, 60 + 12 * 12, '双关时 12 批全部入库');
  assert.equal(dualOff.finalMats, 0);

  const sellOne = runManual12Batches(true);
  assert.deepEqual(sellOne.delivered, { '4,0': 6, '4,2': 6 }, '仅单台直售严禁退化为 12/0，须公平交付 6/6');
  assert.deepEqual(sellOne.completed, { '4,0': 6, '4,2': 6 }, '仅单台直售须公平完工 6/6');
  assert.equal(sellOne.totalSoldRounds, 6 * 12, '仅直售本台新产 6 批（72 发）');
  assert.ok(sellOne.totalSoldIncome > 0, '直售应产生真实销售收入');
  assert.equal(sellOne.finalAmmo, 60 + 6 * 12, '旧库存 60 发 + 未开直售台新产 72 发 = 132 发');
  assert.equal(sellOne.finalMats, 0);
});

test('SD-8064496973 #2: 分流器无入口与多路汇流准确告警，无关装料台不误报本批供料', () => {
  const s = makeDualPressGame(false);
  // A) 无入口分流器（移除后方装料台，仅保留下游两路）
  removeWorkshopCell(s, '2,1');
  const noInlet = diagnoseSplitterCell(s.workshop, '3,1', s)!;
  assert.equal(noInlet.inletConnected, false);
  assert.equal(noInlet.incomingFeederCount, 0);
  assert.equal(noInlet.hasBranchWarning, true);
  assert.match(noInlet.summary, /入口未接上游供料/);
  assert.doesNotMatch(noInlet.summary, /均衡分流/);
  const noInletAlerts = evaluateWorkshopAlerts(s);
  assert.equal(noInletAlerts.byCell['3,1']?.label, '断路');
  assert.equal(noInletAlerts.byCell['3,1']?.severity, 'coral');

  // B) 汇流分流器（后方标准入口 + 侧方额外一条输送带同时指向 (3,1)）
  const m = makeDualPressGame(false);
  m.workshop.layout['3,0'] = { type: 'belt', dir: 1 }; // 南向指入 (3,1)
  const mergeDiag = diagnoseSplitterCell(m.workshop, '3,1', m)!;
  assert.equal(mergeDiag.incomingFeederCount, 2);
  assert.equal(mergeDiag.hasMergeWarning, true);
  assert.equal(mergeDiag.hasBranchWarning, true);
  assert.match(mergeDiag.summary, /汇流/);
  assert.doesNotMatch(mergeDiag.summary, /均衡分流/);
  const mergeAlerts = evaluateWorkshopAlerts(m);
  assert.equal(mergeAlerts.byCell['3,1']?.label, '汇流');
  assert.equal(mergeAlerts.byCell['3,1']?.severity, 'amber');

  // C) 独立装料台在途喂 (4,0) 时，无关的无入口分流器不得误报 feedingNow
  const sep = newGame(10_000);
  sep.learned.pistol1 = true;
  sep.workshop = {
    schemaVersion: 2,
    active: true,
    cols: 6,
    rows: 4,
    layout: {
      '0,0': { type: 'source', dir: 0 },
      '1,0': { type: 'loader', dir: 0, staff: 1, inProgress: true, inProgressRecipe: 'pistol1', targetPressId: '2,0' },
      '2,0': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0 },
      '3,0': { type: 'bin', dir: 0 },
      // 无关的分流器（无入口）下游接通 (2,0)
      '2,2': { type: 'splitter', dir: 3 },
      '2,1': { type: 'belt', dir: 3 },
    },
    history: [],
    autoBuyMaterials: false,
    autoSellAmmo: false,
    autoSellKeepRounds: 0,
  };
  const sepDiag = diagnoseSplitterCell(sep.workshop, '2,2', sep)!;
  assert.equal(sepDiag.feedingCount, 0, '无关分流器绝不能把别的装料台在途批计为本批供料');
});

test('SD-8064496973 #3: 双停（全无人）与双满（全缓冲满）摘要不误报可用支路正常或均衡分流', () => {
  // 双停
  const stopped = makeDualPressGame(false);
  assert.equal(setMachineStaff(stopped, '4,0', 0).ok, true);
  assert.equal(setMachineStaff(stopped, '4,2', 0).ok, true);
  const stopDiag = diagnoseSplitterCell(stopped.workshop, '3,1', stopped)!;
  assert.equal(stopDiag.acceptingCount, 0);
  assert.equal(stopDiag.hasBranchWarning, true);
  assert.match(stopDiag.summary, /无人值守/);
  assert.doesNotMatch(stopDiag.summary, /可用支路正常|均衡分流/);

  // 双满
  const full = makeDualPressGame(false);
  full.workshop.layout['4,0']!.inputBuffer = 2;
  full.workshop.layout['4,2']!.inputBuffer = 2;
  const fullDiag = diagnoseSplitterCell(full.workshop, '3,1', full)!;
  assert.equal(fullDiag.acceptingCount, 0);
  assert.equal(fullDiag.hasBranchWarning, true);
  assert.match(fullDiag.summary, /缓冲已满/);
  assert.doesNotMatch(fullDiag.summary, /可用支路正常|均衡分流/);
});

test('SD-8064496973 #4: 仅装料台在岗（加工台 0 人）准确计入核心技师人数与待命人数', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workers = 0;
  s.deployed = 0;
  s.captain = { kind: 'idle' };
  assert.equal(setMachineStaff(s, '2,1', 0).ok, true);
  assert.equal(setMachineStaff(s, '0,1', 1).ok, true);

  const snap1 = getWorkshopStaffSnapshot(s);
  assert.equal(snap1.loaderStaff['0,1'], 1);
  assert.equal(snap1.totalStaffAssigned, 1, '仅装料台在岗时不得计为 0 人');
  assert.equal(snap1.hiredUsedInWorkshop, 0);
  assert.equal(snap1.idlePersons, 0);
  assert.equal(snap1.coveredSlots, 1);
  assert.equal(snap1.overlapSlots, 0);
  assert.equal(snap1.coreStatusLabel, '工坊在岗');

  // 1 名雇工 + 核心技师同驻装料台（desired=2，加工台仍 0 人）
  s.workers = 1;
  assert.equal(setMachineStaff(s, '0,1', 2).ok, true);
  const snap2 = getWorkshopStaffSnapshot(s);
  assert.equal(snap2.loaderStaff['0,1'], 2);
  assert.equal(snap2.totalStaffAssigned, 2);
  assert.equal(snap2.hiredUsedInWorkshop, 1);
  assert.equal(snap2.idlePersons, 0);
  assert.equal(snap2.coveredSlots, 2);
  assert.equal(snap2.overlapSlots, 0);

  // 核心技师离岗代加工时不计入装料台
  s.captain = { kind: 'contract', startedAtMs: s.clockMs };
  s.workers = 0;
  const snapAway = getWorkshopStaffSnapshot(s);
  assert.equal(snapAway.loaderStaff['0,1'], 0);
  assert.equal(snapAway.totalStaffAssigned, 0);
  assert.equal(snapAway.coreStatusLabel, '代加工中');
});

test('SD-8064496973 #5: 双料架路径严格绑定原出发料架，断带或撤岗后原料箱立即停止并清除', () => {
  const s = newGame(10_000);
  s.learned.pistol1 = true;
  s.materials = 20;
  s.workers = 2;
  s.workshop = {
    schemaVersion: 2,
    active: true,
    cols: 6,
    rows: 4,
    layout: {
      // 双原料架：上料架 (0,0) 与下料架 (0,2) 均经 ≥1 段输送带连通装料台 (1,1)，再经 (2,1)→(3,1)→(4,1)→(5,1)
      '0,0': { type: 'source', dir: 0 },
      '1,0': { type: 'belt', dir: 1 },
      '0,2': { type: 'source', dir: 0 },
      '1,2': { type: 'belt', dir: 3 },
      '1,1': { type: 'loader', dir: 0, staff: 1 },
      '2,1': { type: 'belt', dir: 0 },
      '3,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0 },
      '4,1': { type: 'belt', dir: 0 },
      '5,1': { type: 'bin', dir: 0 },
    },
    history: [],
    autoBuyMaterials: false,
    autoSellAmmo: false,
    autoSellKeepRounds: 0,
  };
  syncWorkshopStaffToBaseLine(s);

  assert.deepEqual(findConnectedPathFromSource(s.workshop, '1,1', '0,0'), ['0,0', '1,0', '1,1']);
  assert.deepEqual(findConnectedPathFromSource(s.workshop, '1,1', '0,2'), ['0,2', '1,2', '1,1']);

  const tracker = new WorkshopCargoTracker();
  let wall = 1000;
  const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wall));
  try {
    advance(s, 100);
    wall += 100;
    tracker.sync(s, 100, wall);
    const rawBefore = tracker.getParcels().filter((p) => p.kind === 'raw');
    const qTotalBefore = Object.values(s.workshop.rawQueues ?? {}).reduce((a, q) => a + q.length, 0);
    assert.equal(rawBefore.length, qTotalBefore);
    assert.ok(rawBefore.length >= 1);
    const originRack = rawBefore[0]!.fromId;
    assert.ok(originRack === '0,0' || originRack === '0,2');

    // A) 仅断开该原料箱出发料架的输送带：该料架路径箱体立即清除，不得跳移至另一料架
    const cutBelt = originRack === '0,0' ? '1,0' : '1,2';
    delete s.workshop.layout[cutBelt];
    tracker.sync(s, 50, wall + 50);
    assert.equal(
      tracker.getParcels().filter((p) => p.kind === 'raw' && p.fromId === originRack).length,
      0,
      '原出发料架断带后不得跳移到另一料架',
    );

    // B) 恢复后重新起批，再执行撤岗：原料箱与 rawQueues 严格一致，无鬼影或误增
    s.workshop.layout[cutBelt] = { type: 'belt', dir: originRack === '0,0' ? 1 : 3 };
    s.workshop.layout['1,1']!.inProgress = false;
    s.workshop.layout['1,1']!.pendingDeliveryRecipe = null;
    s.workshop.layout['3,1']!.inProgress = false;
    s.workshop.layout['3,1']!.inputBuffer = 0;
    syncWorkshopStaffToBaseLine(s);
    advance(s, 100);
    wall += 100;
    tracker.sync(s, 100, wall);
    const qTotalB = Object.values(s.workshop.rawQueues ?? {}).reduce((a, q) => a + q.length, 0);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, qTotalB);

    assert.equal(setMachineStaff(s, '1,1', 0).ok, true);
    tracker.sync(s, 50, wall + 50);
    const qTotalStopped = Object.values(s.workshop.rawQueues ?? {}).reduce((a, q) => a + q.length, 0);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, qTotalStopped);

    // C) 复岗新起批后断开下游输送带 (2,1)：半成品立刻清除，上游原料箱严格等于 rawQueues
    assert.equal(setMachineStaff(s, '1,1', 1).ok, true);
    s.workshop.layout['1,1']!.inProgress = false;
    s.workshop.layout['1,1']!.pendingDeliveryRecipe = null;
    advance(s, 100);
    wall += 100;
    tracker.sync(s, 100, wall);
    delete s.workshop.layout['2,1'];
    tracker.sync(s, 50, wall + 50);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'ingot').length, 0, '下游断带后半成品必须立即清除');
    const qTotalC = Object.values(s.workshop.rawQueues ?? {}).reduce((a, q) => a + q.length, 0);
    assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, qTotalC);
  } finally {
    unsub();
  }
});
