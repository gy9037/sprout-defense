import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ECONOMY } from '../src/core/config.ts';
import { newGame } from '../src/core/state.ts';
import { createDefaultWorkshopGrid } from '../src/core/workshopGrid.ts';
import { repayDebt, toggleCaptainContract } from '../src/core/actions.ts';
import { advance } from '../src/core/sim.ts';
import { sellGunPartsBlock } from '../src/core/workbench.ts';
import { evaluateDebtRecovery, evaluateProductionReadiness, evaluateSellableParts } from '../src/core/debtGuide.ts';
import { guideCue } from '../src/ui/guidedTour.ts';

function emptyWarehousePostRepayState() {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;
  s.flags.tourStarted = true;
  s.flags.guideSkipped = false;
  s.workbenchBlueprint = 1;
  s.money = 4;
  s.wageDebt = 4;
  s.materials = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.workers = 0;
  s.deviceParts = 0;
  s.gunParts = 0;
  s.damagedWeapons = 0;
  s.damagedTutorialAk47 = 0;
  // 清空在制与缓冲，确保真正空仓
  for (const c of Object.values(s.workshop.layout)) {
    if (c.type === 'press' || c.type === 'loader') {
      c.inProgress = false;
      c.inputBuffer = 0;
      c.pendingDeliveryRecipe = null;
      c.autoBuyMaterials = false;
      c.autoSellAmmo = false;
    }
  }
  return s;
}

const wbUi = { tab: 'workshop', room: 'workbench', selected: null, tile: '', dispatch: null };

test('SD-8038056565-1a: 清偿后空仓（无钱无料无弹无可领奖励）整备台与浮层指向手动代加工并提示技师离岗影响，61s到账重评研究', () => {
  const s = emptyWarehousePostRepayState();
  const r = repayDebt(s, 4);
  assert.equal(r.ok, true);
  assert.equal(s.money, 0);
  assert.equal(s.wageDebt, 0);

  // firstVoyage.ts 源码契约：须先核 evaluateProductionReadiness 再决定是否展示 go-production，不能开工时提供 contract-on 与暂离工坊提示
  const fvSrc = fs.readFileSync('src/ui/firstVoyage.ts', 'utf8');
  assert.match(fvSrc, /evaluateProductionReadiness\(s\)/);
  assert.match(fvSrc, /data-act="contract-on"/);
  assert.match(fvSrc, /暂离工坊/);
  assert.match(fvSrc, /data-target-cell=/);

  const prodEmpty = evaluateProductionReadiness(s);
  assert.equal(prodEmpty.canProduce, false);
  assert.equal(prodEmpty.needRestaffLoader, false);
  assert.equal(prodEmpty.needRestaffPress, false);

  const cue = guideCue(s, wbUi);
  assert.ok(cue);
  assert.equal(cue.target, '[data-act="contract-on"]');
  assert.match(cue.body, /暂离工坊/);

  // 玩家手动开启代加工，61s 后得 4 金，重新评估变为可研究整备台
  const cap = toggleCaptainContract(s, true);
  assert.equal(cap.ok, true);
  advance(s, 61_000);
  assert.equal(s.money, 4);
  const afterCue = guideCue(s, wbUi);
  assert.ok(afterCue);
  assert.equal(afterCue.target, '[data-act="wb-research"]');

  // 对照：已有付料在制或原料足够时，仍保留生产间入口
  const sWip = emptyWarehousePostRepayState();
  repayDebt(sWip, 4);
  const loaderCell = Object.values(sWip.workshop.layout).find((c) => c.type === 'loader')!;
  loaderCell.inProgress = true;
  assert.equal(evaluateProductionReadiness(sWip).canProduce, true);
  assert.equal(guideCue(sWip, wbUi)?.target, '[data-act="go-deck"]');

  const sMat = emptyWarehousePostRepayState();
  repayDebt(sMat, 4);
  sMat.materials = 4;
  assert.equal(evaluateProductionReadiness(sMat).canProduce, true);
  assert.equal(guideCue(sMat, wbUi)?.target, '[data-act="go-deck"]');
});

test('SD-8038056565-1b: 无待修AK且仅1个枪械零件时，可售数量与黑市实卖对齐（2金），区分可卖/建议保留/禁止出售且不自动出售', () => {
  const s = emptyWarehousePostRepayState();
  repayDebt(s, 4);
  s.damagedTutorialAk47 = 0;
  s.gunParts = 1;

  assert.equal(sellGunPartsBlock(s, 1), null, '黑市应允许手动出售该 1 个枪械零件');
  const assess = evaluateSellableParts(s);
  assert.equal(assess.gunSellableCount, 1);
  assert.equal(assess.gunLockedCount, 0);
  assert.equal(s.gunParts, 1, '评估不得自动出售');
  assert.match(assess.hints.join('；'), /2 金\/个/);

  // 存在待修 AK 时应硬锁定（禁止出售）
  s.damagedTutorialAk47 = 1;
  assert.notEqual(sellGunPartsBlock(s, 1), null);
  const locked = evaluateSellableParts(s);
  assert.equal(locked.gunSellableCount, 0);
  assert.equal(locked.gunLockedCount, 1);
  assert.match(locked.hints.join('；'), /禁止出售/);
});

