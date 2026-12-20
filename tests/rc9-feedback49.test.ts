import test from 'node:test';
import assert from 'node:assert/strict';
import { newGame } from '../src/core/state.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import {
  expandWorkshopGrid,
  placeWorkshopCell,
  removeWorkshopCell,
  evaluateWorkshopForecast,
  setPressAutomation,
  setPressStaff,
} from '../src/core/workshopGrid.ts';
import { evaluateOnboarding } from '../src/core/onboarding.ts';
import { evaluateResearchTree } from '../src/core/workshopVisual.ts';
import { dispatchExpedition } from '../src/core/expedition.ts';
import { MAP_TILE_IDS } from '../src/core/config.ts';
import { sellAmmoBatch } from '../src/core/actions.ts';

test('RC9-feedback49 #49-1：可扩舱提示在甲板高亮生产间入口，在生产间高亮顶栏扩舱按钮，扩舱后自动消隐且绝不自动扩舱', () => {
  const t0 = new Date(2026, 11, 19, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true });
  s.workers = 2;
  s.world.tutorialWreckClaimed = true;
  s.workbench.firstRifleRepaired = true;
  s.world.tiles.find((t) => t.resourcePoint)!.resourcePoint!.owner = 'player';
  s.mechanicLevel = 3;

  // 确认不会自动扩舱
  assert.equal(s.workshop.cols, 6);
  assert.equal(s.workshop.rows, 4);

  // 1) 在甲板界面：指向「生产间」入口（deck-hot-line），绝不误指「右侧闪光舱门」
  const onDeck = evaluateOnboarding(s, { activeTab: 'production', inProductionBay: false });
  assert.equal(onDeck.activeTip?.id, 'step6_expand_door');
  assert.ok(onDeck.pulseTargets.has('deck-hot-line'), '甲板应高亮生产间入口 deck-hot-line');
  assert.ok(onDeck.activeTip?.body.includes('生产间'), `甲板提示应指向生产间，实际=${onDeck.activeTip?.body}`);
  assert.ok(!onDeck.activeTip?.body.includes('右侧闪光舱门'), '甲板提示严禁误指右侧闪光舱门');

  // 2) 在生产间内：切换指向顶栏「扩舱至 10×5」按钮（ws-expand-door）
  const inBay = evaluateOnboarding(s, { activeTab: 'production', inProductionBay: true });
  assert.equal(inBay.activeTip?.id, 'step6_expand_door');
  assert.ok(inBay.pulseTargets.has('ws-expand-door'), '生产间内应高亮顶栏扩舱按钮 ws-expand-door');
  assert.ok(inBay.activeTip?.title.includes('10×5'));
  assert.ok(inBay.activeTip?.body.includes('扩舱至 10×5'));

  // 3) 手动执行扩舱后，提示立即消隐
  const exp = expandWorkshopGrid(s);
  assert.equal(exp.ok, true);
  assert.equal(s.workshop.cols, 10);
  assert.equal(s.workshop.rows, 5);
  const after = evaluateOnboarding(s, { activeTab: 'production', inProductionBay: true });
  assert.equal(after.activeTip, null);
});

