import assert from 'node:assert/strict';
import test from 'node:test';
import { recruit } from '../src/core/actions.ts';
import { ECONOMY, MAP_TILE_IDS, RECIPES } from '../src/core/config.ts';
import { dispatchExpedition, previewExpedition, settleActiveBattle } from '../src/core/expedition.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance, evaluateOfflineLampHint, syncToReal } from '../src/core/sim.ts';
import { newGame, type GameState } from '../src/core/state.ts';
import {
  PRESS_BUFFER_CAP,
  getWorkshopStaffSnapshot,
  adjustMachineStaff,
  setPressAutomation,
  subscribeWorkshopFlowEvents,
  type WorkshopFlowEvent,
} from '../src/core/workshopGrid.ts';
import {
  buildBeltVisualGraph,
  evaluateMainlineGoal,
  evaluateResearchTree,
  evaluateWorkshopAlerts,
} from '../src/core/workshopVisual.ts';
import { findTile } from '../src/core/world.ts';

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
  // 跑完首批弹药拿启动金
  advance(s, 10_000);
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
  assert.equal(s.materials + (inLoader + inPresses + producedBatches) * matCost, startMat, '撤人改派全程物料必须严格守恒');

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