test('SD-8038056565-2: 双台混配（步枪台2,0有人/手枪台2,2无人）手枪批待交时仍检出2,2停工并给出精确targetCellId', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.wageDebt = 10;
  s.money = 0;
  s.materials = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.workers = 4;
  // 构建合法连通网格：source(0,1)->belt(0,2) No, horizontal: source(0,1)->belt(0,2)? Use 8x4!
  // source(0,1) -> belt(1,1) -> loader(2,1) -> splitter(3,1) -> [3,0 belt dir 0 -> press 4,0 -> belt 5,0 -> bin 6,0] and [3,2 belt dir 0 -> press 4,2 -> belt 5,2 -> bin 6,2]
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0, pendingDeliveryRecipe: 'pistol1', targetPressId: '4,2' },
    '3,1': { type: 'splitter', dir: 0 },
    '3,0': { type: 'belt', dir: 0 },
    '3,2': { type: 'belt', dir: 0 },
    '4,0': { type: 'press', dir: 0, recipe: 'rifle1', staff: 3, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '4,2': { type: 'press', dir: 0, recipe: 'pistol1', staff: 0, inProgress: false, progressMs: 0, inputBuffer: 0 },
    '5,0': { type: 'belt', dir: 0 },
    '5,2': { type: 'belt', dir: 0 },
    '6,0': { type: 'bin', dir: 0 },
    '6,2': { type: 'bin', dir: 0 },
  };
  s.captain.kind = 'idle';

  const prod = evaluateProductionReadiness(s);
  assert.equal(prod.needRestaffPress, true, '步枪台(2,0)有人不能掩盖手枪台(2,2)停工');
  assert.ok(prod.unstaffedTargetPressIds.includes('4,2'));
  assert.equal(prod.targetCellId, '4,2');

  const plan = evaluateDebtRecovery(s);
  const goProd = plan.actions.find((a) => a.id === 'go-production');
  assert.ok(goProd);
  assert.equal(goProd.targetCellId, '4,2');

  // 四态覆盖：撤装料台人手
  s.workshop.layout['2,1']!.staff = 0;
  const prodLoader = evaluateProductionReadiness(s);
  assert.equal(prodLoader.needRestaffLoader, true);
  assert.equal(prodLoader.targetCellId, '2,1');

  // 加工台已收到缓冲但无人
  s.workshop.layout['2,1']!.staff = 1;
  s.workshop.layout['2,1']!.pendingDeliveryRecipe = null;
  s.workshop.layout['2,1']!.targetPressId = undefined;
  s.workshop.layout['4,2']!.inputBuffer = 1;
  const prodBuf = evaluateProductionReadiness(s);
  assert.equal(prodBuf.needRestaffPress, true);
  assert.ok(prodBuf.stalledPressIds.includes('4,2'));
  assert.equal(prodBuf.targetCellId, '4,2');

  // 验证 main.ts go-production 处理 data-target-cell 并设置 wsSelected
  const mainSrc = fs.readFileSync('src/main.ts', 'utf8');
  assert.match(mainSrc, /data-target-cell="\$\{esc\(a\.targetCellId\)\}"/);
  assert.match(mainSrc, /if \(d\.targetCell && state\?\.workshop\.layout\[d\.targetCell\]\)/);
  assert.match(mainSrc, /wsSelected = d\.targetCell;/);
});

test('SD-8038056565-3: 缺弹（0发/6发）关闭配装窗后不回指open-dispatch-modal；0人1金不高亮禁用招募按钮', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workbench.researched = true;
  s.workbench.deployed = true;
  s.damagedTutorialAk47 = 0;
  s.world.tutorialWreckClaimed = false;
  s.workbench.firstRifleRepaired = false;
  s.workers = 1;
  s.pistols = 1;
  s.wageDebt = 0;

  // 0 发和 6 发缺弹：关闭配装窗后（ui.dispatch = null），不应返回 open-dispatch-modal
  for (const ammo of [0, 6]) {
    s.ammo.pistol1 = ammo;
    const cue = guideCue(s, { tab: 'region', room: 'deck', selected: null, tile: 'tile_wreck', dispatch: null });
    assert.ok(cue);
    assert.notEqual(cue.target, '[data-act="open-dispatch-modal"]', `${ammo} 发缺弹时不得直接回指出征按钮形成弹窗环`);
  }

  // 0 人 1 金（低于 6 金招募费）：不得高亮禁用招募按钮
  s.workers = 0;
  s.money = 1;
  assert.ok(s.money < ECONOMY.recruitFee);
  s.ammo.pistol1 = 24;
  const brokeCue = guideCue(s, { tab: 'workshop', room: 'deck', selected: null, tile: '', dispatch: null });
  assert.ok(brokeCue);
  assert.notEqual(brokeCue.target, '[data-act="recruit"]', '0人1金时不得高亮禁用的招募按钮');
  assert.equal(brokeCue.target, '[data-tab="market"]', '有可售弹药时应先引导卖弹筹钱');
});

test('SD-8038056565-4: 离线账单收起态不提前展开灯塔周期明细，展开后 +1 金来源仅出现一次', () => {
  const mainSrc = fs.readFileSync('src/main.ts', 'utf8');
  const billIdx = mainSrc.indexOf('function billDetails(r: Report)');
  assert.ok(billIdx > 0);
  const billEnd = mainSrc.indexOf('function offlineView', billIdx);
  const billSlice = mainSrc.slice(billIdx, billEnd > billIdx ? billEnd : billIdx + 6000);
  const detailsPos = billSlice.indexOf('<details class="off-more">');
  assert.ok(detailsPos > 0);
  const returnPos = billSlice.indexOf('return `');
  const beforeDetails = billSlice.slice(returnPos, detailsPos);
  const insideDetails = billSlice.slice(detailsPos);

  assert.doesNotMatch(beforeDetails, /resourceMoneyGained|灯塔周期|金币 \+/, '收起态不应在折叠栏外提前展示灯塔金币周期明细');
  assert.match(beforeDetails, /off-alerts/, '欠薪与冻结告警仍须保留在折叠栏外');
  assert.equal((insideDetails.match(/activeIncomeRows/g) ?? []).length > 0, true, '展开明细仍保留金币收支表');
});
