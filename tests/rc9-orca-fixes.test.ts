import assert from 'node:assert/strict';
import test from 'node:test';
import { claimFirstAmmoTask, recruit } from '../src/core/actions.ts';
import { ECONOMY, MAP_TILE_IDS, RECIPES } from '../src/core/config.ts';
import { dispatchExpedition, previewExpedition, settleActiveBattle, validateLoadout } from '../src/core/expedition.ts';
import { evaluateMapDispatchReadiness, updateLoadoutPreset } from '../src/core/loadout.ts';
import { evaluateOnboarding } from '../src/core/onboarding.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance, evaluateOfflineLampHint, syncToReal } from '../src/core/sim.ts';
import { newGame, type GameState } from '../src/core/state.ts';
import {
  PRESS_BUFFER_CAP,
  getTotalQueuedRawMaterials,
  getWorkshopStaffSnapshot,
  adjustMachineStaff,
  placeWorkshopCell,
  removeWorkshopCell,
  rotateWorkshopCell,
  setPressAutomation,
  subscribeWorkshopFlowEvents,
  type WorkshopFlowEvent,
} from '../src/core/workshopGrid.ts';
import {
  WorkshopCargoTracker,
  buildBeltVisualGraph,
  buildCellPathSegments,
  evaluateMainlineGoal,
  evaluateResearchTree,
  evaluateWorkshopAlerts,
  sampleBeltChain,
  sampleCellPathPoint,
} from '../src/core/workshopVisual.ts';
import { findTile } from '../src/core/world.ts';
import { drawBeltGraphMultiPass, resolveActiveMergeOverlays } from '../src/ui/workshopCanvas.ts';

function setupBaseWorkshopState(): GameState {
  const s = newGame(1_700_000_000_000);
  s.captain = { kind: 'line', lineId: 'base' };
  s.workshop.active = true;
  return s;
}

/** 构造 1:3 分流布局（10×5 舱段）：source(0,2)→loader(1,2)→splitter(2,2)→3 条支路分别供 pressTop(4,1)/pressMid(4,2)/pressBot(4,3)→bin(5,1..3) */
function setupThreeWaySplitterState(): {
  s: GameState;
  loaderId: string;
  splitterId: string;
  topPressId: string;
  midPressId: string;
  botPressId: string;
} {
  const s = setupBaseWorkshopState();
  s.mechanicLevel = 4;
  s.workshop.cols = 10;
  s.workshop.rows = 5;
  s.workers = 6;
  s.money = 200;
  s.materials = 40;
  s.workshop.layout = {
    '0,2': { type: 'source', dir: 0 },
    '1,2': { type: 'belt', dir: 0 },
    '2,2': { type: 'loader', dir: 0, staff: 1 },
    '3,2': { type: 'belt', dir: 0 },
    '4,2': { type: 'splitter', dir: 0 },
    // 上路：north -> east -> pressTop -> belt -> bin
    '4,1': { type: 'belt', dir: 0 },
    '5,1': { type: 'belt', dir: 0 },
    '6,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0 },
    '7,1': { type: 'belt', dir: 0 },
    '8,1': { type: 'bin', dir: 0 },
    // 中路：east -> pressMid -> belt -> bin
    '5,2': { type: 'belt', dir: 0 },
    '6,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0 },
    '7,2': { type: 'belt', dir: 0 },
    '8,2': { type: 'bin', dir: 0 },
    // 下路：south -> east -> pressBot -> belt -> bin
    '4,3': { type: 'belt', dir: 0 },
    '5,3': { type: 'belt', dir: 0 },
    '6,3': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0 },
    '7,3': { type: 'belt', dir: 0 },
    '8,3': { type: 'bin', dir: 0 },
  };
  return {
    s,
    loaderId: '2,2',
    splitterId: '4,2',
    topPressId: '6,1',
    midPressId: '6,2',
    botPressId: '6,3',
  };
}

test('Orca ① 主线 3/5 单调不倒退、刷新持久化与在途提示准确', () => {
  const s = setupBaseWorkshopState();
  // 跑完首批 3 批弹药并手动领取启动金
  advance(s, 28_000);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(s.flags.firstAmmoTaskPaid, false);
  assert.equal(claimFirstAmmoTask(s).ok, true);
  assert.equal(s.flags.firstAmmoTaskPaid, true);
  assert.equal(evaluateMainlineGoal(s).stepIdx, 2);

  // 招募 1 人 + 开启加工台自动买料 -> 达到 3/5
  assert.equal(recruit(s).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true }).ok, true);
  const g3 = evaluateMainlineGoal(s);
  assert.equal(g3.stepIdx, 3);
  assert.equal(s.flags.mainlineStepReached, 3);

  // 待命状态下关闭自动买料 -> 绝不倒退回 2/5，刷新重读仍为 3/5
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false }).ok, true);
  assert.equal(evaluateMainlineGoal(s).stepIdx, 3);
  const reloadedIdle = deserialize(serialize(s));
  assert.equal(evaluateMainlineGoal(reloadedIdle).stepIdx, 3);

  // 开启自动买料并派遣首次探索（近海漂浮残骸）-> 在途明确显示在途状态，不再提示「派遣 1 名队员」
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true }).ok, true);
  const dRes = dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(dRes.ok, true);
  const gEnRouteOn = evaluateMainlineGoal(s);
  assert.equal(gEnRouteOn.stepIdx, 3);
  assert.match(gEnRouteOn.text, /在途/);
  assert.doesNotMatch(gEnRouteOn.text, /派遣 1 名队员/);

  // 出征途中关闭自动买料并刷新 -> 仍为 3/5 且显示在途
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false }).ok, true);
  const reloadedEnRoute = deserialize(serialize(s));
  const gEnRouteOff = evaluateMainlineGoal(reloadedEnRoute);
  assert.equal(gEnRouteOff.stepIdx, 3);
  assert.match(gEnRouteOff.text, /在途/);

  // 返航后正常推进到 4/5
  advance(reloadedEnRoute, 12_000);
  assert.equal(reloadedEnRoute.world.tutorialWreckClaimed, true);
  assert.equal(evaluateMainlineGoal(reloadedEnRoute).stepIdx, 4);
});

test('Orca ② 两种占领顺序（先回收场再油轮 / 先灯塔再油轮）与全占均不再推荐已占油轮', () => {
  // 顺序 A：先占回收场，再占油轮
  const sA = setupBaseWorkshopState();
  sA.flags.firstAmmoTaskPaid = true;
  sA.world.tutorialWreckClaimed = true;
  sA.workbench.firstRifleRepaired = true;
  findTile(sA.world, MAP_TILE_IDS.salvageYard)!.resourcePoint!.owner = 'player';
  findTile(sA.world, MAP_TILE_IDS.oilTankerWreck)!.resourcePoint!.owner = 'player';
  sA.mechanicLevel = 4;
  sA.workshop.cols = 12;
  sA.workshop.rows = 5;
  const gA = evaluateMainlineGoal(deserialize(serialize(sA)));
  assert.doesNotMatch(gA.text, /油轮/);
  assert.match(gA.text, /灯塔哨所/);

  // 顺序 B：先占灯塔，再占油轮
  const sB = setupBaseWorkshopState();
  sB.flags.firstAmmoTaskPaid = true;
  sB.world.tutorialWreckClaimed = true;
  sB.workbench.firstRifleRepaired = true;
  findTile(sB.world, MAP_TILE_IDS.lighthouseOutpost)!.resourcePoint!.owner = 'player';
  findTile(sB.world, MAP_TILE_IDS.oilTankerWreck)!.resourcePoint!.owner = 'player';
  sB.mechanicLevel = 4;
  sB.workshop.cols = 12;
  sB.workshop.rows = 5;
  const gB = evaluateMainlineGoal(deserialize(serialize(sB)));
  assert.doesNotMatch(gB.text, /油轮/);
  assert.match(gB.text, /沿岸回收场/);

  // 三点全占 -> 收口文案，不推荐任何已占据点
  findTile(sB.world, MAP_TILE_IDS.salvageYard)!.resourcePoint!.owner = 'player';
  const gAll = evaluateMainlineGoal(deserialize(serialize(sB)));
  assert.equal(gAll.doneAll, true);
  assert.doesNotMatch(gAll.text, /挑战|油轮|灯塔|回收场/);
  assert.match(gAll.text, /三大补给据点/);
});

test('Orca ③ 据点产出文案、胜利正文与晋升 Ⅳ 级上限 18 对齐实际产出', () => {
  const s = setupBaseWorkshopState();
  s.mechanicLevel = 2;
  s.workers = 2;
  s.pistols = 2;
  s.ammo.pistol1 = 96;
  s.workshop.active = false;

  // 1) 派遣预览文案：回收场 3 料 / 灯塔 2 料 + 1 金 / 油轮 4 料 + 2 金
  const pvYard = previewExpedition(s, MAP_TILE_IDS.salvageYard, [{ weapon: 'pistol', ammo: 24 }]);
  const pvLight = previewExpedition(s, MAP_TILE_IDS.lighthouseOutpost, [{ weapon: 'pistol', ammo: 24 }]);
  const pvTanker = previewExpedition(s, MAP_TILE_IDS.oilTankerWreck, [{ weapon: 'pistol', ammo: 24 }]);
  assert.match(pvYard.targetTypeLabel, /3 份子弹原料/);
  assert.match(pvLight.targetTypeLabel, /2 份子弹原料 \+ 1 金/);
  assert.match(pvTanker.targetTypeLabel, /4 份子弹原料 \+ 2 金/);

  // 2) 攻占回收场：升 Ⅲ 级（8 → 12）
  assert.equal(dispatchExpedition(s, MAP_TILE_IDS.salvageYard, [{ weapon: 'pistol', ammo: 24 }]).ok, true);
  s.activeBattle!.outcome = 'victory';
  const resYard = settleActiveBattle(s)!;
  assert.equal(resYard.targetName, '沿岸回收场');
  assert.equal(resYard.yieldMaterialsPerMin, 3);
  assert.equal(resYard.yieldMoneyPerMin, 0);
  assert.equal(resYard.mechanicLeveledUp, true);
  assert.equal(resYard.mechanicLevelTo, 3);
  assert.equal(resYard.workerCapFrom, 8);
  assert.equal(resYard.workerCapTo, 12);

  // 3) 攻占油轮残骸：升 Ⅳ 级（12 → 18），产出 4 料 + 2 金
  assert.equal(dispatchExpedition(s, MAP_TILE_IDS.oilTankerWreck, [{ weapon: 'pistol', ammo: 24 }]).ok, true);
  s.activeBattle!.outcome = 'victory';
  const resTanker = settleActiveBattle(s)!;
  assert.equal(resTanker.targetName, '近海油轮残骸');
  assert.equal(resTanker.yieldMaterialsPerMin, 4);
  assert.equal(resTanker.yieldMoneyPerMin, 2);
  assert.equal(resTanker.mechanicLeveledUp, true);
  assert.equal(resTanker.mechanicLevelTo, 4);
  assert.equal(resTanker.workerCapFrom, 12);
  assert.equal(resTanker.workerCapTo, 18);

  // 已占油轮禁派提示也显示 4 料 + 2 金（而非 3 料）
  const pvTankerOwned = previewExpedition(s, MAP_TILE_IDS.oilTankerWreck, [{ weapon: 'pistol', ammo: 24 }]);
  assert.equal(pvTankerOwned.canDispatch, false);
  assert.match(pvTankerOwned.blockReason ?? '', /4 份子弹原料 \+ 2 金/);

  // 实际推进 1 分钟验证回收场(3料) + 油轮(4料2金) 实得完全一致
  const m0 = s.materials;
  const g0 = s.money;
  advance(s, 60_000);
  assert.equal(s.materials - m0, 7);
  // 扣除 2 名工人工资 2 金，净金变化 = +2 - 2 = 0
  assert.equal(s.money - g0, 0);
});

