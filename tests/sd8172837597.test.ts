import assert from 'node:assert/strict';
import test from 'node:test';
import { RECIPES } from '../src/core/config.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import { newGame, type GameState } from '../src/core/state.ts';
import {
  BELT_RAW_QUEUE_CAP,
  RAW_FEED_INTERVAL_MS,
  findSourceToLoaderPaths,
  getBeltCellQueueStatus,
  getRawQueueLengthForPath,
  getTotalQueuedRawMaterials,
  placeWorkshopCell,
  rawQueuePathKey,
  removeWorkshopCell,
  rotateWorkshopCell,
  setMachineStaff,
  setPressAutomation,
  setPressRecipe,
  settleWorkshopGrid,
  undoWorkshopLayout,
} from '../src/core/workshopGrid.ts';
import { emptyReport } from '../src/core/report.ts';

function totalMaterialsEquivalent(s: GameState): number {
  let wip = 0;
  for (const c of Object.values(s.workshop.layout)) {
    if (c.type === 'press') {
      const rec = c.recipe ?? 'pistol1';
      const cost = RECIPES[rec].materialsPerBatch;
      wip += Math.max(0, Math.floor(c.inputBuffer ?? 0)) * cost;
      if (c.inProgress) {
        const r = c.inProgressRecipe ?? rec;
        wip += RECIPES[r].materialsPerBatch;
      }
    } else if (c.type === 'loader') {
      if (c.pendingDeliveryRecipe) {
        wip += RECIPES[c.pendingDeliveryRecipe].materialsPerBatch;
      }
      if (c.inProgress) {
        const r = c.inProgressRecipe ?? 'pistol1';
        wip += RECIPES[r].materialsPerBatch;
      }
    }
  }
  const producedMats =
    (s.ammo.pistol1 / RECIPES.pistol1.roundsPerBatch) * RECIPES.pistol1.materialsPerBatch +
    (s.ammo.rifle1 / RECIPES.rifle1.roundsPerBatch) * RECIPES.rifle1.materialsPerBatch;
  return s.materials + getTotalQueuedRawMaterials(s.workshop) + wip + producedMats;
}

function makeSingleLineState(initialMats = 20, initialMoney = 100): GameState {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.captain = { kind: 'line', lineId: 'base' };
  s.workers = 2;
  s.materials = initialMats;
  s.money = initialMoney;
  s.ammo = { pistol1: 0, rifle1: 0 };
  s.flags.firstAmmoTaskPaid = true;
  return s;
}

function makeDualBranchState(initialMats = 30, initialMoney = 100): GameState {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.captain = { kind: 'line', lineId: 'base' };
  s.workers = 4;
  s.materials = initialMats;
  s.money = initialMoney;
  s.ammo = { pistol1: 0, rifle1: 0 };
  s.flags.firstAmmoTaskPaid = true;
  s.workshop.layout = {
    '0,2': { type: 'source', dir: 0 },
    '1,2': { type: 'splitter', dir: 0 },
    // North branch -> loader (1,0) -> press (3,0) -> bin (5,0)
    '1,1': { type: 'belt', dir: 3 },
    '1,0': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
    '2,0': { type: 'belt', dir: 0 },
    '3,0': {
      type: 'press',
      dir: 0,
      recipe: 'pistol1',
      inputBuffer: 0,
      staff: 1,
      inProgress: false,
      progressMs: 0,
      autoBuyMaterials: false,
      autoSellAmmo: false,
      autoSellKeepRounds: 24,
    },
    '4,0': { type: 'belt', dir: 0 },
    '5,0': { type: 'bin', dir: 0 },
    // East branch -> loader (3,2) -> press (5,2) -> bin (7,2)
    '2,2': { type: 'belt', dir: 0 },
    '3,2': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
    '4,2': { type: 'belt', dir: 0 },
    '5,2': {
      type: 'press',
      dir: 0,
      recipe: 'pistol1',
      inputBuffer: 0,
      staff: 1,
      inProgress: false,
      progressMs: 0,
      autoBuyMaterials: false,
      autoSellAmmo: false,
      autoSellKeepRounds: 24,
    },
    '6,2': { type: 'belt', dir: 0 },
    '7,2': { type: 'bin', dir: 0 },
  };
  return s;
}

