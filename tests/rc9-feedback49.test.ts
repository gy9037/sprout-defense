import test from 'node:test';
import assert from 'node:assert/strict';
import { newGame } from '../src/core/state.ts';
import { advance, syncToReal, evaluateOfflineLampHint } from '../src/core/sim.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import {
  expandWorkshopGrid,
  placeWorkshopCell,
  removeWorkshopCell,
  rotateWorkshopCell,
  evaluateWorkshopForecast,
  getTotalQueuedRawMaterials,
  setPressAutomation,
  setPressRecipe,
  setPressStaff,
} from '../src/core/workshopGrid.ts';
import { evaluateOnboarding } from '../src/core/onboarding.ts';
import { evaluateResearchTree } from '../src/core/workshopVisual.ts';
import { dispatchExpedition } from '../src/core/expedition.ts';
import { MAP_TILE_IDS } from '../src/core/config.ts';
import { buyMaterials, recruit, repayDebt, sellAmmoBatch } from '../src/core/actions.ts';
import { evaluateOfflineProfitability } from '../src/core/preview.ts';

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

test('RC9-feedback49-fix2 #7（SD-7884385447）：四组退回场景逐台真实分流、缺料与买卖分离预估与逐分钟实账严格一致', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();

  const buildDual = (opts: {
    money: number;
    materials: number;
    workers: number;
    prof: number;
    loaderStaff: number;
    topStaff: number;
    midStaff: number;
    topBuy: boolean;
    topSell: boolean;
    midBuy: boolean;
    midSell: boolean;
  }) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = opts.money;
    s.materials = opts.materials;
    s.workers = opts.workers;
    s.deviceParts = 40;
    s.proficiency.pistol1 = opts.prof;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressStaff(s, '0,1', opts.loaderStaff).ok, true);
    assert.equal(setPressStaff(s, '2,0', opts.topStaff).ok, true);
    assert.equal(setPressStaff(s, '2,1', opts.midStaff).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: opts.topBuy, autoSellAmmo: opts.topSell }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: opts.midBuy, autoSellAmmo: opts.midSell }).ok, true);
    return s;
  };

  // 场景 1：2000金、0料、满熟练，1人装料→分流器→上台3人(买+卖) + 中台1人(只买)，4人计薪 -> 预估 −4（非 +26）
  const s1 = buildDual({
    money: 2000, materials: 0, workers: 4, prof: 300,
    loaderStaff: 1, topStaff: 3, midStaff: 1,
    topBuy: true, topSell: true, midBuy: true, midSell: false,
  });
  const f1 = evaluateWorkshopForecast(s1, t0);
  assert.equal(f1.batchesByPress['2,0'], 10);
  assert.equal(f1.batchesByPress['2,1'], 10);
  assert.equal(f1.autoSellIncomePerMin, 80);
  assert.equal(f1.autoBuyExpensePerMin, 80);
  assert.equal(f1.wagesPerMin, 4);
  assert.equal(f1.netGoldPerMin, -4);
  assert.equal(f1.stockedValuePerMin, 80);
  assert.equal(evaluateOfflineProfitability(s1, t0).isLoss, true);
  const s1Deltas: number[] = [];
  for (let m = 1; m <= 4; m++) {
    const m0 = s1.money;
    const rep = advance(s1, 60_000);
    s1Deltas.push(s1.money - m0);
    if (m >= 2) {
      assert.equal(rep.autoSoldIncome, 80);
      assert.equal(rep.autoSpentMoney, 80);
      assert.equal(rep.wagesPaid, 4);
      assert.equal(rep.producedByPress?.['2,0'], 120);
      assert.equal(rep.producedByPress?.['2,1'], 120);
    }
  }
  assert.deepEqual(s1Deltas, [-8, -4, -4, -4]);

  // 场景 2：2人装料、3人直售(2,1)、1人入库(2,0)，均买料，6人计薪 -> 预估 −6（非 +42）
  const s2 = buildDual({
    money: 2000, materials: 0, workers: 6, prof: 300,
    loaderStaff: 2, topStaff: 1, midStaff: 3,
    topBuy: true, topSell: false, midBuy: true, midSell: true,
  });
  const f2 = evaluateWorkshopForecast(s2, t0);
  assert.equal(f2.batchesByPress['2,0'], 16);
  assert.equal(f2.batchesByPress['2,1'], 16);
  assert.equal(f2.autoSellIncomePerMin, 128);
  assert.equal(f2.autoBuyExpensePerMin, 128);
  assert.equal(f2.wagesPerMin, 6);
  assert.equal(f2.netGoldPerMin, -6);
  assert.equal(f2.stockedValuePerMin, 128);
  const s2Deltas: number[] = [];
  for (let m = 1; m <= 6; m++) {
    const m0 = s2.money;
    const rep = advance(s2, 60_000);
    s2Deltas.push(s2.money - m0);
    if (m >= 2) {
      assert.equal(rep.autoSoldIncome, 128);
      assert.equal(rep.autoSpentMoney, 128);
      assert.equal(rep.wagesPaid, 6);
      assert.equal(rep.producedByPress?.['2,0'], 192);
      assert.equal(rep.producedByPress?.['2,1'], 192);
    }
  }
  assert.deepEqual(s2Deltas, [-18, -6, -6, -6, -6, -6]);

  // 场景 2 互换卖弹开关（两台均为 16 批/分，互换后仍为 −6；若 3 人台在 2,0 且 1 人台在 2,1，预估严格跟随实机 21.25/10.75 分流）
  const s2SwapSell = buildDual({
    money: 2000, materials: 0, workers: 6, prof: 300,
    loaderStaff: 2, topStaff: 1, midStaff: 3,
    topBuy: true, topSell: true, midBuy: true, midSell: false,
  });
  assert.equal(evaluateWorkshopForecast(s2SwapSell, t0).netGoldPerMin, -6);
  const s2SwapPos = buildDual({
    money: 2000, materials: 0, workers: 6, prof: 300,
    loaderStaff: 2, topStaff: 3, midStaff: 1,
    topBuy: true, topSell: true, midBuy: true, midSell: false,
  });
  const f2SwapPos = evaluateWorkshopForecast(s2SwapPos, t0);
  const f2SwapPosSellFlip = (() => {
    setPressAutomation(s2SwapPos, '2,0', { autoSellAmmo: false });
    setPressAutomation(s2SwapPos, '2,1', { autoSellAmmo: true });
    return evaluateWorkshopForecast(s2SwapPos, t0);
  })();
  assert.ok(f2SwapPos.netGoldPerMin > 30 && f2SwapPos.netGoldPerMin < 40, '3人台在2,0时真实分流偏向上台，预估约 +36');
  assert.ok(f2SwapPosSellFlip.netGoldPerMin < -40, '互换卖弹至1人台后预估同步转为大幅净亏损');

  // 场景 3：单台 2装3加，100发原库存，0料无据点，开卖弹、关买料，4人计薪 -> 预估 −4（非 +252）
  const s3 = newGame(t0);
  s3.workshop.active = true;
  s3.flags.firstAmmoTaskPaid = true;
  s3.money = 1000;
  s3.materials = 0;
  s3.workers = 4;
  s3.ammo.pistol1 = 100;
  s3.proficiency.pistol1 = 300;
  assert.equal(setPressStaff(s3, '0,1', 2).ok, true);
  assert.equal(setPressStaff(s3, '2,1', 3).ok, true);
  assert.equal(setPressAutomation(s3, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
  const f3 = evaluateWorkshopForecast(s3, t0);
  assert.equal(f3.roundsPerMin.pistol1, 0);
  assert.equal(f3.autoSellIncomePerMin, 0);
  assert.equal(f3.autoBuyExpensePerMin, 0);
  assert.equal(f3.wagesPerMin, 4);
  assert.equal(f3.netGoldPerMin, -4);
  assert.equal(f3.supplyStatus, 'no_supply');
  assert.ok(Boolean(f3.supplyNote));
  const m3Before = s3.money;
  const rep3 = advance(s3, 60_000);
  assert.equal(rep3.batchesCompleted, 0);
  assert.equal(rep3.autoSoldIncome, 0);
  assert.equal(s3.money - m3Before, -4);
  assert.equal(s3.ammo.pistol1, 100);

  // 场景 4：双台各1人，同配方0料无据点，中台A(2,1)只卖不买、上台B(2,0)只买不卖，4人计薪 -> 连续亏损（非 +36）
  const s4 = buildDual({
    money: 2000, materials: 0, workers: 4, prof: 0,
    loaderStaff: 1, topStaff: 1, midStaff: 1,
    topBuy: true, topSell: false, midBuy: false, midSell: true,
  });
  const f4Init = evaluateWorkshopForecast(s4, t0);
  assert.equal(f4Init.batchesByPress['2,1'], 0, '只卖不买的 A 台在 0 料无据点时稳态产出必须为 0');
  assert.equal(f4Init.batchesByPress['2,0'], 10);
  assert.equal(f4Init.autoSellIncomePerMin, 0);
  assert.equal(f4Init.autoBuyExpensePerMin, 40);
  assert.equal(f4Init.wagesPerMin, 4);
  assert.equal(f4Init.netGoldPerMin, -44);
  const s4Deltas: number[] = [];
  for (let m = 1; m <= 4; m++) {
    const m0 = s4.money;
    const rep = advance(s4, 60_000);
    s4Deltas.push(s4.money - m0);
    assert.equal(rep.producedByPress?.['2,1'] ?? 0, 0, `第 ${m} 分钟 A 台严禁有产出`);
    assert.equal(rep.autoSoldIncome, 0, `第 ${m} 分钟严禁有卖弹收入`);
    assert.ok((rep.producedByPress?.['2,0'] ?? 0) > 0, `第 ${m} 分钟 B 台仅买料入库`);
  }
  assert.deepEqual(s4Deltas, [-56, -52, -56, -56]);
  // 熟练度自然提升后重新评估，仍精准反映持续净流出（绝不虚报盈利）
  const f4After = evaluateWorkshopForecast(s4, t0);
  assert.equal(f4After.batchesByPress['2,1'], 0);
  assert.equal(f4After.autoSellIncomePerMin, 0);
  assert.ok(f4After.netGoldPerMin <= -52, `熟练度提升后 B 台买料亏损应更准确反映，实际=${f4After.netGoldPerMin}`);
});

test('RC9-feedback49-fix2 #7（拓展边界）：有限库存耗尽前后、免费资源点供料、金币不足停买料', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();

  // 1) 有限库存耗尽前后（10 料，关买料、开卖弹，无据点）：耗尽前绝不虚报稳态盈利 +252，标注 finite_stock；耗尽后归 no_supply
  const sFin = newGame(t0);
  sFin.workshop.active = true;
  sFin.flags.firstAmmoTaskPaid = true;
  sFin.money = 1000;
  sFin.materials = 10;
  sFin.workers = 4;
  sFin.proficiency.pistol1 = 300;
  assert.equal(setPressStaff(sFin, '0,1', 2).ok, true);
  assert.equal(setPressStaff(sFin, '2,1', 3).ok, true);
  assert.equal(setPressAutomation(sFin, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
  const fBefore = evaluateWorkshopForecast(sFin, t0);
  assert.equal(fBefore.autoSellIncomePerMin, 0, '有限库存不可持续，稳态不计确定卖弹盈利');
  assert.equal(fBefore.netGoldPerMin, -4);
  assert.equal(fBefore.supplyStatus, 'finite_stock');
  assert.equal(fBefore.isReliableSteadyState, false);
  assert.ok(fBefore.supplyNote?.includes('10'));
  const mFin0 = sFin.money;
  const repFin1 = advance(sFin, 60_000);
  assert.equal(repFin1.batchesCompleted, 5, '10 料仅可产 5 批');
  assert.equal(sFin.materials, 0);
  assert.equal(sFin.money - mFin0, 36); // 5×8 - 4
  const fAfter = evaluateWorkshopForecast(sFin, t0);
  assert.equal(fAfter.supplyStatus, 'no_supply');
  assert.equal(fAfter.roundsPerMin.pistol1, 0);
  assert.equal(fAfter.netGoldPerMin, -4);
  const mFin1 = sFin.money;
  const repFin2 = advance(sFin, 60_000);
  assert.equal(repFin2.batchesCompleted, 0);
  assert.equal(sFin.money - mFin1, -4);

  // 2) 已占领免费资源点（近海废料场 +3 料/分），0 料、关买料、开卖弹、4 人计薪 -> 稳态 1.5 批/分、实收 +12、工资 −4、净流 +8
  const sRp = newGame(t0);
  sRp.workshop.active = true;
  sRp.flags.firstAmmoTaskPaid = true;
  sRp.money = 1000;
  sRp.materials = 0;
  sRp.workers = 4;
  sRp.proficiency.pistol1 = 300;
  const yardTile = sRp.world.tiles.find((t) => t.id === MAP_TILE_IDS.salvageYard)!;
  yardTile.resourcePoint!.owner = 'player';
  yardTile.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(setPressStaff(sRp, '0,1', 2).ok, true);
  assert.equal(setPressStaff(sRp, '2,1', 3).ok, true);
  assert.equal(setPressAutomation(sRp, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
  const fRp = evaluateWorkshopForecast(sRp, t0);
  assert.equal(fRp.freeMaterialsPerMin, 3);
  assert.equal(fRp.batchesByPress['2,1'], 1.5);
  assert.equal(fRp.autoSellIncomePerMin, 12);
  assert.equal(fRp.autoBuyExpensePerMin, 0);
  assert.equal(fRp.wagesPerMin, 4);
  assert.equal(fRp.netGoldPerMin, 8);
  assert.equal(fRp.supplyStatus, 'sustainable');
  // 4 分钟实账验证：+12 料 = 6 批（+48 金），扣 4×4=16 金工资，4 分钟净增 +32 金（均值 +8 金/分）
  const mRp0 = sRp.money;
  const repRp4 = advance(sRp, 4 * 60_000 + 5_000); // 多 5s 让第 4 分钟末入仓料完成加工
  assert.equal(repRp4.batchesCompleted, 6);
  assert.equal(repRp4.autoSoldIncome, 48);
  assert.equal(repRp4.wagesPaid, 16);
  assert.equal(sRp.money - mRp0, 32);

  // 3) 金币不足以买首批料（2 金 < 4 金，0 料无据点，开买料+开卖弹）-> 标注 low_cash，不虚报盈利
  const sLow = newGame(t0);
  sLow.workshop.active = true;
  sLow.flags.firstAmmoTaskPaid = true;
  sLow.money = 2;
  sLow.materials = 0;
  sLow.workers = 4;
  assert.equal(setPressAutomation(sLow, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  const fLow = evaluateWorkshopForecast(sLow, t0);
  assert.equal(fLow.autoSellIncomePerMin, 0);
  assert.equal(fLow.autoBuyExpensePerMin, 0);
  assert.equal(fLow.netGoldPerMin, -4);
  assert.equal(fLow.supplyStatus, 'low_cash');
  assert.equal(fLow.isReliableSteadyState, false);
});

test('RC9-feedback49-fix3 #7（SD-7885180300 组 1）：在途撤人堵料实时告警、重载/灯塔/离线防亏一致、复员即时恢复', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 2000;
  s.materials = 0;
  s.workers = 4;
  s.learned.rifle1 = true;
  s.proficiency.pistol1 = 300;
  s.proficiency.rifle1 = 300;

  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'rifle1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 3).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);

  // 撤人前：正常盈利 +6 金/分
  const fBefore = evaluateWorkshopForecast(s, t0);
  assert.equal(fBefore.supplyStatus, 'sustainable');
  assert.equal(fBefore.netGoldPerMin, 6);
  assert.deepEqual(fBefore.blockedPressIds, []);

  // 推进 100ms，装料台花 4 金买料并起运手枪弹料，随后撤掉上台 (2,0) 唯一工人
  advance(s, 100);
  assert.equal(s.money, 1996);
  assert.equal(setPressStaff(s, '2,0', 0).ok, true);

  // 立即评估：堵死共享线，预估严格为 -4 金/分，标注 blocked 与受阻工位 (2,0) 及恢复动作
  const fDead = evaluateWorkshopForecast(s, t0);
  assert.equal(fDead.supplyStatus, 'blocked');
  assert.equal(fDead.netGoldPerMin, -4);
  assert.equal(fDead.autoSellIncomePerMin, 0);
  assert.equal(fDead.autoBuyExpensePerMin, 0);
  assert.deepEqual(fDead.blockedPressIds, ['2,0']);
  assert.ok(fDead.supplyNote?.includes('(2,0)') && fDead.supplyNote?.includes('复员'));

  const pDead = evaluateOfflineProfitability(s, t0);
  assert.equal(pDead.isLoss, true);
  assert.ok(pDead.stopReason?.includes('(2,0)'));
  const hDead = evaluateOfflineLampHint(s, t0);
  assert.equal(hDead.status, 'locked');

  // 连续 5 分钟实账：0 产出、0 卖弹、每分钟固定净流出 -4 金
  const sAct = deserialize(serialize(s))!;
  for (let m = 1; m <= 5; m++) {
    const m0 = sAct.money;
    const rep = advance(sAct, 60_000);
    assert.equal(rep.batchesCompleted, 0, `第 ${m} 分钟堵料态严禁有产出`);
    assert.equal(rep.autoSoldIncome, 0, `第 ${m} 分钟堵料态严禁有销售收入`);
    assert.equal(sAct.money - m0, -4, `第 ${m} 分钟堵料态仅扣工资 -4`);
  }

  // 读档重载保持一致
  const sReload = deserialize(serialize(s))!;
  const fReload = evaluateWorkshopForecast(sReload, t0);
  assert.equal(fReload.supplyStatus, 'blocked');
  assert.equal(fReload.netGoldPerMin, -4);
  assert.deepEqual(fReload.blockedPressIds, ['2,0']);

  // 离线 10 分钟正常触发防亏冻结（保住 1996 金）
  const sOff = deserialize(serialize(s))!;
  const offRep = syncToReal(sOff, t0 + 10 * 60_000);
  assert.equal(offRep.offlineFrozenForLoss, true);
  assert.equal(sOff.money, 1996);

  // 占领废弃灯塔哨所（+2 料/分 +1 金/分）时堵料仍不得虚报 +103，销售仍为 0，离线仍防亏冻结
  const sLight = deserialize(serialize(s))!;
  const lh = sLight.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  const fLight = evaluateWorkshopForecast(sLight, t0);
  assert.equal(fLight.supplyStatus, 'blocked');
  assert.equal(fLight.autoSellIncomePerMin, 0);
  assert.equal(fLight.netGoldPerMin, -4);
  const pLight = evaluateOfflineProfitability(sLight, t0);
  assert.equal(pLight.isLoss, true);
  const lightOffRep = syncToReal(sLight, t0 + 10 * 60_000);
  assert.equal(lightOffRep.offlineFrozenForLoss, true);
  assert.equal(sLight.money, 1996);

  // 给 (2,0) 复员 1 人后即时恢复 +6 金/分
  const sRec = deserialize(serialize(s))!;
  assert.equal(setPressStaff(sRec, '2,0', 1).ok, true);
  const fRec = evaluateWorkshopForecast(sRec, t0);
  assert.equal(fRec.supplyStatus, 'sustainable');
  assert.equal(fRec.netGoldPerMin, 6);
  assert.deepEqual(fRec.blockedPressIds, []);
});

test('RC9-feedback49-fix3 #7（SD-7885180300 组 2）：正向 1 料 2 金正常盈利，反向 4/6/8 金按实际采购顺序识别缺钱停产', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();

  // 正向边界：单台 2 装 3 加满熟练，买卖全开，初始 1 料 + 2 金（仅需再买 1 料 = 2 金即可起批回血）
  const sPos = newGame(t0);
  sPos.workshop.active = true;
  sPos.flags.firstAmmoTaskPaid = true;
  sPos.money = 2;
  sPos.materials = 1;
  sPos.workers = 4;
  sPos.proficiency.pistol1 = 300;
  assert.equal(setPressStaff(sPos, '0,1', 2).ok, true);
  assert.equal(setPressStaff(sPos, '2,1', 3).ok, true);
  assert.equal(setPressAutomation(sPos, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);

  const fPos = evaluateWorkshopForecast(sPos, t0);
  assert.equal(fPos.supplyStatus, 'sustainable', '1 料 + 2 金可正常起批并持续回血，严禁误报 low_cash');
  assert.equal(fPos.netGoldPerMin, 124);
  const pPos = evaluateOfflineProfitability(sPos, t0);
  assert.equal(pPos.isLoss, false);
  assert.equal(pPos.stopReason, null);
  const hPos = evaluateOfflineLampHint(sPos, t0);
  assert.equal(hPos.status, 'ok');

  // 3 分钟实账对照：Min1 +110, Min2 +124, Min3 +124
  const posDeltas: number[] = [];
  for (let m = 1; m <= 3; m++) {
    const m0 = sPos.money;
    advance(sPos, 60_000);
    posDeltas.push(sPos.money - m0);
  }
  assert.deepEqual(posDeltas, [110, 124, 124]);

  // 反向边界：双台双配方（(2,0) 1人手枪弹入库 + (2,1) 3人步枪弹直售，两台开买料，4人计薪），0 料 + 4/6/8 金
  const makeDual = (startGold: number) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = startGold;
    s.materials = 0;
    s.workers = 4;
    s.learned.rifle1 = true;
    s.proficiency.pistol1 = 300;
    s.proficiency.rifle1 = 300;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'rifle1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 3).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
    return s;
  };

  for (const [startGold, expectedMin1Delta] of [[4, -4], [6, -6], [8, -8]] as const) {
    const sNeg = makeDual(startGold);
    const fNeg = evaluateWorkshopForecast(sNeg, t0);
    assert.equal(fNeg.supplyStatus, 'low_cash', `${startGold} 金按实际采购顺序会被入库台耗尽，严禁虚报 sustainable`);
    assert.equal(fNeg.netGoldPerMin, -4);
    assert.equal(fNeg.autoSellIncomePerMin, 0);
    assert.equal(evaluateOfflineProfitability(sNeg, t0).isLoss, true);
    assert.equal(evaluateOfflineLampHint(sNeg, t0).status, 'locked');

    const m0 = sNeg.money;
    const rep1 = advance(sNeg, 60_000);
    assert.equal(rep1.autoSoldIncome, 0, `${startGold} 金首分钟实账卖弹收入必须为 0`);
    assert.equal(sNeg.money - m0, expectedMin1Delta);
    const rep2 = advance(sNeg, 60_000);
    assert.equal(rep2.batchesCompleted, 0, `${startGold} 金次分钟实账彻底停产`);
    assert.equal(rep2.autoSoldIncome, 0);
  }

  // 对照：10 金即可覆盖首轮 4+6=10 金进入正向循环（+6 金/分）
  const s10 = makeDual(10);
  const f10 = evaluateWorkshopForecast(s10, t0);
  assert.equal(f10.supplyStatus, 'sustainable');
  assert.equal(f10.netGoldPerMin, 6);
  advance(s10, 60_000);
  const m10 = s10.money;
  advance(s10, 60_000);
  assert.equal(s10.money - m10, 6);
});

test('RC9-feedback49-fix3 #7（SD-7885180300 组 3）：混合售卖盈利态严禁底栏误报持续消耗现金，亏损态正常告警', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const buildMixed = (topStaff: number, topSell: boolean, midStaff: number, midSell: boolean) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 2000;
    s.materials = 0;
    s.workers = 6;
    s.proficiency.pistol1 = 300;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressStaff(s, '0,1', 2).ok, true);
    assert.equal(setPressStaff(s, '2,0', topStaff).ok, true);
    assert.equal(setPressStaff(s, '2,1', midStaff).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: topSell }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: midSell }).ok, true);
    return s;
  };

  // 盈利组：2装 + (2,0) 3人直售 + (2,1) 1人入库 -> +36 金/分，入库货值 86，无亏损/烧钱告警
  const sProfit = buildMixed(3, true, 1, false);
  const fProfit = evaluateWorkshopForecast(sProfit, t0);
  assert.equal(fProfit.netGoldPerMin, 36);
  assert.equal(fProfit.stockedValuePerMin, 86);
  const pProfit = evaluateOfflineProfitability(sProfit, t0);
  assert.equal(pProfit.isLoss, false);
  assert.equal(pProfit.stopReason, null, '全局盈利时严禁弹出「已开自动买料但未开自动卖弹，持续消耗现金」');
  const hProfit = evaluateOfflineLampHint(sProfit, t0);
  assert.equal(hProfit.status, 'ok');
  assert.equal(hProfit.workshopStopReason, null);
  const profitDeltas: number[] = [];
  for (let m = 1; m <= 4; m++) {
    const m0 = sProfit.money;
    advance(sProfit, 60_000);
    profitDeltas.push(sProfit.money - m0);
  }
  assert.deepEqual(profitDeltas, [30, 34, 34, 42]);

  // 亏损组：2装 + (2,0) 1人入库 + (2,1) 3人直售 -> -6 金/分，入库货值 128，正常显示持续消耗现金告警
  const sLoss = buildMixed(1, false, 3, true);
  const fLoss = evaluateWorkshopForecast(sLoss, t0);
  assert.equal(fLoss.netGoldPerMin, -6);
  assert.equal(fLoss.stockedValuePerMin, 128);
  const pLoss = evaluateOfflineProfitability(sLoss, t0);
  assert.equal(pLoss.isLoss, true);
  assert.ok(pLoss.stopReason?.includes('持续消耗现金'));
  const hLoss = evaluateOfflineLampHint(sLoss, t0);
  assert.equal(hLoss.status, 'locked');
  const lossDeltas: number[] = [];
  for (let m = 1; m <= 4; m++) {
    const m0 = sLoss.money;
    advance(sLoss, 60_000);
    lossDeltas.push(sLoss.money - m0);
  }
  assert.deepEqual(lossDeltas, [-18, -6, -6, -6]);
});

