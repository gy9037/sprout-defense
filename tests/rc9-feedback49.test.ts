import test from 'node:test';
import assert from 'node:assert/strict';
import { newGame } from '../src/core/state.ts';
import { advance, syncToReal, evaluateOfflineLampHint } from '../src/core/sim.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import {
  expandWorkshopGrid,
  placeWorkshopCell,
  removeWorkshopCell,
  evaluateWorkshopForecast,
  setPressAutomation,
  setPressRecipe,
  setPressStaff,
} from '../src/core/workshopGrid.ts';
import { evaluateOnboarding } from '../src/core/onboarding.ts';
import { evaluateResearchTree } from '../src/core/workshopVisual.ts';
import { dispatchExpedition } from '../src/core/expedition.ts';
import { MAP_TILE_IDS } from '../src/core/config.ts';
import { sellAmmoBatch } from '../src/core/actions.ts';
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