test('RC9-feedback49 #22：自动卖弹仅直售开启期间新产批次（100→100→112→112 基准、双台隔离、旧档 autoSellKeepRounds 安全忽略）', () => {
  const t0 = new Date(2026, 11, 19, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 100;
  s.materials = 20;
  s.workers = 1;
  s.ammo.pistol1 = 100;

  // 1) 开自动卖弹，产 1 批（9s 内完成 1 批：3s 装料 + 6s 加工）-> 库存严格保持 100，直售 12 发得 8 金
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
  const repOn = advance(s, 10_000);
  assert.equal(repOn.batchesCompleted, 1);
  assert.equal(repOn.ammoProduced.pistol1, 12);
  assert.equal(repOn.autoSoldRounds.pistol1, 12);
  assert.equal(repOn.autoSoldIncome, 8);
  assert.equal(s.ammo.pistol1, 100, '开启自动卖弹期间新产直售，原有 100 发库存严禁变动');

  // 2) 关自动卖弹，再产 1 批 -> 库存严格增至 112，不触发自动售卖
  assert.equal(setPressAutomation(s, '2,1', { autoSellAmmo: false }).ok, true);
  const repOff = advance(s, 6_000);
  assert.equal(repOff.batchesCompleted, 1);
  assert.equal(repOff.ammoProduced.pistol1, 12);
  assert.equal(repOff.autoSoldRounds.pistol1, 0);
  assert.equal(repOff.autoSoldIncome, 0);
  assert.equal(s.ammo.pistol1, 112, '关闭自动卖弹后新产正常入库至 112 发');

  // 3) 再次打开自动卖弹并保存重载 -> 绝不回溯卖出已有 112 发库存
  assert.equal(setPressAutomation(s, '2,1', { autoSellAmmo: true }).ok, true);
  const reloaded = deserialize(serialize(s));
  assert.equal(reloaded.ammo.pistol1, 112);
  const repReOn = advance(reloaded, 6_000);
  assert.equal(reloaded.ammo.pistol1, 112, '重新开启并产新批后已有 112 发库存仍保持原样');
  assert.equal(repReOn.autoSoldRounds.pistol1, 12);

  // 4) 同弹种双台加工台：A 台开直售、B 台关直售 -> A 批直售不触库存，B 批正常入库
  const dual = newGame(t0);
  dual.workshop.active = true;
  dual.flags.firstAmmoTaskPaid = true;
  dual.money = 500;
  dual.materials = 100;
  dual.workers = 6;
  dual.deviceParts = 40;
  dual.ammo.pistol1 = 100;
  assert.equal(removeWorkshopCell(dual, '1,1').ok, true);
  assert.equal(placeWorkshopCell(dual, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(dual, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(dual, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(dual, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(dual, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressAutomation(dual, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
  assert.equal(setPressStaff(dual, '2,0', 1).ok, true);
  assert.equal(setPressAutomation(dual, '2,0', { autoBuyMaterials: false, autoSellAmmo: false }).ok, true);
  const repDual = advance(dual, 30_000);
  assert.ok(repDual.autoSoldRounds.pistol1 > 0, 'A 台应直售部分批次');
  assert.ok(dual.ammo.pistol1 > 100, 'B 台应正常入库增加库存');
  assert.equal(
    dual.ammo.pistol1 - 100,
    repDual.ammoProduced.pistol1 - repDual.autoSoldRounds.pistol1,
    '库存增量必须严格等于总产出减去直售发数',
  );

  // 5) 含旧版 autoSellKeepRounds=96 字段的历史存档加载后安全忽略保留阈值且不消耗原库存
  const raw = JSON.parse(serialize(s));
  raw.ammo.pistol1 = 100;
  raw.workshop.layout['2,1'].autoSellAmmo = true;
  raw.workshop.layout['2,1'].autoSellKeepRounds = 96;
  const legacy = deserialize(JSON.stringify(raw));
  assert.equal(legacy.ammo.pistol1, 100);
  const repLeg = advance(legacy, 10_000);
  assert.equal(legacy.ammo.pistol1, 100, '旧档 100 发库存不被清空也不被自动卖掉');
  assert.ok(repLeg.autoSoldRounds.pistol1 >= 12, '旧档新产直接售出，不再受 autoSellKeepRounds 阻挡');
});

test('RC9-feedback49 #21：离线结算两卡对账一致且直售新产不计净入库、未达 8h 不标上限', () => {
  const t0 = new Date(2026, 11, 19, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 100;
  s.materials = 0;
  s.workers = 1;
  s.ammo.pistol1 = 50;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);

  const rep = syncToReal(s, t0 + 30 * 60_000, { isOffline: true });
  assert.equal(rep.offlineFrozenForLoss, false);
  assert.equal(rep.cappedByOfflineLimit, false);
  const totalIn = rep.autoSoldIncome + rep.contractIncome + rep.resourceMoneyGained + rep.taskRewardIncome;
  const totalOut = rep.autoSpentMoney + rep.wagesPaid;
  assert.equal(totalIn - totalOut, rep.endMoney - rep.startMoney, '离线总收入 - 总支出严格等于余额变化');
  assert.equal(rep.ammoProduced.pistol1, rep.autoSoldRounds.pistol1, '直售产线净入库为 0');
  assert.equal(s.ammo.pistol1, 50, '原有 50 发库存原封不动');
});

test('RC9-feedback49 #25：研发节点移除 loadout 死链，出征仅在显式派遣时扣减弹药', () => {
  const t0 = new Date(2026, 11, 19, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.ammo.pistol1 = 24;
  s.ammo.rifle1 = 36;
  s.workers = 2;

  const nodes = evaluateResearchTree(s).nodes;
  assert.ok(nodes.every((n) => (n.jumpTarget as string) !== 'loadout'));

  const beforeWorkers = s.workers;
  const beforePistol = s.ammo.pistol1;
  const disp = dispatchExpedition(s, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(disp.ok, true);
  assert.equal(s.workers, beforeWorkers);
  assert.equal(s.ammo.pistol1, beforePistol - 12);
});

test('RC9-feedback49-fix1 #7：高熟练单线（2装3加/100发初库/开买料）开关自动卖弹稳态预估与60s实测严格对照，且手动售卖与旧库存不受影响', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const buildHighProf = (autoSell: boolean) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 1000;
    s.materials = 0;
    s.workers = 4; // 4 名雇佣工 + 1 名免费核心技师 = 5 人（2 装料 + 3 加工），工资 4 金/分
    s.ammo.pistol1 = 100;
    s.proficiency.pistol1 = 300; // 满熟练度
    assert.equal(setPressStaff(s, '0,1', 2).ok, true);
    assert.equal(setPressStaff(s, '2,1', 3).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: autoSell }).ok, true);
    return s;
  };

  // A) 自动卖弹关闭：稳态现金流必须为负（−132 金/分），未售产出单独计入入库货值（+256 金/分）
  const sOff = buildHighProf(false);
  const fOff = evaluateWorkshopForecast(sOff, t0);
  assert.equal(fOff.autoSellIncomePerMin, 0, '关闭自动卖弹时现金销售收入必须为 0');
  assert.equal(fOff.autoBuyExpensePerMin, 128, '稳态买料支出应为 32×4=128 金/分');
  assert.equal(fOff.wagesPerMin, 4, '4 名雇佣工工资应为 4 金/分');
  assert.equal(fOff.netGoldPerMin, -132, '关闭自动卖弹时稳态预计现金流应为 −132 金/分');
  assert.equal(fOff.stockedValuePerMin, 256, '未售产出应单独计入入库货值 32×8=256 金/分');
  assert.equal(Math.round(fOff.stockedRoundsPerMin.pistol1), 384);

  // 60s 实测（冷启预热 + 整批离散结算）：31 批 372 发，销售 0，买料 132，工资 4，现金净变化 −136，库存 472 发
  const repOff60 = advance(sOff, 60_000);
  assert.equal(repOff60.batchesCompleted, 31);
  assert.equal(repOff60.ammoProduced.pistol1, 372);
  assert.equal(repOff60.autoSoldIncome, 0);
  assert.equal(repOff60.autoSpentMoney, 132);
  assert.equal(repOff60.wagesPaid, 4);
  assert.equal(sOff.money - 1000, -136);
  assert.equal(sOff.ammo.pistol1, 472);

  // B) 自动卖弹开启：稳态现金流为正（+124 金/分），入库货值为 0
  const sOn = buildHighProf(true);
  const fOn = evaluateWorkshopForecast(sOn, t0);
  assert.equal(fOn.autoSellIncomePerMin, 256, '开启自动卖弹时稳态现金销售收入应为 32×8=256 金/分');
  assert.equal(fOn.autoBuyExpensePerMin, 128);
  assert.equal(fOn.wagesPerMin, 4);
  assert.equal(fOn.netGoldPerMin, 124, '开启自动卖弹时稳态预计现金流应为 +124 金/分');
  assert.equal(fOn.stockedValuePerMin, 0, '全直售时未售入库货值必须为 0');

  // 60s 实测：31 批 372 发，销售 248，买料 132，工资 4，现金净变化 +112，原有 100 发旧库存不受影响
  const repOn60 = advance(sOn, 60_000);
  assert.equal(repOn60.batchesCompleted, 31);
  assert.equal(repOn60.ammoProduced.pistol1, 372);
  assert.equal(repOn60.autoSoldIncome, 248);
  assert.equal(repOn60.autoSpentMoney, 132);
  assert.equal(repOn60.wagesPaid, 4);
  assert.equal(sOn.money - 1000, 112);
  assert.equal(sOn.ammo.pistol1, 100, '原有 100 发旧库存保持不变');

  // 手动售卖原有旧库存仍正常工作
  const moneyBeforeManual = sOn.money;
  const manualRes = sellAmmoBatch(sOn, 'pistol1', 1);
  assert.equal(manualRes.ok, true);
  assert.equal(sOn.ammo.pistol1, 88);
  assert.equal(sOn.money, moneyBeforeManual + 8);
});

test('RC9-feedback49-fix1 #7：同弹种双台混合开关（A 开 B 关）逐台精确分离现金销售与入库货值，且两台买料与工资均计入现金支出', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 1000;
  s.materials = 0;
  s.workers = 4; // 5 人可用：装料 1 + A台 1 + B台 1（余 2 人待命），工资 4 金/分
  s.deviceParts = 40;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);

  const fc = evaluateWorkshopForecast(s, t0);
  // 装料 20 批/分，A/B 两台各 10 批/分 -> A 台直售 +80 金/分，B 台入库货值 +80 金/分，两台买料合计 20×4=80 金/分，工资 4 金/分
  assert.equal(Math.round(fc.autoSellIncomePerMin), 80);
  assert.equal(Math.round(fc.stockedValuePerMin), 80);
  assert.equal(Math.round(fc.autoBuyExpensePerMin), 80);
  assert.equal(fc.wagesPerMin, 4);
  assert.equal(Math.round(fc.netGoldPerMin), -4, '仅 A 台售弹收入 80 抵消两台买料 80 后扣 4 金工资 = −4 金/分');
  assert.equal(Math.round(fc.stockedRoundsPerMin.pistol1), 120);

  // 对照：离线 30 分钟结算回归（全部打开 autoSell 后在线/离线正常盈利，旧库存 100 不变）
  s.ammo.pistol1 = 100;
  assert.equal(setPressAutomation(s, '2,0', { autoSellAmmo: true }).ok, true);
  const fcBothOn = evaluateWorkshopForecast(s, t0);
  assert.equal(Math.round(fcBothOn.netGoldPerMin), 76);
  assert.equal(fcBothOn.stockedValuePerMin, 0);
  const offRep = syncToReal(s, t0 + 30 * 60_000, { isOffline: true });
  assert.equal(offRep.offlineFrozenForLoss, false);
  assert.equal(s.ammo.pistol1, 100, '离线直售期间原有 100 发旧库存严格不动');
});