test('Orca ④ 离线试算零事件污染 + 无人支路 20 秒零实收且视觉链停转无假运货', () => {
  const { s, topPressId, midPressId, botPressId } = setupThreeWaySplitterState();
  // 停掉上路加工台人力
  assert.equal(adjustMachineStaff(s, topPressId, -1).ok, true);

  const probeEvents: WorkshopFlowEvent[] = [];
  const unsub = subscribeWorkshopFlowEvents((ev) => probeEvents.push(ev));
  try {
    // 1) 多次调用离线试算与离线防亏探测 -> 必须 0 事件污染
    for (let i = 0; i < 5; i++) {
      evaluateOfflineLampHint(s, s.lastRealMs);
    }
    assert.equal(probeEvents.length, 0, 'evaluateOfflineLampHint 不得向全局事件总线派发任何过料事件');

    const offlineClone = deserialize(serialize(s));
    syncToReal(offlineClone, offlineClone.lastRealMs + 10 * 60_000, { isOffline: true });
    assert.equal(probeEvents.length, 0, 'syncToReal 离线试算探针不得向全局事件总线派发任何过料事件');

    // 2) 实时推进 20 秒：上路无人台实收 0 批，中下路正常收料
    const liveEvents: WorkshopFlowEvent[] = [];
    const unsubLive = subscribeWorkshopFlowEvents((ev) => liveEvents.push(ev));
    try {
      advance(s, 20_000);
    } finally {
      unsubLive();
    }
    assert.equal(s.workshop.layout[topPressId]!.inputBuffer ?? 0, 0, '上路无人台 20 秒实收应为 0');
    assert.equal(
      liveEvents.filter((e) => e.toId === topPressId).length,
      0,
      '20 秒内不得向上路无人台派发任何分配或到货事件',
    );
    assert.ok(
      liveEvents.some((e) => e.kind === 'deliver' && (e.toId === midPressId || e.toId === botPressId)),
      '中/下在岗支路应正常收到真实到货事件',
    );

    // 3) 视觉履带链判定：上路支路(2,1->3,1)必须 halted=true，中路(3,2)与下路(2,3->3,3) halted=false
    const snap = getWorkshopStaffSnapshot(s);
    const graph = buildBeltVisualGraph(s.workshop, {
      runningLoaderIds: new Set(snap.runningLoaderIds),
      runningPressIds: new Set(snap.runningPressIds),
      connectedCells: snap.diagnosis.connectedCells,
      halted: false,
    });
    const topChain = graph.chains.find((c) => c.cellIds.includes('4,1'));
    const midChain = graph.chains.find((c) => c.cellIds.includes('5,2'));
    const botChain = graph.chains.find((c) => c.cellIds.includes('4,3'));
    assert.ok(topChain && topChain.halted === true, '无人支路履带链必须处于停转状态，严禁绘制假运货');
    assert.ok(midChain && midChain.halted === false, '在岗中路应正常运转');
    assert.ok(botChain && botChain.halted === false, '在岗下路应正常运转');
  } finally {
    unsub();
  }
});

test('Orca ⑤ 开批 100ms 后撤人改派守恒 + 零金零料自动采购与满缓冲异常告警', () => {
  const { s, loaderId, topPressId, midPressId, botPressId } = setupThreeWaySplitterState();
  // 只保留 top 与 mid 两台在岗，bot 停机
  assert.equal(adjustMachineStaff(s, botPressId, -1).ok, true);
  const matCost = RECIPES.pistol1.materialsPerBatch;
  const startMat = s.materials;

  // 推进 100ms：装料台领 1 批原料开工，锁定首个目标台（topPressId）
  advance(s, 100);
  const loader = s.workshop.layout[loaderId]!;
  assert.equal(loader.inProgress, true);
  const firstTarget = loader.targetPressId!;
  const otherTarget = firstTarget === topPressId ? midPressId : topPressId;

  // 100ms 后撤掉原目标台人员，邻台仍可用
  assert.equal(adjustMachineStaff(s, firstTarget, -1).ok, true);
  const evs: WorkshopFlowEvent[] = [];
  const unsub = subscribeWorkshopFlowEvents((ev) => evs.push(ev));
  try {
    // 推进剩余 2900ms 让装料台完工交付
    advance(s, 2900);
  } finally {
    unsub();
  }

  // 无人原目标台缓冲必须仍为 0，邻台收到改派批次
  assert.equal(s.workshop.layout[firstTarget]!.inputBuffer ?? 0, 0, '在途批次严禁进入已撤人的无人台');
  const otherPress = s.workshop.layout[otherTarget]!;
  assert.ok(otherPress.inProgress || (otherPress.inputBuffer ?? 0) >= 1, '可用邻台应收到改派后的批次');
  assert.ok(
    evs.some((e) => e.toId === otherTarget && e.reassigned === true),
    '应触发指向可用邻台的改派事件',
  );

  // 校验物料 100% 守恒：仓库原料 + 装料在途/挂起 + 各加工台缓冲/在制 + 已产批次 === 初始原料
  const inLoader = (loader.inProgress ? 1 : 0) + (loader.pendingDeliveryRecipe ? 1 : 0);
  const inPresses = [topPressId, midPressId, botPressId].reduce((acc, id) => {
    const c = s.workshop.layout[id]!;
    return acc + (c.inputBuffer ?? 0) + (c.inProgress ? 1 : 0);
  }, 0);
  const producedBatches = s.ammo.pistol1 / RECIPES.pistol1.roundsPerBatch;
  assert.equal(s.materials + getTotalQueuedRawMaterials(s.workshop) + (inLoader + inPresses + producedBatches) * matCost, startMat, '撤人改派全程物料必须严格守恒');

  // 2) 零金零料 + 开自动采购 -> 必须告警「缺料」，不得显示正常
  const sZero = setupBaseWorkshopState();
  sZero.materials = 0;
  sZero.money = 0;
  assert.equal(setPressAutomation(sZero, '2,1', { autoBuyMaterials: true }).ok, true);
  const alertsZero = evaluateWorkshopAlerts(sZero);
  assert.ok(alertsZero.count > 0, '零金零料开启自动采购时不得判为正常');
  assert.equal(alertsZero.byCell['2,1']?.kind, 'starved');
  assert.equal(alertsZero.byCell['0,3']?.kind, 'starved');

  // 3) 全部下游缓冲已满 -> 装料台必须告警「堵料」，不得显示正常
  const sFull = setupBaseWorkshopState();
  sFull.materials = 20;
  sFull.workshop.layout['2,1']!.inputBuffer = PRESS_BUFFER_CAP;
  sFull.workshop.layout['2,1']!.inProgress = true;
  const alertsFull = evaluateWorkshopAlerts(sFull);
  assert.equal(alertsFull.byCell['0,1']?.kind, 'jammed', '全部缓冲已满时装料台必须显示堵料告警');
});

test('Orca ⑥ 三台同配方仅中台完工时，report.producedByPress 仅记录中台 +12', () => {
  const { s, loaderId, topPressId, midPressId, botPressId } = setupThreeWaySplitterState();
  // 清空装料台避免干扰，仅给中台放入 1 批待加工半成品并置零其余两台进度
  s.materials = 0;
  s.workshop.layout[loaderId]!.staff = 0;
  s.workshop.layout[topPressId]!.inputBuffer = 0;
  s.workshop.layout[topPressId]!.inProgress = false;
  s.workshop.layout[midPressId]!.inputBuffer = 1;
  s.workshop.layout[midPressId]!.inProgress = false;
  s.workshop.layout[botPressId]!.inputBuffer = 0;
  s.workshop.layout[botPressId]!.inProgress = false;

  const rep = advance(s, 6_000);
  assert.equal(rep.ammoProduced.pistol1, 12);
  assert.deepEqual(rep.producedByPress, { [midPressId]: 12 });
  assert.equal(rep.producedByPress[topPressId], undefined);
  assert.equal(rep.producedByPress[botPressId], undefined);
});