test('SD-8172837597 #1 按节拍逐件上带（禁止 while 瞬时灌满）、堵点向上游堆积至上限 6、到货领料与空位续供', () => {
  const s = makeSingleLineState(20);
  const paths = findSourceToLoaderPaths(s.workshop);
  assert.equal(paths.length, 1);
  const { sourceId, loaderId, pathKey } = paths[0]!;
  assert.equal(sourceId, '0,3');
  assert.equal(loaderId, '0,1');

  // 初始 settle 仅允许逐件出仓 1 份，绝不瞬时灌满 6 格
  settleWorkshopGrid(s, emptyReport());
  assert.equal(getRawQueueLengthForPath(s.workshop, sourceId, loaderId), 1);
  assert.equal(s.materials, 19);
  assert.equal(s.workshop.layout['0,1']?.inProgress, false, '首件尚未到达装料台，不可提前开批');
  assert.equal(totalMaterialsEquivalent(s), 20);

  // 未满一节拍前不再出第 2 件
  advance(s, RAW_FEED_INTERVAL_MS - 100);
  assert.equal(getRawQueueLengthForPath(s.workshop, sourceId, loaderId), 1);

  // 推进足够时长使队列从下游堵点向上游堆满 6/6
  advance(s, 3500);
  assert.equal(getRawQueueLengthForPath(s.workshop, sourceId, loaderId), BELT_RAW_QUEUE_CAP);
  assert.equal(totalMaterialsEquivalent(s), 20);

  const qFull = s.workshop.rawQueues?.[pathKey] ?? [];
  for (let i = 1; i < qFull.length; i++) {
    assert.ok(qFull[i]!.seq > qFull[i - 1]!.seq, 'FIFO seq 必须严格递增');
    assert.ok(
      (qFull[i - 1]!.progress ?? 0) > (qFull[i]!.progress ?? 0),
      '物理位置必须从下游堵点向上游严格递减堆积',
    );
  }

  const stFull = getBeltCellQueueStatus(s, '0,2');
  assert.equal(stFull.isRawFeedPath, true);
  assert.equal(stFull.count, 6);
  assert.equal(stFull.cap, 6);
  assert.equal(stFull.full, true);
  assert.match(stFull.reason, /带满阻塞（6\/6）/);

  const headSeqBefore = qFull[0]!.seq;
  advance(s, 3000);
  assert.equal(getRawQueueLengthForPath(s.workshop, sourceId, loaderId), BELT_RAW_QUEUE_CAP);
  const seqsAfter = (s.workshop.rawQueues?.[pathKey] ?? []).map((it) => it.seq);
  assert.ok(seqsAfter[0]! > headSeqBefore, '队头应按 FIFO 顺序被装料台先领用');
  assert.equal(totalMaterialsEquivalent(s), 20);

  // 仓库耗尽后仍正常消耗带内余料直至 0/6
  s.materials = 0;
  for (let i = 0; i < 6; i++) {
    advance(s, 3000);
    assert.ok(getRawQueueLengthForPath(s.workshop, sourceId, loaderId) <= BELT_RAW_QUEUE_CAP);
  }
  const stEmpty = getBeltCellQueueStatus(s, '0,2');
  assert.equal(stEmpty.count, 0);
  assert.equal(stEmpty.full, false);

  // 半成品输送段 (1,1) 保持原有缓冲语义，不计入原料排队
  const stSemi = getBeltCellQueueStatus(s, '1,1');
  assert.equal(stSemi.isRawFeedPath, false);
  assert.match(stSemi.reason, /半成品/);
});

