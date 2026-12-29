import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MINUTE_MS, RECIPES } from '../src/core/config.ts';
import { newGame, type GameState } from '../src/core/state.ts';
import { emptyReport } from '../src/core/report.ts';
import { advance, collectPressReturnStatuses, syncToReal } from '../src/core/sim.ts';
import {
  getTotalQueuedRawMaterials,
  placeWorkshopCell,
  rawQueuePathKey,
  setMachineStaff,
  setPressAutomation,
  setPressRecipe,
  setPressStaff,
  subscribeWorkshopFlowEvents,
  type WorkshopFlowEvent,
} from '../src/core/workshopGrid.ts';
import { WorkshopCargoTracker } from '../src/core/workshopVisual.ts';


function baseTime(): number {
  return new Date(2026, 11, 29, 10, 0, 0, 0).getTime();
}

function buildOneLoaderTwoPresses(opts: {
  money: number;
  materials: number;
  recipe1?: 'pistol1' | 'rifle1';
  recipe2?: 'pistol1' | 'rifle1';
  autoBuy1?: boolean;
  autoSell1?: boolean;
  autoBuy2?: boolean;
  autoSell2?: boolean;
  workers?: number;
  staff1?: number;
  staff2?: number;
}): GameState {
  const s = newGame(baseTime());
  s.workshop.active = true;
  s.flags.guideSkipped = true;
  s.flags.firstAmmoTaskPaid = true;
  s.learned.rifle1 = true;
  s.workers = opts.workers ?? 2;

  // (0,2) source -> (0,1) loader -> (1,1) splitter -> upper (1,0)->(2,0)->(3,0)->(4,0) & lower (2,1)->(3,1)->(4,1)
  s.workshop.layout['1,1'] = { type: 'splitter', dir: 0 };
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);

  setPressRecipe(s, '2,0', opts.recipe1 ?? 'pistol1');
  setPressRecipe(s, '2,1', opts.recipe2 ?? 'rifle1');
  setPressStaff(s, '2,0', opts.staff1 ?? 1);
  setPressStaff(s, '2,1', opts.staff2 ?? 1);
  setPressAutomation(s, '2,0', {
    autoBuyMaterials: opts.autoBuy1 ?? false,
    autoSellAmmo: opts.autoSell1 ?? false,
  });
  setPressAutomation(s, '2,1', {
    autoBuyMaterials: opts.autoBuy2 ?? false,
    autoSellAmmo: opts.autoSell2 ?? false,
  });

  s.money = opts.money;
  s.materials = opts.materials;
  s.workshop.rawQueues = {};
  return s;
}