test('Orca ⑦ 研发树与区域图对灯塔、油轮可派条件完全一致（回收场中立时不误标前置未开）', () => {
  const s = setupBaseWorkshopState();
  s.world.tutorialWreckClaimed = true;
  s.workers = 1;
  s.pistols = 1;
  s.ammo.pistol1 = 24;
  // 回收场仍为中立
  assert.equal(findTile(s.world, MAP_TILE_IDS.salvageYard)!.resourcePoint!.owner, 'neutral');

  const pvLight = previewExpedition(s, MAP_TILE_IDS.lighthouseOutpost, [{ weapon: 'pistol', ammo: 12 }]);
  const pvTanker = previewExpedition(s, MAP_TILE_IDS.oilTankerWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(pvLight.canDispatch, true);
  assert.equal(pvTanker.canDispatch, true);

  const tree = evaluateResearchTree(s);
  const lhNode = tree.nodes.find((n) => n.id === 'nav-lighthouse')!;
  const tkNode = tree.nodes.find((n) => n.id === 'nav-tanker')!;
  assert.equal(lhNode.state, 'next', '地图可派灯塔时研发树不得标为前置未开(lock)');
  assert.equal(tkNode.state, 'next', '地图可派油轮时研发树不得标为前置未开(lock)');
  assert.equal(lhNode.actionType, 'jump');
  assert.equal(tkNode.actionType, 'jump');
});

// ---------- SD-7846002861 ①：在途时副官不催出发 + 关采购/刷新/返航全程一致 ----------

test('SD-7846002861 ① 在途时副官不弹催出发气泡与脉冲，关采购与刷新不倒退，返航后推进至整备台', () => {
  const s = setupBaseWorkshopState();
  // 完成首批 3 批并手动领取 40 金
  advance(s, 28_000);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(claimFirstAmmoTask(s).ok, true);
  assert.equal(s.flags.firstAmmoTaskPaid, true);

  // 开启自动买卖并招募 1 人 -> 推进到 3/5
  const pressId = Object.keys(s.workshop.layout).find((id) => s.workshop.layout[id]?.type === 'press')!;
  setPressAutomation(s, pressId, { autoBuyMaterials: true, autoSellAmmo: true });
  assert.equal(recruit(s).ok, true);
  assert.equal(evaluateMainlineGoal(s).stepIdx, 3);

  // 出发前应提示首探残骸并脉冲区域图/残骸格
  const preRegion = evaluateOnboarding(s, { activeTab: 'region' });
  assert.equal(preRegion.activeTip?.id, 'step3_safe_wreck');
  assert.ok(preRegion.pulseTargets.has(`tile-${MAP_TILE_IDS.tutorialWreck}`));

  // 派 1 人首探近海漂浮残骸
  s.pistols = Math.max(s.pistols, 1);
  s.ammo.pistol1 = Math.max(s.ammo.pistol1, 12);
  const res = dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(res.ok, true);
  assert.ok(s.expedition);

  // 在途时严禁弹出 step3_safe_wreck 副官催出发气泡或出发脉冲
  for (const activeTab of ['production', 'region', 'research', 'market']) {
    const ob = evaluateOnboarding(s, { activeTab });
    assert.equal(ob.activeTip, null, `在途时(${activeTab})不得再弹出催出发副官气泡`);
    assert.equal(ob.pulseTargets.size, 0, `在途时(${activeTab})不得再显示前往残骸/出发脉冲`);
  }
  const mlEnRoute = evaluateMainlineGoal(s);
  assert.equal(mlEnRoute.stepIdx, 3);
  assert.match(mlEnRoute.text, /在途|返航|剩余/);

  // 途中关闭自动买料 + 刷新重读：主线不倒退，副官仍不弹催出发或回退 step2
  setPressAutomation(s, pressId, { autoBuyMaterials: false });
  const reloaded = deserialize(serialize(s));
  assert.ok(reloaded);
  assert.equal(evaluateMainlineGoal(reloaded).stepIdx, 3);
  assert.match(evaluateMainlineGoal(reloaded).text, /在途|返航|剩余/);
  for (const activeTab of ['production', 'region']) {
    const ob = evaluateOnboarding(reloaded, { activeTab });
    assert.equal(ob.activeTip, null, `刷新后在途(${activeTab})不得回退或催出发`);
    assert.equal(ob.pulseTargets.size, 0);
  }

  // 推进 10 秒返航领取残骸 -> 推进至整备台引导 step4
  advance(reloaded, 10_500);
  assert.equal(reloaded.expedition, null);
  assert.equal(reloaded.world.tutorialWreckClaimed, true);
  assert.equal(evaluateMainlineGoal(reloaded).stepIdx, 4);
  const afterReturn = evaluateOnboarding(reloaded, { activeTab: 'production' });
  assert.equal(afterReturn.activeTip?.id, 'step4_workbench_ak47');
});

// ---------- SD-7846002861 ②：真实事件驱动货物，未获派/缺料支路零假货 ----------

test('SD-7846002861 ② 1:3 分流：1料0金零货物、2料单批仅获派支路有货、混配方缺料上路20秒进出口零货物', () => {
  // 场景 A：全员在岗、手枪弹 2 料/批、无在制/缓冲、1 料 0 金开自动买料推进 2 秒 -> 分配/到货/完工均 0，三路零货物
  {
    const { s } = setupThreeWaySplitterState();
    s.materials = 1;
    s.money = 0;
    for (const c of Object.values(s.workshop.layout)) {
      if (c.type === 'press') {
        c.autoBuyMaterials = true;
        c.inProgress = false;
        c.inputBuffer = 0;
      }
      if (c.type === 'loader') {
        c.inProgress = false;
        c.targetPressId = undefined;
      }
    }

    const tracker = new WorkshopCargoTracker();
    const events: WorkshopFlowEvent[] = [];
    const unsub = subscribeWorkshopFlowEvents((ev) => {
      events.push(ev);
      tracker.onFlowEvent(s.workshop, ev);
    });
    try {
      for (let i = 0; i < 20; i++) {
        advance(s, 100);
        tracker.sync(s, 100);
        // SD-8138752852 (#22): 1 料已由 #91 入带等待齐方（rawQueues=1），绝不得产生半成品/成品或分配/到货/完工事件
        const nonRaw = tracker.getParcels().filter((p) => p.kind !== 'raw');
        assert.equal(nonRaw.length, 0, `1 料 0 金第 ${(i + 1) * 100}ms 不得画任何半成品/成品`);
      }
      assert.equal(
        events.filter((e) => e.kind !== 'raw-enqueue').length,
        0,
        '1 料 0 金 2 秒内分配/到货/完工事件须均为 0',
      );
    } finally {
      unsub();
    }
  }

  // 场景 B：2 料 0 金关采购 -> 唯一一批派上台，中/下路绝无货物，到货后进料货物消失
  {
    const { s, topPressId, midPressId, botPressId } = setupThreeWaySplitterState();
    s.materials = 2;
    s.money = 0;
    for (const c of Object.values(s.workshop.layout)) {
      if (c.type === 'press') {
        c.autoBuyMaterials = false;
        c.inProgress = false;
        c.inputBuffer = 0;
      }
      if (c.type === 'loader') {
        c.inProgress = false;
        c.targetPressId = undefined;
      }
    }

    const tracker = new WorkshopCargoTracker();
    const assigns: WorkshopFlowEvent[] = [];
    const unsub = subscribeWorkshopFlowEvents((ev) => {
      if (ev.kind === 'assign') assigns.push(ev);
      tracker.onFlowEvent(s.workshop, ev);
    });
    try {
      advance(s, 1_000);
      tracker.sync(s, 1_000);
      assert.equal(assigns.length, 1);
      assert.equal(assigns[0]!.toId, topPressId);

      const parcels = tracker.getParcels();
      assert.equal(parcels.length, 1, '2 料 0 金关采购应仅存在 1 件真实在途进料货物');
      assert.equal(parcels[0]!.kind, 'ingot');
      assert.equal(parcels[0]!.toId, topPressId);
      assert.ok(!parcels[0]!.path.includes(midPressId), '未获派的中路不得出现货物');
      assert.ok(!parcels[0]!.path.includes(botPressId), '未获派的下路不得出现货物');
      assert.ok(!parcels[0]!.path.includes('5,2'), '未获派的中路履带不得出现货物');
      assert.ok(!parcels[0]!.path.includes('4,3'), '未获派的下路履带不得出现货物');
      assert.ok(!parcels[0]!.path.includes('5,3'), '未获派的下路履带不得出现货物');
      assert.ok(sampleCellPathPoint(parcels[0]!.path, parcels[0]!.progress) !== null);

      // 推进至到货（共 3000ms），进料货物到达后消失
      advance(s, 2_100);
      tracker.sync(s, 2_100);
      assert.equal(
        tracker.getParcels().filter((p) => p.kind === 'ingot').length,
        0,
        '唯一一批到货后不得再残留进料货物',
      );
    } finally {
      unsub();
    }
  }

  // 场景 C：1:3 混配方，上台(步枪弹 3 料/批，关自动买料)缺料，中/下台(手枪弹 2 料/批，开自动买料)正常生产 20 秒
  // -> 上台进出口 20 秒内零货物，中/下台正常产生进料与出料成品货物
  {
    const { s, topPressId, midPressId, botPressId } = setupThreeWaySplitterState();
    s.learned.rifle1 = true;
    s.materials = 0;
    s.money = 500;
    s.workshop.layout[topPressId]!.recipe = 'rifle1';
    s.workshop.layout[topPressId]!.autoBuyMaterials = false;
    s.workshop.layout[midPressId]!.recipe = 'pistol1';
    s.workshop.layout[midPressId]!.autoBuyMaterials = true;
    s.workshop.layout[botPressId]!.recipe = 'pistol1';
    s.workshop.layout[botPressId]!.autoBuyMaterials = true;

    const topCells = new Set(['4,1', '5,1', topPressId, '7,1', '8,1']);
    const tracker = new WorkshopCargoTracker();
    let topCargoHits = 0;
    let midBotIngotSeen = 0;
    let midBotRoundsSeen = 0;

    const unsub = subscribeWorkshopFlowEvents((ev) => {
      tracker.onFlowEvent(s.workshop, ev);
    });
    try {
      for (let i = 0; i < 100; i++) {
        advance(s, 200);
        tracker.sync(s, 200);
        for (const p of tracker.getParcels()) {
          if (p.fromId === topPressId || p.toId === topPressId || p.path.some((id) => topCells.has(id))) {
            topCargoHits += 1;
          }
          if (p.kind === 'ingot' && (p.toId === midPressId || p.toId === botPressId)) {
            midBotIngotSeen += 1;
          }
          if (p.kind === 'rounds' && (p.fromId === midPressId || p.fromId === botPressId)) {
            midBotRoundsSeen += 1;
          }
        }
      }
      assert.equal(topCargoHits, 0, '缺料上台 20 秒内进出口与支路严禁出现任何货物');
      assert.ok(midBotIngotSeen > 0, '正常生产的中/下台应观测到真实进料货物');
      assert.ok(midBotRoundsSeen > 0, '正常生产的中/下台完工后应观测到真实出料成品货物');
    } finally {
      unsub();
    }
  }
});

// ---------- SD-7846002861 ③：弹药不足研发与区域图同口径（12 发 / 24 发配套 + 在途态） ----------

test('SD-7846002861 ③ 12发/24发配套与在途态下研发树与区域图出征口径完全一致', () => {
  const s = setupBaseWorkshopState();
  s.workers = 1;
  s.pistols = 1;
  s.rifles = 0;
  s.ammo.rifle1 = 0;
  const navIds = ['nav-wreck', 'nav-salvage', 'nav-lighthouse', 'nav-tanker'] as const;

  // 1) 默认 12 发手枪配套：1 发、11 发均不足且不推荐攻占，12 发就绪
  for (const [rounds, expectReady, expectMissing] of [
    [1, false, 11],
    [11, false, 1],
    [12, true, 0],
  ] as const) {
    s.ammo.pistol1 = rounds;
    const readiness = evaluateMapDispatchReadiness(s);
    const mapValid = validateLoadout(s, [{ weapon: 'pistol', ammo: 12 }]);
    const tree = evaluateResearchTree(s);
    assert.equal(readiness.ready, expectReady, `12发配套下 ${rounds} 发就绪态`);
    assert.equal(mapValid.length === 0, expectReady, `12发配套下区域图校验与研发口径一致 (${rounds}发)`);
    for (const id of navIds) {
      const node = tree.nodes.find((n) => n.id === id)!;
      assert.equal(node.state, expectReady ? 'next' : 'short', `12发配套 ${rounds} 发节点 ${id} 状态`);
      if (!expectReady) {
        assert.equal(readiness.missingAmmo, expectMissing);
        assert.match(node.costText, new RegExp(`缺 ${expectMissing} 发`));
        assert.doesNotMatch(node.actionLabel, /攻占|首探/);
      } else {
        assert.match(node.actionLabel, /攻占|首探/);
      }
    }
  }

  // 2) 修改为 24 发手枪配套：1、11、12 发均不足，24 发才就绪
  assert.equal(updateLoadoutPreset(s, 'preset-pistol', { ammo: 24 }).ok, true);
  for (const [rounds, expectReady, expectMissing] of [
    [1, false, 23],
    [11, false, 13],
    [12, false, 12],
    [24, true, 0],
  ] as const) {
    s.ammo.pistol1 = rounds;
    const readiness = evaluateMapDispatchReadiness(s);
    const mapValid = validateLoadout(s, [{ weapon: 'pistol', ammo: 24 }]);
    const tree = evaluateResearchTree(s);
    assert.equal(readiness.ready, expectReady, `24发配套下 ${rounds} 发就绪态`);
    assert.equal(mapValid.length === 0, expectReady, `24发配套下区域图校验与研发口径一致 (${rounds}发)`);
    for (const id of navIds) {
      const node = tree.nodes.find((n) => n.id === id)!;
      assert.equal(node.state, expectReady ? 'next' : 'short', `24发配套 ${rounds} 发节点 ${id} 状态`);
      if (!expectReady) {
        assert.equal(readiness.missingAmmo, expectMissing);
        assert.match(node.costText, new RegExp(`缺 ${expectMissing} 发`));
        assert.doesNotMatch(node.actionLabel, /攻占|首探/);
      }
    }
  }

  // 3) 出征在途态（即使仓库还有充足弹药与闲置船员）：研发与区域图均明确报在途不可再派
  s.workers = 2;
  s.pistols = 2;
  s.ammo.pistol1 = 100;
  assert.equal(dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 24 }]).ok, true);
  const enRouteReadiness = evaluateMapDispatchReadiness(s);
  assert.equal(enRouteReadiness.ready, false);
  assert.equal(enRouteReadiness.reasonKind, 'expedition');
  const enRouteTree = evaluateResearchTree(s);
  for (const id of navIds) {
    const node = enRouteTree.nodes.find((n) => n.id === id)!;
    assert.equal(node.state, 'busy');
    assert.equal(node.statusLabel, '出征中');
    assert.match(node.costText, /在途/);
    assert.doesNotMatch(node.actionLabel, /攻占|首探/);
  }
});

// ---------- SD-7848347038 4.1：在途改向、断路、复接与读档一致 ----------