test('SD-8172837597 #2 双分支轮询：一路从空带堆满 6/6 停供时另一路持续领料，解堵后自动恢复', () => {
  const s = makeDualBranchState(30);
  const northKey = rawQueuePathKey('0,2', '1,0');
  const eastKey = rawQueuePathKey('0,2', '3,2');
  const startTotal = 30;

  // 让北加工台满缓冲且暂停（staff=0），使其从空带自然堆满 6/6 阻塞
  s.workshop.layout['3,0']!.inputBuffer = 2;
  s.workshop.layout['3,0']!.inProgress = true;
  s.workshop.layout['3,0']!.inProgressRecipe = 'pistol1';
  assert.equal(setMachineStaff(s, '3,0', 0).ok, true);
  const startTotalWithNorthWip = totalMaterialsEquivalent(s);

  // 初始 settle 仅出仓 1 件
  settleWorkshopGrid(s, emptyReport());
  assert.equal(getTotalQueuedRawMaterials(s.workshop), 1);

  let northReached6 = false;
  for (let i = 0; i < 160; i++) {
    advance(s, 100);
    if ((s.workshop.rawQueues?.[northKey]?.length ?? 0) === 6) {
      northReached6 = true;
      break;
    }
  }
  assert.equal(northReached6, true, '北支路应从空带按节拍堆满 6/6');
  assert.equal(getBeltCellQueueStatus(s, '1,1').reason, '带满阻塞（6/6）');
  // 共用干道在东支路仍活跃时不标全满
  assert.equal(getBeltCellQueueStatus(s, '1,2').full, false);
  assert.equal(totalMaterialsEquivalent(s), startTotalWithNorthWip);

  // 北支路满带阻塞期间，东支路继续正常领料产弹
  const eastAmmoBefore = s.ammo.pistol1;
  advance(s, 9000);
  assert.equal(s.workshop.rawQueues?.[northKey]?.length, 6, '北支路保持 6/6 不吞料');
  assert.ok(
    s.ammo.pistol1 > eastAmmoBefore || (s.workshop.layout['5,2']?.inputBuffer ?? 0) > 0,
    '东支路在北支路满带期间持续领料生产',
  );
  assert.equal(totalMaterialsEquivalent(s), startTotalWithNorthWip);

  // 恢复北加工台人员后，北支路自动解堵恢复领料
  assert.equal(setMachineStaff(s, '3,0', 1).ok, true);
  advance(s, 12000);
  assert.equal(totalMaterialsEquivalent(s), startTotalWithNorthWip);
  assert.ok(s.materials < startTotal, '双支路正常运行消耗原料');
});

test('SD-8172837597 #3 不为填满 6 格带队而自动购料；缺料/低金/停工/跨线隔离', () => {
  const s = makeSingleLineState(2, 100);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true }).ok, true);
  const startMoney = s.money;

  // 仅有 2 份料时按节拍逐件上带（不瞬时买料填满 6 格带队）
  const rep = emptyReport();
  settleWorkshopGrid(s, rep);
  assert.equal(rep.autoBoughtMaterials, 0);
  assert.equal(rep.autoSpentMoney, 0);
  assert.equal(s.money, startMoney);
  assert.equal(getRawQueueLengthForPath(s.workshop, '0,3', '0,1'), 1);

  // 0 料 0 金且停工时：不扣负、不报错
  const sZero = makeSingleLineState(0, 0);
  assert.equal(setPressAutomation(sZero, '2,1', { autoBuyMaterials: true }).ok, true);
  settleWorkshopGrid(sZero, emptyReport());
  assert.equal(sZero.materials, 0);
  assert.equal(sZero.money, 0);
  assert.equal(getBeltCellQueueStatus(sZero, '0,2').reason, '缺料');

  // 无人值守停工状态明确展示
  assert.equal(setMachineStaff(sZero, '0,1', 0).ok, true);
  assert.equal(getBeltCellQueueStatus(sZero, '0,2').reason, '装料台无人值守/停工');
});