test('RC9-feedback49-fix4 #7（SD-7885870114 组 1）：灯塔+500料显式区分短期(+76)与长期(工坊−72/账户−71)，1–30分钟实账与离线30m冻结一致', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 19000;
  s.materials = 500;
  s.ammo.pistol1 = 100;
  s.workers = 4;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;

  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);

  // 初始评估：绝不标 sustainable，明确标注 finite_stock，同时呈现短期 +76 与长期工坊 −72 / 账户 −71
  const fInit = evaluateWorkshopForecast(s, t0);
  assert.equal(fInit.supplyStatus, 'finite_stock');
  assert.equal(fInit.isReliableSteadyState, false);
  assert.equal(fInit.shortTermNetGoldPerMin, 76);
  assert.equal(fInit.netGoldPerMin, -72);
  assert.equal(fInit.autoSellIncomePerMin, 8);
  assert.equal(fInit.autoBuyExpensePerMin, 76);
  assert.equal(fInit.wagesPerMin, 4);
  assert.equal(fInit.freeGoldPerMin, 1);
  assert.ok(fInit.supplyNote?.includes('+76') && fInit.supplyNote?.includes('−72') && fInit.supplyNote?.includes('−71'));

  const pInit = evaluateOfflineProfitability(s, t0);
  assert.equal(pInit.isLoss, true);
  assert.equal(pInit.actualCashNetPerMin, -71);

  // 离线 30 分钟触发防亏冻结（保住 19000 金）
  const sOff = deserialize(serialize(s))!;
  const off30 = syncToReal(sOff, t0 + 30 * 60_000);
  assert.equal(off30.offlineFrozenForLoss, true);
  assert.equal(sOff.money, 19000);

  // 1–30 分钟逐分钟实账：第 14 分钟耗尽 500 料，第 15–30 分钟工坊固定卖 8 / 买 76 / 薪 4（工坊 −72，含灯塔账户 −71）
  const sAct = deserialize(serialize(s))!;
  for (let m = 1; m <= 30; m++) {
    const m0 = sAct.money;
    const rep = advance(sAct, 60_000);
    const dm = sAct.money - m0;
    if (m >= 2 && m <= 13) {
      assert.equal(dm, 77, `第 ${m} 分钟库存充足期含灯塔账户应为 +77 金`);
    } else if (m === 14) {
      assert.equal(sAct.materials, 0, '第 14 分钟应耗尽 500 份初始仓料');
    } else if (m >= 15) {
      assert.equal(rep.autoSoldIncome, 8, `第 ${m} 分钟长期实卖应为 8 金`);
      assert.equal(rep.autoSpentMoney, 76, `第 ${m} 分钟长期买料应为 76 金`);
      assert.equal(rep.wagesPaid, 4, `第 ${m} 分钟工资应为 4 金`);
      assert.equal(dm, -71, `第 ${m} 分钟含灯塔账户净流应为 −71 金（工坊 −72）`);
    }
  }

  // 耗尽后读档重评，稳态仍精准为 −72 金/分
  const sAfterReload = deserialize(serialize(sAct))!;
  const fAfter = evaluateWorkshopForecast(sAfterReload, t0);
  assert.equal(fAfter.netGoldPerMin, -72);
  assert.equal(fAfter.autoSellIncomePerMin, 8);
  assert.equal(fAfter.autoBuyExpensePerMin, 76);
});

test('RC9-feedback49-fix4 #7（SD-7885870114 组 2）：10金0料在发薪周期 t=0/58/59s 切开买料，发薪相位实时检出断流并与离线一致', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const buildAtSec = (toggleSec: number) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 10;
    s.materials = 0;
    s.workers = 4;
    s.learned.rifle1 = true;
    s.proficiency.pistol1 = 300;
    s.proficiency.rifle1 = 300;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'rifle1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 3).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: false, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
    if (toggleSec > 0) advance(s, toggleSec * 1000);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
    return s;
  };

  // t=0s：正常维持 +6 金/分，前 5 分钟 [-6, +6, +6, +6, +6]，离线 5 分钟 +18
  const s0 = buildAtSec(0);
  const f0 = evaluateWorkshopForecast(s0, t0);
  assert.equal(f0.supplyStatus, 'sustainable');
  assert.equal(f0.netGoldPerMin, 6);
  const s0Act = deserialize(serialize(s0))!;
  const d0: number[] = [];
  for (let m = 1; m <= 5; m++) {
    const m0 = s0Act.money;
    advance(s0Act, 60_000);
    d0.push(s0Act.money - m0);
  }
  assert.deepEqual(d0, [-6, 6, 6, 6, 6]);
  const s0Off = deserialize(serialize(s0))!;
  const off0 = syncToReal(s0Off, s0Off.lastRealMs + 5 * 60_000);
  assert.equal(off0.offlineFrozenForLoss, false);
  assert.equal(s0Off.money - 10, 18);

  // t=58s 与 t=59s：切开瞬间即识别临近发薪断流（−4 金/分、low_cash），前 5 分钟 [-8, -2, 0, 0, 0]，离线 5 分钟冻结
  for (const sec of [58, 59]) {
    const sx = buildAtSec(sec);
    const fx = evaluateWorkshopForecast(sx, t0);
    assert.equal(fx.supplyStatus, 'low_cash', `t=${sec}s 严禁误报 sustainable`);
    assert.equal(fx.netGoldPerMin, -4);
    assert.ok(fx.supplyNote?.includes('临近发薪'), `t=${sec}s 应明确提示临近发薪扣款导致断流: ${fx.supplyNote}`);
    assert.equal(evaluateOfflineProfitability(sx, t0).isLoss, true);
    assert.equal(evaluateOfflineLampHint(sx, t0).status, 'locked');

    // 重载保持一致
    const sxReload = deserialize(serialize(sx))!;
    assert.equal(evaluateWorkshopForecast(sxReload, t0).supplyStatus, 'low_cash');
    assert.equal(evaluateWorkshopForecast(sxReload, t0).netGoldPerMin, -4);

    const sxAct = deserialize(serialize(sx))!;
    const dx: number[] = [];
    for (let m = 1; m <= 5; m++) {
      const m0 = sxAct.money;
      advance(sxAct, 60_000);
      dx.push(sxAct.money - m0);
    }
    assert.deepEqual(dx, [-8, -2, 0, 0, 0]);

    const sxOff = deserialize(serialize(sx))!;
    const offX = syncToReal(sxOff, sxOff.lastRealMs + 5 * 60_000);
    assert.equal(offX.offlineFrozenForLoss, true);
    assert.equal(sxOff.money, 10);
  }
});

test('RC9-feedback49-fix4 #7（SD-7885870114 组 3 & 相位收敛）：部分直售亏损文案精确区分、盈利组全相位收敛 +36、新档首奖无 −1 误报', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const buildMixed = (topStaff: number, topSell: boolean, midStaff: number, midSell: boolean) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 2000;
    s.materials = 0;
    s.workers = 6;
    s.proficiency.pistol1 = 300;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressStaff(s, '0,1', 2).ok, true);
    assert.equal(setPressStaff(s, '2,0', topStaff).ok, true);
    assert.equal(setPressStaff(s, '2,1', midStaff).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: topSell }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: midSell }).ok, true);
    return s;
  };

  // 部分直售亏损组（−6 金/分）：明确提示「部分机台直售（+128 金/分）不足以覆盖买料与工资」，严禁误称「未开自动卖弹」
  const sLoss = buildMixed(1, false, 3, true);
  const pLoss = evaluateOfflineProfitability(sLoss, t0);
  assert.equal(pLoss.isLoss, true);
  assert.ok(pLoss.stopReason?.includes('部分机台直售（+128 金/分）不足以覆盖买料与工资'));
  assert.ok(!pLoss.stopReason?.includes('未开自动卖弹'));
  const sLossReload = deserialize(serialize(sLoss))!;
  assert.equal(evaluateOfflineProfitability(sLossReload, t0).stopReason, pLoss.stopReason);

  // 盈利组（+36 金/分）：在 0..5000ms 全运行相位与重载下严格收敛为 +36（杜绝 +37/+38 抖动）
  for (let dt = 0; dt <= 5000; dt += 250) {
    const sProf = buildMixed(3, true, 1, false);
    if (dt > 0) advance(sProf, dt);
    const fProf = evaluateWorkshopForecast(sProf, t0);
    assert.equal(Math.round(fProf.netGoldPerMin * 10) / 10, 36, `dt=${dt}ms 下盈利组稳态应严格收敛为 +36`);
    assert.equal(evaluateOfflineProfitability(sProf, t0).stopReason, null);
  }

  // 新档 0 金 2 料运行跨过 9s 首奖（40 金）后开只买不卖：稳态严格为 0 金/分 + low_cash（杜绝 −1 误报）
  for (const dt of [0, 5000, 9000, 12000]) {
    const sNew = newGame(t0);
    sNew.workshop.active = true;
    if (dt > 0) advance(sNew, dt);
    assert.equal(setPressAutomation(sNew, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const fNew = evaluateWorkshopForecast(sNew, t0);
    assert.equal(fNew.netGoldPerMin, 0, `新档 dt=${dt}ms 不应误报 −1`);
    assert.equal(fNew.supplyStatus, 'low_cash');
  }
});

test('RC9-feedback49-fix5 #7（SD-7886753928 组 1）：余 80/42 料库存期保持 +76 且首次归零精确 126s/66s，无灯塔 500 料初始库存期 +76', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const buildStockCase = (withLighthouse: boolean) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 19000;
    s.materials = 500;
    s.ammo.pistol1 = 100;
    s.workers = 4;
    s.proficiency.pistol1 = 300;
    if (withLighthouse) {
      const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
      lh.resourcePoint!.owner = 'player';
      lh.resourcePoint!.lastYieldClockMs = 0;
    }
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
    return s;
  };

  // 有灯塔推进至第 12 分钟初（余 80 料）与第 13 分钟初（余 42 料）
  const sLh = buildStockCase(true);
  for (let m = 1; m <= 11; m++) advance(sLh, 60_000);
  assert.equal(sLh.materials + getTotalQueuedRawMaterials(sLh.workshop), 80);
  const f12 = evaluateWorkshopForecast(sLh, sLh.lastRealMs);
  assert.equal(f12.supplyStatus, 'finite_stock');
  assert.equal(f12.shortTermNetGoldPerMin, 76);
  assert.equal(f12.netGoldPerMin, -72);
  assert.equal(f12.stockRunwaySecs, 126);
  assert.equal(f12.stockRunwayMins, 2);
  assert.match(f12.supplyNote ?? '', /126s/);
  assert.match(f12.supplyNote ?? '', /\+76/);
  assert.match(f12.supplyNote ?? '', /−72/);
  // 重载一致
  const f12Reload = evaluateWorkshopForecast(deserialize(serialize(sLh))!, sLh.lastRealMs);
  assert.equal(f12Reload.shortTermNetGoldPerMin, 76);
  assert.equal(f12Reload.stockRunwaySecs, 126);

  // 第 12 分钟实账 +77（工坊 +76 + 灯塔 +1）
  const m12Start = sLh.money;
  advance(sLh, 60_000);
  assert.equal(sLh.money - m12Start, 77);
  assert.equal(sLh.materials + getTotalQueuedRawMaterials(sLh.workshop), 42);
  const f13 = evaluateWorkshopForecast(sLh, sLh.lastRealMs);
  assert.equal(f13.supplyStatus, 'finite_stock');
  assert.equal(f13.shortTermNetGoldPerMin, 76);
  assert.equal(f13.netGoldPerMin, -72);
  assert.equal(f13.stockRunwaySecs, 66);
  assert.equal(f13.stockRunwayMins, 1);
  assert.match(f13.supplyNote ?? '', /66s/);
  assert.match(f13.supplyNote ?? '', /\+76/);

  // 推进至第 15–30 分钟长期实账（每分钟 −71）及 30m 离线防亏冻结
  advance(sLh, 60_000); // min 13
  advance(sLh, 60_000); // min 14 exhausts
  for (let m = 15; m <= 30; m++) {
    const m0 = sLh.money;
    const rep = advance(sLh, 60_000);
    assert.equal(rep.autoSoldIncome, 8);
    assert.equal(rep.autoSpentMoney, 76);
    assert.equal(rep.wagesPaid, 4);
    assert.equal(sLh.money - m0, -71);
  }
  const sOff = buildStockCase(true);
  const offRep = syncToReal(sOff, t0 + 30 * 60_000, { isOffline: true });
  assert.equal(offRep.offlineFrozenForLoss, true);
  assert.equal(sOff.money, 19000);

  // 对照：无灯塔 500 料初始库存期应准确报 +76（不再因误计买料降为 +36），耗尽后长期 −84
  const sNoLh = buildStockCase(false);
  const fNoLh = evaluateWorkshopForecast(sNoLh, t0);
  assert.equal(fNoLh.supplyStatus, 'finite_stock');
  assert.equal(fNoLh.shortTermNetGoldPerMin, 76);
  assert.equal(fNoLh.netGoldPerMin, -84);
  assert.equal(fNoLh.stockRunwayMins, 13);
});