test('SD-7848347038 4.1 同目标在途改向立刻切走绕路、断路隐藏不穿空格、复接恢复且与读档完全一致', () => {
  // 复现 A：直道与上绕道通往同一加工台 (6,1)，开批 500ms 后将 (4,1) 转向南，1500ms 实时与读档均走 (4,0)
  {
    const s = setupBaseWorkshopState();
    s.mechanicLevel = 4;
    s.workshop.cols = 10;
    s.workshop.rows = 5;
    s.workers = 2;
    s.materials = 2;
    s.money = 0;
    s.workshop.layout = {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'loader', dir: 0, staff: 1 },
      '3,1': { type: 'splitter', dir: 0 },
      // 直道
      '4,1': { type: 'belt', dir: 0 },
      '5,1': { type: 'belt', dir: 0 },
      // 上绕道（经 4,0 汇回 5,1）
      '3,0': { type: 'belt', dir: 0 },
      '4,0': { type: 'belt', dir: 0 },
      '5,0': { type: 'belt', dir: 1 },
      '6,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false },
      '7,1': { type: 'belt', dir: 0 },
      '8,1': { type: 'bin', dir: 0 },
    };

    const tracker = new WorkshopCargoTracker();
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, s.clockMs));
    try {
      advance(s, 500);
      tracker.sync(s, 500, s.clockMs);
      const p500 = tracker.getParcels().filter((x) => x.kind === 'ingot');
      assert.equal(p500.length, 1);
      assert.ok(p500[0]!.path.includes('4,1'), '改向前应沿直道 (4,1) 运输');

      // 500ms 时将 (4,1) 转向南
      s.workshop.layout['4,1']!.dir = 1;
      advance(s, 1_000); // 总计 1500ms
      tracker.sync(s, 1_000, s.clockMs);
      const p1500 = tracker.getParcels();
      assert.equal(p1500.length, 1);
      assert.ok(p1500[0]!.path.includes('4,0'), '1500ms 有效路径已改走上绕道 (4,0)');
      assert.ok(!p1500[0]!.path.includes('4,1'), '1500ms 不得继续画在已转向的 (4,1)');

      // 同一时刻读档校验：实时与读档逐帧路径和坐标完全一致
      const reloaded = deserialize(serialize(s))!;
      const reloadTracker = new WorkshopCargoTracker();
      reloadTracker.sync(reloaded, 0, reloaded.clockMs);
      const pr = reloadTracker.getParcels();
      assert.equal(pr.length, 1);
      assert.deepEqual(pr[0]!.path, p1500[0]!.path);
      assert.equal(pr[0]!.progress, p1500[0]!.progress);
      assert.deepEqual(
        sampleCellPathPoint(pr[0]!.path, pr[0]!.progress, reloaded.workshop),
        sampleCellPathPoint(p1500[0]!.path, p1500[0]!.progress, s.workshop),
      );

      // 推进至整批完工，验证单次真实入仓 12 发
      const ammoBefore = s.ammo.pistol1;
      advance(s, 8_000);
      assert.equal(s.ammo.pistol1 - ammoBefore, 12);
    } finally {
      unsub();
    }
  }

  // 复现 B：从 (2,1) 到 (5,1)，开批 100ms 收回 (4,1)，2100ms 不穿空格，复接后恢复有效路径
  {
    const s = setupBaseWorkshopState();
    s.mechanicLevel = 4;
    s.workshop.cols = 8;
    s.workshop.rows = 4;
    s.workers = 2;
    s.materials = 2;
    s.money = 0;
    s.workshop.layout = {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'loader', dir: 0, staff: 1 },
      '3,1': { type: 'belt', dir: 0 },
      '4,1': { type: 'belt', dir: 0 },
      '5,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false },
      '6,1': { type: 'belt', dir: 0 },
      '7,1': { type: 'bin', dir: 0 },
    };

    const tracker = new WorkshopCargoTracker();
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, s.clockMs));
    try {
      advance(s, 100);
      tracker.sync(s, 100, s.clockMs);
      assert.equal(tracker.getParcels().filter((x) => x.kind === 'ingot').length, 1);

      // 100ms 时使用真实操作收回 (4,1) 断路
      assert.equal(s.workshop.layout['2,1']?.inProgress, true);
      assert.equal(s.workshop.layout['2,1']?.targetPressId, '5,1');
      assert.equal(removeWorkshopCell(s, '4,1').ok, true);
      advance(s, 2_000); // 总计 2100ms
      tracker.sync(s, 2_000, s.clockMs);
      assert.equal(tracker.getParcels().length, 0, '断路后 2100ms 严禁在空格 (4,1) 上继续绘制货物');

      // 2100ms 使用真实操作复接 (4,1) 并推进 100ms（至 2200ms）：硬断言立即回填目标与恢复可见货物
      assert.equal(placeWorkshopCell(s, '4,1', 'belt', 0).ok, true);
      advance(s, 100); // 2200ms
      tracker.sync(s, 100, s.clockMs);
      const loader2200 = s.workshop.layout['2,1']!;
      assert.equal(loader2200.inProgress, true, '复接后 2200ms 装料台仍在途');
      assert.equal(loader2200.targetPressId, '5,1', '复接后必须立即回填 targetPressId=5,1');
      const feed2200 = tracker.getParcels().filter((p) => p.kind === 'ingot');
      assert.equal(feed2200.length, 1, '复接后进料段必须恢复显示 1 件在途货物');
      assert.deepEqual(feed2200[0]!.path, ['2,1', '3,1', '4,1', '5,1']);
      const pt2200 = sampleCellPathPoint(feed2200[0]!.path, feed2200[0]!.progress, s.workshop);
      assert.ok(pt2200 !== null);

      // 同一时刻重读档：路径、进度与采样点完全一致
      const reloadedB = deserialize(serialize(s))!;
      const reloadTrackerB = new WorkshopCargoTracker();
      reloadTrackerB.sync(reloadedB, 0, reloadedB.clockMs);
      const feedReloadB = reloadTrackerB.getParcels().filter((p) => p.kind === 'ingot');
      assert.equal(feedReloadB.length, 1);
      assert.deepEqual(feedReloadB[0]!.path, feed2200[0]!.path);
      assert.equal(feedReloadB[0]!.progress, feed2200[0]!.progress);
      assert.deepEqual(
        sampleCellPathPoint(feedReloadB[0]!.path, feedReloadB[0]!.progress, reloadedB.workshop),
        pt2200,
      );

      // 继续推进至完工：最终严格单次入仓 12 发
      const ammoBeforeB = s.ammo.pistol1;
      advance(s, 10_000);
      assert.equal(s.ammo.pistol1 - ammoBeforeB, 12, '拆带复接后最终须严格单次入仓 12 发');
    } finally {
      unsub();
    }
  }
});

// ---------- SD-7848347038 4.2：离开切回无已入库成品重播 + 切零产出档零残留 ----------

test('SD-7848347038 4.2 甲板 15s+1.75s 返回不补播已入库成品，切零产出档零事件残留', () => {
  // 复现 A：单批 2 料，在甲板隐藏 15s + 1.75s 后切回生产间 -> 已入库 12 发、无在制、0 补播成品动画
  {
    const s = setupBaseWorkshopState();
    s.materials = 2;
    s.money = 0;
    for (const c of Object.values(s.workshop.layout)) {
      if (c.type === 'press') c.autoBuyMaterials = false;
    }

    const tracker = new WorkshopCargoTracker();
    let wallNow = 10_000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wallNow));
    try {
      // 模拟停留在甲板（期间不调用 tracker.sync），推进 15 游戏秒 + 1.75 秒
      for (let i = 0; i < 150; i++) {
        wallNow += 100;
        advance(s, 100);
      }
      wallNow += 1_750;
      advance(s, 1_750);
      assert.equal(s.ammo.pistol1, 12, '单批 2 料应已入库 12 发');

      // 切回生产间首帧同步：不得补播任何已入库成品动画
      tracker.sync(s, 16, wallNow);
      assert.equal(tracker.getParcels().length, 0, '从甲板返回生产间不得补播已入库成品动画');
    } finally {
      unsub();
    }
  }

  // 复现 B：前档连续生产后切入 1 料 0 金 0 弹零产出档 -> 零残留成品绘制
  {
    const prevSave = setupBaseWorkshopState();
    prevSave.materials = 40;
    prevSave.money = 200;
    const tracker = new WorkshopCargoTracker();
    let wallNow = 50_000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(prevSave.workshop, ev, wallNow));
    try {
      // 前档运行产生真实成品事件（刚刚完工，尚未超时）
      advance(prevSave, 9_100);
      assert.ok(prevSave.ammo.pistol1 >= 12);
    } finally {
      unsub();
    }

    // 切入零产出档（1 料 0 金 0 弹，无在制）
    const zeroSave = setupBaseWorkshopState();
    zeroSave.materials = 1;
    zeroSave.money = 0;
    zeroSave.ammo.pistol1 = 0;
    for (const c of Object.values(zeroSave.workshop.layout)) {
      if (c.type === 'press') {
        c.autoBuyMaterials = false;
        c.inProgress = false;
        c.inputBuffer = 0;
      }
      if (c.type === 'loader') {
        c.inProgress = false;
        c.targetPressId = undefined;
      }
    }

    for (let i = 0; i < 20; i++) {
      advance(zeroSave, 100);
      wallNow += 100;
      tracker.sync(zeroSave, 100, wallNow);
      assert.equal(
        tracker.getParcels().filter((p) => p.kind !== 'raw').length,
        0,
        '切入零产出档后不得残留任何前档成品或进料绘制',
      );
    }
    assert.equal(zeroSave.ammo.pistol1, 0);
  }
});

// ---------- SD-7848347038 4.3：全部 8 种弯道转向零偏离中心线 + 连续切线无突转 ----------

test('SD-7848347038 4.3 八向弯道(N/S/E/W 全部 8 种转向)中心线偏离为 0 且切线角连续无 90° 突转', () => {
  type DirNum = 0 | 1 | 2 | 3; // 0=E, 1=S, 2=W, 3=N
  const DIRS: Record<DirNum, [number, number]> = {
    0: [1, 0],
    1: [0, 1],
    2: [-1, 0],
    3: [0, -1],
  };
  const turnPairs: Array<[string, DirNum, DirNum]> = [
    ['N→E', 3, 0],
    ['N→W', 3, 2],
    ['S→E', 1, 0],
    ['S→W', 1, 2],
    ['E→N', 0, 3],
    ['E→S', 0, 1],
    ['W→N', 2, 3],
    ['W→S', 2, 1],
  ];

  let globalMaxDev = 0;
  let globalMaxStepDeg = 0;

  const angleDiffDeg = (a: number, b: number): number => {
    let d = Math.abs(a - b) % (Math.PI * 2);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return (d * 180) / Math.PI;
  };

  for (const [label, inDir, outDir] of turnPairs) {
    const [ix, iy] = DIRS[inDir];
    const [ox, oy] = DIRS[outDir];
    // 弯道格放在中心 (3,3)，构造 [loader -> straight1 -> bend(3,3) -> straight2 -> press]
    const cx = 3;
    const cy = 3;
    const prev1 = `${cx - ix},${cy - iy}`;
    const loader = `${cx - ix * 2},${cy - iy * 2}`;
    const bend = `${cx},${cy}`;
    const next1 = `${cx + ox},${cy + oy}`;
    const press = `${cx + ox * 2},${cy + oy * 2}`;

    const s = setupBaseWorkshopState();
    s.mechanicLevel = 4;
    s.workshop.cols = 8;
    s.workshop.rows = 8;
    s.workshop.layout = {
      [loader]: { type: 'loader', dir: inDir, staff: 1 },
      [prev1]: { type: 'belt', dir: inDir },
      [bend]: { type: 'belt', dir: outDir },
      [next1]: { type: 'belt', dir: outDir },
      [press]: { type: 'press', dir: outDir, staff: 1, recipe: 'pistol1' },
    };

    const path = [loader, prev1, bend, next1, press];
    const graph = buildBeltVisualGraph(s.workshop);
    const chain = graph.chains.find((ch) => ch.cellIds.includes(bend));
    assert.ok(chain, `${label} 应生成包含弯道格的履带链`);
    const bendChainSeg = chain.segments.find((seg) => seg.cellId === bend && seg.kind === 'curve');
    assert.ok(bendChainSeg, `${label} 弯道格在履带链中应为 curve 段`);

    const pathGeom = buildCellPathSegments(path, s.workshop);
    const bendPathSeg = pathGeom.segments.find((seg) => seg.cellId === bend && seg.kind === 'curve');
    assert.ok(bendPathSeg, `${label} 货物路径在弯道格中应为 curve 段`);

    // 预采样履带弯道中心线 240 点用于计算真实中心线偏离
    const beltSamples = Array.from({ length: 241 }, (_, k) =>
      sampleBeltChain(chain, bendChainSeg.sStart + (bendChainSeg.length * k) / 240),
    );

    // 在弯道段（含入弯前 10%、中点 50%、出弯后 10%）密集采样 200 步
    const sFrom = Math.max(0, bendPathSeg.sStart - 12);
    const sTo = Math.min(pathGeom.totalLength, bendPathSeg.sStart + bendPathSeg.length + 12);
    let prevAng: number | null = null;

    for (let k = 0; k <= 200; k++) {
      const sPos = sFrom + ((sTo - sFrom) * k) / 200;
      const prog = sPos / pathGeom.totalLength;
      const pt = sampleCellPathPoint(path, prog, s.workshop)!;
      assert.ok(pt);

      if (prevAng !== null) {
        const stepDeg = angleDiffDeg(pt.angle, prevAng);
        if (stepDeg > globalMaxStepDeg) globalMaxStepDeg = stepDeg;
        assert.ok(stepDeg < 3.0, `${label} 逐帧切线跳变过大: ${stepDeg.toFixed(3)}°`);
      }
      prevAng = pt.angle;

      // 仅对落在弯道格弧长范围内的点计算到履带弯道中心线的最小距离
      if (sPos >= bendPathSeg.sStart && sPos <= bendPathSeg.sStart + bendPathSeg.length) {
        let minDist = Infinity;
        for (const bs of beltSamples) {
          const d = Math.hypot(pt.x - bs.x, pt.y - bs.y);
          if (d < minDist) minDist = d;
        }
        if (minDist > globalMaxDev) globalMaxDev = minDist;
        assert.ok(minDist < 0.5, `${label} 弯道中心线偏离过大: ${minDist.toFixed(4)}`);
      }
    }
  }

  assert.ok(globalMaxDev < 0.5, `八向最大中心线偏离=${globalMaxDev.toFixed(4)}`);
  assert.ok(globalMaxStepDeg < 3.0, `八向最大逐帧角度变化=${globalMaxStepDeg.toFixed(3)}°`);
});

