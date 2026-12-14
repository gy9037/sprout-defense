// RC4 自动化单元测试：手铺输送带网格工坊、分流器 1:2 配比、扩舱 6×4→12×5、人力与自动买卖联动、
// 黑市全品类交易、自动循环探索、2 个高阶战斗占领点（8/10 守军）与老存档迁移
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAP_TILE_IDS, MINUTE_MS } from '../src/core/config.ts';
import { newGame } from '../src/core/state.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import * as act from '../src/core/actions.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { findTile, totalQuotaRemaining } from '../src/core/world.ts';
import {
  diagnoseWorkshopGrid,
  evaluateWorkshopForecast,
  getWorkshopStaffSnapshot,
} from '../src/core/workshopGrid.ts';

const S = 1000;
const HOUR = 60 * MINUTE_MS;

test('RC4 网格工坊：默认连通布局、铺设/转向/搬移/收回/撤销与分流器 1:2 平衡配比诊断', () => {
  const s = newGame(0);
  s.workshop.active = true;
  assert.equal(s.workshop.cols, 6);
  assert.equal(s.workshop.rows, 4);

  // 默认布局 A2 原料架 → B2 输送带 → C2 加工台 → D2 输送带 → E2 收货箱，开局即连通
  const d0 = diagnoseWorkshopGrid(s.workshop);
  assert.equal(d0.ok, true);
  assert.deepEqual(d0.connectedPressIds, ['2,1']);

  // 移除 B2 输送带 -> 诊断出缺口 B2（1,1）
  assert.equal(act.removeWorkshopCell(s, '1,1').ok, true);
  const dGap = diagnoseWorkshopGrid(s.workshop);
  assert.equal(dGap.ok, false);
  assert.equal(dGap.gap, '1,1');

  // 撤销布局 -> 恢复 B2 并重新连通
  assert.equal(act.undoWorkshopLayout(s).ok, true);
  assert.equal(diagnoseWorkshopGrid(s.workshop).ok, true);

  // 搭建 1:2 平衡配比：A2 原料架 → B2 分流器(向东) → 上路(B1→C1加工台→D1→E1→E2收货箱) + 中路(C2加工台→D2→E2收货箱)
  assert.equal(act.removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(act.placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(act.placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(act.placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(act.placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(act.placeWorkshopCell(s, '4,0', 'belt', 1).ok, true);

  // 验证旋转操作
  assert.equal(act.rotateWorkshopCell(s, '4,0', 2).ok, true);
  assert.equal(s.workshop.layout['4,0']?.dir, 2);
  assert.equal(act.rotateWorkshopCell(s, '4,0', 1).ok, true);

  const dSplit = diagnoseWorkshopGrid(s.workshop);
  assert.equal(dSplit.ok, true);
  assert.equal(dSplit.connectedPressIds.length, 2, '分流器应同时接通 2 台加工台形成 1:2 平衡配比');
  assert.equal(dSplit.splitterBranches['1,1'], 2);
});

test('RC4 网格工坊：随机械师等级扩舱 6×4→8×4→10×5→12×5 且完整保留原布局', () => {
  const s = newGame(0);
  s.workshop.active = true;
  assert.equal(act.expandWorkshopGrid(s).ok, false, 'Ⅰ级未达扩舱门槛');

  s.mechanicLevel = 2;
  assert.equal(act.expandWorkshopGrid(s).ok, true);
  assert.equal(s.workshop.cols, 8);
  assert.equal(s.workshop.rows, 4);
  assert.equal(s.workshop.layout['2,1']?.type, 'press', '扩舱保留原设备');

  s.mechanicLevel = 3;
  assert.equal(act.expandWorkshopGrid(s).ok, true);
  assert.equal(s.workshop.cols, 10);
  assert.equal(s.workshop.rows, 5);

  s.mechanicLevel = 4;
  assert.equal(act.expandWorkshopGrid(s).ok, true);
  assert.equal(s.workshop.cols, 12);
  assert.equal(s.workshop.rows, 5);
  assert.equal(diagnoseWorkshopGrid(s.workshop).ok, true);
});

test('RC4 网格工坊：单台独立配方、人力联动（多余加工台待机）、自动买卖与离线收益结算', () => {
  const s = newGame(0);
  s.workshop.active = true;
  s.money = 100;
  s.materials = 0;
  s.learned.rifle1 = true;

  // 搭建 2 台连通加工台：C2(手枪弹 6s/批)、C1(步枪弹 9s/批)
  act.removeWorkshopCell(s, '1,1');
  act.placeWorkshopCell(s, '1,1', 'splitter', 0);
  act.placeWorkshopCell(s, '1,0', 'belt', 0);
  act.placeWorkshopCell(s, '2,0', 'press', 0);
  act.placeWorkshopCell(s, '3,0', 'belt', 0);
  act.placeWorkshopCell(s, '4,0', 'belt', 1);
  assert.equal(act.setPressRecipe(s, '2,0', 'rifle1').ok, true);

  // 仅 1 名免费核心技师 -> 仅 1 台运转、1 台因人力不足待机
  const snap1 = getWorkshopStaffSnapshot(s);
  assert.equal(snap1.runningPressIds.length, 1);
  assert.equal(snap1.understaffedPressIds.length, 1);

  // 招募 1 名雇佣工 -> 2 台同时满员运转
  assert.equal(act.recruit(s).ok, true);
  const snap2 = getWorkshopStaffSnapshot(s);
  assert.equal(snap2.runningPressIds.length, 2);
  assert.equal(snap2.understaffedPressIds.length, 0);

  // 开启自动买料与自动卖弹（保留 0 发）
  act.setWorkshopAutomation(s, { autoBuyMaterials: true, autoSellAmmo: true, autoSellKeepRounds: 0 });
  const fc = evaluateWorkshopForecast(s);
  assert.ok(fc.roundsPerMin.pistol1 > 0 && fc.roundsPerMin.rifle1 > 0);
  assert.ok(fc.netGoldPerMin > 1, '两台加工台净产金远高于 1 金/分工资');

  // 推进 18 秒：手枪弹完成 3 批，步枪弹完成 2 批，全部自动买料并自动按阶梯价卖出
  const rep = advance(s, 18 * S);
  assert.ok(rep.autoBoughtMaterials > 0);
  assert.ok(rep.autoSoldBatches.pistol1 >= 2);
  assert.ok(rep.autoSoldBatches.rifle1 >= 1);
  assert.ok(rep.autoSoldIncome > 0);

  // 离线 10 分钟盈利态正常结算（不被防亏冻结）
  const off = syncToReal(s, 10 * MINUTE_MS, { isOffline: true });
  assert.equal(off.offlineFrozenForLoss, false);
  assert.ok(off.batchesCompleted > 0);
});

test('RC4 黑市设备零件买卖与 A18 整备台部署前防误卖保护', () => {
  const s = newGame(0);
  s.money = 20;
  s.world.tutorialWreckClaimed = true;
  s.deviceParts = 3;

  // 部署整备台前保留必经 3 个设备零件，禁止误卖
  assert.equal(act.sellDevicePart(s, 1).ok, false);
  // 购买 1 个余料后可卖出 1 个
  assert.equal(act.buyDevicePart(s, 1).ok, true);
  assert.equal(s.deviceParts, 4);
  assert.equal(s.money, 14);
  assert.equal(act.sellDevicePart(s, 1).ok, true);
  assert.equal(s.deviceParts, 3);
  assert.equal(s.money, 17);
});

test('RC4 普通探索点自动循环探索：配额耗尽后自动停止并汇总累计战利品', () => {
  const s = newGame(0);
  s.money = 30;
  s.workers = 1;
  s.ammo.pistol1 = 12;
  s.materials = 0;

  assert.equal(act.setAutoLoopExplore(s, MAP_TILE_IDS.exploreNorth, true).ok, true);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.exploreNorth, [{ weapon: 'pistol', ammo: 12 }]).ok, true);

  // 北礁漂浮点需 4 轮（1 轮纯资源 + 2 普通 + 1 精良）共 32 秒跑完关闭
  const rep = advance(s, 40 * S);
  const north = findTile(s.world, MAP_TILE_IDS.exploreNorth)!;
  assert.equal(totalQuotaRemaining(north.testQuota!), 0, '自动循环应跑完所有配额');
  assert.equal(s.autoLoopExplore[MAP_TILE_IDS.exploreNorth], false, '配额归零后应自动关闭循环');
  assert.equal(s.expedition, null);
  assert.equal(s.materials, 2);
  assert.equal(s.deviceParts, 2);
  assert.equal(s.gunParts, 1);
  assert.ok(rep.events.some((e) => e.includes('自动循环探索已停止') && e.includes('共完成 4 轮')));
});

test('RC4 新增 2 个高阶战斗占领点（8/10 守军、材料+金币产出）与老存档无缝补齐', () => {
  const s = newGame(0);
  const lh = findTile(s.world, MAP_TILE_IDS.lighthouseOutpost)!;
  const oil = findTile(s.world, MAP_TILE_IDS.oilTankerWreck)!;
  assert.equal(lh.kind, 'resource_point');
  assert.equal(lh.name, '废弃灯塔哨所');
  assert.equal(lh.resourcePoint?.garrisonMax, 8);
  assert.equal(lh.resourcePoint?.patrolMax, 5);
  assert.equal(lh.resourcePoint?.nestMax, 3);
  assert.equal(lh.resourcePoint?.yieldMaterialsPerMin, 2);
  assert.equal(lh.resourcePoint?.yieldMoneyPerMin, 1);

  assert.equal(oil.kind, 'resource_point');
  assert.equal(oil.name, '近海油轮残骸');
  assert.equal(oil.resourcePoint?.garrisonMax, 10);
  assert.equal(oil.resourcePoint?.patrolMax, 6);
  assert.equal(oil.resourcePoint?.nestMax, 4);
  assert.equal(oil.resourcePoint?.yieldMaterialsPerMin, 4);
  assert.equal(oil.resourcePoint?.yieldMoneyPerMin, 2);

  // 出征废弃灯塔哨所：开战明牌 5 只巡逻、巢穴剩余 3 只
  s.money = 300;
  s.mechanicLevel = 3;
  s.workers = 2;
  s.pistols = 1;
  s.rifles = 1;
  s.ammo.pistol1 = 24;
  s.ammo.rifle1 = 24;
  assert.equal(
    act.dispatchExpedition(s, MAP_TILE_IDS.lighthouseOutpost, [
      { weapon: 'pistol', ammo: 12 },
      { weapon: 'ak47', ammo: 12 },
    ]).ok,
    true,
  );
  const b = s.activeBattle!;
  assert.equal(b.enemies.length, 5);
  assert.equal(b.reinforcementsRemaining, 3);
  assert.equal(b.garrisonMax, 8);

  // 击杀 2 只巡逻后正式撤退 -> 持久保留 6/8，1 小时后恢复至 7/8
  b.enemies[0]!.alive = false;
  b.enemies[1]!.alive = false;
  b.outcome = 'retreat';
  const settleRet = act.settleActiveBattle(s)!;
  assert.equal(settleRet.remainingGarrison, 6);
  assert.equal(lh.resourcePoint?.garrisonAlive, 6);

  advance(s, HOUR);
  assert.equal(lh.resourcePoint?.garrisonAlive, 7);

  // 再次出征并占领胜利 -> 机械师 Ⅲ→Ⅳ，每分钟产出 2 料 + 1 金
  assert.equal(
    act.dispatchExpedition(s, MAP_TILE_IDS.lighthouseOutpost, [
      { weapon: 'pistol', ammo: 12 },
      { weapon: 'ak47', ammo: 12 },
    ]).ok,
    true,
  );
  s.activeBattle!.outcome = 'victory';
  act.settleActiveBattle(s);
  assert.equal(lh.resourcePoint?.owner, 'player');
  assert.equal(s.mechanicLevel, 4, '首占高阶资源点机械师晋升至 Ⅳ 级');

  const matBefore = s.materials;
  const monBefore = s.money;
  advance(s, MINUTE_MS);
  assert.equal(s.materials - matBefore, 2);
  // 收入 +1 金，同时 2 名雇佣工扣薪 2 金（若余额足够净变化 -1）
  assert.equal(s.money - monBefore, 1 - 2);

  // 模拟 RC3 老存档（无 workshop 字段、且 4,1 与 4,3 为 fog、沿岸回收场已占领）
  const raw = JSON.parse(serialize(s));
  delete raw.workshop;
  const yardRaw = raw.world.tiles.find((t: { id: string }) => t.id === MAP_TILE_IDS.salvageYard);
  yardRaw.resourcePoint.owner = 'player';
  for (const tid of [MAP_TILE_IDS.lighthouseOutpost, MAP_TILE_IDS.oilTankerWreck]) {
    const t = raw.world.tiles.find((x: { id: string }) => x.id === tid);
    t.kind = 'fog';
    t.name = '迷雾航道';
    t.revealed = false;
    delete t.resourcePoint;
  }
  const migrated = deserialize(JSON.stringify(raw));
  assert.equal(findTile(migrated.world, MAP_TILE_IDS.salvageYard)?.resourcePoint?.owner, 'player', '老存档已占领回收场不受影响');
  assert.equal(findTile(migrated.world, MAP_TILE_IDS.lighthouseOutpost)?.resourcePoint?.garrisonMax, 8);
  assert.equal(findTile(migrated.world, MAP_TILE_IDS.oilTankerWreck)?.resourcePoint?.garrisonMax, 10);
  assert.equal(diagnoseWorkshopGrid(migrated.workshop).ok, true, '老存档自动补齐默认连通工坊网格');
});