test('RC9-feedback49-fix5 #7（SD-7886753928 组 2）：t=57s 区分在线遣散续产与离线冻结，3金0料区分代加工回款复产与真停产', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const build2A = (toggleSec: number) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 10;
    s.materials = 0;
    s.workers = 4;
    s.learned.rifle1 = true;
    s.proficiency.pistol1 = 300;
    s.proficiency.rifle1 = 300;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'rifle1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 3).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: false, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
    advance(s, toggleSec * 1000);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
    return s;
  };

  // 2A: t=57s 在线发薪遣散后核心技师仍续产（+33,+75,+75,+70,+75 -> 338），离线因遣散冻结（10）
  const s57 = build2A(57);
  const f57 = evaluateWorkshopForecast(s57, s57.lastRealMs);
  assert.notEqual(f57.supplyStatus, 'low_cash');
  assert.ok(f57.netGoldPerMin > 60, `t=57s 在线续产预计应 >60，实际 ${f57.netGoldPerMin}`);
  assert.equal(f57.isReliableSteadyState, false);
  assert.match(f57.supplyNote ?? '', /遣散/);
  assert.match(f57.supplyNote ?? '', /离线.*冻结/);
  assert.match(f57.supplyNote ?? '', /在线.*续产/);
  assert.equal(evaluateOfflineLampHint(s57, s57.lastRealMs).status, 'locked');
  const s57Act = deserialize(serialize(s57))!;
  const d57: number[] = [];
  for (let m = 1; m <= 5; m++) {
    const m0 = s57Act.money;
    advance(s57Act, 60_000);
    d57.push(s57Act.money - m0);
  }
  assert.deepEqual(d57, [33, 75, 75, 70, 75]);
  assert.equal(s57Act.money, 338);
  const s57Off = deserialize(serialize(s57))!;
  const off57 = syncToReal(s57Off, s57Off.lastRealMs + 5 * 60_000, { isOffline: true });
  assert.equal(off57.offlineFrozenForLoss, true);
  assert.equal(s57Off.money, 10);

  // 对照：t=58s/59s 仍严格识别为真停产（-4 / low_cash / [-8,-2,0,0,0]）
  for (const sec of [58, 59]) {
    const sBad = build2A(sec);
    const fBad = evaluateWorkshopForecast(sBad, sBad.lastRealMs);
    assert.equal(fBad.supplyStatus, 'low_cash');
    assert.equal(fBad.netGoldPerMin, -4);
  }

  // 2B: 3金0料 4计薪，有代加工回款自动复产 vs 无代加工真停产
  const build2B = (withContract: boolean) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 3;
    s.materials = 0;
    s.workers = 4;
    s.proficiency.pistol1 = 300;
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
    if (withContract) s.captain = { kind: 'contract' };
    return s;
  };

  const sCon = build2B(true);
  const fCon = evaluateWorkshopForecast(sCon, t0);
  assert.equal(fCon.supplyStatus, 'sustainable');
  assert.equal(fCon.netGoldPerMin, 76);
  assert.equal(fCon.isReliableSteadyState, false);
  assert.match(fCon.supplyNote ?? '', /暂时资金不足.*代加工回款.*自动复产/);
  const pCon = evaluateOfflineProfitability(sCon, t0);
  assert.equal(pCon.isLoss, false);
  assert.equal(pCon.stopReason, null);
  assert.equal(evaluateOfflineLampHint(sCon, t0).status, 'ok');
  // 重载一致
  assert.equal(evaluateWorkshopForecast(deserialize(serialize(sCon))!, t0).netGoldPerMin, 76);

  const sNoCon = build2B(false);
  const fNoCon = evaluateWorkshopForecast(sNoCon, t0);
  assert.equal(fNoCon.supplyStatus, 'low_cash');
  assert.equal(fNoCon.netGoldPerMin, -4);
  assert.equal(evaluateOfflineProfitability(sNoCon, t0).isLoss, true);
  assert.equal(evaluateOfflineLampHint(sNoCon, t0).status, 'locked');
});

test('RC9-feedback49-fix5 #7（SD-7886753928 组 3）：直售已勾缺料精确报 −94 与缺料零产，严禁误称未开自动卖弹及混淆工资与总净耗', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
  const build3 = (midBuy: boolean, midSell: boolean, topStaff = 1, topSell = false, midStaff = 3) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 2000;
    s.materials = 0;
    s.workers = 6;
    s.proficiency.pistol1 = 300;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 2).ok, true);
    assert.equal(setPressStaff(s, '2,0', topStaff).ok, true);
    assert.equal(setPressStaff(s, '2,1', midStaff).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: topSell }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: midBuy, autoSellAmmo: midSell }).ok, true);
    return s;
  };

  // 1) 直售台关买料留卖弹：卖 0 / 买 88 / 薪 6 -> −94 金/分，精准提示直售缺料零产，绝不含「未开自动卖弹」
  const sStarved = build3(false, true);
  const fStarved = evaluateWorkshopForecast(sStarved, t0);
  assert.equal(fStarved.autoSellIncomePerMin, 0);
  assert.equal(fStarved.autoBuyExpensePerMin, 88);
  assert.equal(fStarved.wagesPerMin, 6);
  assert.equal(fStarved.netGoldPerMin, -94);
  assert.match(fStarved.supplyNote ?? '', /直售机台未开买料且缺料/);
  assert.ok(!(fStarved.supplyNote ?? '').includes('未开自动卖弹'));
  const pStarved = evaluateOfflineProfitability(sStarved, t0);
  assert.equal(pStarved.actualCashNetPerMin, -94);
  assert.equal(pStarved.wagesPerMin, 6);
  assert.match(pStarved.stopReason ?? '', /直售机台未开买料且缺料/);
  assert.match(pStarved.stopReason ?? '', /−94/);
  assert.ok(!(pStarved.stopReason ?? '').includes('未开自动卖弹'));
  // 重载一致
  assert.equal(evaluateOfflineProfitability(deserialize(serialize(sStarved))!, t0).actualCashNetPerMin, -94);

  // 2) 重开中台买料对照：部分直售亏损 −6 金/分
  const sPart = build3(true, true);
  const pPart = evaluateOfflineProfitability(sPart, t0);
  assert.equal(pPart.actualCashNetPerMin, -6);
  assert.match(pPart.stopReason ?? '', /部分机台直售（\+128 金\/分）不足以覆盖买料与工资/);
  assert.ok(!(pPart.stopReason ?? '').includes('未开自动卖弹'));

  // 3) 全关直售对照：真「未开自动卖弹」
  const sNoSell = build3(true, false);
  const pNoSell = evaluateOfflineProfitability(sNoSell, t0);
  assert.equal(pNoSell.actualCashNetPerMin, -134);
  assert.match(pNoSell.stopReason ?? '', /未开自动卖弹/);

  // 4) 混合盈利对照：+36 金/分零误警
  const sProfit = build3(true, false, 3, true, 1);
  assert.equal(evaluateWorkshopForecast(sProfit, t0).netGoldPerMin, 36);
  assert.equal(evaluateOfflineProfitability(sProfit, t0).stopReason, null);
});

test('RC9-feedback49-fix6 #7（SD-7887945075 组 1）：双台全买料库存期收益不消失、耗尽后账户 +1/分、奇数余料区分不足一批与归零', () => {
  const t0 = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();
  const buildCase = (withLighthouse: boolean, p0Buy: boolean, p1Buy: boolean, materials = 500) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 19000;
    s.materials = materials;
    s.ammo.pistol1 = 100;
    s.workers = 4;
    s.proficiency.pistol1 = 300;
    if (withLighthouse) {
      const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
      lh.resourcePoint!.owner = 'player';
      lh.resourcePoint!.lastYieldClockMs = 0;
    }
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: p0Buy, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: p1Buy, autoSellAmmo: true }).ok, true);
    return s;
  };

  // 1A: 有灯塔 + 双台全开买料，第 12 分钟初(80料)与第 13 分钟初(42料)保留库存期 +76（含据点 +77）与精确耗尽倒计时
  const sLh = buildCase(true, true, true, 500);
  for (let m = 1; m <= 11; m++) advance(sLh, 60_000);
  assert.equal(sLh.materials + getTotalQueuedRawMaterials(sLh.workshop), 80);
  const f12 = evaluateWorkshopForecast(sLh, sLh.lastRealMs);
  assert.equal(f12.supplyStatus, 'finite_stock');
  assert.equal(f12.shortTermNetGoldPerMin, 76);
  assert.equal(f12.netGoldPerMin, 0);
  assert.equal(f12.stockRunwaySecs, 126);
  assert.equal(f12.stockDepletedRemainder, 0);
  assert.match(f12.supplyNote ?? '', /126s.*归零/);
  assert.match(f12.supplyNote ?? '', /\+76/);
  assert.match(f12.supplyNote ?? '', /\+77/);
  assert.match(f12.supplyNote ?? '', /账户净 \+1/);
  const p12 = evaluateOfflineProfitability(sLh, sLh.lastRealMs);
  assert.equal(p12.actualCashNetPerMin, 1);
  assert.equal(p12.isLoss, false);
  assert.equal(p12.stopReason, null);

  const m12Start = sLh.money;
  const r12 = advance(sLh, 60_000);
  assert.equal(r12.autoSoldIncome, 80);
  assert.equal(r12.autoSpentMoney, 0);
  assert.equal(r12.wagesPaid, 4);
  assert.equal(sLh.money - m12Start, 77);
  assert.equal(sLh.materials + getTotalQueuedRawMaterials(sLh.workshop), 42);

  const f13 = evaluateWorkshopForecast(sLh, sLh.lastRealMs);
  assert.equal(f13.supplyStatus, 'finite_stock');
  assert.equal(f13.shortTermNetGoldPerMin, 76);
  assert.equal(f13.stockRunwaySecs, 66);
  assert.equal(f13.stockDepletedRemainder, 0);

  // 无灯塔对照：第 12 分钟初(58料)库存期 +76、长期 −4、87s 归零
  const sNoLh = buildCase(false, true, true, 500);
  for (let m = 1; m <= 11; m++) advance(sNoLh, 60_000);
  assert.equal(sNoLh.materials + getTotalQueuedRawMaterials(sNoLh.workshop), 58);
  const fNo12 = evaluateWorkshopForecast(sNoLh, sNoLh.lastRealMs);
  assert.equal(fNo12.supplyStatus, 'finite_stock');
  assert.equal(fNo12.shortTermNetGoldPerMin, 76);
  assert.equal(fNo12.netGoldPerMin, -4);
  assert.equal(fNo12.stockRunwaySecs, 87);

  // 1B: 有灯塔耗尽后连续 15 分钟：在线与离线均为 +15（+1 金/分），绝不误报亏损 −3/分
  advance(sLh, 3 * 60_000);
  assert.equal(sLh.materials, 0);
  const fPost = evaluateWorkshopForecast(sLh, sLh.lastRealMs);
  assert.equal(fPost.supplyStatus, 'sustainable');
  assert.equal(fPost.netGoldPerMin, 0);
  assert.equal(fPost.autoSellIncomePerMin, 80);
  assert.equal(fPost.autoBuyExpensePerMin, 76);
  assert.equal(fPost.wagesPerMin, 4);
  const pPost = evaluateOfflineProfitability(sLh, sLh.lastRealMs);
  assert.equal(pPost.actualCashNetPerMin, 1);
  assert.equal(pPost.isLoss, false);
  assert.equal(pPost.stopReason, null);
  assert.equal(evaluateOfflineLampHint(sLh, sLh.lastRealMs).status, 'ok');

  const sOn = deserialize(serialize(sLh))!;
  const sOff = deserialize(serialize(sLh))!;
  const mPost0 = sOn.money;
  let totSell = 0;
  let totBuy = 0;
  let totWages = 0;
  for (let m = 1; m <= 15; m++) {
    const rep = advance(sOn, 60_000);
    totSell += rep.autoSoldIncome;
    totBuy += rep.autoSpentMoney;
    totWages += rep.wagesPaid;
  }
  assert.equal(totSell, 1200);
  assert.equal(totBuy, 1140);
  assert.equal(totWages, 60);
  assert.equal(sOn.money - mPost0, 15);
  const offRep = syncToReal(sOff, sOff.lastRealMs + 15 * 60_000, { isOffline: true });
  assert.equal(offRep.offlineFrozenForLoss, false);
  assert.equal(sOff.money - mPost0, 15);

  // 1C: 双台均关买料 + 灯塔 + 奇数库存 81 / 43 -> 精确区分「降至不足一批（最低余 1 料，不归零）」
  for (const [oddMat, expectSec] of [
    [81, 123],
    [43, 63],
  ] as const) {
    const sOdd = buildCase(true, false, false, oddMat);
    const fOdd = evaluateWorkshopForecast(sOdd, sOdd.lastRealMs);
    assert.equal(fOdd.supplyStatus, 'finite_stock');
    assert.equal(fOdd.stockRunwaySecs, expectSec);
    assert.equal(fOdd.stockDepletedRemainder, 1);
    assert.match(fOdd.supplyNote ?? '', /不足一批（当前最低余 1 料，观察期内未归零）/);
    assert.ok(!(fOdd.supplyNote ?? '').includes(`${expectSec}s）归零`));
    let minMat = sOdd.materials + getTotalQueuedRawMaterials(sOdd.workshop);
    let firstLt2: number | null = null;
    for (let sec = 1; sec <= 1800; sec++) {
      advance(sOdd, 1000);
      const tot = sOdd.materials + getTotalQueuedRawMaterials(sOdd.workshop);
      if (tot < minMat) minMat = tot;
      if (firstLt2 === null && tot < 2) firstLt2 = sec;
    }
    assert.equal(minMat, 1, `奇数库存 ${oddMat} 30m 逐秒最低余料应恒为 1`);
    assert.equal(firstLt2, expectSec, `奇数库存 ${oddMat} 首次降至不足一批时刻应精确为 ${expectSec}s`);
  }
});

test('RC9-feedback49-fix6 #7（SD-7887945075 组 2）：在产/有余料不再误报代加工复产倒计时，单台直售缺钱不误怪非售卖台', () => {
  const t0 = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();
  const buildSingle = (money: number, materials: number, withContract: boolean) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = money;
    s.materials = materials;
    s.workers = 4;
    s.proficiency.pistol1 = 300;
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
    if (withContract) s.captain = { kind: 'contract' };
    return s;
  };

  // 2A: 3金1料 / 2金1料有代加工：立即开工出货，t=0..10s 绝不显示「约 Xs 后自动复产」
  for (const [money, mat] of [
    [3, 1],
    [2, 1],
  ] as const) {
    const s = buildSingle(money, mat, true);
    assert.equal(evaluateWorkshopForecast(s, s.lastRealMs).supplyNote, null);
    for (let sec = 1; sec <= 10; sec++) {
      advance(s, 1000);
      const wf = evaluateWorkshopForecast(s, s.lastRealMs);
      assert.equal(wf.supplyStatus, 'sustainable', `(${money}g,${mat}m) t=${sec}s 应保持 sustainable`);
      assert.ok(!(wf.supplyNote ?? '').includes('自动复产'), `(${money}g,${mat}m) t=${sec}s 不得误报自动复产倒计时`);
    }
  }

  // 对照：3金0料真等代加工回款，t=0..10s 准确倒计时
  const sWait = buildSingle(3, 0, true);
  assert.match(evaluateWorkshopForecast(sWait, sWait.lastRealMs).supplyNote ?? '', /约 30s.*自动复产/);
  advance(sWait, 8_000);
  assert.match(evaluateWorkshopForecast(sWait, sWait.lastRealMs).supplyNote ?? '', /约 22s.*自动复产/);

  // 2B: 单台直售 0金0料 / 1金0料（无代加工）：绝不误称「非售卖台耗尽资金」
  for (const money of [0, 1]) {
    const sLow = buildSingle(money, 0, false);
    const wfLow = evaluateWorkshopForecast(sLow, sLow.lastRealMs);
    assert.equal(wfLow.supplyStatus, 'low_cash');
    assert.match(wfLow.supplyNote ?? '', /金币不足以补齐首批原料/);
    assert.ok(!(wfLow.supplyNote ?? '').includes('非售卖台'));
  }
});

test('RC9-feedback49-fix6 #7（SD-7887945075 组 3）：直售台无人值守严格区分于缺料与未开自动卖弹，重载与复员一致', () => {
  const t0 = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 2000;
  s.materials = 0;
  s.workers = 6;
  s.proficiency.pistol1 = 300;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 2).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 3).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);

  // 撤空直售台 (2,1) 全部 3 人但保留自动买卖勾选
  assert.equal(setPressStaff(s, '2,1', 0).ok, true);
  const fUn = evaluateWorkshopForecast(s, t0);
  assert.equal(fUn.netGoldPerMin, -94);
  assert.equal(fUn.autoSellIncomePerMin, 0);
  assert.equal(fUn.autoBuyExpensePerMin, 88);
  assert.equal(fUn.wagesPerMin, 6);
  assert.match(fUn.supplyNote ?? '', /直售机台无人值守/);
  assert.ok(!(fUn.supplyNote ?? '').includes('未开自动卖弹'));
  const pUn = evaluateOfflineProfitability(s, t0);
  assert.equal(pUn.actualCashNetPerMin, -94);
  assert.match(pUn.stopReason ?? '', /直售机台无人值守/);
  assert.ok(!(pUn.stopReason ?? '').includes('未开自动卖弹'));

  // 保存重载后口径一致
  const sRel = deserialize(serialize(s))!;
  assert.equal(evaluateWorkshopForecast(sRel, t0).supplyNote, fUn.supplyNote);
  assert.equal(evaluateOfflineProfitability(sRel, t0).stopReason, pUn.stopReason);

  // 恢复 (2,1) 3 人后即时恢复为部分直售亏损 −6 金/分
  assert.equal(setPressStaff(sRel, '2,1', 3).ok, true);
  const fBack = evaluateWorkshopForecast(sRel, t0);
  assert.equal(fBack.netGoldPerMin, -6);
  const pBack = evaluateOfflineProfitability(sRel, t0);
  assert.equal(pBack.actualCashNetPerMin, -6);
  assert.match(pBack.stopReason ?? '', /部分机台直售（\+128 金\/分）不足以覆盖买料与工资/);
});

test('RC9-feedback49-fix7 #7（SD-7888779456 组 1）：双开买料奇数余料 81/43 精确报 129s/69s 补购后归零，双关买料报 123s/63s 不足一批最低余 1', () => {
  const t0 = new Date(2026, 11, 20, 14, 0, 0, 0).getTime();
  const buildCase = (p0Buy: boolean, p1Buy: boolean, materials = 500) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 19000;
    s.materials = materials;
    s.ammo.pistol1 = 100;
    s.workers = 4;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: p0Buy, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: p1Buy, autoSellAmmo: true }).ok, true);
    return s;
  };

  // 热态推进至第 12 分钟初（80 料）与第 13 分钟初（42 料），手购 1 料变为 81 / 43
  const sWarm = buildCase(true, true, 500);
  for (let m = 1; m <= 11; m++) advance(sWarm, 60_000);
  assert.equal(sWarm.materials + getTotalQueuedRawMaterials(sWarm.workshop), 80);
  const f80 = evaluateWorkshopForecast(sWarm, sWarm.lastRealMs);
  assert.equal(f80.stockRunwaySecs, 126);
  assert.equal(f80.stockDepletedRemainder, 0);

  const s81 = deserialize(serialize(sWarm))!;
  s81.materials += 1;
  s81.money -= 2;
  const f81 = evaluateWorkshopForecast(s81, s81.lastRealMs);
  assert.equal(f81.stockRunwaySecs, 129);
  assert.equal(f81.stockDepletedRemainder, 0);
  assert.match(f81.supplyNote ?? '', /129s.*补购后归零/);
  assert.ok(!(f81.supplyNote ?? '').includes('不归零'));
  let first1_81: number | null = null;
  let first0_81: number | null = null;
  for (let sec = 1; sec <= 150; sec++) {
    advance(s81, 1000);
    if (first1_81 === null && s81.materials + getTotalQueuedRawMaterials(s81.workshop) === 1) first1_81 = sec;
    if (first0_81 === null && s81.materials + getTotalQueuedRawMaterials(s81.workshop) === 0) first0_81 = sec;
  }
  assert.equal(first1_81, 126);
  assert.equal(first0_81, 129);

  advance(sWarm, 60_000);
  assert.equal(sWarm.materials + getTotalQueuedRawMaterials(sWarm.workshop), 42);
  const f42 = evaluateWorkshopForecast(sWarm, sWarm.lastRealMs);
  assert.equal(f42.stockRunwaySecs, 66);
  assert.equal(f42.stockDepletedRemainder, 0);

  const s43 = deserialize(serialize(sWarm))!;
  s43.materials += 1;
  s43.money -= 2;
  const f43 = evaluateWorkshopForecast(s43, s43.lastRealMs);
  assert.equal(f43.stockRunwaySecs, 69);
  assert.equal(f43.stockDepletedRemainder, 0);
  assert.match(f43.supplyNote ?? '', /69s.*补购后归零/);
  assert.ok(!(f43.supplyNote ?? '').includes('不归零'));
  let first1_43: number | null = null;
  let first0_43: number | null = null;
  for (let sec = 1; sec <= 90; sec++) {
    advance(s43, 1000);
    if (first1_43 === null && s43.materials + getTotalQueuedRawMaterials(s43.workshop) === 1) first1_43 = sec;
    if (first0_43 === null && s43.materials + getTotalQueuedRawMaterials(s43.workshop) === 0) first0_43 = sec;
  }
  assert.equal(first1_43, 66);
  assert.equal(first0_43, 69);

  // 对照：双关买料 81 / 43 料严格报 123s / 63s 后降至不足一批（最低余 1 料，不归零）
  for (const [oddMat, expectSec] of [
    [81, 123],
    [43, 63],
  ] as const) {
    const sOff = buildCase(false, false, oddMat);
    const fOff = evaluateWorkshopForecast(sOff, sOff.lastRealMs);
    assert.equal(fOff.stockRunwaySecs, expectSec);
    assert.equal(fOff.stockDepletedRemainder, 1);
    assert.match(fOff.supplyNote ?? '', /降至不足一批（当前最低余 1 料，观察期内未归零）/);
  }
});