// ---------- SD-7848347038 第 7 项：3人3枪36发重访残骸 2s 刷新后研发标题/状态/正文/地图一致 ----------

test('SD-7848347038 第 7 项 3人3枪36发派1人带12发在途与2s刷新后，灯塔/油轮报出征中(非缺材料)，归队恢复可派', () => {
  const s = setupBaseWorkshopState();
  s.workers = 3;
  s.pistols = 3;
  s.rifles = 0;
  s.ammo.pistol1 = 36;
  s.ammo.rifle1 = 0;

  // 派 1 人带 12 发前往近海漂浮残骸（余 2 人、2 枪、24 发，远超单人 12 发需求）
  const disp = dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(disp.ok, true);
  assert.equal(s.ammo.pistol1, 24);

  const checkInTransit = (st: GameState, tag: string, expectRemPattern: RegExp) => {
    const readiness = evaluateMapDispatchReadiness(st);
    assert.equal(readiness.ready, false, `${tag} 就绪态`);
    assert.equal(readiness.reasonKind, 'expedition', `${tag} 禁派原因应为 expedition`);

    const tree = evaluateResearchTree(st);
    for (const nodeId of ['nav-lighthouse', 'nav-tanker'] as const) {
      const node = tree.nodes.find((n) => n.id === nodeId)!;
      assert.equal(node.state, 'busy', `${tag} ${nodeId} 状态应为 busy 而非 short`);
      assert.equal(node.statusLabel, '出征中', `${tag} ${nodeId} 标题应为「出征中」而非「缺材料」`);
      assert.match(node.costText, expectRemPattern, `${tag} ${nodeId} 正文应准确显示剩余归队时间`);
      assert.equal(node.actionLabel, '查看出征进度 →');


    }

    const mapPv = previewExpedition(st, MAP_TILE_IDS.lighthouseOutpost, [{ weapon: 'pistol', ammo: 12 }]);
    assert.equal(mapPv.canDispatch, false);
    assert.match(mapPv.blockReason ?? '', /出征|进行中|归队/);
  };

  // 阶段 1：出发瞬间
  checkInTransit(s, '出发瞬间', /剩余 10s/);

  // 阶段 2：推进 2 秒后刷新重读
  advance(s, 2_000);
  const reloaded = deserialize(serialize(s))!;
  checkInTransit(reloaded, '2s 刷新重读', /剩余 8s/);

  // 阶段 3：推进 8.5 秒归队后恢复可派（余 24 发 >= 12 发）
  advance(reloaded, 8_500);
  assert.equal(reloaded.expedition, null);
  const afterReturn = evaluateResearchTree(reloaded);
  for (const nodeId of ['nav-lighthouse', 'nav-tanker'] as const) {
    const node = afterReturn.nodes.find((n) => n.id === nodeId)!;
    assert.equal(node.state, 'next');
    assert.equal(node.statusLabel, '可派遣');
    assert.equal(node.actionLabel, '去探索攻占 →');
  }
});

// ---------- SD-7861220843 ①②③：汇流格全入口轨道、建造覆盖复接 0ms 恢复、单步 5000ms 快进成品绘制 ----------

test('SD-7861220843 ① 汇流格所有实际入口均生成可见轨道，增删邻带前后原料与成品零偏离、零切线差', () => {
  const angleDiffDeg = (a: number, b: number): number => {
    let d = Math.abs(a - b) % (Math.PI * 2);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return (d * 180) / Math.PI;
  };

  const measureCellAlignment = (
    ws: GameState['workshop'],
    path: readonly string[],
    mergeCellId: string,
  ): { maxDist: number; maxDeg: number } => {
    const graph = buildBeltVisualGraph(ws);
    const cellBeltSamples: Array<{ x: number; y: number; angle: number }> = [];
    for (const ch of graph.chains) {
      for (const seg of ch.segments) {
        if (seg.cellId !== mergeCellId) continue;
        for (let k = 0; k <= 240; k++) {
          cellBeltSamples.push(sampleBeltChain(ch, seg.sStart + (seg.length * k) / 240));
        }
      }
    }
    assert.ok(cellBeltSamples.length > 0, `汇流格 ${mergeCellId} 必须有可见轨道采样点`);

    const geom = buildCellPathSegments(path, ws);
    const pathSeg = geom.segments.find((seg) => seg.cellId === mergeCellId)!;
    assert.ok(pathSeg, `路径应包含汇流格 ${mergeCellId}`);

    let maxDist = 0;
    let maxDeg = 0;
    for (let k = 0; k <= 120; k++) {
      const sPos = pathSeg.sStart + (pathSeg.length * k) / 120;
      const pt = sampleCellPathPoint(path, sPos / geom.totalLength, ws)!;
      assert.ok(pt);
      let bestDist = Infinity;
      let bestDeg = Infinity;
      for (const bs of cellBeltSamples) {
        const dist = Math.hypot(pt.x - bs.x, pt.y - bs.y);
        const deg = angleDiffDeg(pt.angle, bs.angle);
        if (dist < bestDist - 1e-6 || (Math.abs(dist - bestDist) <= 1e-6 && deg < bestDeg)) {
          bestDist = dist;
          bestDeg = deg;
        }
      }
      if (bestDist > maxDist) maxDist = bestDist;
      if (bestDeg > maxDeg) maxDeg = bestDeg;
    }
    return { maxDist, maxDeg };
  };

  // 复现 A：8×4 舱，2 料 0 金，(2,1) 经 (3,1) 向南送到 (3,2)；1500ms 时给 (3,0) 加向南空带
  {
    const s = setupBaseWorkshopState();
    s.mechanicLevel = 4;
    s.workshop.cols = 8;
    s.workshop.rows = 4;
    s.workers = 2;
    s.materials = 2;
    s.money = 0;
    s.workshop.layout = {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'loader', dir: 0, staff: 1 },
      '3,1': { type: 'belt', dir: 1 },
      '3,2': { type: 'press', dir: 1, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false },
      '3,3': { type: 'belt', dir: 0 },
      '4,3': { type: 'bin', dir: 0 },
    };

    const tracker = new WorkshopCargoTracker();
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, s.clockMs));
    try {
      advance(s, 1_500);
      tracker.sync(s, 1_500, s.clockMs);
      const beforeAdd = tracker.getParcels().filter((p) => p.kind === 'ingot');
      assert.equal(beforeAdd.length, 1);
      const mBefore = measureCellAlignment(s.workshop, beforeAdd[0]!.path, '3,1');
      assert.ok(mBefore.maxDist < 0.05, `加带前偏离过大: ${mBefore.maxDist}`);
      assert.ok(mBefore.maxDeg < 0.5, `加带前切线差过大: ${mBefore.maxDeg}`);

      // 1500ms 时给 (3,0) 加一段向南空带，(3,1) 变为北+西双入南出汇流格
      assert.equal(placeWorkshopCell(s, '3,0', 'belt', 1).ok, true);
      tracker.sync(s, 0, s.clockMs);
      const afterAdd = tracker.getParcels().filter((p) => p.kind === 'ingot');
      assert.equal(afterAdd.length, 1);

      const gAfter = buildBeltVisualGraph(s.workshop);
      const segs31 = gAfter.chains.flatMap((ch) => ch.segments.filter((seg) => seg.cellId === '3,1'));
      assert.ok(segs31.some((seg) => seg.kind === 'straight'), '(3,1) 汇流格应保留南北直带');
      assert.ok(segs31.some((seg) => seg.kind === 'curve'), '(3,1) 汇流格必须同时生成西入南出弯道支轨');

      const mAfter = measureCellAlignment(s.workshop, afterAdd[0]!.path, '3,1');
      assert.ok(mAfter.maxDist < 0.05, `加带后西入南出偏离应趋近 0，实测 ${mAfter.maxDist}`);
      assert.ok(mAfter.maxDeg < 0.5, `加带后西入南出切线差应趋近 0°，实测 ${mAfter.maxDeg}`);

      // 同刻重读校验
      const reloaded = deserialize(serialize(s))!;
      const rTracker = new WorkshopCargoTracker();
      rTracker.sync(reloaded, 0, reloaded.clockMs);
      const rFeed = rTracker.getParcels().filter((p) => p.kind === 'ingot');
      assert.equal(rFeed.length, 1);
      const mReload = measureCellAlignment(reloaded.workshop, rFeed[0]!.path, '3,1');
      assert.ok(mReload.maxDist < 0.05);
      assert.ok(mReload.maxDeg < 0.5);

      // 删除 (3,0) 后保持连续，最终单次入仓 12 发
      assert.equal(removeWorkshopCell(s, '3,0').ok, true);
      const mRemoved = measureCellAlignment(s.workshop, afterAdd[0]!.path, '3,1');
      assert.ok(mRemoved.maxDist < 0.05);
      assert.ok(mRemoved.maxDeg < 0.5);

      const ammo0 = s.ammo.pistol1;
      advance(s, 10_000);
      assert.equal(s.ammo.pistol1 - ammo0, 12, '复现 A 单批须严格入仓 12 发');
    } finally {
      unsub();
    }
  }

  // 复现 B：三出口共用收货箱、只派上台 (5,0)，成品经 (6,0) 进入 (6,1) 再向东
  {
    const s = setupBaseWorkshopState();
    s.mechanicLevel = 4;
    s.workshop.cols = 10;
    s.workshop.rows = 5;
    s.workers = 4;
    s.materials = 2;
    s.money = 0;
    s.workshop.layout = {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'loader', dir: 0, staff: 1 },
      '3,1': { type: 'splitter', dir: 0 },
      // 上路
      '3,0': { type: 'belt', dir: 0 },
      '4,0': { type: 'belt', dir: 0 },
      '5,0': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false },
      '6,0': { type: 'belt', dir: 1 },
      // 中路
      '4,1': { type: 'belt', dir: 0 },
      '5,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false },
      // 下路
      '3,2': { type: 'belt', dir: 0 },
      '4,2': { type: 'belt', dir: 0 },
      '5,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false },
      '6,2': { type: 'belt', dir: 3 },
      // 汇流格 (6,1) 东西直带 + 北入东出 + 南入东出 -> 共用收货箱 (7,1)
      '6,1': { type: 'belt', dir: 0 },
      '7,1': { type: 'bin', dir: 0 },
    };

    const tracker = new WorkshopCargoTracker();
    const wallNow = 50_000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wallNow));
    try {
      const ammo0 = s.ammo.pistol1;
      // 3000ms 装料送到上台 (5,0)，再 6000ms 完工产出（总 9000ms）
      advance(s, 9_000);
      tracker.sync(s, 16, wallNow + 16);
      assert.equal(s.ammo.pistol1 - ammo0, 12, '复现 B 单批须严格入仓 12 发');
      const outParcels = tracker.getParcels().filter((p) => p.kind === 'rounds');
      assert.equal(outParcels.length, 1, '上台完工后应产生 1 份成品动画');
      assert.deepEqual(outParcels[0]!.path, ['5,0', '6,0', '6,1', '7,1']);

      const g = buildBeltVisualGraph(s.workshop);
      const segs61 = g.chains.flatMap((ch) => ch.segments.filter((seg) => seg.cellId === '6,1'));
      assert.equal(segs61.length, 3, '(6,1) 三入一出会流格应生成 1 条直带 + 2 条侧向弯道支轨');

      const mOut = measureCellAlignment(s.workshop, outParcels[0]!.path, '6,1');
      assert.ok(mOut.maxDist < 0.05, `复现 B 北入东出成品偏离应趋近 0，实测 ${mOut.maxDist}`);
      assert.ok(mOut.maxDeg < 0.5, `复现 B 北入东出成品切线差应趋近 0°，实测 ${mOut.maxDeg}`);
    } finally {
      unsub();
    }
  }
});