test('SD-8172837597 #4 拆带仅一次性退还带内未领料；转向/改配方先结算且严格守恒', () => {
  const s = makeSingleLineState(20);
  s.learned.rifle1 = true;
  advance(s, 3500);
  assert.equal(getRawQueueLengthForPath(s.workshop, '0,3', '0,1'), 6);
  const matBeforeRemove = s.materials;

  // 拆除原料段输送带 (0,2)：仅退还 6 份未领用排队料一次，绝不退还装料台已领的 2 份在制料
  assert.equal(removeWorkshopCell(s, '0,2').ok, true);
  assert.equal(s.materials, matBeforeRemove + 6);
  assert.equal(getTotalQueuedRawMaterials(s.workshop), 0);
  assert.equal(s.workshop.layout['0,1']?.inProgress, true, '已领在制批不得被拆带误退');
  assert.equal(totalMaterialsEquivalent(s), 20);

  // 再次尝试拆除空位幂等无双退
  assert.equal(removeWorkshopCell(s, '0,2').ok, false);
  assert.equal(s.materials, matBeforeRemove + 6);
  assert.equal(totalMaterialsEquivalent(s), 20);

  // 恢复输送带并堆满，再验证转向也会结算退还带内未领料
  assert.equal(placeWorkshopCell(s, '0,2', 'belt', 3).ok, true);
  advance(s, 3500);
  assert.equal(getRawQueueLengthForPath(s.workshop, '0,3', '0,1'), 6);
  assert.equal(rotateWorkshopCell(s, '0,2', 0).ok, true);
  assert.equal(getTotalQueuedRawMaterials(s.workshop), 0);
  assert.equal(totalMaterialsEquivalent(s), 20);

  // 旋回并切换配方：先结算上游排队料与旧批，零孤儿料
  assert.equal(rotateWorkshopCell(s, '0,2', 3).ok, true);
  advance(s, 3500);
  assert.equal(getRawQueueLengthForPath(s.workshop, '0,3', '0,1'), 6);
  assert.equal(setPressRecipe(s, '2,1', 'rifle1').ok, true);
  assert.equal(getTotalQueuedRawMaterials(s.workshop), 0);
  assert.equal(totalMaterialsEquivalent(s), 20);

  // 撤销布局严格守恒
  assert.equal(undoWorkshopLayout(s).ok, true);
  assert.equal(totalMaterialsEquivalent(s), 20);
});

test('SD-8172837597 #5 旧存档缺省 rawQueues 安全初始化为空带，完整保留原有在制/WIP 批次', () => {
  const s = makeSingleLineState(10);
  s.workshop.layout['0,1']!.inProgress = true;
  s.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['0,1']!.progressMs = 1500;
  s.workshop.layout['2,1']!.inputBuffer = 1;
  s.workshop.layout['2,1']!.inProgress = true;
  s.workshop.layout['2,1']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['2,1']!.progressMs = 2000;

  const rawObj = JSON.parse(serialize(s)) as Record<string, unknown>;
  const rawWs = rawObj['workshop'] as Record<string, unknown>;
  delete rawWs['rawQueues'];
  delete rawWs['rawQueueSeq'];
  delete rawWs['rawFeedRrIndex'];
  delete rawWs['rawFeedNextMs'];

  const loaded = deserialize(JSON.stringify(rawObj));
  assert.deepEqual(loaded.workshop.rawQueues, {});
  assert.equal(loaded.workshop.layout['0,1']?.inProgress, true);
  assert.equal(loaded.workshop.layout['0,1']?.progressMs, 1500);
  assert.equal(loaded.workshop.layout['2,1']?.inputBuffer, 1);
  assert.equal(loaded.workshop.layout['2,1']?.inProgress, true);
  assert.equal(loaded.workshop.layout['2,1']?.progressMs, 2000);
});

test('SD-8172837597 #6 重复重载与离线推进全程物料严格守恒', () => {
  let s = makeSingleLineState(30);
  const startTotal = 30;
  advance(s, 3500);
  assert.equal(getRawQueueLengthForPath(s.workshop, '0,3', '0,1'), 6);
  assert.equal(totalMaterialsEquivalent(s), startTotal);

  for (let i = 0; i < 5; i++) {
    const raw = serialize(s);
    s = deserialize(raw);
    assert.equal(totalMaterialsEquivalent(s), startTotal, `reload #${i + 1} 守恒`);
    syncToReal(s, s.lastRealMs + 12_000);
    assert.equal(totalMaterialsEquivalent(s), startTotal, `offline #${i + 1} 守恒`);
  }
});