test('RC9-feedback49-fix7 #7（SD-7888779456 组 2）：账户预估完整计入灯塔+代加工回款，双开(+81/+5)与双关(+81/+1)在线离线与UI一致且零亏损误报', () => {
  const t0 = new Date(2026, 11, 20, 14, 0, 0, 0).getTime();
  const build = (buy: boolean, mat: number, withContract: boolean) => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 19000;
    s.materials = mat;
    s.ammo.pistol1 = 100;
    s.workers = 4;
    s.proficiency.pistol1 = 300;
    if (withContract) s.captain = { kind: 'contract' };
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: buy, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: buy, autoSellAmmo: true }).ok, true);
    return s;
  };

  // 1) 有代加工 + 双开买料：库存期工坊 +76 / 账户 +81；耗尽后工坊 0 / 账户 +5
  const sBuyStock = build(true, 80, true);
  const fBuyStock = evaluateWorkshopForecast(sBuyStock, t0);
  assert.equal(fBuyStock.contractGoldPerMin, 4);
  assert.equal(fBuyStock.shortTermNetGoldPerMin, 76);
  assert.equal(fBuyStock.netGoldPerMin, 0);
  assert.match(fBuyStock.supplyNote ?? '', /含据点\+代加工账户 \+81/);
  assert.match(fBuyStock.supplyNote ?? '', /账户净 \+5/);
  assert.equal(evaluateOfflineProfitability(sBuyStock, t0).actualCashNetPerMin, 5);
  assert.equal(evaluateOfflineProfitability(sBuyStock, t0).isLoss, false);

  const sBuyDep = build(true, 0, true);
  assert.equal(evaluateWorkshopForecast(sBuyDep, t0).netGoldPerMin, 0);
  assert.equal(evaluateWorkshopForecast(sBuyDep, t0).contractGoldPerMin, 4);
  assert.equal(evaluateOfflineProfitability(sBuyDep, t0).actualCashNetPerMin, 5);
  assert.equal(evaluateOfflineProfitability(sBuyDep, t0).isLoss, false);

  // 2) 有代加工 + 双关买料：公平轮询下两台交替获得免费灯塔供料（SD-8064496973 #1 修复直售偏斜饿死）
  //    库存期工坊 +76 / 账户 +81；耗尽后工坊 0 / 账户 +5（绝不误报亏损，在线离线预估完全一致）
  const sNoBuyStock = build(false, 80, true);
  const fNoBuyStock = evaluateWorkshopForecast(sNoBuyStock, t0);
  assert.match(fNoBuyStock.supplyNote ?? '', /含据点\+代加工账户 \+81/);
  assert.match(fNoBuyStock.supplyNote ?? '', /账户净 \+5/);
  assert.equal(evaluateOfflineProfitability(sNoBuyStock, t0).actualCashNetPerMin, 5);
  assert.equal(evaluateOfflineProfitability(sNoBuyStock, t0).isLoss, false);

  const sNoBuyDep = build(false, 0, true);
  const fNoBuyDep = evaluateWorkshopForecast(sNoBuyDep, t0);
  assert.equal(fNoBuyDep.netGoldPerMin, 0);
  assert.match(fNoBuyDep.supplyNote ?? '', /含据点\+代加工 \+5 金\/分，账户净 \+5 金\/分/);
  const pNoBuyDep = evaluateOfflineProfitability(sNoBuyDep, t0);
  assert.equal(pNoBuyDep.actualCashNetPerMin, 5);
  assert.equal(pNoBuyDep.isLoss, false);
  assert.equal(evaluateOfflineLampHint(sNoBuyDep, t0).workshopIsLoss, false);

  const sOn = deserialize(serialize(sNoBuyDep))!;
  const sOff = deserialize(serialize(sNoBuyDep))!;
  const m0 = sOn.money;
  for (let m = 1; m <= 15; m++) advance(sOn, 60_000);
  assert.equal(sOn.money - m0, 71);
  const offRep = syncToReal(sOff, sOff.lastRealMs + 15 * 60_000, { isOffline: true });
  assert.equal(offRep.offlineFrozenForLoss, false);
  assert.equal(sOff.money - m0, 71);

  // 3) 无代加工对照：公平轮询下双开 +77/+1，双关耗尽后账户 +1（不再因偏斜饿死直售台误报 −3）
  const sCtrlBuy = build(true, 80, false);
  assert.equal(evaluateWorkshopForecast(sCtrlBuy, t0).contractGoldPerMin, 0);
  assert.match(evaluateWorkshopForecast(sCtrlBuy, t0).supplyNote ?? '', /含据点账户 \+77/);
  assert.equal(evaluateOfflineProfitability(sCtrlBuy, t0).actualCashNetPerMin, 1);

  const sCtrlNoBuy = build(false, 0, false);
  assert.equal(evaluateOfflineProfitability(sCtrlNoBuy, t0).actualCashNetPerMin, 1);
});

test('RC9-feedback49-fix7 #7（SD-7888779456 组 3）：直售台旋转出料口或收回(3,1)输送带断路时提示检查出料方向及输送带，绝不误报未开自动卖弹', () => {
  const t0 = new Date(2026, 11, 20, 14, 0, 0, 0).getTime();
  const buildMixed = () => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 2000;
    s.materials = 0;
    s.workers = 6;
    s.proficiency.pistol1 = 300;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 2).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 3).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
    return s;
  };

  // 1) 旋转 (2,1) 出料口东→南导致断路：提示检查出料方向及输送带，严禁误报「未开自动卖弹」，重载一致，复原后回到 +128 / −6
  const sRot = buildMixed();
  assert.equal(rotateWorkshopCell(sRot, '2,1').ok, true);
  const fRot = evaluateWorkshopForecast(sRot, t0);
  assert.equal(fRot.netGoldPerMin, -94);
  assert.match(fRot.supplyNote ?? '', /直售机台断路.*出料方向及输送带/);
  assert.ok(!(fRot.supplyNote ?? '').includes('未开自动卖弹'));
  const pRot = evaluateOfflineProfitability(sRot, t0);
  assert.match(pRot.stopReason ?? '', /直售机台断路.*出料方向及输送带/);
  assert.ok(!(pRot.stopReason ?? '').includes('未开自动卖弹'));
  const sRotRel = deserialize(serialize(sRot))!;
  assert.equal(evaluateOfflineProfitability(sRotRel, t0).stopReason, pRot.stopReason);
  for (let i = 0; i < 3; i++) assert.equal(rotateWorkshopCell(sRotRel, '2,1').ok, true);
  assert.equal(evaluateWorkshopForecast(sRotRel, t0).autoSellIncomePerMin, 128);
  assert.equal(evaluateWorkshopForecast(sRotRel, t0).netGoldPerMin, -6);

  // 2) 收回 (3,1) 出料输送带导致断路：同样精准提示断路，重载一致，补回输送带后回到 +128 / −6
  const sBelt = buildMixed();
  assert.equal(removeWorkshopCell(sBelt, '3,1').ok, true);
  const fBelt = evaluateWorkshopForecast(sBelt, t0);
  assert.equal(fBelt.netGoldPerMin, -94);
  assert.match(fBelt.supplyNote ?? '', /直售机台断路.*出料方向及输送带/);
  assert.ok(!(fBelt.supplyNote ?? '').includes('未开自动卖弹'));
  const pBelt = evaluateOfflineProfitability(sBelt, t0);
  assert.match(pBelt.stopReason ?? '', /直售机台断路.*出料方向及输送带/);
  assert.ok(!(pBelt.stopReason ?? '').includes('未开自动卖弹'));
  const sBeltRel = deserialize(serialize(sBelt))!;
  assert.equal(evaluateOfflineProfitability(sBeltRel, t0).stopReason, pBelt.stopReason);
  assert.equal(placeWorkshopCell(sBeltRel, '3,1', 'belt', 0).ok, true);
  assert.equal(evaluateWorkshopForecast(sBeltRel, t0).autoSellIncomePerMin, 128);
  assert.equal(evaluateWorkshopForecast(sBeltRel, t0).netGoldPerMin, -6);
});