test('SD-7861220843 ② 建造工具覆盖已有带改向复接与右击旋回、拆放一致：0ms 推进当刻恢复目标与原料', () => {
  const makeDisconnectedAt1500 = (): GameState => {
    const s = setupBaseWorkshopState();
    s.mechanicLevel = 4;
    s.workshop.cols = 10;
    s.workshop.rows = 5;
    s.workers = 2;
    s.materials = 2;
    s.money = 0;
    s.workshop.layout = {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'loader', dir: 0, staff: 1 },
      '3,1': { type: 'belt', dir: 0 },
      '4,1': { type: 'belt', dir: 0 },
      '5,1': { type: 'belt', dir: 0 },
      '6,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false },
      '7,1': { type: 'belt', dir: 0 },
      '8,1': { type: 'bin', dir: 0 },
    };
    advance(s, 1_500);
    assert.equal(s.workshop.layout['2,1']?.inProgress, true);
    assert.equal(s.workshop.layout['2,1']?.progressMs, 1_500);
    assert.equal(s.workshop.layout['2,1']?.targetPressId, '6,1');
    // 右击 (4,1) 转向南断路
    assert.equal(rotateWorkshopCell(s, '4,1', 1).ok, true);
    assert.equal(s.workshop.layout['2,1']?.targetPressId, undefined);
    return s;
  };

  const modes: Array<{ name: string; reconnect: (s: GameState) => void }> = [
    {
      name: '建造工具向东覆盖已有带',
      reconnect: (s) => assert.equal(placeWorkshopCell(s, '4,1', 'belt', 0).ok, true),
    },
    {
      name: '右击旋回向东',
      reconnect: (s) => assert.equal(rotateWorkshopCell(s, '4,1', 0).ok, true),
    },
    {
      name: '拆除再放向东带',
      reconnect: (s) => {
        assert.equal(removeWorkshopCell(s, '4,1').ok, true);
        assert.equal(placeWorkshopCell(s, '4,1', 'belt', 0).ok, true);
      },
    },
  ];

  for (const mode of modes) {
    const s = makeDisconnectedAt1500();
    const tracker = new WorkshopCargoTracker();
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, s.clockMs));
    try {
      tracker.sync(s, 0, s.clockMs);
      assert.equal(tracker.getParcels().length, 0, `${mode.name}: 断路时应为 0 件货物`);

      // 执行复接操作，0ms 推进（暂停态）即须立即恢复
      mode.reconnect(s);
      const loader = s.workshop.layout['2,1']!;
      assert.equal(loader.inProgress, true, `${mode.name}: 0ms 装料台应保持在途`);
      assert.equal(loader.progressMs, 1_500, `${mode.name}: 0ms 应保留 1500ms 原进度`);
      assert.equal(loader.targetPressId, '6,1', `${mode.name}: 0ms 必须立即恢复 targetPressId=6,1`);

      tracker.sync(s, 0, s.clockMs);
      const feed = tracker.getParcels().filter((p) => p.kind === 'ingot');
      assert.equal(feed.length, 1, `${mode.name}: 0ms 推进即须恢复可见原料`);
      assert.deepEqual(feed[0]!.path, ['2,1', '3,1', '4,1', '5,1', '6,1']);
      assert.equal(feed[0]!.progress, 0.5);

      // 同刻重读完全一致
      const reloaded = deserialize(serialize(s))!;
      assert.equal(reloaded.workshop.layout['2,1']?.targetPressId, '6,1');
      assert.equal(reloaded.workshop.layout['2,1']?.progressMs, 1_500);
      const rTracker = new WorkshopCargoTracker();
      rTracker.sync(reloaded, 0, reloaded.clockMs);
      const rFeed = rTracker.getParcels().filter((p) => p.kind === 'ingot');
      assert.equal(rFeed.length, 1);
      assert.deepEqual(rFeed[0]!.path, feed[0]!.path);
      assert.equal(rFeed[0]!.progress, feed[0]!.progress);

      // 推进至完工：单次入仓 12 发，库存守恒
      const ammo0 = s.ammo.pistol1;
      advance(s, 10_000);
      assert.equal(s.ammo.pistol1 - ammo0, 12, `${mode.name}: 最终须严格单次入仓 12 发`);
    } finally {
      unsub();
    }
  }
});

test('SD-7861220843 ③ 单步 5000ms / 快进 5 秒恰在 34000ms 完工时正常绘制刚完成成品，且离屏超时仍 0 补播', () => {
  const make29000Save = (): GameState => {
    const s = setupBaseWorkshopState();
    s.mechanicLevel = 4;
    s.workshop.cols = 10;
    s.workshop.rows = 5;
    s.workers = 2;
    s.materials = 0;
    s.money = 0;
    s.clockMs = 29_000;
    s.workshop.layout = {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
      '3,1': { type: 'belt', dir: 0 },
      '4,1': { type: 'belt', dir: 0 },
      '5,0': {
        type: 'press',
        dir: 0,
        recipe: 'pistol1',
        staff: 1,
        inputBuffer: 0,
        inProgress: true,
        inProgressRecipe: 'pistol1',
        progressMs: 1_000, // 6000ms 批耗时，恰剩 5000ms 完工
        autoBuyMaterials: false,
      },
      '3,0': { type: 'belt', dir: 0 },
      '4,0': { type: 'belt', dir: 0 },
      '2,0': { type: 'belt', dir: 0 },
      '6,0': { type: 'belt', dir: 1 },
      '6,1': { type: 'belt', dir: 0 },
      '7,1': { type: 'bin', dir: 0 },
    };
    // 用分流器连到上台 (5,0) 确保连通
    s.workshop.layout['3,1'] = { type: 'splitter', dir: 0 };
    delete s.workshop.layout['2,0'];
    delete s.workshop.layout['4,1'];
    return s;
  };

  // 路径 1：单步 advance(s, 5000)（即生产间点击「快进 5 秒」data-act="ff" data-ms="5000"）
  {
    const s = make29000Save();
    const tracker = new WorkshopCargoTracker();
    const producedEvents: WorkshopFlowEvent[] = [];
    const wallNow = 100_000;
    const unsub = subscribeWorkshopFlowEvents((ev) => {
      if (ev.kind === 'produce') producedEvents.push(ev);
      tracker.onFlowEvent(s.workshop, ev, wallNow);
    });
    try {
      const ammo0 = s.ammo.pistol1;
      advance(s, 5_000);
      assert.equal(s.clockMs, 34_000);
      assert.equal(s.ammo.pistol1 - ammo0, 12, '单步 5000ms 仅完工一次入仓 12 发');
      assert.equal(producedEvents.length, 1);
      assert.equal(producedEvents[0]!.atClockMs, 34_000, 'produce 事件须记录真实完工时刻 atClockMs=34000');
      assert.equal(producedEvents[0]!.clockMs, 34_000);

      // 留在生产间首帧（dt=0，对应 renderNow）与下一帧（dt=16）均须绘制该成品
      tracker.sync(s, 0, wallNow);
      const out0 = tracker.getParcels().filter((p) => p.kind === 'rounds');
      assert.equal(out0.length, 1, '快进 5 秒刚完工时必须在生产间正常绘制成品动画');
      assert.ok(sampleCellPathPoint(out0[0]!.path, out0[0]!.progress, s.workshop) !== null);

      tracker.sync(s, 16, wallNow + 16);
      const out1 = tracker.getParcels().filter((p) => p.kind === 'rounds');
      assert.equal(out1.length, 1);
      assert.ok(out1[0]!.progress > 0 && out1[0]!.progress < 1);
    } finally {
      unsub();
    }
  }

  // 路径 2：对照 4900ms + 100ms 分步推进，同样仅完工 1 次且正常绘制
  {
    const s = make29000Save();
    const tracker = new WorkshopCargoTracker();
    let wallNow = 200_000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wallNow));
    try {
      const ammo0 = s.ammo.pistol1;
      advance(s, 4_900);
      wallNow += 4_900;
      tracker.sync(s, 16, wallNow);
      assert.equal(s.ammo.pistol1 - ammo0, 0);
      assert.equal(tracker.getParcels().filter((p) => p.kind === 'rounds').length, 0);

      advance(s, 100);
      wallNow += 100;
      tracker.sync(s, 16, wallNow);
      assert.equal(s.clockMs, 34_000);
      assert.equal(s.ammo.pistol1 - ammo0, 12);
      assert.equal(tracker.getParcels().filter((p) => p.kind === 'rounds').length, 1);
    } finally {
      unsub();
    }
  }

  // 路径 3：若完工后继续离屏推进 >= 1200ms，已过期成品仍绝对不补播
  {
    const s = make29000Save();
    const tracker = new WorkshopCargoTracker();
    const wallNow = 300_000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wallNow));
    try {
      advance(s, 5_000); // 34000ms 完工
      advance(s, 1_750); // 35750ms（超过 1200ms 动画窗口）
      tracker.sync(s, 16, wallNow + 1_750);
      assert.equal(s.ammo.pistol1, 12);
      assert.equal(tracker.getParcels().filter((p) => p.kind === 'rounds').length, 0, '超时成品不得补播');
    } finally {
      unsub();
    }
  }
});

// ---------- SD-7862239216：三路汇流格多 Pass 分层绘制零护轨遮挡 + 16.6s 连续结算 0→12→24→36 ----------