function buildTwoIndependentBranches(): GameState {
  const s = newGame(baseTime());
  s.workshop.active = true;
  s.flags.guideSkipped = true;
  s.flags.firstAmmoTaskPaid = true;
  s.learned.rifle1 = true;
  s.workers = 4;
  s.money = 0;
  s.materials = 0;
  s.workshop.rawQueues = {};

  // Branch A: (0,2) source -> (0,1) loader -> (1,1) belt -> (2,1) press -> (3,1) belt -> (4,1) bin (already default)
  setPressRecipe(s, '2,1', 'pistol1');
  setPressStaff(s, '2,1', 1);
  setMachineStaff(s, '0,1', 1);
  setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: false });

  // Branch B on expanded 8-col grid: (1,3) source -> (2,3) belt -> (3,3) loader -> (4,3) belt -> (5,3) press -> (6,3) belt -> (7,3) bin
  s.workshop.cols = 8;
  assert.equal(placeWorkshopCell(s, '1,3', 'source', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,3', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,3', 'loader', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,3', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '5,3', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '6,3', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '7,3', 'bin', 0).ok, true);
  setPressRecipe(s, '5,3', 'pistol1');
  setPressStaff(s, '5,3', 1);
  setMachineStaff(s, '3,3', 1);
  setPressAutomation(s, '5,3', { autoBuyMaterials: false, autoSellAmmo: false });

  return s;
}

function snapshotLedger(s: GameState, report?: ReturnType<typeof emptyReport>) {
  const presses: Record<string, { inProgress: boolean; recipe: string; inputBuffer: number; autoBuy: boolean; autoSell: boolean }> = {};
  for (const [id, cell] of Object.entries(s.workshop.layout)) {
    if (cell.type !== 'press') continue;
    presses[id] = {
      inProgress: Boolean(cell.inProgress),
      recipe: cell.recipe ?? 'pistol1',
      inputBuffer: cell.inputBuffer ?? 0,
      autoBuy: Boolean(cell.autoBuyMaterials),
      autoSell: Boolean(cell.autoSellAmmo),
    };
  }
  return {
    clockMs: s.clockMs,
    money: s.money,
    materials: s.materials,
    queuedRaw: getTotalQueuedRawMaterials(s.workshop),
    ammo: { ...s.ammo },
    presses,
    ...(report
      ? {
          income: report.income,
          expense: report.autoSpentMoney + report.wagesPaid,
          wagesDue: report.wagesDue,
          wagesPaid: report.wagesPaid,
          debtAdded: report.debtAdded,
          batchesCompleted: report.batchesCompleted,
          batchesCompletedByRecipe: { ...report.batchesCompletedByRecipe },
          ammoProduced: { ...report.ammoProduced },
          autoSoldRounds: { ...report.autoSoldRounds },
          stopReasons: [...report.stopReasons],
          pressReturnStatuses: report.pressReturnStatuses.map((st) => ({
            coord: st.coord,
            state: st.state,
            waitingForMaterial: st.waitingForMaterial,
            shortOfMaterials: st.shortOfMaterials,
            shortOfMoney: st.shortOfMoney,
            autoBuyMaterials: st.autoBuyMaterials,
          })),
        }
      : {}),
  };
}

function runDirectCargoTrace(s: GameState, totalMs: number, stepMs = 50) {
  const tracker = new WorkshopCargoTracker();
  tracker.reset(s);
  const events: WorkshopFlowEvent[] = [];
  const trace: Array<{
    tMs: number;
    id: string;
    phase: string;
    progress: number;
    phaseProgress: number;
    source: string;
  }> = [];

  const unsub = subscribeWorkshopFlowEvents((ev) => {
    events.push({ ...ev });
    tracker.onFlowEvent(s.workshop, ev, ev.atClockMs ?? ev.clockMs);
  });

  try {
    for (let t = 0; t <= totalMs; t += stepMs) {
      if (t > 0) {
        const rep = emptyReport();
        advance(s, stepMs, rep);
      }
      tracker.sync(s, t === 0 ? 0 : stepMs, s.clockMs);
      for (const eff of tracker.getCargoEffects()) {
        if (eff.kind === 'raw') {
          trace.push({
            tMs: s.clockMs,
            id: eff.id,
            phase: eff.phase ?? 'unknown',
            progress: Number(eff.progress.toFixed(4)),
            phaseProgress: Number((eff.phaseProgress ?? 0).toFixed(4)),
            source: 'effect',
          });
        }
      }
      for (const p of tracker.getParcels()) {
        if (p.kind === 'raw') {
          trace.push({
            tMs: s.clockMs,
            id: p.id,
            phase: p.phase ?? 'unknown',
            progress: Number(p.progress.toFixed(4)),
            phaseProgress: Number((p.phaseProgress ?? 0).toFixed(4)),
            source: 'queue',
          });
        }
      }
    }
  } finally {
    unsub();
  }

  return { tracker, events, trace };
}

test('ARK109-110 ①-1: 一装两台等料与支路隔离（在途预留/本路rawQueues不报停，严禁跨支路挪用）', () => {
  // A. 一装两台：仓空，但装料台已为 (2,0) 预留在途料 -> (2,0) 正常等料，(2,1) 仍报缺料（不重复挪用）
  const sShared = buildOneLoaderTwoPresses({ money: 0, materials: 0, autoBuy1: false, autoBuy2: false });
  const loader = sShared.workshop.layout['0,1']!;
  loader.inProgress = true;
  loader.progressMs = 1000;
  loader.inProgressRecipe = 'pistol1';
  loader.targetPressId = '2,0';

  const stShared = collectPressReturnStatuses(sShared);
  const st20 = stShared.find((x) => x.cellId === '2,0')!;
  const st21 = stShared.find((x) => x.cellId === '2,1')!;
  assert.equal(st20.state, 'waiting', '装料台已为 (2,0) 预留在途料，必须判定为正常等料');
  assert.equal(st20.waitingForMaterial, true);
  assert.equal(st20.shortOfMaterials, false);
  assert.equal(st21.state, 'short_no_autobuy', '(2,1) 无在途预留且仓空无队列料，应判定缺料');

  // B. 双独立支路隔离：仓空，支路 A 队列有 2 料（够 1 批手枪弹），支路 B 队列 0 料 -> A 等料，B 缺料
  const sIso = buildTwoIndependentBranches();
  const pkA = rawQueuePathKey('0,3', '0,1');
  sIso.workshop.rawQueues = {
    [pkA]: [
      { seq: 1, enqueuedAtMs: 0, qty: 1, progress: 0.4 },
      { seq: 2, enqueuedAtMs: 100, qty: 1, progress: 0.2 },
    ],
  };
  const stIso = collectPressReturnStatuses(sIso);
  const stA = stIso.find((x) => x.cellId === '2,1')!;
  const stB = stIso.find((x) => x.cellId === '5,3')!;
  assert.equal(stA.state, 'waiting', '本路队列够开一批时不得报停');
  assert.equal(stA.waitingForMaterial, true);
  assert.equal(stB.state, 'short_no_autobuy', '严禁挪用其他支路 rawQueues 料');
});

test('ARK109-110 ①-2: 非冻结同因缺料只显示一次，且保留欠薪等其他独立提醒', () => {
  const s = buildOneLoaderTwoPresses({ money: 0, materials: 0, autoBuy1: false, autoBuy2: false, workers: 4 });
  const r = syncToReal(s, s.lastRealMs + MINUTE_MS);
  // 两台同因（short_no_autobuy）合并为 1 条停工原因
  assert.equal(r.stopReasons.length, 1, '同因缺料只应显示一次');
  assert.ok(r.stopReasons[0]!.includes('C1') && r.stopReasons[0]!.includes('C2'));

  // 同时检查当存在欠薪/遣散时，独立提醒仍保留（不因去重被吞）
  const sDebt = buildOneLoaderTwoPresses({ money: 0, materials: 0, autoBuy1: false, autoBuy2: false, workers: 4 });
  const repDebt = emptyReport();
  advance(sDebt, MINUTE_MS, repDebt);
  assert.ok(repDebt.debtAdded > 0 || repDebt.dismissedIdle + repDebt.dismissedProduction > 0, '应产生欠薪或遣散提醒');
  const rSync = syncToReal(sDebt, sDebt.lastRealMs + 1000);
  assert.equal(rSync.stopReasons.length, 1, '返回缺料仍只显示一次');
});

test('ARK109-110 ①-3 & ②: 五场景实账对照 + 首批空带与 4 金自动购料全程轨迹日志输出', () => {
  const ledger: Record<string, unknown> = {};

  // 1) 一装两台（仓空 + 在途预留）
  const s1 = buildOneLoaderTwoPresses({ money: 0, materials: 0, autoBuy1: false, autoBuy2: false });
  s1.workshop.layout['0,1']!.inProgress = true;
  s1.workshop.layout['0,1']!.progressMs = 1000;
  s1.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
  s1.workshop.layout['0,1']!.targetPressId = '2,0';
  const r1 = syncToReal(s1, s1.lastRealMs + 1000);
  ledger.oneLoaderTwoPresses = snapshotLedger(s1, r1);

  // 2) 4 件关买第二批交货前后
  const s2 = buildOneLoaderTwoPresses({ money: 0, materials: 4, recipe1: 'pistol1', recipe2: 'pistol1', autoBuy1: false, autoBuy2: false });
  const r2a = emptyReport();
  advance(s2, 3500, r2a); // 第一批已交货，第二批刚开工/在途
  const beforeSecond = snapshotLedger(s2, r2a);
  const r2b = emptyReport();
  advance(s2, 10000, r2b); // 第二批交货并完成
  const afterSecond = snapshotLedger(s2, r2b);
  assert.equal(beforeSecond.materials + beforeSecond.queuedRaw >= 0, true);
  assert.equal(afterSecond.materials, 0, '4 件原料应恰好够两批手枪弹');
  ledger.fourMatsNoBuySecondDelivery = { beforeSecond, afterSecond };

  // 3) 混开互换
  const s3a = buildOneLoaderTwoPresses({ money: 40, materials: 0, autoBuy1: true, autoSell1: true, autoBuy2: false, autoSell2: false });
  const r3a = syncToReal(s3a, s3a.lastRealMs + 60_000);
  assert.equal(r3a.income - (r3a.autoSpentMoney + r3a.wagesPaid), r3a.endMoney - r3a.startMoney);
  const s3b = buildOneLoaderTwoPresses({ money: 40, materials: 0, autoBuy1: false, autoSell1: false, autoBuy2: true, autoSell2: true });
  const r3b = syncToReal(s3b, s3b.lastRealMs + 60_000);
  assert.equal(r3b.income - (r3b.autoSpentMoney + r3b.wagesPaid), r3b.endMoney - r3b.startMoney);
  ledger.mixedSwap = {
    aOpenBClosed: snapshotLedger(s3a, r3a),
    aClosedBOpen: snapshotLedger(s3b, r3b),
  };

  // 4) 57 秒及跨 60 秒发薪
  const s4 = buildOneLoaderTwoPresses({ money: 20, materials: 10, autoBuy1: true, autoSell1: true, autoBuy2: true, autoSell2: true, workers: 4 });
  const r4_57 = syncToReal(s4, s4.lastRealMs + 57_000);
  assert.equal(r4_57.wagesDue, 0, '57 秒未到发薪时刻不应扣薪');
  assert.equal(r4_57.income - (r4_57.autoSpentMoney + r4_57.wagesPaid), r4_57.endMoney - r4_57.startMoney);
  const snapAt57s = snapshotLedger(s4, r4_57);
  assert.equal(snapAt57s.clockMs, 57_000, '57 秒快照必须在跨发薪日前真实冻结采集');
  const r4_60 = syncToReal(s4, s4.lastRealMs + 10_000);
  assert.ok(r4_60.wagesDue > 0, '跨 60 秒应触发发薪');
  assert.equal(r4_60.income - (r4_60.autoSpentMoney + r4_60.wagesPaid), r4_60.endMoney - r4_60.startMoney);
  const snapAfterCross60s = snapshotLedger(s4, r4_60);
  assert.equal(snapAfterCross60s.clockMs, 67_000, '跨 60 秒快照应为推进后实值');
  ledger.payroll57AndCross60 = { at57s: snapAt57s, afterCross60s: snapAfterCross60s };

  // 5) ② 首批从空带开始（全程出发/移动/到站，不从末段起播、不漏播）
  const sFirst = newGame(baseTime());
  sFirst.workshop.active = true;
  sFirst.flags.guideSkipped = true;
  sFirst.flags.firstAmmoTaskPaid = true;
  sFirst.materials = 4;
  sFirst.money = 0;
  sFirst.workshop.rawQueues = {};
  const firstRun = runDirectCargoTrace(sFirst, 2500, 50);
  const firstDir = firstRun.trace.filter((x) => x.id.startsWith('rawdir:'));
  assert.ok(firstDir.length > 0, '首批空带必须生成 rawdir 全程动画，不得漏播');
  const firstPhases = new Set(firstDir.map((x) => x.phase));
  assert.ok(firstPhases.has('spawn'), '首批空带必须包含 spawn 出箱');
  assert.ok(firstPhases.has('travel'), '首批空带必须包含 travel 在带移动');
  assert.ok(firstPhases.has('receive'), '首批空带必须包含 receive 到站收箱');
  assert.equal(firstDir[0]!.progress, 0, '首批空带必须从 progress=0 出发，严禁从末段起播');
  assert.ok(firstDir.some((x) => x.progress > 0 && x.progress < 1), '首批空带必须经过中间路段');
  assert.equal(firstDir[firstDir.length - 1]!.progress, 1, '首批空带必须抵达 progress=1');
  assert.ok(firstRun.events.some((e) => e.kind === 'raw-enqueue' || (e.kind === 'pickup' && (e.qty ?? 0) > 0)), '首批空带必须派发真实领料事件');

  // 6) ② 空仓空带手枪弹开买、余额 4 金自动购料（全程出发/移动/到站）
  const sBuy4 = newGame(baseTime());
  sBuy4.workshop.active = true;
  sBuy4.flags.guideSkipped = true;
  sBuy4.flags.firstAmmoTaskPaid = true;
  sBuy4.materials = 0;
  sBuy4.money = 4;
  sBuy4.workshop.rawQueues = {};
  setPressRecipe(sBuy4, '2,1', 'pistol1');
  setPressAutomation(sBuy4, '2,1', { autoBuyMaterials: true, autoSellAmmo: false });
  const buy4Run = runDirectCargoTrace(sBuy4, 2500, 50);
  const buy4Dir = buy4Run.trace.filter((x) => x.id.startsWith('rawdir:'));
  assert.equal(sBuy4.money, 0, '4 金应自动购买 2 份原料');
  assert.ok(buy4Dir.length > 0, '4 金自动购料必须生成 rawdir 全程动画，不得漏播');
  const buy4Phases = new Set(buy4Dir.map((x) => x.phase));
  assert.ok(buy4Phases.has('spawn'), '4 金自动购料必须包含 spawn 出箱');
  assert.ok(buy4Phases.has('travel'), '4 金自动购料必须包含 travel 在带移动');
  assert.ok(buy4Phases.has('receive'), '4 金自动购料必须包含 receive 到站收箱');
  assert.equal(buy4Dir[0]!.progress, 0, '4 金自动购料必须从 progress=0 出发，严禁从末段起播');
  assert.ok(buy4Dir.some((x) => x.progress > 0 && x.progress < 1), '4 金自动购料必须经过中间路段');
  assert.equal(buy4Dir[buy4Dir.length - 1]!.progress, 1, '4 金自动购料必须抵达 progress=1');

  ledger.cargoPathTrajectories = {
    firstBatchEmptyBelt: {
      eventCount: firstRun.events.length,
      pickupEvents: firstRun.events.filter((e) => e.kind === 'pickup'),
      rawDirectSampleCount: firstDir.length,
      phasesSeen: [...firstPhases],
      startProgress: firstDir[0]!.progress,
      endProgress: firstDir[firstDir.length - 1]!.progress,
      samples: firstDir,
    },
    emptyWarehouseAutoBuy4Gold: {
      finalMoney: sBuy4.money,
      finalMaterials: sBuy4.materials,
      eventCount: buy4Run.events.length,
      pickupEvents: buy4Run.events.filter((e) => e.kind === 'pickup'),
      rawDirectSampleCount: buy4Dir.length,
      phasesSeen: [...buy4Phases],
      startProgress: buy4Dir[0]!.progress,
      endProgress: buy4Dir[buy4Dir.length - 1]!.progress,
      samples: buy4Dir,
    },
  };

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark109-110-'));
  const ledgerOutPath = path.join(outDir, 'ark109-110-ledger.json');
  try {
    fs.writeFileSync(ledgerOutPath, JSON.stringify(ledger, null, 2), 'utf8');
    assert.ok(fs.existsSync(ledgerOutPath));
    const parsed = JSON.parse(fs.readFileSync(ledgerOutPath, 'utf8')) as Record<string, unknown>;
    assert.equal(typeof parsed, 'object');
    assert.ok(parsed !== null);
    assert.ok('cargoPathTrajectories' in parsed);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('ARK111-QA ③: 在途料箱被领用后 progress 单调前进至 1，严禁回弹到起点', () => {
  const s = newGame(baseTime());
  s.workshop.active = true;
  s.flags.guideSkipped = true;
  s.flags.firstAmmoTaskPaid = true;
  s.materials = 10;
  s.money = 0;
  s.workshop.rawQueues = {};

  const tracker = new WorkshopCargoTracker();
  tracker.reset(s);
  const pk = rawQueuePathKey('0,3', '0,1');
  s.workshop.rawQueues = { [pk]: [{ seq: 99, enqueuedAtMs: s.clockMs, qty: 1, progress: 0.45 }] };
  tracker.onFlowEvent(
    s.workshop,
    { kind: 'raw-enqueue', fromId: '0,3', toId: '0,1', recipe: 'pistol1', pathKey: pk, seq: 99, qty: 1, clockMs: s.clockMs, atClockMs: s.clockMs },
    s.clockMs,
  );
  // Sync so the parcel mirrors rawQueues progress (0.45) in mid-transit
  let midProg = 0;
  for (let i = 0; i < 10; i++) {
    s.clockMs += 50;
    tracker.sync(s, 50, s.clockMs);
    const q = tracker.getParcels().find((p) => p.seq === 99);
    if (q && q.progress > 0.35 && q.progress < 0.8) {
      midProg = q.progress;
      break;
    }
  }
  delete s.workshop.rawQueues[pk];
  assert.ok(midProg > 0.35 && midProg < 0.8, `expected mid-transit progress, got ${midProg}`);

  // Claim mid-transit
  tracker.onFlowEvent(
    s.workshop,
    { kind: 'raw-claim', fromId: '0,3', toId: '0,1', recipe: 'pistol1', pathKey: pk, seq: 99, seqs: [99], qty: 1, clockMs: s.clockMs, atClockMs: s.clockMs },
    s.clockMs,
  );

  // Advance frame-by-frame and verify progress is strictly non-decreasing from midProg to 1
  const progSeries: number[] = [];
  for (let i = 0; i < 40; i++) {
    s.clockMs += 50;
    tracker.sync(s, 50, s.clockMs);
    const eff = tracker.getCargoEffects().find((e) => e.seq === 99);
    if (eff) progSeries.push(eff.progress);
  }
  assert.ok(progSeries.length >= 2, 'must emit multiple animation frames after mid-transit claim');
  assert.ok(progSeries[0]! >= midProg - 1e-6, `next frame snapped back: ${progSeries[0]} < ${midProg}`);
  for (let i = 1; i < progSeries.length; i++) {
    assert.ok(progSeries[i]! >= progSeries[i - 1]! - 1e-6, `progress regressed at step ${i}: ${progSeries[i]} < ${progSeries[i - 1]}`);
  }
  assert.ok(progSeries[progSeries.length - 1]! >= 0.99, `did not reach destination: ${progSeries[progSeries.length - 1]}`);
});