test('RC9-feedback49-fix8 #7（SD-7889554084 组 1）：双开 189/191/193/203 料精确报不足一批与补购归零且 203→187 连续不跳变，双关 191 料有限观察不写永不归零', () => {
  const t0 = new Date(2026, 11, 20, 14, 0, 0, 0).getTime();
  const sWarm = newGame(t0);
  sWarm.workshop.active = true;
  sWarm.flags.firstAmmoTaskPaid = true;
  sWarm.money = 19000;
  sWarm.materials = 500;
  sWarm.ammo.pistol1 = 100;
  sWarm.workers = 4;
  sWarm.proficiency.pistol1 = 300;
  const lh = sWarm.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(sWarm, '1,1').ok, true);
  assert.equal(placeWorkshopCell(sWarm, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(sWarm, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(sWarm, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(sWarm, '0,1', 1).ok, true);
  assert.equal(setPressStaff(sWarm, '2,0', 1).ok, true);
  assert.equal(setPressStaff(sWarm, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(sWarm, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(sWarm, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 11; m++) advance(sWarm, 60_000);
  assert.equal(sWarm.materials + getTotalQueuedRawMaterials(sWarm.workshop), 80);

  // 1) 双开买料：189/191/193/203 料均精确命中首次不足一批与首次补购归零，绝不误报未归零
  for (const [targetMat, expectLt2, expectZero] of [
    [189, 294, 297],
    [191, 297, 303],
    [193, 303, 306],
    [203, 318, 321],
  ] as const) {
    const s = deserialize(serialize(sWarm))!;
    const add = targetMat - (s.materials + getTotalQueuedRawMaterials(s.workshop));
    s.materials += add;
    s.money -= add * 2;
    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    assert.equal(f.supplyStatus, 'finite_stock');
    assert.equal(f.stockRunwaySecs, expectZero, `mat=${targetMat} 首次归零应为 ${expectZero}s`);
    assert.equal(f.stockDepletedRemainder, 0);
    assert.match(f.supplyNote ?? '', new RegExp(`约 ${expectLt2}s 降至不足一批.*（${expectZero}s）补购后归零`));
    assert.ok(!(f.supplyNote ?? '').includes('未归零'));
    assert.ok(!(f.supplyNote ?? '').includes('永不归零'));
  }

  // 2) 203 料连续运行穿过 191 料：倒计时逐秒连续递减，无口径翻转
  const sCont = deserialize(serialize(sWarm))!;
  sCont.materials = 203;
  let prevSecs = 9999;
  for (let sec = 0; sec <= 26; sec++) {
    if (sec > 0) advance(sCont, 1000);
    const f = evaluateWorkshopForecast(sCont, sCont.lastRealMs);
    assert.equal(f.stockDepletedRemainder, 0);
    assert.ok((f.stockRunwaySecs ?? 0) < prevSecs, `sec=${sec} 倒计时应单调递减`);
    assert.ok(!(f.supplyNote ?? '').includes('未归零'));
    prevSecs = f.stockRunwaySecs!;
  }

  // 3) 双关买料 191 料对照：1000s 实跑最低余 1 料，文案限定「观察期内未归零」，绝不写「永不归零」
  const sOff = deserialize(serialize(sWarm))!;
  assert.equal(setPressAutomation(sOff, '2,0', { autoBuyMaterials: false, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(sOff, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
  sOff.materials = 191 - getTotalQueuedRawMaterials(sOff.workshop);
  const fOff = evaluateWorkshopForecast(sOff, sOff.lastRealMs);
  assert.equal(fOff.stockRunwaySecs, 297);
  assert.equal(fOff.stockDepletedRemainder, 1);
  assert.match(fOff.supplyNote ?? '', /降至不足一批（当前最低余 1 料，观察期内未归零）/);
  assert.ok(!(fOff.supplyNote ?? '').includes('永不归零'));
  let minMat = sOff.materials + getTotalQueuedRawMaterials(sOff.workshop);
  for (let sec = 1; sec <= 1000; sec++) {
    advance(sOff, 1000);
    const tot = sOff.materials + getTotalQueuedRawMaterials(sOff.workshop);
    if (tot < minMat) minMat = tot;
  }
  assert.equal(minMat, 1);
});

test('RC9-feedback49-fix8 #7（SD-7889554084 组 2）：双关买料+双据点免费供料 42/44/46/48 料报含据点免费供料归零，严禁误写补购后归零且买料支出为 0', () => {
  const t0 = new Date(2026, 11, 20, 14, 0, 0, 0).getTime();
  const sWarm = newGame(t0);
  sWarm.workshop.active = true;
  sWarm.flags.firstAmmoTaskPaid = true;
  sWarm.money = 19000;
  sWarm.materials = 500;
  sWarm.ammo.pistol1 = 100;
  sWarm.workers = 4;
  sWarm.proficiency.pistol1 = 300;
  const lh = sWarm.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(sWarm, '1,1').ok, true);
  assert.equal(placeWorkshopCell(sWarm, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(sWarm, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(sWarm, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(sWarm, '0,1', 1).ok, true);
  assert.equal(setPressStaff(sWarm, '2,0', 1).ok, true);
  assert.equal(setPressStaff(sWarm, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(sWarm, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(sWarm, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(sWarm, 60_000);
  assert.equal(sWarm.materials + getTotalQueuedRawMaterials(sWarm.workshop), 42);
  const lhClock = sWarm.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!.resourcePoint!.lastYieldClockMs!;

  for (const [mat, expectLt2, expectZero] of [
    [42, 69, 126],
    [44, 72, 126],
    [46, 75, 126],
    [48, 78, 126],
  ] as const) {
    const s = deserialize(serialize(sWarm))!;
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: false, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
    const rp2 = s.world.tiles.find((t) => t.id === '3,2')!;
    rp2.resourcePoint!.owner = 'player';
    rp2.resourcePoint!.lastYieldClockMs = lhClock;
    s.materials = mat - getTotalQueuedRawMaterials(s.workshop);

    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    assert.equal(f.supplyStatus, 'finite_stock');
    assert.equal(f.autoBuyExpensePerMin, 0);
    assert.equal(f.stockRunwaySecs, expectZero);
    assert.equal(f.stockDepletedRemainder, 0);
    assert.match(f.supplyNote ?? '', new RegExp(`（含据点免费供料）约 2\\.1 分钟（${expectZero}s）归零`));
    assert.ok(!(f.supplyNote ?? '').includes('补购后归零'), `mat=${mat} 双关买料严禁出现补购后归零`);

    let firstLt2: number | null = null;
    let firstZero: number | null = null;
    let totalSpent = 0;
    for (let sec = 1; sec <= 150; sec++) {
      const rep = advance(s, 1000);
      totalSpent += rep.autoSpentMoney;
      if (firstLt2 === null && s.materials + getTotalQueuedRawMaterials(s.workshop) < 2) firstLt2 = sec;
      if (firstZero === null && s.materials + getTotalQueuedRawMaterials(s.workshop) === 0) firstZero = sec;
    }
    assert.equal(totalSpent, 0);
    assert.equal(firstLt2, expectLt2);
    assert.equal(firstZero, expectZero);
  }
});

test('RC9-feedback49-fix8 #7（SD-7889554084 组 3）：329 金 4 人双入库区分遣散前(−80/−79)与第 5 分钟(300s)首次欠薪遣散 2 人，不误报 60s 后遣散', () => {
  const t0 = new Date(2026, 11, 20, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 19000;
  s.materials = 500;
  s.ammo.pistol1 = 100;
  s.workers = 4;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(s, 60_000);
  s.money = 19916;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  for (let m = 1; m <= 249; m++) advance(s, 60_000);
  assert.equal(s.money, 329);
  assert.equal(s.materials, 0);
  assert.equal(s.workers, 4);

  const f = evaluateWorkshopForecast(s, s.lastRealMs);
  assert.equal(f.netGoldPerMin, -80);
  assert.equal(f.autoBuyExpensePerMin, 76);
  assert.equal(f.wagesPerMin, 4);
  assert.match(f.supplyNote ?? '', /遣散前全员在岗工坊 −80 金\/分（含据点账户 −79 金\/分）/);
  assert.match(f.supplyNote ?? '', /约 5 分钟（300s）后首次欠薪遣散 2 人（降至 2 人）/);
  assert.ok(!(f.supplyNote ?? '').includes('60s 后'), '严禁把下一次发薪倒计时 60s 误报为首次遣散');

  const p = evaluateOfflineProfitability(s, s.lastRealMs);
  assert.equal(p.actualCashNetPerMin, -79);
  assert.equal(p.isLoss, true);

  // 逐分钟实账校验：第 1–4 分钟全员 4 人净耗 −79，第 5 分钟首次欠薪遣散至 2 人，第 6 分钟降至 1 人
  const sAct = deserialize(serialize(s))!;
  for (let m = 1; m <= 4; m++) {
    const m0 = sAct.money;
    const rep = advance(sAct, 60_000);
    assert.equal(rep.autoSpentMoney, 76);
    assert.equal(rep.wagesPaid, 4);
    assert.equal(sAct.money - m0, -79);
    assert.equal(sAct.workers, 4);
  }
  const r5 = advance(sAct, 60_000);
  assert.equal(r5.autoSpentMoney, 12);
  assert.equal(r5.wagesPaid, 2);
  assert.equal(sAct.money, 0);
  assert.equal(sAct.workers, 2);
  const r6 = advance(sAct, 60_000);
  assert.equal(r6.wagesPaid, 1);
  assert.equal(sAct.workers, 1);
});

test('RC9-feedback49-fix9 #7（SD-7905692864 组 1）：双据点错时免费供料（延后 10/15/20/30s）精确报 56/51/46/36s 归零且付费采购为 0，保留 42 料同步 126s 对照', () => {
  const t0 = new Date(2026, 11, 21, 10, 0, 0, 0).getTime();
  const sWarm = newGame(t0);
  sWarm.workshop.active = true;
  sWarm.flags.firstAmmoTaskPaid = true;
  sWarm.money = 19000;
  sWarm.materials = 500;
  sWarm.ammo.pistol1 = 100;
  sWarm.workers = 4;
  sWarm.proficiency.pistol1 = 300;
  const lh = sWarm.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(sWarm, '1,1').ok, true);
  assert.equal(placeWorkshopCell(sWarm, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(sWarm, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(sWarm, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(sWarm, '0,1', 1).ok, true);
  assert.equal(setPressStaff(sWarm, '2,0', 1).ok, true);
  assert.equal(setPressStaff(sWarm, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(sWarm, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(sWarm, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(sWarm, 60_000);
  assert.equal(sWarm.materials + getTotalQueuedRawMaterials(sWarm.workshop), 42);

  for (const [delaySec, expectZeroSec] of [
    [0, 126],
    [10, 56],
    [15, 51],
    [20, 46],
    [30, 36],
  ] as const) {
    const s = deserialize(serialize(sWarm))!;
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: false, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
    if (delaySec > 0) advance(s, delaySec * 1000);
    const rp2 = s.world.tiles.find((t) => t.id === '3,2')!;
    rp2.resourcePoint!.owner = 'player';
    rp2.resourcePoint!.lastYieldClockMs = s.clockMs;

    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    assert.equal(f.supplyStatus, 'finite_stock');
    assert.equal(f.autoBuyExpensePerMin, 0);
    assert.equal(f.stockRunwaySecs, expectZeroSec, `delay=${delaySec}s 预报归零应为 ${expectZeroSec}s`);
    assert.equal(f.stockDepletedRemainder, 0);
    assert.match(f.supplyNote ?? '', new RegExp(`（含据点免费供料）.*（${expectZeroSec}s）归零`));
    assert.ok(!(f.supplyNote ?? '').includes('补购后归零'));

    const sAct = deserialize(serialize(s))!;
    let firstZero: number | null = null;
    let totalSpent = 0;
    for (let sec = 1; sec <= 150; sec++) {
      const rep = advance(sAct, 1000);
      totalSpent += rep.autoSpentMoney;
      if (firstZero === null && sAct.materials + getTotalQueuedRawMaterials(sAct.workshop) === 0) {
        firstZero = sec;
        break;
      }
    }
    assert.equal(totalSpent, 0);
    assert.equal(firstZero, expectZeroSec, `delay=${delaySec}s 实测归零应为 ${expectZeroSec}s`);
  }
});

test('RC9-feedback49-fix9 #7（SD-7905692864 组 2）：329 金双入库第 299s 精确报遣散 2 人、第 360s 起精确报工坊 −1 / 账户 0 且刷新完全一致', () => {
  const t0 = new Date(2026, 11, 21, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 19000;
  s.materials = 500;
  s.ammo.pistol1 = 100;
  s.workers = 4;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(s, 60_000);
  s.money = 19916;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  for (let m = 1; m <= 249; m++) advance(s, 60_000);
  assert.equal(s.money, 329);
  assert.equal(s.materials, 0);
  assert.equal(s.workers, 4);

  // t=0s：遣散前 −80 / −79，300s 遣散 2 人，遣散后工坊 −1（账户 0），绝不再误报 −62
  const f0 = evaluateWorkshopForecast(s, s.lastRealMs);
  assert.equal(f0.netGoldPerMin, -80);
  assert.equal(evaluateOfflineProfitability(s, s.lastRealMs).actualCashNetPerMin, -79);
  assert.match(f0.supplyNote ?? '', /约 5 分钟（300s）后首次欠薪遣散 2 人（降至 2 人），遣散后工坊 −1 金\/分（含据点账户 0 金\/分）/);
  assert.ok(!(f0.supplyNote ?? '').includes('−62'));

  // t=299s：临近发薪精确报遣散 2 名（严禁改报 3 名）
  advance(s, 299_000);
  assert.equal(s.workers, 4);
  const f299 = evaluateWorkshopForecast(s, s.lastRealMs);
  assert.match(f299.supplyNote ?? '', /1s 后扣薪 4 金.*将欠薪遣散 2 名雇佣工/);
  assert.ok(!(f299.supplyNote ?? '').includes('遣散 3 名'));
  assert.equal(f299.netGoldPerMin, -1);
  assert.equal(evaluateOfflineProfitability(s, s.lastRealMs).actualCashNetPerMin, 0);
  const s299Rel = deserialize(serialize(s))!;
  assert.equal(evaluateWorkshopForecast(s299Rel, s299Rel.lastRealMs).supplyNote, f299.supplyNote);

  // t=300s：实际从 4 人降至 2 人
  advance(s, 1_000);
  assert.equal(s.workers, 2);
  assert.equal(s.money, 0);
  const f300 = evaluateWorkshopForecast(s, s.lastRealMs);
  assert.match(f300.supplyNote ?? '', /将欠薪遣散 1 名雇佣工/);
  assert.equal(f300.netGoldPerMin, -1);
  assert.equal(evaluateOfflineProfitability(s, s.lastRealMs).actualCashNetPerMin, 0);

  // t=360s（第 6 分钟起）：自动买料已停止，工坊 −1 金/分（买料 0 / 工资 1），账户净 0 金/分，绝不误报 −77 / −80
  advance(s, 60_000);
  assert.equal(s.workers, 1);
  assert.equal(s.money, 0);
  const f360 = evaluateWorkshopForecast(s, s.lastRealMs);
  assert.equal(f360.autoBuyExpensePerMin, 0);
  assert.equal(f360.wagesPerMin, 1);
  assert.equal(f360.netGoldPerMin, -1);
  assert.match(f360.supplyNote ?? '', /资金不足已停止自动买料.*工坊 −1 金\/分.*账户净 0 金\/分/);
  const p360 = evaluateOfflineProfitability(s, s.lastRealMs);
  assert.equal(p360.actualCashNetPerMin, 0);
  const s360Rel = deserialize(serialize(s))!;
  assert.equal(evaluateWorkshopForecast(s360Rel, s360Rel.lastRealMs).netGoldPerMin, -1);
  assert.equal(evaluateOfflineProfitability(s360Rel, s360Rel.lastRealMs).actualCashNetPerMin, 0);

  // 第 7–9 分钟逐分钟实账校验：采购 0 / 工资 1 / 余额 0→0 / 员工恒为 1
  for (let m = 7; m <= 9; m++) {
    const rep = advance(s, 60_000);
    assert.equal(rep.autoSpentMoney, 0);
    assert.equal(rep.wagesPaid, 1);
    assert.equal(s.money, 0);
    assert.equal(s.workers, 1);
  }
});

test('RC9-feedback49-fix10 #7（SD-7906821456 组 1）：329 金 4 人双入库第 9–239 秒全节点维持 −80/−79 与正常采购，绝不提前报停购或 −4/−3，刷新完全一致', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 19000;
  s.materials = 500;
  s.ammo.pistol1 = 100;
  s.workers = 4;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(s, 60_000);
  s.money = 19916;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  for (let m = 1; m <= 249; m++) advance(s, 60_000);
  assert.equal(s.money, 329);

  let cur = 0;
  for (const targetSec of [0, 9, 10, 60, 120, 180, 239]) {
    if (targetSec > cur) advance(s, (targetSec - cur) * 1000);
    cur = targetSec;
    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    const p = evaluateOfflineProfitability(s, s.lastRealMs);
    assert.equal(f.netGoldPerMin, -80, `t=${targetSec}s 工坊应维持 −80`);
    assert.equal(f.autoBuyExpensePerMin, 76, `t=${targetSec}s 买料应维持 76`);
    assert.equal(f.wagesPerMin, 4);
    assert.equal(p.actualCashNetPerMin, -79, `t=${targetSec}s 账户应维持 −79`);
    assert.ok(!(f.supplyNote ?? '').includes('已停止自动买料'), `t=${targetSec}s 严禁提前报停止买料`);
    const sRel = deserialize(serialize(s))!;
    assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).netGoldPerMin, -80);
    assert.equal(evaluateOfflineProfitability(sRel, sRel.lastRealMs).actualCashNetPerMin, -79);
  }
});

test('RC9-feedback49-fix10 #7（SD-7906821456 组 2）：双据点错时（10/15/20/30s）暖机后长期现金流精确报工坊 0 / 账户 +1（20m 在线=离线=+20），同步对照 +4/+5（+100）', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const sWarm = newGame(t0);
  sWarm.workshop.active = true;
  sWarm.flags.firstAmmoTaskPaid = true;
  sWarm.money = 19000;
  sWarm.materials = 500;
  sWarm.ammo.pistol1 = 100;
  sWarm.workers = 4;
  sWarm.proficiency.pistol1 = 300;
  const lh = sWarm.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(sWarm, '1,1').ok, true);
  assert.equal(placeWorkshopCell(sWarm, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(sWarm, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(sWarm, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(sWarm, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(sWarm, '0,1', 1).ok, true);
  assert.equal(setPressStaff(sWarm, '2,0', 1).ok, true);
  assert.equal(setPressStaff(sWarm, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(sWarm, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(sWarm, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(sWarm, 60_000);
  assert.equal(sWarm.materials + getTotalQueuedRawMaterials(sWarm.workshop), 42);

  // 公平轮询下（SD-8064496973 #1 修复直售偏斜饿死），全相位双据点稳态一致收敛至工坊 +6 / 账户 +7（20m +140 金、售 200 金）
  for (const [delaySec, expectZero, expectWfNet, expectAcctNet, expect20mDelta, expect20mSold] of [
    [0, 126, 6, 7, 140, 200],
    [10, 56, 6, 7, 140, 200],
    [15, 51, 6, 7, 140, 200],
    [20, 46, 6, 7, 140, 200],
    [30, 36, 6, 7, 140, 200],
  ] as const) {
    const s = deserialize(serialize(sWarm))!;
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: false, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);
    if (delaySec > 0) advance(s, delaySec * 1000);
    const rp2 = s.world.tiles.find((t) => t.id === '3,2')!;
    rp2.resourcePoint!.owner = 'player';
    rp2.resourcePoint!.lastYieldClockMs = s.clockMs;

    assert.equal(evaluateWorkshopForecast(s, s.lastRealMs).stockRunwaySecs, expectZero);
    advance(s, 10 * 60_000);

    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    const p = evaluateOfflineProfitability(s, s.lastRealMs);
    assert.equal(f.netGoldPerMin, expectWfNet, `delay=${delaySec}s 稳态工坊应为 ${expectWfNet}`);
    assert.equal(p.actualCashNetPerMin, expectAcctNet, `delay=${delaySec}s 稳态账户应为 ${expectAcctNet}`);

    const sOn = deserialize(serialize(s))!;
    const sOff = deserialize(serialize(s))!;
    const m0 = sOn.money;
    let sold = 0;
    let wages = 0;
    for (let m = 1; m <= 20; m++) {
      const rep = advance(sOn, 60_000);
      sold += rep.autoSoldIncome;
      wages += rep.wagesPaid;
    }
    assert.equal(sold, expect20mSold);
    assert.equal(wages, 80);
    assert.equal(sOn.money - m0, expect20mDelta);

    const offRep = syncToReal(sOff, sOff.lastRealMs + 20 * 60_000, { isOffline: true });
    assert.equal(offRep.offlineFrozenForLoss, false);
    assert.equal(sOff.money - m0, expect20mDelta);
  }
});

test('RC9-feedback49-fix10 #7（SD-7906821456 组 3）：13 金转代加工保留 3 雇工，0 金与 2 金及全周期起点均稳定报工坊 −5 / 账户 0（20m 实账买 40 / 薪 60 / 净 0 / 入库 360 发）', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 19000;
  s.materials = 500;
  s.ammo.pistol1 = 100;
  s.workers = 4;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(s, 60_000);
  s.money = 19916;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  for (let m = 1; m <= 249; m++) advance(s, 60_000);
  advance(s, 4 * 60_000);
  assert.equal(s.money, 13);
  s.captain = { kind: 'contract' };
  advance(s, 120_000);
  assert.equal(s.workers, 3);
  assert.equal(s.money, 0);

  for (const [offsetSec, expectGold] of [
    [0, 0],
    [30, 2],
    [60, 2],
    [90, 0],
  ] as const) {
    const sc = deserialize(serialize(s))!;
    if (offsetSec > 0) advance(sc, offsetSec * 1000);
    assert.equal(sc.money, expectGold);
    const f = evaluateWorkshopForecast(sc, sc.lastRealMs);
    const p = evaluateOfflineProfitability(sc, sc.lastRealMs);
    assert.equal(f.autoBuyExpensePerMin, 2);
    assert.equal(f.wagesPerMin, 3);
    assert.equal(f.netGoldPerMin, -5);
    assert.equal(f.roundsPerMin.pistol1, 18);
    assert.equal(p.actualCashNetPerMin, 0);
    assert.equal(p.isLoss, false);
    assert.match(f.supplyNote ?? '', new RegExp(`即时余额 ${expectGold} 金暂不足单批采购.*长期现金约束循环稳态工坊 −5 金/分.*账户净 0 金/分`));

    const sAct = deserialize(serialize(sc))!;
    const m0 = sAct.money;
    const a0 = sAct.ammo.pistol1;
    let buy = 0;
    let wages = 0;
    for (let m = 1; m <= 20; m++) {
      const rep = advance(sAct, 60_000);
      buy += rep.autoSpentMoney;
      wages += rep.wagesPaid;
    }
    assert.equal(buy, 40);
    assert.equal(wages, 60);
    assert.equal(sAct.money - m0, 0);
    assert.equal(sAct.ammo.pistol1 - a0, 360);
    assert.equal(sAct.workers, 3);
  }
});

test('RC9-feedback49-fix11 #7（SD-7908211674 组 1）：329 金 240s→13 金转代加工，入口报遣散后工坊 −5 / 账户 0；t=29s→30s 按据点免费供料 31s→30s 单调倒计时不重置并标注 61s/60s 首次付费采购', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 19000;
  s.materials = 500;
  s.ammo.pistol1 = 100;
  s.workers = 4;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(s, 60_000);
  s.money = 19916;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  for (let m = 1; m <= 249; m++) advance(s, 60_000);
  advance(s, 4 * 60_000);
  assert.equal(s.money, 13);
  s.captain = { kind: 'contract' };

  // 1A: 入口 t=0s 精确报 120s 遣散 4→3 人，且遣散后为 2 分钟交替均值 工坊 −5 / 账户 0（不再误报 +2）
  const f0 = evaluateWorkshopForecast(s, s.lastRealMs);
  assert.match(
    f0.supplyNote ?? '',
    /约 2 分钟（120s）后首次欠薪遣散 1 人（降至 3 人），遣散后工坊 −5 金\/分（含据点\+代加工账户 0 金\/分）/,
  );

  // 1B: t=29s (1金0料) 与 t=30s (3金0料) 单调倒计时 31s→30s（按 60s 据点免费供料开工，61s→60s 首次付费采购），绝不报约 1s 后复产
  const s29 = deserialize(serialize(s))!;
  advance(s29, 29_000);
  assert.equal(s29.money, 1);
  assert.equal(s29.materials, 0);
  assert.equal(s29.ammo.pistol1, 62320);
  const f29 = evaluateWorkshopForecast(s29, s29.lastRealMs);
  assert.match(f29.supplyNote ?? '', /待据点免费供料（约 31s）后自动复产（约 61s 后首次付费采购）/);
  assert.ok(!(f29.supplyNote ?? '').includes('约 1s'));

  const s30 = deserialize(serialize(s))!;
  advance(s30, 30_000);
  assert.equal(s30.money, 3);
  assert.equal(s30.materials, 0);
  assert.equal(s30.ammo.pistol1, 62320);
  const f30 = evaluateWorkshopForecast(s30, s30.lastRealMs);
  assert.match(f30.supplyNote ?? '', /待据点免费供料（约 30s）后自动复产（约 60s 后首次付费采购）/);

  // 实机时间轴核验：60s 免费供料开工、66s 首批入库 62332、90s 首次付费采购余额归零
  const s66 = deserialize(serialize(s))!;
  advance(s66, 66_000);
  assert.equal(s66.ammo.pistol1, 62332);
  const s90 = deserialize(serialize(s))!;
  advance(s90, 90_000);
  assert.equal(s90.money, 0);
});

test('RC9-feedback49-fix11 #7（SD-7908211674 组 2）：1 雇工 4 金双据点双买入库，sec=0/8/15 均一致报工坊 −3 / 账户 0 / 42 发/分（20m 在线=离线净 0 不冻结）', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 4;
  s.materials = 0;
  s.workers = 1;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  const tk = s.world.tiles.find((t) => t.id === '4,3')!;
  tk.resourcePoint!.owner = 'player';
  tk.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);

  for (const sec of [0, 8, 15] as const) {
    const sc = deserialize(serialize(s))!;
    if (sec > 0) advance(sc, sec * 1000);
    const f = evaluateWorkshopForecast(sc, sc.lastRealMs);
    const p = evaluateOfflineProfitability(sc, sc.lastRealMs);
    assert.equal(f.autoBuyExpensePerMin, 2, `sec=${sec} 买料应为 2`);
    assert.equal(f.wagesPerMin, 1, `sec=${sec} 工资应为 1`);
    assert.equal(f.netGoldPerMin, -3, `sec=${sec} 工坊应为 −3`);
    assert.equal(f.roundsPerMin.pistol1, 42, `sec=${sec} 产量应为 42 发/分`);
    assert.equal(p.actualCashNetPerMin, 0, `sec=${sec} 账户应为 0`);
    assert.equal(p.isLoss, false, `sec=${sec} 不应误标亏损`);
  }

  // 20 分钟实账对照（从 sec=0 开始）
  const sOn = deserialize(serialize(s))!;
  const sOff = deserialize(serialize(s))!;
  const m0 = sOn.money;
  let buy = 0;
  let wages = 0;
  for (let m = 1; m <= 20; m++) {
    const rep = advance(sOn, 60_000);
    buy += rep.autoSpentMoney;
    wages += rep.wagesPaid;
  }
  assert.equal(buy, 40);
  assert.equal(wages, 20);
  assert.equal(sOn.money - m0, 0);
  const offRep = syncToReal(sOff, sOff.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(offRep.offlineFrozenForLoss, false);
  assert.equal(sOff.money - m0, 0);
});

test('RC9-feedback49-fix11 #7（SD-7908211674 组 3）：5 秒错时双据点+仅上台买料/下台直售，全 60 秒相位（含 7/21/42s）一致报售 +16 / 买 −70 / 薪 −4 / 工坊 −58 / 账户 −57 与离线防亏冻结', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 19000;
  s.materials = 0;
  s.workers = 4;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: true }).ok, true);

  advance(s, 5000);
  const rp2 = s.world.tiles.find((t) => t.id === '3,2')!;
  rp2.resourcePoint!.owner = 'player';
  rp2.resourcePoint!.lastYieldClockMs = s.clockMs;
  advance(s, 10 * 60_000);

  for (let sec = 0; sec < 60; sec++) {
    const sc = deserialize(serialize(s))!;
    if (sec > 0) advance(sc, sec * 1000);
    const f = evaluateWorkshopForecast(sc, sc.lastRealMs);
    const p = evaluateOfflineProfitability(sc, sc.lastRealMs);
    assert.equal(f.autoSellIncomePerMin, 16, `sec=${sec} 售卖应为 +16`);
    assert.equal(f.autoBuyExpensePerMin, 70, `sec=${sec} 买料应为 −70`);
    assert.equal(f.wagesPerMin, 4, `sec=${sec} 工资应为 −4`);
    assert.equal(f.netGoldPerMin, -58, `sec=${sec} 工坊应为 −58`);
    assert.equal(p.actualCashNetPerMin, -57, `sec=${sec} 账户应为 −57`);
    assert.equal(p.isLoss, true, `sec=${sec} 应判亏损`);
  }

  for (const sec of [7, 21, 42] as const) {
    const sc = deserialize(serialize(s))!;
    advance(sc, sec * 1000);
    const lamp = evaluateOfflineLampHint(sc, sc.lastRealMs);
    assert.equal(lamp.status, 'locked');
    const sOn = deserialize(serialize(sc))!;
    const sOff = deserialize(serialize(sc))!;
    const m0 = sOn.money;
    for (let m = 1; m <= 20; m++) advance(sOn, 60_000);
    assert.equal(sOn.money - m0, -1140);
    const offRep = syncToReal(sOff, sOff.lastRealMs + 20 * 60_000, { isOffline: true });
    assert.equal(offRep.offlineFrozenForLoss, true);
    assert.equal(sOff.money - m0, 0);
  }
});

test('RC9-feedback49-fix12 #7（SD-7909360869 组 1）：双据点 4 金 4 料 1 人连续 0..189s（含 60–68s、180–188s 及重载）恒定报工坊 −3 / 账户 0，20m 在线=离线净 0 不冻结', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 4;
  s.materials = 4;
  s.workers = 1;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  const tk = s.world.tiles.find((t) => t.id === '4,3')!;
  tk.resourcePoint!.owner = 'player';
  tk.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);

  for (let sec = 0; sec <= 189; sec++) {
    const sc = deserialize(serialize(s))!;
    if (sec > 0) advance(sc, sec * 1000);
    const f = evaluateWorkshopForecast(sc, sc.lastRealMs);
    const p = evaluateOfflineProfitability(sc, sc.lastRealMs);
    assert.equal(f.autoBuyExpensePerMin, 2, `sec=${sec} 买料应为 2`);
    assert.equal(f.wagesPerMin, 1, `sec=${sec} 工资应为 1`);
    assert.equal(f.netGoldPerMin, -3, `sec=${sec} 工坊应为 −3`);
    assert.equal(p.actualCashNetPerMin, 0, `sec=${sec} 账户应为 0`);
    assert.equal(f.supplyStatus, 'sustainable', `sec=${sec} 不应闪烁为非稳态`);
    assert.equal(f.isReliableSteadyState, true, `sec=${sec} 应为可靠稳态`);
    assert.equal(p.isLoss, false, `sec=${sec} 不应误判亏损`);
    if ([0, 60, 65, 66, 68, 69, 180, 185, 186, 188, 189].includes(sec)) {
      const scR = deserialize(serialize(sc))!;
      const fR = evaluateWorkshopForecast(scR, scR.lastRealMs);
      const pR = evaluateOfflineProfitability(scR, scR.lastRealMs);
      assert.equal(fR.netGoldPerMin, -3, `sec=${sec} 重载后工坊应仍为 −3`);
      assert.equal(pR.actualCashNetPerMin, 0, `sec=${sec} 重载后账户应仍为 0`);
    }
  }

  for (const startSec of [60, 66, 68, 180, 186, 188] as const) {
    const base = deserialize(serialize(s))!;
    advance(base, startSec * 1000);
    const sOn = deserialize(serialize(base))!;
    const sOff = deserialize(serialize(base))!;
    const m0 = sOn.money;
    const a0 = sOn.ammo.pistol1;
    let buy = 0;
    let wages = 0;
    for (let m = 1; m <= 20; m++) {
      const rep = advance(sOn, 60_000);
      buy += rep.autoSpentMoney;
      wages += rep.wagesPaid;
    }
    assert.equal(buy, 40, `start=${startSec} 20m 在线买料应为 40`);
    assert.equal(wages, 20, `start=${startSec} 20m 在线工资应为 20`);
    assert.equal(sOn.money - m0, 0, `start=${startSec} 20m 在线净变化应为 0`);
    assert.equal(sOn.ammo.pistol1 - a0, 840, `start=${startSec} 20m 在线入库应为 +840`);
    const offRep = syncToReal(sOff, sOff.lastRealMs + 20 * 60_000, { isOffline: true });
    assert.equal(offRep.offlineFrozenForLoss, false, `start=${startSec} 20m 离线不应冻结`);
    assert.equal(sOff.money - m0, 0, `start=${startSec} 20m 离线净变化应为 0`);
    assert.equal(sOff.ammo.pistol1 - a0, 840, `start=${startSec} 20m 离线入库应为 +840`);
  }
});

test('RC9-feedback49-fix12 #7（SD-7909360869 组 2）：代加工等待过渡期（t=29s/30s 及 15–59s 含重载）不再把全员 −80/−75 标为稳态，明确区分等待过渡、离线冻结 0 与遣散后 −5/0', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 19000;
  s.materials = 500;
  s.ammo.pistol1 = 100;
  s.workers = 4;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  for (let m = 1; m <= 12; m++) advance(s, 60_000);
  s.money = 19916;
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  for (let m = 1; m <= 249; m++) advance(s, 60_000);
  advance(s, 4 * 60_000);
  assert.equal(s.money, 13);
  s.captain = { kind: 'contract' };

  for (const sec of [15, 29, 30, 59] as const) {
    const sc = deserialize(serialize(s))!;
    advance(sc, sec * 1000);
    const f = evaluateWorkshopForecast(sc, sc.lastRealMs);
    const p = evaluateOfflineProfitability(sc, sc.lastRealMs);
    assert.equal(f.netGoldPerMin, -5, `sec=${sec} 不应报全员 −80`);
    assert.equal(f.autoBuyExpensePerMin, 2, `sec=${sec} 遣散后长期买料均值应为 2`);
    assert.equal(f.wagesPerMin, 3, `sec=${sec} 遣散后长期工资应为 3`);
    assert.equal(p.actualCashNetPerMin, 0, `sec=${sec} 遣散后长期账户均值应为 0`);
    assert.equal(f.isReliableSteadyState, false, `sec=${sec} 应标为非稳态过渡期`);
    assert.ok(!(f.supplyNote ?? '').includes('−80'), `sec=${sec} 文案不应出现 −80`);
    assert.ok(!(f.supplyNote ?? '').includes('稳态工坊'), `sec=${sec} 文案不应称其为稳态工坊`);
    assert.match(f.supplyNote ?? '', /停产等待过渡期（非稳态）/);
    assert.match(f.supplyNote ?? '', /离线将触发防亏冻结（0）/);
    assert.match(f.supplyNote ?? '', /在线遣散后长期均值工坊 −5 金\/分（含据点\+代加工账户 0 金\/分）/);

    const scR = deserialize(serialize(sc))!;
    const fR = evaluateWorkshopForecast(scR, scR.lastRealMs);
    assert.equal(fR.netGoldPerMin, f.netGoldPerMin);
    assert.equal(fR.supplyNote, f.supplyNote);
  }

  // t=29s 精确时序与实账核对
  const s29 = deserialize(serialize(s))!;
  advance(s29, 29_000);
  const f29 = evaluateWorkshopForecast(s29, s29.lastRealMs);
  assert.match(f29.supplyNote ?? '', /待据点免费供料（约 31s）后自动复产（约 61s 后首次付费采购）；约 91s 后欠薪遣散 1 人（降至 3 人）/);

  const s29Next60 = deserialize(serialize(s29))!;
  const rep60 = advance(s29Next60, 60_000);
  assert.equal(rep60.autoSpentMoney, 0);
  assert.equal(rep60.wagesPaid, 4);
  assert.equal(s29Next60.money - s29.money, 1);

  const s29On20 = deserialize(serialize(s29))!;
  for (let m = 1; m <= 20; m++) advance(s29On20, 60_000);
  assert.equal(s29On20.money - s29.money, -1);
  assert.equal(s29On20.workers, 3);

  const s29Off20 = deserialize(serialize(s29))!;
  const offRep = syncToReal(s29Off20, s29Off20.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(offRep.offlineFrozenForLoss, true);
  assert.equal(s29Off20.money - s29.money, 0);

  // t=60s 装料、63s 压弹、66s 入库、90s 付费采购、120s 遣散至 3 人后稳态 −5 / 0
  const s120 = deserialize(serialize(s))!;
  advance(s120, 120_000);
  assert.equal(s120.workers, 3);
  const f120 = evaluateWorkshopForecast(s120, s120.lastRealMs);
  const p120 = evaluateOfflineProfitability(s120, s120.lastRealMs);
  assert.equal(f120.netGoldPerMin, -5);
  assert.equal(p120.actualCashNetPerMin, 0);
  assert.equal(f120.isReliableSteadyState, true);
});

test('RC9-feedback49-fix13 #7（SD-7910834248 组 1）：双据点 4 金 4 料 1 人欠薪 3 金黑市卖 1 批弹（4→12 金）严禁误报 −69/−66，明确区分一次性余金过渡期、离线冻结与稳态 −3/0', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 4;
  s.materials = 4;
  s.ammo.pistol1 = 62716;
  s.workers = 1;
  s.wageDebt = 3;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  const tk = s.world.tiles.find((t) => t.id === '4,3')!;
  tk.resourcePoint!.owner = 'player';
  tk.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);

  // 黑市点击一次「卖 1 批（+8 金）」：62,716→62,704 发，4→12 金
  assert.equal(sellAmmoBatch(s, 'pistol1', 1).ok, true);
  assert.equal(s.ammo.pistol1, 62704);
  assert.equal(s.money, 12);

  // 立即与刷新核对：稳态工坊 −3 / 账户 0，严禁报 −69 / −66 或「耗尽后长期」
  const f0 = evaluateWorkshopForecast(s, s.lastRealMs);
  const p0 = evaluateOfflineProfitability(s, s.lastRealMs);
  const lamp0 = evaluateOfflineLampHint(s, s.lastRealMs);
  assert.equal(f0.autoBuyExpensePerMin, 2);
  assert.equal(f0.wagesPerMin, 1);
  assert.equal(f0.netGoldPerMin, -3);
  assert.equal(f0.roundsPerMin.pistol1, 42);
  assert.equal(p0.actualCashNetPerMin, 0);
  assert.equal(f0.supplyStatus, 'sustainable');
  assert.equal(f0.isReliableSteadyState, false);
  assert.equal(lamp0.status, 'locked');
  assert.match(
    f0.supplyNote ?? '',
    /当前余额 12 金含一次性余金（非稳态过渡期，首分钟预计净耗 10 金至 2 金，直接离线将触发防亏冻结）；耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结），长期现金约束循环稳态工坊 −3 金\/分，含据点 \+3 金\/分，账户净 0 金\/分/,
  );
  assert.ok(!(f0.supplyNote ?? '').includes('−69'));
  assert.ok(!(f0.supplyNote ?? '').includes('−66'));
  const s0Rel = deserialize(serialize(s))!;
  const f0Rel = evaluateWorkshopForecast(s0Rel, s0Rel.lastRealMs);
  assert.equal(f0Rel.netGoldPerMin, -3);
  assert.equal(f0Rel.supplyNote, f0.supplyNote);

  // 连续节点核对（含过渡期与回落稳态后及刷新）
  for (const sec of [3, 6, 9, 12, 60, 120, 180, 240, 360] as const) {
    const sc = deserialize(serialize(s))!;
    advance(sc, sec * 1000);
    const f = evaluateWorkshopForecast(sc, sc.lastRealMs);
    const p = evaluateOfflineProfitability(sc, sc.lastRealMs);
    assert.equal(f.netGoldPerMin, -3, `t=${sec}s 工坊应恒为 −3`);
    assert.equal(p.actualCashNetPerMin, 0, `t=${sec}s 账户应恒为 0`);
    if (sec >= 60) assert.equal(f.isReliableSteadyState, true, `t=${sec}s 回落循环后应为可靠稳态`);
    const scR = deserialize(serialize(sc))!;
    assert.equal(evaluateWorkshopForecast(scR, scR.lastRealMs).netGoldPerMin, -3);
  }

  // 分段实账：首分钟净减 10 金；前 20 分钟买 48 / 薪 20 / 12→4；后 20 分钟买 40 / 薪 20 / 4→4 / 入库 840
  const sOn = deserialize(serialize(s))!;
  const r1 = advance(sOn, 60_000);
  assert.equal(sOn.money - 12, -10);
  assert.equal(sOn.money, 2);
  let buyFirst20 = r1.autoSpentMoney;
  let wageFirst20 = r1.wagesPaid;
  for (let m = 2; m <= 20; m++) {
    const r = advance(sOn, 60_000);
    buyFirst20 += r.autoSpentMoney;
    wageFirst20 += r.wagesPaid;
  }
  assert.equal(buyFirst20, 48);
  assert.equal(wageFirst20, 20);
  assert.equal(sOn.money, 4);

  const a20 = sOn.ammo.pistol1;
  let buyNext20 = 0;
  let wageNext20 = 0;
  for (let m = 1; m <= 20; m++) {
    const r = advance(sOn, 60_000);
    buyNext20 += r.autoSpentMoney;
    wageNext20 += r.wagesPaid;
  }
  assert.equal(buyNext20, 40);
  assert.equal(wageNext20, 20);
  assert.equal(sOn.money, 4);
  assert.equal(sOn.ammo.pistol1 - a20, 840);

  // 12 金直接离线触发防亏冻结；回落 4 金稳态循环后离线正常结算
  const sOff12 = deserialize(serialize(s))!;
  const off12 = syncToReal(sOff12, sOff12.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(off12.offlineFrozenForLoss, true);
  assert.equal(sOff12.money, 12);

  const sOffSteady = deserialize(serialize(s))!;
  advance(sOffSteady, 120_000);
  assert.equal(sOffSteady.money, 4);
  const aSteady = sOffSteady.ammo.pistol1;
  const offSteady = syncToReal(sOffSteady, sOffSteady.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(offSteady.offlineFrozenForLoss, false);
  assert.equal(sOffSteady.money, 4);
  assert.equal(sOffSteady.ammo.pistol1 - aSteady, 840);
});

test('RC9-feedback49-fix13 #7（SD-7910834248 组 2）：双据点 4 金 4 料 1 人欠薪 3 金，偿还 1/2/3 金全周期 0..360s（含 60/120/180/240/360s 及刷新）稳定报工坊 −3 / 账户 0，20m 在线=离线净 0 不冻结', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const makeBase = () => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    return s;
  };

  for (const repayAmt of [1, 2, 3] as const) {
    const s = makeBase();
    assert.equal(repayDebt(s, repayAmt).ok, true);
    assert.equal(s.money, 4 - repayAmt);
    assert.equal(s.wageDebt, 3 - repayAmt);

    for (let sec = 0; sec <= 360; sec++) {
      const sc = deserialize(serialize(s))!;
      if (sec > 0) advance(sc, sec * 1000);
      const f = evaluateWorkshopForecast(sc, sc.lastRealMs);
      const p = evaluateOfflineProfitability(sc, sc.lastRealMs);
      assert.equal(f.autoBuyExpensePerMin, 2, `repay=${repayAmt} t=${sec}s 买料应为 2`);
      assert.equal(f.wagesPerMin, 1, `repay=${repayAmt} t=${sec}s 工资应为 1`);
      assert.equal(f.netGoldPerMin, -3, `repay=${repayAmt} t=${sec}s 工坊应恒为 −3`);
      assert.equal(p.actualCashNetPerMin, 0, `repay=${repayAmt} t=${sec}s 账户应恒为 0`);
      assert.equal(f.supplyStatus, 'sustainable', `repay=${repayAmt} t=${sec}s 应为 sustainable`);
      assert.equal(f.isReliableSteadyState, true, `repay=${repayAmt} t=${sec}s 应为可靠稳态`);
      assert.equal(p.isLoss, false, `repay=${repayAmt} t=${sec}s 不应误判亏损`);
      if ([0, 60, 120, 180, 240, 300, 360].includes(sec)) {
        const scR = deserialize(serialize(sc))!;
        const fR = evaluateWorkshopForecast(scR, scR.lastRealMs);
        const pR = evaluateOfflineProfitability(scR, scR.lastRealMs);
        assert.equal(fR.netGoldPerMin, -3, `repay=${repayAmt} t=${sec}s 刷新后工坊应仍为 −3`);
        assert.equal(pR.actualCashNetPerMin, 0, `repay=${repayAmt} t=${sec}s 刷新后账户应仍为 0`);
      }
    }

    for (const startSec of [60, 120, 180, 240, 360] as const) {
      const base = deserialize(serialize(s))!;
      advance(base, startSec * 1000);
      const sOn = deserialize(serialize(base))!;
      const sOff = deserialize(serialize(base))!;
      const m0 = sOn.money;
      const a0 = sOn.ammo.pistol1;
      let buy = 0;
      let wages = 0;
      for (let m = 1; m <= 20; m++) {
        const r = advance(sOn, 60_000);
        buy += r.autoSpentMoney;
        wages += r.wagesPaid;
      }
      assert.equal(buy, 40, `repay=${repayAmt} start=${startSec} 20m 在线买料应为 40`);
      assert.equal(wages, 20, `repay=${repayAmt} start=${startSec} 20m 在线工资应为 20`);
      assert.equal(sOn.money - m0, 0, `repay=${repayAmt} start=${startSec} 20m 在线净变化应为 0`);
      assert.equal(sOn.ammo.pistol1 - a0, 840, `repay=${repayAmt} start=${startSec} 20m 在线入库应为 +840`);

      const offRep = syncToReal(sOff, sOff.lastRealMs + 20 * 60_000, { isOffline: true });
      assert.equal(offRep.offlineFrozenForLoss, false, `repay=${repayAmt} start=${startSec} 20m 离线不应冻结`);
      assert.equal(sOff.money - m0, 0, `repay=${repayAmt} start=${startSec} 20m 离线净变化应为 0`);
      assert.equal(sOff.ammo.pistol1 - a0, 840, `repay=${repayAmt} start=${startSec} 20m 离线入库应为 +840`);
    }
  }
});

test('RC9-feedback49-fix14 #7（SD-7912658367 组 1）：双据点 4 金 4 料 1 人欠薪 3 金连续卖 5 批两次（4→44→84 金）及累计卖 1/5/8/9/10 批均稳报工坊 −3 / 账户 0（含重载、三段 20m 实账与离线对照）', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const makeBase = () => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    return s;
  };

  // 1. 累计卖 1 / 5 / 8 / 9 / 10 批弹（12 / 44 / 68 / 76 / 84 金）及重载全部报工坊 −3 / 账户 0
  for (const batches of [1, 5, 8, 9, 10] as const) {
    const s = makeBase();
    if (batches === 10) {
      assert.equal(sellAmmoBatch(s, 'pistol1', 5).ok, true);
      assert.equal(s.money, 44);
      assert.equal(sellAmmoBatch(s, 'pistol1', 5).ok, true);
      assert.equal(s.money, 84);
      assert.equal(s.ammo.pistol1, 62596);
    } else {
      assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
      assert.equal(s.money, 4 + batches * 8);
    }
    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    const p = evaluateOfflineProfitability(s, s.lastRealMs);
    const lamp = evaluateOfflineLampHint(s, s.lastRealMs);
    assert.equal(f.autoBuyExpensePerMin, 2, `sell=${batches} 买料应为 2`);
    assert.equal(f.wagesPerMin, 1, `sell=${batches} 工资应为 1`);
    assert.equal(f.netGoldPerMin, -3, `sell=${batches} 工坊应为 −3`);
    assert.equal(f.roundsPerMin.pistol1, 42, `sell=${batches} 产量应为 42 发/分`);
    assert.equal(p.actualCashNetPerMin, 0, `sell=${batches} 账户应为 0`);
    assert.equal(f.supplyStatus, 'sustainable', `sell=${batches} 不应误标 finite_stock`);
    assert.equal(f.isReliableSteadyState, false, `sell=${batches} 过渡期应标非稳态`);
    assert.equal(lamp.status, 'locked', `sell=${batches} 直接离线应标锁定`);
    assert.ok(!(f.supplyNote ?? '').includes('−69'), `sell=${batches} 不应含 −69`);
    assert.ok(!(f.supplyNote ?? '').includes('−66'), `sell=${batches} 不应含 −66`);
    assert.ok(!(f.supplyNote ?? '').includes('耗尽后长期'), `sell=${batches} 不应标耗尽后长期`);
    assert.match(f.supplyNote ?? '', /一次性余金（非稳态过渡期/);
    assert.match(f.supplyNote ?? '', /长期现金约束循环稳态工坊 −3 金\/分，含据点 \+3 金\/分，账户净 0 金\/分/);

    const sRel = deserialize(serialize(s))!;
    const fRel = evaluateWorkshopForecast(sRel, sRel.lastRealMs);
    const pRel = evaluateOfflineProfitability(sRel, sRel.lastRealMs);
    assert.equal(fRel.netGoldPerMin, -3, `sell=${batches} 重载后工坊应仍为 −3`);
    assert.equal(pRel.actualCashNetPerMin, 0, `sell=${batches} 重载后账户应仍为 0`);
    assert.equal(fRel.supplyNote, f.supplyNote, `sell=${batches} 重载后文案应一致`);
  }

  // 2. 84 金（连卖两次 5 批）详查：过渡文案、全周期节点与重载、三段 20m 实账及离线对照
  const s84 = makeBase();
  assert.equal(sellAmmoBatch(s84, 'pistol1', 5).ok, true);
  assert.equal(sellAmmoBatch(s84, 'pistol1', 5).ok, true);
  assert.equal(s84.money, 84);
  assert.equal(s84.ammo.pistol1, 62596);
  const f84 = evaluateWorkshopForecast(s84, s84.lastRealMs);
  assert.match(
    f84.supplyNote ?? '',
    /当前余额 84 金含一次性余金（非稳态过渡期，首分钟预计净耗 70 金至 14 金，直接离线将触发防亏冻结）；约 2 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结），长期现金约束循环稳态工坊 −3 金\/分，含据点 \+3 金\/分，账户净 0 金\/分/,
  );

  for (const sec of [0, 10, 30, 60, 90, 120, 180, 240, 360] as const) {
    const sc = deserialize(serialize(s84))!;
    if (sec > 0) advance(sc, sec * 1000);
    const f = evaluateWorkshopForecast(sc, sc.lastRealMs);
    const p = evaluateOfflineProfitability(sc, sc.lastRealMs);
    assert.equal(f.netGoldPerMin, -3, `84g t=${sec}s 工坊应恒为 −3`);
    assert.equal(p.actualCashNetPerMin, 0, `84g t=${sec}s 账户应恒为 0`);
    if (sec >= 120) assert.equal(f.isReliableSteadyState, true, `84g t=${sec}s 回落 4 金后应为可靠稳态`);
    const scR = deserialize(serialize(sc))!;
    assert.equal(evaluateWorkshopForecast(scR, scR.lastRealMs).netGoldPerMin, -3);
  }

  // 实账三段 20m 对照
  const sOn = deserialize(serialize(s84))!;
  const aStart = sOn.ammo.pistol1;
  const r1 = advance(sOn, 60_000);
  assert.equal(r1.autoSpentMoney, 72);
  assert.equal(r1.wagesPaid, 1);
  assert.equal(sOn.money, 14);
  const r2 = advance(sOn, 60_000);
  assert.equal(sOn.money, 4);
  let buy1 = r1.autoSpentMoney + r2.autoSpentMoney;
  let wage1 = r1.wagesPaid + r2.wagesPaid;
  for (let m = 3; m <= 20; m++) {
    const r = advance(sOn, 60_000);
    buy1 += r.autoSpentMoney;
    wage1 += r.wagesPaid;
  }
  assert.equal(sOn.money - 84, -80);
  assert.equal(sOn.money, 4);
  assert.equal(sOn.ammo.pistol1 - aStart, 1068);

  for (const period of [2, 3] as const) {
    const aPrev = sOn.ammo.pistol1;
    let buy = 0;
    let wage = 0;
    for (let m = 1; m <= 20; m++) {
      const r = advance(sOn, 60_000);
      buy += r.autoSpentMoney;
      wage += r.wagesPaid;
    }
    assert.equal(buy, 40, `第 ${period} 段 20m 买料应为 40`);
    assert.equal(wage, 20, `第 ${period} 段 20m 工资应为 20`);
    assert.equal(sOn.money, 4, `第 ${period} 段 20m 末余额应为 4`);
    assert.equal(sOn.ammo.pistol1 - aPrev, 840, `第 ${period} 段 20m 入库应为 840`);
  }

  // 离线对照：84 金直接离线冻结；回落 4 金稳态后离线正常结算
  const sOff84 = deserialize(serialize(s84))!;
  const off84 = syncToReal(sOff84, sOff84.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(off84.offlineFrozenForLoss, true);
  assert.equal(sOff84.money, 84);

  const sOffSteady = deserialize(serialize(s84))!;
  advance(sOffSteady, 120_000);
  assert.equal(sOffSteady.money, 4);
  const aSteady = sOffSteady.ammo.pistol1;
  const offSteady = syncToReal(sOffSteady, sOffSteady.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(offSteady.offlineFrozenForLoss, false);
  assert.equal(sOffSteady.money, 4);
  assert.equal(sOffSteady.ammo.pistol1 - aSteady, 840);
});

test('RC9-feedback49-fix15 #7（SD-7914204287）：黑市「清仓留24」新一天（28,824 金）与旧档日期（119 批，28,467 金）精确区分采购期（−69/−66）与耗尽后长期稳态（−3/0），绝不把 −66 标为耗尽后长期', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const makeBase = () => {
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    return s;
  };

  for (const [soldToday, expectMoney, expectDropMin, expectSteadyMoney] of [
    [0, 28824, 437, 2],
    [119, 28467, 432, 3],
  ] as const) {
    const s = makeBase();
    if (soldToday > 0 && s.dailySales) {
      s.dailySales.batchesSold.pistol1 = soldToday;
    }
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    assert.equal(s.money, expectMoney);
    assert.equal(s.ammo.pistol1, 28);

    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    const p = evaluateOfflineProfitability(s, s.lastRealMs);
    const lamp = evaluateOfflineLampHint(s, s.lastRealMs);
    assert.equal(f.supplyStatus, 'sustainable');
    assert.equal(f.isReliableSteadyState, false);
    assert.equal(f.autoBuyExpensePerMin, 2);
    assert.equal(f.wagesPerMin, 1);
    assert.equal(f.netGoldPerMin, -3);
    assert.equal(f.roundsPerMin.pistol1, 42);
    assert.equal(p.actualCashNetPerMin, 0);
    assert.equal(p.isLoss, false);
    assert.equal(lamp.status, 'locked');
    assert.ok(!(f.supplyNote ?? '').includes('耗尽后长期'), `sold=${soldToday} 严禁把 −66 标为耗尽后长期`);
    assert.match(
      f.supplyNote ?? '',
      new RegExp(
        `当前余额 ${expectMoney} 金含一次性余金（当前采购期前 ${expectDropMin} 分钟预计工坊 −69 金\\/分、含据点账户 −66 金\\/分，直接离线将触发防亏冻结）；约 ${expectDropMin} 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结），长期现金约束循环稳态工坊 −3 金\\/分，含据点 \\+3 金\\/分，账户净 0 金\\/分`,
      ),
    );

    // 刷新重载前后完全一致
    const sRel = deserialize(serialize(s))!;
    const fRel = evaluateWorkshopForecast(sRel, sRel.lastRealMs);
    const pRel = evaluateOfflineProfitability(sRel, sRel.lastRealMs);
    assert.equal(fRel.netGoldPerMin, -3);
    assert.equal(pRel.actualCashNetPerMin, 0);
    assert.equal(fRel.supplyNote, f.supplyNote);

    // 直接离线冻结
    const sOff0 = deserialize(serialize(s))!;
    const off0 = syncToReal(sOff0, sOff0.lastRealMs + 20 * 60_000, { isOffline: true });
    assert.equal(off0.offlineFrozenForLoss, true);
    assert.equal(sOff0.money, expectMoney);

    // 实账验证：第 2/3 个 20 分钟各净减 1,320，第 expectDropMin 分钟末进入稳态循环，此后连续 3 个 20 分钟各采购 40/薪 20/入库 840 发
    const sAct = deserialize(serialize(s))!;
    const seg1Start = sAct.money;
    advance(sAct, 20 * 60_000);
    assert.equal(sAct.money - seg1Start, -1324);
    for (let seg = 2; seg <= 3; seg++) {
      const m0 = sAct.money;
      advance(sAct, 20 * 60_000);
      assert.equal(sAct.money - m0, -1320);
    }
    let min = 60;
    while (sAct.money > 6 && min < 500) {
      advance(sAct, 60_000);
      min++;
    }
    assert.equal(min, expectDropMin);
    assert.equal(sAct.money, expectSteadyMoney);

    // 稳态后离线正常结算
    const sOffSteady = deserialize(serialize(sAct))!;
    const aSt0 = sOffSteady.ammo.pistol1;
    const offSteady = syncToReal(sOffSteady, sOffSteady.lastRealMs + 20 * 60_000, { isOffline: true });
    assert.equal(offSteady.offlineFrozenForLoss, false);
    assert.equal(sOffSteady.money, expectSteadyMoney);
    assert.equal(sOffSteady.ammo.pistol1 - aSt0, 840);

    for (let seg = 1; seg <= 3; seg++) {
      const a0 = sAct.ammo.pistol1;
      let buy = 0;
      let wage = 0;
      for (let m = 1; m <= 20; m++) {
        const rep = advance(sAct, 60_000);
        buy += rep.autoSpentMoney;
        wage += rep.wagesPaid;
      }
      assert.equal(buy, 40);
      assert.equal(wage, 20);
      assert.equal(sAct.money, expectSteadyMoney);
      assert.equal(sAct.ammo.pistol1 - a0, 840);
    }
  }
});

test('RC9-feedback49-fix16 #7（SD-7915502643 组1）：清仓留24后还清欠薪并招至 4 人（28,803 金），精确区分采购期（−72/−69）与第 420 分钟末遣散降至 3 人后的长期稳态（−3/0）', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 4;
  s.materials = 4;
  s.ammo.pistol1 = 62716;
  s.workers = 1;
  s.wageDebt = 3;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  const tk = s.world.tiles.find((t) => t.id === '4,3')!;
  tk.resourcePoint!.owner = 'player';
  tk.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
  assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
  assert.equal(repayDebt(s, 3).ok, true);
  while (s.workers < 4) {
    assert.equal(recruit(s).ok, true);
  }
  assert.equal(s.money, 28803);
  assert.equal(s.materials, 4);
  assert.equal(s.workers, 4);
  assert.equal(s.wageDebt, 0);

  const f = evaluateWorkshopForecast(s, s.lastRealMs);
  const p = evaluateOfflineProfitability(s, s.lastRealMs);
  const lamp = evaluateOfflineLampHint(s, s.lastRealMs);
  assert.equal(f.supplyStatus, 'sustainable');
  assert.equal(f.isReliableSteadyState, false);
  assert.equal(f.autoBuyExpensePerMin, 0);
  assert.equal(f.wagesPerMin, 3);
  assert.equal(f.netGoldPerMin, -3);
  assert.equal(f.roundsPerMin.pistol1, 36);
  assert.equal(p.actualCashNetPerMin, 0);
  assert.equal(p.isLoss, false);
  assert.equal(lamp.status, 'locked');
  assert.equal(
    f.supplyNote,
    '当前余额 28803 金含一次性余金（当前采购期前 420 分钟预计工坊 −71.58 金/分、含据点账户 −68.58 金/分，直接离线将触发防亏冻结）；约 420 分钟末将欠薪遣散 1 人（降至 3 人），此后长期现金约束循环稳态工坊 −3 金/分，含据点 +3 金/分，账户净 0 金/分',
  );

  // 刷新重载一致
  const sRel = deserialize(serialize(s))!;
  assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, f.supplyNote);

  // 直接离线冻结
  const sOff0 = deserialize(serialize(s))!;
  const off0 = syncToReal(sOff0, sOff0.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(off0.offlineFrozenForLoss, true);
  assert.equal(sOff0.money, 28803);

  // 实账推进至第 420 分钟遣散降至 3 人，此后稳态离线正常结算（0 金、720 发/20 分钟）
  const sAct = deserialize(serialize(s))!;
  let min = 0;
  while (sAct.workers === 4 && min < 450) {
    advance(sAct, 60_000);
    min++;
  }
  assert.equal(min, 420);
  assert.equal(sAct.workers, 3);
  assert.equal(sAct.money, 0);

  const sOffPost = deserialize(serialize(sAct))!;
  const a0 = sOffPost.ammo.pistol1;
  const offPost = syncToReal(sOffPost, sOffPost.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(offPost.offlineFrozenForLoss, false);
  assert.equal(sOffPost.money, 0);
  assert.equal(sOffPost.ammo.pistol1 - a0, 720);
});

test('RC9-feedback49-fix16 #7（SD-7915502643 组2）：清仓留24后直接买 5 份原料（28,814 金、9 料），t=0–5 秒与重载均提示约 437 分钟采购期与直接离线防亏冻结', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 4;
  s.materials = 4;
  s.ammo.pistol1 = 62716;
  s.workers = 1;
  s.wageDebt = 3;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  const tk = s.world.tiles.find((t) => t.id === '4,3')!;
  tk.resourcePoint!.owner = 'player';
  tk.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
  assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
  assert.equal(buyMaterials(s, 5).ok, true);
  assert.equal(s.money, 28814);
  assert.equal(s.materials, 9);

  const expectedNote =
    '当前余额 28814 金含一次性余金（当前采购期前 437 分钟预计工坊 −69 金/分、含据点账户 −66 金/分，直接离线将触发防亏冻结）；约 437 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结），长期现金约束循环稳态工坊 −3 金/分，含据点 +3 金/分，账户净 0 金/分';

  for (let t = 0; t <= 5; t++) {
    if (t > 0) advance(s, 1000);
    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    const p = evaluateOfflineProfitability(s, s.lastRealMs);
    const lamp = evaluateOfflineLampHint(s, s.lastRealMs);
    assert.equal(f.supplyStatus, 'sustainable', `t=${t}s supplyStatus`);
    assert.equal(f.netGoldPerMin, -3, `t=${t}s netGoldPerMin`);
    assert.equal(p.actualCashNetPerMin, 0, `t=${t}s actualCashNetPerMin`);
    assert.equal(lamp.status, 'locked', `t=${t}s lamp`);
    assert.equal(f.supplyNote, expectedNote, `t=${t}s supplyNote`);
    const sRel = deserialize(serialize(s))!;
    assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, expectedNote, `t=${t}s reload`);
  }

  // 直接离线冻结
  const sOff = deserialize(serialize(s))!;
  const off = syncToReal(sOff, sOff.lastRealMs + 20 * 60_000, { isOffline: true });
  assert.equal(off.offlineFrozenForLoss, true);
  assert.equal(sOff.money, 28814);
});

test('RC9-feedback49-fix17 #7（SD-7917296568 组1）：清仓留24还清欠薪招至 4 人后，逐分钟核对第 382–420 分钟全程不把采购期亏损报成减员后长期值', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 4;
  s.materials = 4;
  s.ammo.pistol1 = 62716;
  s.workers = 1;
  s.wageDebt = 3;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  const tk = s.world.tiles.find((t) => t.id === '4,3')!;
  tk.resourcePoint!.owner = 'player';
  tk.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
  assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
  assert.equal(repayDebt(s, 3).ok, true);
  while (s.workers < 4) assert.equal(recruit(s).ok, true);
  assert.equal(s.money, 28803);

  for (let min = 1; min <= 420; min++) {
    advance(s, 60_000);
    if (min >= 382 && min <= 419) {
      const f = evaluateWorkshopForecast(s, s.lastRealMs);
      const p = evaluateOfflineProfitability(s, s.lastRealMs);
      const lamp = evaluateOfflineLampHint(s, s.lastRealMs);
      assert.equal(f.supplyStatus, 'sustainable', `min=${min} supplyStatus`);
      assert.equal(f.netGoldPerMin, -3, `min=${min} netGoldPerMin`);
      assert.equal(f.wagesPerMin, 3, `min=${min} wagesPerMin`);
      assert.equal(p.actualCashNetPerMin, 0, `min=${min} actualCashNetPerMin`);
      assert.equal(lamp.status, 'locked', `min=${min} lamp`);
      assert.match(f.supplyNote, /遣散 1/, `min=${min} note dismissal`);
      assert.match(f.supplyNote, /−3 金\/分/, `min=${min} note steady -3`);
      if (min === 383 || min === 415 || min === 417) {
        const sRel = deserialize(serialize(s))!;
        assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, f.supplyNote, `min=${min} reload`);
      }
    }
    if (min === 420) {
      assert.equal(s.workers, 3);
      assert.equal(s.money, 0);
      const f = evaluateWorkshopForecast(s, s.lastRealMs);
      const p = evaluateOfflineProfitability(s, s.lastRealMs);
      const lamp = evaluateOfflineLampHint(s, s.lastRealMs);
      assert.equal(f.netGoldPerMin, -3);
      assert.equal(p.actualCashNetPerMin, 0);
      assert.equal(lamp.status, 'flat');
    }
  }
});

test('RC9-feedback49-fix17 #7（SD-7917296568 组2）：清仓留24后连续买入 50/100 份原料，区分消耗库存、持续采购 −69/−66 与第 437 分钟回到低余额循环', () => {
  const makeBase = () => {
    const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    return s;
  };

  for (const [qty, expectGold, expectMat, consumeMins, firstBuySec] of [
    [50, 28724, 54, 1, 90],
    [100, 28624, 104, 2, 174],
  ] as const) {
    const s = makeBase();
    assert.equal(buyMaterials(s, qty).ok, true);
    assert.equal(s.money, expectGold);
    assert.equal(s.materials, expectMat);

    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    const p = evaluateOfflineProfitability(s, s.lastRealMs);
    const expectedNote = `当前余额 ${expectGold} 金含一次性余金（前约 ${consumeMins} 分钟先消耗库存（约第 ${firstBuySec}s 首次付费补料），实际离线冻结临界取决于离开状态与离线时长，不等同于首次付料时刻；随后持续采购期预计工坊 −69 金/分、含据点账户 −66 金/分，持续采购期离线将触发防亏冻结）；约 437 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结），长期现金约束循环稳态工坊 −3 金/分，含据点 +3 金/分，账户净 0 金/分`;
    assert.equal(f.supplyStatus, 'sustainable');
    assert.equal(f.isReliableSteadyState, false);
    assert.equal(f.netGoldPerMin, -3);
    assert.equal(p.actualCashNetPerMin, 0);
    assert.equal(f.supplyNote, expectedNote);

    // 刷新重载一致
    const sRel = deserialize(serialize(s))!;
    assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, expectedNote);

    // 直接离线 20 分钟冻结
    const sOff = deserialize(serialize(s))!;
    const off = syncToReal(sOff, sOff.lastRealMs + 20 * 60_000, { isOffline: true });
    assert.equal(off.offlineFrozenForLoss, true);
    assert.equal(sOff.money, expectGold);

    // 实账验证第 437 分钟回到低余额循环
    const sAct = deserialize(serialize(s))!;
    let cycleMin = 0;
    for (let min = 1; min <= 440; min++) {
      advance(sAct, 60_000);
      if (cycleMin === 0 && sAct.money <= 5) cycleMin = min;
    }
    assert.equal(cycleMin, 437, `buy=${qty} actual cycleMin`);
  }
});

test('RC9-feedback49-fix18 #7（SD-7918553327 组1）：还薪招至4人在第416/417分精确按余额耗尽均值报亏损，第410–417分不误报首卖前欠薪', () => {
  const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 4;
  s.materials = 4;
  s.ammo.pistol1 = 62716;
  s.workers = 1;
  s.wageDebt = 3;
  s.proficiency.pistol1 = 300;
  const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
  lh.resourcePoint!.owner = 'player';
  lh.resourcePoint!.lastYieldClockMs = 0;
  const tk = s.world.tiles.find((t) => t.id === '4,3')!;
  tk.resourcePoint!.owner = 'player';
  tk.resourcePoint!.lastYieldClockMs = 0;
  assert.equal(removeWorkshopCell(s, '1,1').ok, true);
  assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
  assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
  assert.equal(setPressStaff(s, '0,1', 1).ok, true);
  assert.equal(setPressStaff(s, '2,0', 1).ok, true);
  assert.equal(setPressStaff(s, '2,1', 1).ok, true);
  assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
  const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
  assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
  assert.equal(repayDebt(s, 3).ok, true);
  while (s.workers < 4) assert.equal(recruit(s).ok, true);
  assert.equal(s.money, 28803);

  for (let min = 1; min <= 420; min++) {
    advance(s, 60_000);
    if (min >= 410 && min <= 417) {
      const lamp = evaluateOfflineLampHint(s, s.lastRealMs);
      assert.equal(lamp.status, 'locked', `min=${min} lamp`);
      assert.equal(
        lamp.workshopStopReason,
        '工坊：已开自动买料但未开自动卖弹，持续采购后预计欠薪遣散',
        `min=${min} stopReason`,
      );
      assert.doesNotMatch(lamp.workshopStopReason ?? '', /首卖前资金不足/, `min=${min} no false first-sale msg`);
    }
    if (min === 416) {
      assert.equal(s.money, 95);
      const f = evaluateWorkshopForecast(s, s.lastRealMs);
      assert.match(f.supplyNote, /前 4 分钟预计工坊 −26\.75 金\/分、含据点账户 −23\.75 金\/分/);
      const sRel = deserialize(serialize(s))!;
      assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, f.supplyNote);
      // 验证工单 99 金余额同相位精确报 −24.75 / −27.75
      const sTicket = deserialize(serialize(s))!;
      sTicket.money = 99;
      assert.match(
        evaluateWorkshopForecast(sTicket, sTicket.lastRealMs).supplyNote,
        /前 4 分钟预计工坊 −27\.75 金\/分、含据点账户 −24\.75 金\/分/,
      );
    }
    if (min === 417) {
      assert.equal(s.money, 26);
      const f = evaluateWorkshopForecast(s, s.lastRealMs);
      assert.match(f.supplyNote, /前 3 分钟预计工坊 −11\.67 金\/分、含据点账户 −8\.67 金\/分/);
      const sRel = deserialize(serialize(s))!;
      assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, f.supplyNote);
      // 验证工单 30 金余额同相位精确报 −10 / −13
      const sTicket = deserialize(serialize(s))!;
      sTicket.money = 30;
      assert.match(
        evaluateWorkshopForecast(sTicket, sTicket.lastRealMs).supplyNote,
        /前 3 分钟预计工坊 −13 金\/分、含据点账户 −10 金\/分/,
      );
    }
    if (min === 420) {
      assert.equal(s.workers, 3);
      assert.equal(s.money, 0);
      assert.equal(evaluateWorkshopForecast(s, s.lastRealMs).netGoldPerMin, -3);
      assert.equal(evaluateOfflineProfitability(s, s.lastRealMs).actualCashNetPerMin, 0);
      assert.equal(evaluateOfflineLampHint(s, s.lastRealMs).status, 'flat');
    }
  }
});

test('RC9-feedback49-fix18 #7（SD-7918553327 组2&3）：连购 50/100/250/500 份原料显式注明离线时长条件、真实首次付费补料秒数并精确收敛约 437 分钟', () => {
  const makeBase = () => {
    const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    return s;
  };

  // 组 2：50 / 100 份原料离线 1m/2m 盈利不冻结，20m 冻结
  {
    const s50 = makeBase();
    assert.equal(buyMaterials(s50, 50).ok, true);
    const o1 = syncToReal(deserialize(serialize(s50))!, s50.lastRealMs + 60_000, { isOffline: true });
    assert.equal(o1.offlineFrozenForLoss, false);
    const s50_1m = deserialize(serialize(s50))!;
    syncToReal(s50_1m, s50_1m.lastRealMs + 60_000, { isOffline: true });
    assert.equal(s50_1m.money - s50.money, 2);

    const s100 = makeBase();
    assert.equal(buyMaterials(s100, 100).ok, true);
    const s100_2m = deserialize(serialize(s100))!;
    const o2 = syncToReal(s100_2m, s100_2m.lastRealMs + 2 * 60_000, { isOffline: true });
    assert.equal(o2.offlineFrozenForLoss, false);
    assert.equal(s100_2m.money - s100.money, 4);
    const s100_20m = deserialize(serialize(s100))!;
    const o20 = syncToReal(s100_20m, s100_20m.lastRealMs + 20 * 60_000, { isOffline: true });
    assert.equal(o20.offlineFrozenForLoss, true);
  }

  // 组 3：250 / 500 份原料真实首次付费补料秒数与约 437 分钟稳态收敛
  for (const [qty, expectGold, expectMat, consumeMins, firstBuySec] of [
    [250, 28324, 254, 7, 444],
    [500, 27824, 504, 14, 882],
  ] as const) {
    const s = makeBase();
    assert.equal(buyMaterials(s, qty).ok, true);
    assert.equal(s.money, expectGold);
    assert.equal(s.materials, expectMat);

    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    const expectedNote = `当前余额 ${expectGold} 金含一次性余金（前约 ${consumeMins} 分钟先消耗库存（约第 ${firstBuySec}s 首次付费补料），实际离线冻结临界取决于离开状态与离线时长，不等同于首次付料时刻；随后持续采购期预计工坊 −69 金/分、含据点账户 −66 金/分，持续采购期离线将触发防亏冻结）；约 437 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结），长期现金约束循环稳态工坊 −3 金/分，含据点 +3 金/分，账户净 0 金/分`;
    assert.equal(f.supplyNote, expectedNote);

    const sRel = deserialize(serialize(s))!;
    assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, expectedNote);

    const sAct = deserialize(serialize(s))!;
    let actualFirstBuySec = 0;
    let prevMoney = sAct.money;
    for (let sec = 1; sec <= 1000; sec++) {
      advance(sAct, 1000);
      if (actualFirstBuySec === 0 && sAct.money < prevMoney) actualFirstBuySec = sec;
      prevMoney = sAct.money;
    }
    assert.equal(actualFirstBuySec, firstBuySec, `buy=${qty} actual firstBuySec`);

    const sAct2 = deserialize(serialize(s))!;
    let cycleMin = 0;
    for (let min = 1; min <= 440; min++) {
      advance(sAct2, 60_000);
      if (cycleMin === 0 && sAct2.money <= 5) cycleMin = min;
    }
    assert.equal(cycleMin, 437, `buy=${qty} actual cycleMin`);
  }
});

test('RC9-feedback49-fix19 #7（SD-7919998768 组1）：还薪招至4人在第410/414/416/417分精确按余额耗尽完整时段均值报亏损（含装料机在制与空机对照）', () => {
  const makeRecruited = (withLoaderWip: boolean) => {
    const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    if (withLoaderWip) {
      const loader = s.workshop.layout['0,1']!;
      loader.inProgress = true;
      loader.inProgressRecipe = 'pistol1';
      loader.targetPressId = '2,0';
      loader.progressMs = 0;
    }
    assert.equal(repayDebt(s, 3).ok, true);
    while (s.workers < 4) assert.equal(recruit(s).ok, true);
    assert.equal(s.money, 28803);
    return s;
  };

  for (const [withLoaderWip, expectedByMin] of [
    [
      true,
      {
        410: { gold: 513, disMin: 10, acct: '−51.3', net: '−54.3' },
        414: { gold: 237, disMin: 6, acct: '−39.5', net: '−42.5' },
        416: { gold: 99, disMin: 4, acct: '−24.75', net: '−27.75' },
        417: { gold: 30, disMin: 3, acct: '−10', net: '−13' },
      },
    ],
    [
      false,
      {
        410: { gold: 509, disMin: 10, acct: '−50.9', net: '−53.9' },
        414: { gold: 233, disMin: 6, acct: '−38.83', net: '−41.83' },
        416: { gold: 95, disMin: 4, acct: '−23.75', net: '−26.75' },
        417: { gold: 26, disMin: 3, acct: '−8.67', net: '−11.67' },
      },
    ],
  ] as const) {
    const s = makeRecruited(withLoaderWip);
    for (let min = 1; min <= 420; min++) {
      advance(s, 60_000);
      if (min >= 410 && min <= 417) {
        const lamp = evaluateOfflineLampHint(s, s.lastRealMs);
        assert.equal(lamp.status, 'locked', `wip=${withLoaderWip} min=${min} lamp`);
        assert.doesNotMatch(lamp.workshopStopReason ?? '', /首卖前资金不足/, `wip=${withLoaderWip} min=${min}`);
      }
      const exp = (expectedByMin as Record<number, { gold: number; disMin: number; acct: string; net: string }>)[min];
      if (exp) {
        assert.equal(s.money, exp.gold, `wip=${withLoaderWip} min=${min} gold`);
        const f = evaluateWorkshopForecast(s, s.lastRealMs);
        const re = new RegExp(`前 ${exp.disMin} 分钟预计工坊 ${exp.net.replace('.', '\\.')} 金/分、含据点账户 ${exp.acct.replace('.', '\\.')} 金/分`);
        assert.match(f.supplyNote, re, `wip=${withLoaderWip} min=${min} note=${f.supplyNote}`);
        const sRel = deserialize(serialize(s))!;
        assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, f.supplyNote, `wip=${withLoaderWip} min=${min} reload`);
      }
      if (min === 420) {
        assert.equal(s.workers, 3, `wip=${withLoaderWip} min=420 workers`);
        assert.equal(s.money, 0, `wip=${withLoaderWip} min=420 gold`);
      }
    }
  }
});

test('RC9-feedback49-fix19 #7（SD-7919998768 组2）：买100料离线冻结临界（177/180/188/189s）与文案解耦（含装料机在制与空机对照）', () => {
  const makeBase = (withLoaderWip: boolean) => {
    const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    if (withLoaderWip) {
      const loader = s.workshop.layout['0,1']!;
      loader.inProgress = true;
      loader.inProgressRecipe = 'pistol1';
      loader.targetPressId = '2,0';
      loader.progressMs = 0;
    }
    return s;
  };

  // 含装料机在制：177s 首次付料仍不冻结；180s +2 金 / 708 发；188s 仍结算；189s 首次冻结
  {
    const s = makeBase(true);
    assert.equal(buyMaterials(s, 100).ok, true);
    const f = evaluateWorkshopForecast(s, s.lastRealMs);
    assert.match(f.supplyNote, /实际离线冻结临界取决于离开状态与离线时长，不等同于首次付料时刻/);
    assert.doesNotMatch(f.supplyNote, /仅离线 ≤/);

    const runOff = (sec: number) => {
      const c = deserialize(serialize(s))!;
      const res = syncToReal(c, c.lastRealMs + sec * 1000, { isOffline: true });
      return {
        frozen: res.offlineFrozenForLoss,
        dG: c.money - s.money,
        dAmmo: c.ammo.pistol1 - s.ammo.pistol1,
      };
    };
    assert.deepEqual(runOff(177), { frozen: false, dG: 0, dAmmo: 696 });
    assert.deepEqual(runOff(180), { frozen: false, dG: 2, dAmmo: 708 });
    assert.deepEqual(runOff(188), { frozen: false, dG: 2, dAmmo: 732 });
    assert.deepEqual(runOff(189), { frozen: true, dG: 0, dAmmo: 0 });
    assert.equal(runOff(20 * 60).frozen, true);
  }

  // 空机对照：174s 首次付料不冻结，177s 冻结
  {
    const s = makeBase(false);
    assert.equal(buyMaterials(s, 100).ok, true);
    const runOff = (sec: number) => {
      const c = deserialize(serialize(s))!;
      const res = syncToReal(c, c.lastRealMs + sec * 1000, { isOffline: true });
      return { frozen: res.offlineFrozenForLoss, dG: c.money - s.money, dAmmo: c.ammo.pistol1 - s.ammo.pistol1 };
    };
    assert.deepEqual(runOff(174), { frozen: false, dG: 0, dAmmo: 684 });
    assert.deepEqual(runOff(177), { frozen: true, dG: 0, dAmmo: 0 });
  }
});

test('RC9-feedback49-fix19 #7（SD-7919998768 组3）：买1025/1050/1100料突破30分钟尾窗上限，精确报首次付费补料秒数且不回退固定5分钟', () => {
  const makeBase = (withLoaderWip: boolean) => {
    const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    if (withLoaderWip) {
      const loader = s.workshop.layout['0,1']!;
      loader.inProgress = true;
      loader.inProgressRecipe = 'pistol1';
      loader.targetPressId = '2,0';
      loader.progressMs = 0;
    }
    return s;
  };

  for (const [withLoaderWip, cases] of [
    [
      true,
      [
        [1025, 1815],
        [1050, 1854],
        [1100, 1947],
      ],
    ],
    [
      false,
      [
        [1025, 1812],
        [1050, 1851],
        [1100, 1944],
      ],
    ],
  ] as const) {
    for (const [qty, expectedFirstBuySec] of cases) {
      const s = makeBase(withLoaderWip);
      assert.equal(buyMaterials(s, qty).ok, true);
      const f = evaluateWorkshopForecast(s, s.lastRealMs);
      assert.doesNotMatch(f.supplyNote, /前约 5 分钟/, `wip=${withLoaderWip} qty=${qty} no bogus 5m fallback`);
      assert.match(
        f.supplyNote,
        new RegExp(`约第 ${expectedFirstBuySec}s 首次付费补料`),
        `wip=${withLoaderWip} qty=${qty} note=${f.supplyNote}`,
      );
      assert.match(f.supplyNote, /约 437 分钟耗回稳态循环/, `wip=${withLoaderWip} qty=${qty} converge`);

      const sRel = deserialize(serialize(s))!;
      assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, f.supplyNote);

      const sAct = deserialize(serialize(s))!;
      let actualFirstBuySec = 0;
      let prevMoney = sAct.money;
      for (let sec = 1; sec <= 2100; sec++) {
        advance(sAct, 1000);
        if (actualFirstBuySec === 0 && sAct.money < prevMoney) {
          actualFirstBuySec = sec;
          break;
        }
        prevMoney = sAct.money;
      }
      assert.equal(actualFirstBuySec, expectedFirstBuySec, `wip=${withLoaderWip} qty=${qty} actual firstBuySec`);

      const sAct2 = deserialize(serialize(s))!;
      let cycleMin = 0;
      for (let min = 1; min <= 440; min++) {
        advance(sAct2, 60_000);
        if (cycleMin === 0 && sAct2.money <= 5) cycleMin = min;
      }
      assert.equal(cycleMin, 437, `wip=${withLoaderWip} qty=${qty} actual cycleMin`);
    }
  }
});

test('RC9-feedback49-fix20 #7（SD-7921715163 ①）：还薪招至4人后第360与382–420分钟末精确按完整时段均值输出，消除23处−72/−69高估', () => {
  const fmtSigned2Local = (n: number): string => {
    const r = Math.round(n * 100) / 100;
    if (Object.is(r, -0) || r === 0) return '0';
    const abs = Math.abs(r);
    const body = Number.isInteger(abs) ? String(abs) : abs.toFixed(2).replace(/0$/, '');
    return r > 0 ? `+${body}` : `−${body}`;
  };
  const makeBase = (withLoaderWip: boolean) => {
    const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    if (withLoaderWip) {
      const loader = s.workshop.layout['0,1']!;
      loader.inProgress = true;
      loader.inProgressRecipe = 'pistol1';
      loader.targetPressId = '2,0';
      loader.progressMs = 0;
    }
    assert.equal(repayDebt(s, 3).ok, true);
    while (s.workers < 4) assert.equal(recruit(s).ok, true);
    assert.equal(s.workers, 4);
    return s;
  };

  for (const withLoaderWip of [true, false]) {
    const s = makeBase(withLoaderWip);
    for (let min = 1; min <= 420; min++) {
      advance(s, 60_000);
      const isTarget = min === 360 || (min >= 382 && min <= 420);
      if (!isTarget) continue;
      const f = evaluateWorkshopForecast(s, s.lastRealMs);
      if (min === 419) {
        assert.match(
          f.supplyNote,
          /临近发薪（60s 后扣薪 4 金）将欠薪遣散 1 名雇佣工：离线将触发防亏冻结，在线遣散后核心技师仍可续产（预计工坊 −3 金\/分，含据点账户 0 金\/分）/,
        );
      } else if (min <= 418) {
        const disMin = 420 - min;
        if (s.workers === 4 && disMin > 0) {
          const exactAcct = -s.money / disMin;
          const exactNet = exactAcct - 3;
          assert.doesNotMatch(
            f.supplyNote,
            /预计工坊 −72 金\/分、含据点账户 −69 金\/分/,
            `wip=${withLoaderWip} min=${min} must not overestimate -72/-69: ${f.supplyNote}`,
          );
          const expectedFrag = `当前采购期前 ${disMin} 分钟预计工坊 ${fmtSigned2Local(exactNet)} 金/分、含据点账户 ${fmtSigned2Local(exactAcct)} 金/分`;
          assert.ok(
            f.supplyNote.includes(expectedFrag),
            `wip=${withLoaderWip} min=${min} expected "${expectedFrag}" in "${f.supplyNote}"`,
          );
          if (min === 360 || min === 404 || min === 405 || min === 414) {
            const sRel = deserialize(serialize(s))!;
            assert.equal(evaluateWorkshopForecast(sRel, sRel.lastRealMs).supplyNote, f.supplyNote);
          }
        }
      } else {
        // 第 420 分钟末：已完成欠薪遣散降至 3 人，报稳态 −3 / 0
        assert.equal(s.workers, 3, `wip=${withLoaderWip} min=420 workers`);
        assert.match(f.supplyNote, /工坊 −3 金\/分（含据点 \+3 金\/分，账户净 0 金\/分）/);
      }
    }
  }
});

test('RC9-feedback49-fix20 #7（SD-7921715163 ②）：买50与100料明确标注回稳后仍按离开状态和离线时长判断，第437分钟末离线188s/189s/20m实测一致', () => {
  const makeBase = (withLoaderWip: boolean) => {
    const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    if (withLoaderWip) {
      const loader = s.workshop.layout['0,1']!;
      loader.inProgress = true;
      loader.inProgressRecipe = 'pistol1';
      loader.targetPressId = '2,0';
      loader.progressMs = 0;
    }
    return s;
  };

  for (const withLoaderWip of [true, false]) {
    for (const qty of [50, 100]) {
      const s = makeBase(withLoaderWip);
      assert.equal(buyMaterials(s, qty).ok, true);
      const f = evaluateWorkshopForecast(s, s.lastRealMs);
      assert.match(
        f.supplyNote,
        /实际离线冻结临界取决于离开状态与离线时长，不等同于首次付料时刻/,
        `wip=${withLoaderWip} qty=${qty} decoupling wording`,
      );
      assert.match(
        f.supplyNote,
        /约 437 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结）/,
        `wip=${withLoaderWip} qty=${qty} post-converge wording`,
      );
      assert.doesNotMatch(f.supplyNote, /耗回稳态循环后离线正常结算/);

      // 推进至第 437 分钟末并验证离线阈值
      for (let min = 1; min <= 437; min++) advance(s, 60_000);
      assert.equal(s.money, 2, `wip=${withLoaderWip} qty=${qty} min=437 money`);
      const runOff = (sec: number) => {
        const c = deserialize(serialize(s))!;
        const res = syncToReal(c, c.lastRealMs + sec * 1000, { isOffline: true });
        return { frozen: res.offlineFrozenForLoss, dG: c.money - s.money, dAmmo: c.ammo.pistol1 - s.ammo.pistol1 };
      };
      if (withLoaderWip) {
        assert.deepEqual(runOff(188), { frozen: false, dG: 2, dAmmo: 132 });
        assert.deepEqual(runOff(189), { frozen: true, dG: 0, dAmmo: 0 });
        assert.deepEqual(runOff(1200), { frozen: false, dG: 0, dAmmo: 840 });
      }
    }
  }
});

test('RC9-feedback49-fix21 #7（SD-7923219859）：买50与100料全程（含34→32切换点、首购前后、436m/437m）均绝不误称回稳后离线正常结算', () => {
  const makeBase = () => {
    const t0 = new Date(2026, 11, 21, 14, 0, 0, 0).getTime();
    const s = newGame(t0);
    s.workshop.active = true;
    s.flags.firstAmmoTaskPaid = true;
    s.money = 4;
    s.materials = 4;
    s.ammo.pistol1 = 62716;
    s.workers = 1;
    s.wageDebt = 3;
    s.proficiency.pistol1 = 300;
    const lh = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.lighthouseOutpost)!;
    lh.resourcePoint!.owner = 'player';
    lh.resourcePoint!.lastYieldClockMs = 0;
    const tk = s.world.tiles.find((t) => t.id === '4,3')!;
    tk.resourcePoint!.owner = 'player';
    tk.resourcePoint!.lastYieldClockMs = 0;
    assert.equal(removeWorkshopCell(s, '1,1').ok, true);
    assert.equal(placeWorkshopCell(s, '1,1', 'splitter', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
    assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
    assert.equal(setPressRecipe(s, '2,0', 'pistol1').ok, true);
    assert.equal(setPressRecipe(s, '2,1', 'pistol1').ok, true);
    assert.equal(setPressStaff(s, '0,1', 1).ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    assert.equal(setPressStaff(s, '2,1', 1).ok, true);
    assert.equal(setPressAutomation(s, '2,0', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: false }).ok, true);
    const batches = Math.floor((s.ammo.pistol1 - 24) / 12);
    assert.equal(sellAmmoBatch(s, 'pistol1', batches).ok, true);
    const loader = s.workshop.layout['0,1']!;
    loader.inProgress = true;
    loader.inProgressRecipe = 'pistol1';
    loader.targetPressId = '2,0';
    loader.progressMs = 0;
    return s;
  };

  for (const [qty, switchChecks] of [
    [50, [0, 32, 33, 92, 93, 94, 436 * 60, 437 * 60]],
    [100, [0, 116, 117, 176, 177, 178, 436 * 60, 437 * 60]],
  ] as const) {
    const s = makeBase();
    assert.equal(buyMaterials(s, qty).ok, true);
    let cur = 0;
    for (const sec of switchChecks) {
      if (sec > cur) advance(s, (sec - cur) * 1000);
      cur = sec;
      const f = evaluateWorkshopForecast(s, s.lastRealMs);
      assert.doesNotMatch(
        f.supplyNote,
        /后离线正常结算/,
        `qty=${qty} t=${sec}s (m=${s.materials}) must not claim normal offline settlement: ${f.supplyNote}`,
      );
      if (sec < 437 * 60) {
        assert.match(
          f.supplyNote,
          /耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结）/,
          `qty=${qty} t=${sec}s (m=${s.materials}) expected post-converge disclaimer: ${f.supplyNote}`,
        );
      } else {
        assert.equal(s.money, 2, `qty=${qty} t=437m money`);
      }
      if ((qty === 50 && sec === 32) || (qty === 100 && sec === 116)) {
        assert.equal(s.materials + getTotalQueuedRawMaterials(s.workshop), 34, `qty=${qty} t=${sec}s materials before drop`);
      }
      if ((qty === 50 && sec === 33) || (qty === 100 && sec === 117)) {
        assert.equal(s.materials + getTotalQueuedRawMaterials(s.workshop), 32, `qty=${qty} t=${sec}s materials after drop`);
      }
    }

    // 437m 末同一 2 金状态：188s / 189s / 20m 离线校验
    const runOff = (sec: number) => {
      const c = deserialize(serialize(s))!;
      const res = syncToReal(c, c.lastRealMs + sec * 1000, { isOffline: true });
      return { frozen: res.offlineFrozenForLoss, dG: c.money - s.money, dAmmo: c.ammo.pistol1 - s.ammo.pistol1 };
    };
    assert.deepEqual(runOff(188), { frozen: false, dG: 2, dAmmo: 132 });
    assert.deepEqual(runOff(189), { frozen: true, dG: 0, dAmmo: 0 });
    assert.deepEqual(runOff(1200), { frozen: false, dG: 0, dAmmo: 840 });
  }
});