test('SD-7862239216 三路汇流格多Pass分层绘制：全部护轨严禁晚于履面绘制，16.6s 连续结算 0→12→24→36 且零偏离', () => {
  const s = setupBaseWorkshopState();
  s.mechanicLevel = 4;
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workers = 4;
  s.materials = 6;
  s.money = 0;
  s.ammo.pistol1 = 0;
  s.clockMs = 25_000;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: 1 },
    '3,1': { type: 'splitter', dir: 0 },
    // 上路 (5,0) -> (6,0) -> (6,1)
    '3,0': { type: 'belt', dir: 0 },
    '4,0': { type: 'belt', dir: 0 },
    '5,0': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
    '6,0': { type: 'belt', dir: 1 },
    // 中路 (5,1) -> (6,1)
    '4,1': { type: 'belt', dir: 0 },
    '5,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
    // 下路 (5,2) -> (6,2) -> (6,1)
    '3,2': { type: 'belt', dir: 0 },
    '4,2': { type: 'belt', dir: 0 },
    '5,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
    '6,2': { type: 'belt', dir: 3 },
    // 汇流格 (6,1) 向东入共享收货箱 (7,1)
    '6,1': { type: 'belt', dir: 0 },
    '7,1': { type: 'bin', dir: 0 },
  };

  // 1. 验证多 Pass 图层绘制顺序：所有链的铜护轨(#805025/#b87b32/#daa957/#f7d28b/#5b391a)必须在任意履面(#0e1a21)之前绘制完毕
  const graph = buildBeltVisualGraph(s.workshop);
  const railColors = new Set(['#805025', '#b87b32', '#daa957', '#f7d28b', '#5b391a']);
  let lastRailIdx = -1;
  let firstBedIdx = Infinity;
  let railCount = 0;
  let bedCount = 0;
  let fillIdx = 0;
  let curFill: unknown = '';

  const noop = () => {};
  const mockCtx = {
    get fillStyle() {
      return curFill;
    },
    set fillStyle(v: unknown) {
      curFill = v;
    },
    save: noop,
    restore: noop,
    translate: noop,
    rotate: noop,
    scale: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    rect: noop,
    roundRect: noop,
    clip: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    fill: () => {
      if (typeof curFill === 'string') {
        if (railColors.has(curFill)) {
          railCount += 1;
          lastRailIdx = fillIdx;
        } else if (curFill === '#0e1a21') {
          bedCount += 1;
          if (fillIdx < firstBedIdx) firstBedIdx = fillIdx;
        }
      }
      fillIdx += 1;
    },
  } as unknown as CanvasRenderingContext2D;

  drawBeltGraphMultiPass(mockCtx, graph, 120);
  assert.ok(railCount > 0 && bedCount === graph.chains.length, '应完整绘制全部链的护轨与履面');
  assert.ok(
    lastRailIdx < firstBedIdx,
    `所有铜护轨必须在任意履面之前绘制完毕，防止汇流格护轨横切履面（lastRailIdx=${lastRailIdx}, firstBedIdx=${firstBedIdx}）`,
  );

  // 2. 正常速度推进 16.6 秒（166 × 100ms），验证 0 → 12 → 24 → 36 且三路均产生零偏离成品动画
  const tracker = new WorkshopCargoTracker();
  let wallNow = 500_000;
  const producedFrom: string[] = [];
  const ammoMilestones: number[] = [s.ammo.pistol1];
  const seenOutputPaths = new Set<string>();
  const unsub = subscribeWorkshopFlowEvents((ev) => {
    if (ev.kind === 'produce') producedFrom.push(ev.fromId);
    tracker.onFlowEvent(s.workshop, ev, wallNow);
  });

  try {
    for (let step = 0; step < 166; step++) {
      advance(s, 100);
      wallNow += 100;
      tracker.sync(s, 100, wallNow);
      if (s.ammo.pistol1 !== ammoMilestones[ammoMilestones.length - 1]) {
        ammoMilestones.push(s.ammo.pistol1);
      }
      for (const parcel of tracker.getParcels()) {
        if (parcel.kind === 'rounds') {
          seenOutputPaths.add(parcel.path.join('->'));
          const pt = sampleCellPathPoint(parcel.path, parcel.progress, s.workshop);
          assert.ok(pt !== null, '三路成品货箱采样点不得为空');
        }
      }
    }

    assert.deepEqual(ammoMilestones, [0, 12, 24, 36], '16.6s 内应依次完成 3 批：0 → 12 → 24 → 36');
    assert.deepEqual(producedFrom, ['5,0', '5,1', '5,2'], '应依次由上、中、下三台加工台各产 1 批');
    assert.ok(seenOutputPaths.has('5,0->6,0->6,1->7,1'), '上路成品应经过 (6,1) 入箱');
    assert.ok(seenOutputPaths.has('5,1->6,1->7,1'), '中路成品应经过 (6,1) 入箱');
    assert.ok(seenOutputPaths.has('5,2->6,2->6,1->7,1'), '下路成品应经过 (6,1) 入箱');

    // 刷新重读仍为 36 发
    const reloaded = deserialize(serialize(s))!;
    assert.equal(reloaded.ammo.pistol1, 36, '刷新重读后库存必须保持 36 发');
  } finally {
    unsub();
  }
});

// ---------- SD-7863130738：汇流格顶层可见链板方向必须与当前通行货箱轨道完全一致 ----------

test('SD-7863130738 三路共箱(6,1)汇流格：上/中/下三路货箱经过时，箱下最后绘制的顶层链板切线与货箱一致(<1°)且零护轨晚于履面', () => {
  const s = setupBaseWorkshopState();
  s.mechanicLevel = 4;
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workers = 4;
  s.materials = 6;
  s.money = 0;
  s.ammo.pistol1 = 0;
  s.clockMs = 25_000;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: 1 },
    '3,1': { type: 'splitter', dir: 0 },
    '3,0': { type: 'belt', dir: 0 },
    '4,0': { type: 'belt', dir: 0 },
    '5,0': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
    '6,0': { type: 'belt', dir: 1 },
    '4,1': { type: 'belt', dir: 0 },
    '5,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
    '3,2': { type: 'belt', dir: 0 },
    '4,2': { type: 'belt', dir: 0 },
    '5,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
    '6,2': { type: 'belt', dir: 3 },
    '6,1': { type: 'belt', dir: 0 },
    '7,1': { type: 'bin', dir: 0 },
  };

  const graph = buildBeltVisualGraph(s.workshop);
  const railColors = new Set(['#805025', '#b87b32', '#daa957', '#f7d28b', '#5b391a']);
  const angleDiffDeg = (a: number, b: number): number => {
    let d = Math.abs(a - b) % (Math.PI * 2);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return (d * 180) / Math.PI;
  };

  const branches: Array<{
    name: string;
    path: string[];
    expectedIn: 0 | 1 | 2 | 3;
    expectedOut: 0 | 1 | 2 | 3;
  }> = [
    { name: '上路 N→E', path: ['5,0', '6,0', '6,1', '7,1'], expectedIn: 1, expectedOut: 0 },
    { name: '中路 W→E', path: ['5,1', '6,1', '7,1'], expectedIn: 0, expectedOut: 0 },
    { name: '下路 S→E', path: ['5,2', '6,2', '6,1', '7,1'], expectedIn: 3, expectedOut: 0 },
  ];

  for (const br of branches) {
    const geom = buildCellPathSegments(br.path, s.workshop);
    const mergeSeg = geom.segments.find((seg) => seg.cellId === '6,1')!;
    assert.ok(mergeSeg, `${br.name} 应经过汇流格 (6,1)`);

    // 采样 (6,1) 内的入口、中点、出口等 9 个关键进度点
    for (let k = 1; k <= 9; k++) {
      const sPos = mergeSeg.sStart + (mergeSeg.length * k) / 10;
      const progress = sPos / geom.totalLength;
      const pt = sampleCellPathPoint(br.path, progress, s.workshop)!;
      const parcel = {
        id: `test:${br.name}:${k}`,
        kind: 'rounds' as const,
        fromId: br.path[0]!,
        toId: '7,1',
        path: br.path,
        progress,
      };

      // 1. 核对顶层置顶支路解析精确命中本路
      const overlays = resolveActiveMergeOverlays(graph, [parcel], s.workshop);
      assert.equal(overlays.length, 1, `${br.name} 应精确置顶 1 条 (6,1) 载货支路`);
      assert.equal(overlays[0]!.cellId, '6,1');
      assert.equal(overlays[0]!.inTravel, br.expectedIn);
      assert.equal(overlays[0]!.outDir, br.expectedOut);

      // 2. 录制 drawBeltGraphMultiPass 全量绘制调用：
      //    (a) 全部铜护轨严格早于任意履面（含 Pass 3 顶层局部履面）
      //    (b) 在 (6,1) 覆盖货箱中心的最后一次链板绘制，其切线方向与货箱朝向一致
      let lastRailIdx = -1;
      let firstBedIdx = Infinity;
      let fillIdx = 0;
      let curFill: unknown = '';
      const stack: Array<{ x: number; y: number; angle: number }> = [];
      let tf = { x: 0, y: 0, angle: 0 };
      const slatDraws: Array<{ x: number; y: number; angle: number; idx: number }> = [];

      const noop = () => {};
      const mockCtx = {
        get fillStyle() {
          return curFill;
        },
        set fillStyle(v: unknown) {
          curFill = v;
        },
        save: () => stack.push({ ...tf }),
        restore: () => {
          tf = stack.pop() ?? { x: 0, y: 0, angle: 0 };
        },
        translate: (x: number, y: number) => {
          tf.x += x;
          tf.y += y;
        },
        rotate: (a: number) => {
          tf.angle += a;
        },
        scale: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        arc: noop,
        rect: noop,
        roundRect: noop,
        clip: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
        fill: () => {
          if (typeof curFill === 'string') {
            if (railColors.has(curFill)) {
              lastRailIdx = fillIdx;
            } else if (curFill === '#0e1a21') {
              if (fillIdx < firstBedIdx) firstBedIdx = fillIdx;
            } else if (curFill === '#111b2070') {
              // 链板中央防滑槽标记：精确携带该链板中心坐标 (tf.x, tf.y) 与切线角 tf.angle
              slatDraws.push({ x: tf.x, y: tf.y, angle: tf.angle, idx: fillIdx });
            }
          }
          fillIdx += 1;
        },
      } as unknown as CanvasRenderingContext2D;

      drawBeltGraphMultiPass(mockCtx, graph, 120, [parcel], s.workshop);
      assert.ok(
        lastRailIdx < firstBedIdx,
        `${br.name} 全部铜护轨必须早于履面绘制（lastRailIdx=${lastRailIdx}, firstBedIdx=${firstBedIdx}）`,
      );

      // 找出 (6,1) 顶层局部履面之后、距离货箱中心最近的顶层链板
      const topOverlayStart = slatDraws.length > 0 ? Math.max(0, slatDraws.length - 45) : 0;
      const topSlats = slatDraws.slice(topOverlayStart);
      let nearest = topSlats[0]!;
      let bestD = Infinity;
      for (const sd of topSlats) {
        const d = Math.hypot(sd.x - pt.x, sd.y - pt.y);
        if (d < bestD) {
          bestD = d;
          nearest = sd;
        }
      }
      assert.ok(bestD <= 10, `${br.name} 顶层链板应紧贴货箱中心（bestD=${bestD.toFixed(2)}）`);
      const degDiff = angleDiffDeg(nearest.angle, pt.angle);
      // 单块链板间距 17px，R=72 弯道半步离散自然偏转 ≤ 8.5°；同向直带严格为 0°；绝无 45°/61° 别路错向
      assert.ok(
        degDiff < 8.5,
        `${br.name} 货箱中心下方顶层链板切线差过大: ${degDiff.toFixed(2)}°`,
      );
      if (br.expectedIn === br.expectedOut) {
        assert.ok(degDiff < 0.01, `${br.name} 中路直带顶层链板切线差应为 0°，实测 ${degDiff.toFixed(4)}°`);
      }

      // 同时验证被置顶的 overlay 轨道自身在货箱精确位置处的切线差严格为 0°
      const localChain = {
        ...overlays[0]!.chain,
        cellIds: ['6,1'],
        segments: [{ ...overlays[0]!.segment, sStart: 0 }],
        totalLength: overlays[0]!.segment.length,
      };
      const localS = sPos - mergeSeg.sStart;
      const topTrackPt = sampleBeltChain(localChain, localS);
      const exactDeg = angleDiffDeg(topTrackPt.angle, pt.angle);
      const exactDist = Math.hypot(topTrackPt.x - pt.x, topTrackPt.y - pt.y);
      assert.ok(exactDist < 0.01, `${br.name} 顶层置顶轨道位置差应为 0，实测 ${exactDist.toFixed(5)}`);
      assert.ok(exactDeg < 0.01, `${br.name} 顶层置顶轨道切线差应为 0°，实测 ${exactDeg.toFixed(5)}°`);
    }
  }
});

// ---------- SD-7863760205：双箱/多箱并发同进汇流格(6,1)逐箱 Voronoi 半平面裁剪独立可见链板 ----------

test('SD-7863760205 双箱并发(调岗上+中、135ms/50ms/250ms错峰上+下)同进(6,1)各自脚下链板独立无串向无突变', () => {
  const railColors = new Set(['#805025', '#b87b32', '#daa957', '#f7d28b', '#5b391a']);
  const angleDiffDeg = (a: number, b: number): number => {
    let d = Math.abs(a - b) % (Math.PI * 2);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return (d * 180) / Math.PI;
  };
  const pointInConvexPoly = (px: number, py: number, poly: Array<[number, number]>): boolean => {
    if (poly.length < 3) return true;
    let sign = 0;
    for (let i = 0; i < poly.length; i++) {
      const [x0, y0] = poly[i]!;
      const [x1, y1] = poly[(i + 1) % poly.length]!;
      const cross = (x1 - x0) * (py - y0) - (y1 - y0) * (px - x0);
      if (Math.abs(cross) < 1e-6) continue;
      const sgn = cross > 0 ? 1 : -1;
      if (sign === 0) sign = sgn;
      else if (sign !== sgn) return false;
    }
    return true;
  };

  /** 录制带精确裁剪栈的 drawBeltGraphMultiPass，返回在 (px, py) 处未被裁剪且最后落盘的链板角度 */
  const verifyFrameVoronoi = (
    s: GameState,
    graph: ReturnType<typeof buildBeltVisualGraph>,
    parcels: ReturnType<WorkshopCargoTracker['getParcels']>,
    tag: string,
  ): { maxMidDeg: number; maxCurveSlatDeg: number } => {
    let lastRailIdx = -1;
    let firstBedIdx = Infinity;
    let fillIdx = 0;
    let curFill: unknown = '';
    type FrameState = { x: number; y: number; angle: number; clips: Array<Array<[number, number]>> };
    const stack: FrameState[] = [];
    let tf: FrameState = { x: 0, y: 0, angle: 0, clips: [] };
    let curPath: Array<[number, number]> = [];
    const bedCalls: Array<{ idx: number; clips: Array<Array<[number, number]>> }> = [];
    const slatDraws: Array<{
      x: number;
      y: number;
      angle: number;
      idx: number;
      clips: Array<Array<[number, number]>>;
    }> = [];

    const noop = () => {};
    const mockCtx = {
      get fillStyle() {
        return curFill;
      },
      set fillStyle(v: unknown) {
        curFill = v;
      },
      save: () => stack.push({ x: tf.x, y: tf.y, angle: tf.angle, clips: [...tf.clips] }),
      restore: () => {
        tf = stack.pop() ?? { x: 0, y: 0, angle: 0, clips: [] };
      },
      translate: (x: number, y: number) => {
        tf.x += x;
        tf.y += y;
      },
      rotate: (a: number) => {
        tf.angle += a;
      },
      scale: noop,
      beginPath: () => {
        curPath = [];
      },
      closePath: noop,
      moveTo: (x: number, y: number) => {
        curPath.push([x, y]);
      },
      lineTo: (x: number, y: number) => {
        curPath.push([x, y]);
      },
      arc: noop,
      rect: noop,
      roundRect: noop,
      clip: () => {
        // 仅记录四点 Voronoi 半平面多边形（履面多边形点数 > 4）
        if (curPath.length === 4) {
          tf.clips = [...tf.clips, [...curPath]];
        }
      },
      createLinearGradient: () => ({ addColorStop: noop }),
      fill: () => {
        if (typeof curFill === 'string') {
          if (railColors.has(curFill)) {
            lastRailIdx = fillIdx;
          } else if (curFill === '#0e1a21') {
            if (fillIdx < firstBedIdx) firstBedIdx = fillIdx;
            bedCalls.push({ idx: fillIdx, clips: [...tf.clips] });
          } else if (curFill === '#111b2070') {
            slatDraws.push({ x: tf.x, y: tf.y, angle: tf.angle, idx: fillIdx, clips: [...tf.clips] });
          }
        }
        fillIdx += 1;
      },
    } as unknown as CanvasRenderingContext2D;

    drawBeltGraphMultiPass(mockCtx, graph, 120, parcels, s.workshop);
    assert.ok(lastRailIdx < firstBedIdx, `${tag}: 护轨必须严格早于履面绘制`);

    let maxMidDeg = 0;
    let maxCurveSlatDeg = 0;

    for (const p of parcels) {
      if (p.kind !== 'rounds') continue;
      const pt = sampleCellPathPoint(p.path, p.progress, s.workshop)!;
      assert.ok(pt);
      // 仅对正在 (6,1) 内的货箱做箱下可见链板角度检验
      const in61 = pt.x >= 6 * 166 && pt.x <= 7 * 166 && pt.y >= 1 * 166 && pt.y <= 2 * 166;
      if (!in61) continue;

      // 找出覆盖 (pt.x, pt.y) 且未被 Voronoi 裁剪掉的最后一次局部履面，再在其后的同裁剪区内找最近链板
      const coveringBeds = bedCalls.filter((b) => b.clips.every((poly) => pointInConvexPoly(pt.x, pt.y, poly)));
      assert.ok(coveringBeds.length > 0, `${tag}: 货箱中心下方应存在未裁剪履面`);
      const lastBed = coveringBeds[coveringBeds.length - 1]!;
      const visibleTopSlats = slatDraws.filter(
        (sd) => sd.idx > lastBed.idx && sd.clips.every((poly) => pointInConvexPoly(pt.x, pt.y, poly)),
      );
      assert.ok(visibleTopSlats.length > 0, `${tag}: 货箱中心下方应存在未裁剪顶层链板`);

      let bestD = Infinity;
      let bestDeg = 180;
      for (const sd of visibleTopSlats) {
        const d = Math.hypot(sd.x - pt.x, sd.y - pt.y);
        if (d < bestD) {
          bestD = d;
          bestDeg = angleDiffDeg(sd.angle, pt.angle);
        }
      }
      assert.ok(bestD <= 14, `${tag}: 顶层链板应覆盖箱心附近 (bestD=${bestD.toFixed(2)})`);
      const isMid = p.path[0] === '5,1';
      if (isMid) {
        if (bestDeg > maxMidDeg) maxMidDeg = bestDeg;
        assert.ok(bestDeg < 0.01, `${tag}: 中路箱下可见链板切线差必须为 0°，实测 ${bestDeg.toFixed(3)}°`);
      } else {
        if (bestDeg > maxCurveSlatDeg) maxCurveSlatDeg = bestDeg;
        assert.ok(bestDeg < 9.0, `${tag}: 弯道箱下可见链板切线差过大: ${bestDeg.toFixed(2)}°`);
      }
    }

    return { maxMidDeg, maxCurveSlatDeg };
  };

  const makeThreeBatchState = (): GameState => {
    const s = setupBaseWorkshopState();
    s.mechanicLevel = 4;
    s.workshop.cols = 8;
    s.workshop.rows = 4;
    s.workers = 4;
    s.materials = 6;
    s.money = 0;
    s.ammo.pistol1 = 0;
    s.clockMs = 25_000;
    s.workshop.layout = {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'loader', dir: 0, staff: 1 },
      '3,1': { type: 'splitter', dir: 0 },
      '3,0': { type: 'belt', dir: 0 },
      '4,0': { type: 'belt', dir: 0 },
      '5,0': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
      '6,0': { type: 'belt', dir: 1 },
      '4,1': { type: 'belt', dir: 0 },
      '5,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
      '3,2': { type: 'belt', dir: 0 },
      '4,2': { type: 'belt', dir: 0 },
      '5,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, autoBuyMaterials: false, autoSellAmmo: false },
      '6,2': { type: 'belt', dir: 3 },
      '6,1': { type: 'belt', dir: 0 },
      '7,1': { type: 'bin', dir: 0 },
    };
    return s;
  };

  // 复现 1：调岗重合并发（+6018ms 撤上台 1 人，+8422ms 复员，约 12.2s 上+中双箱同进 (6,1)）
  {
    const s = makeThreeBatchState();
    const graph = buildBeltVisualGraph(s.workshop);
    const tracker = new WorkshopCargoTracker();
    let wallNow = 600_000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wallNow));
    let concurrentFrames = 0;
    let maxMidDegAll = 0;
    let maxTopDegAll = 0;
    const ammoMilestones: number[] = [0];

    try {
      const stepTo = (targetElapsedMs: number, stepMs = 20) => {
        while (s.clockMs - 25_000 < targetElapsedMs) {
          const dt = Math.min(stepMs, 25_000 + targetElapsedMs - s.clockMs);
          advance(s, dt);
          wallNow += dt;
          tracker.sync(s, dt, wallNow);
          if (s.ammo.pistol1 !== ammoMilestones[ammoMilestones.length - 1]) {
            ammoMilestones.push(s.ammo.pistol1);
          }
          const parcels = tracker.getParcels();
          const overlays61 = resolveActiveMergeOverlays(graph, parcels, s.workshop).filter((o) => o.cellId === '6,1');
          const distinct61 = new Set(overlays61.map((o) => `${o.inTravel}->${o.outDir}`));
          if (distinct61.size >= 2) {
            concurrentFrames += 1;
            const res = verifyFrameVoronoi(s, graph, parcels, `调岗并发@${s.clockMs}`);
            if (res.maxMidDeg > maxMidDegAll) maxMidDegAll = res.maxMidDeg;
            if (res.maxCurveSlatDeg > maxTopDegAll) maxTopDegAll = res.maxCurveSlatDeg;
          }
        }
      };

      stepTo(6_018);
      assert.equal(adjustMachineStaff(s, '5,0', -1).ok, true);
      stepTo(8_422);
      assert.equal(adjustMachineStaff(s, '5,0', 1).ok, true);
      stepTo(18_000);

      assert.ok(concurrentFrames >= 5, `调岗并发应命中多帧双箱同过(6,1)，实测 ${concurrentFrames} 帧`);
      assert.ok(maxMidDegAll < 0.01, `调岗并发中路最大切线差应为 0°，实测 ${maxMidDegAll}`);
      assert.ok(maxTopDegAll < 9.0, `调岗并发上路最大离散链板差应 < 9°，实测 ${maxTopDegAll}`);
      assert.deepEqual(ammoMilestones, [0, 12, 24, 36]);
      assert.equal(deserialize(serialize(s))!.ammo.pistol1, 36);
    } finally {
      unsub();
    }
  }

  // 复现 2：135ms（及 50ms / 250ms）错峰，上台 (5,0) 与下台 (5,2) 双箱并发同过 (6,1)
  for (const offsetMs of [50, 135, 250]) {
    const s = makeThreeBatchState();
    s.materials = 0;
    s.clockMs = 39_000;
    // 上台在 39320ms 完工，下台在 39320 + offsetMs 完工（还原重开在制档）
    s.workshop.layout['5,0']!.inProgress = true;
    s.workshop.layout['5,0']!.inProgressRecipe = 'pistol1';
    s.workshop.layout['5,0']!.progressMs = 6_000 - 320;
    s.workshop.layout['5,2']!.inProgress = true;
    s.workshop.layout['5,2']!.inProgressRecipe = 'pistol1';
    s.workshop.layout['5,2']!.progressMs = 6_000 - (320 + offsetMs);

    // 经序列化重读模拟重开在制档
    const reloaded = deserialize(serialize(s))!;
    const graph = buildBeltVisualGraph(reloaded.workshop);
    const tracker = new WorkshopCargoTracker();
    let wallNow = 700_000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(reloaded.workshop, ev, wallNow));
    let concurrentFrames = 0;

    try {
      for (let t = 0; t < 1_800; t += 40) {
        advance(reloaded, 40);
        wallNow += 40;
        tracker.sync(reloaded, 40, wallNow);
        const parcels = tracker.getParcels();
        const overlays61 = resolveActiveMergeOverlays(graph, parcels, reloaded.workshop).filter(
          (o) => o.cellId === '6,1',
        );
        const distinct61 = new Set(overlays61.map((o) => `${o.inTravel}->${o.outDir}`));
        if (distinct61.size >= 2) {
          concurrentFrames += 1;
          verifyFrameVoronoi(reloaded, graph, parcels, `${offsetMs}ms错峰@${reloaded.clockMs}`);
        }
      }
      assert.ok(concurrentFrames >= 5, `${offsetMs}ms 错峰应命中多帧上下双箱同过(6,1)，实测 ${concurrentFrames} 帧`);
      assert.equal(reloaded.ammo.pistol1, 24, `${offsetMs}ms 错峰双台各产 1 批应合计 24 发`);
    } finally {
      unsub();
    }
  }
});
