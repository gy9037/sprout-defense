import { ECONOMY, RECIPES } from './config.ts';
import type { GameState } from './state.ts';
import { idleWorkers } from './state.ts';
import { isFirstAmmoTaskClaimable } from './actions.ts';
import { diagnoseWorkshopGrid } from './workshopGrid.ts';

export type DebtActionId = 'repay-all' | 'open-tasks' | 'go-market' | 'go-production';

export interface DebtAction {
  id: DebtActionId;
  label: string;
  hint: string;
  primary?: boolean;
}

export interface DebtRecoveryPlan {
  hasDebt: boolean;
  debt: number;
  money: number;
  shortfall: number;
  repayMax: number;
  canFullRepay: boolean;
  status: 'none' | 'can_repay_full' | 'can_repay_partial' | 'need_income' | 'no_path';
  summary: string;
  repayButtonLabel: string;
  actions: DebtAction[];
}

/**
 * 评估欠薪状态与可执行解法（纯函数，不改状态、不推荐被锁招募、不编造空转途径）。
 */
export function evaluateDebtRecovery(s: GameState): DebtRecoveryPlan {
  const debt = Math.max(0, Math.floor(s.wageDebt));
  const money = Math.max(0, Math.floor(s.money));
  if (debt <= 0) {
    return {
      hasDebt: false,
      debt: 0,
      money,
      shortfall: 0,
      repayMax: 0,
      canFullRepay: false,
      status: 'none',
      summary: '',
      repayButtonLabel: '',
      actions: [],
    };
  }

  const repayMax = Math.min(money, debt);
  const shortfall = Math.max(0, debt - money);
  const canFullRepay = money >= debt;
  const repayButtonLabel = canFullRepay
    ? `一键还清（${repayMax} 金）`
    : repayMax > 0
      ? `偿还 ${repayMax} 金（仍欠 ${shortfall} 金）`
      : `资金不足（差 ${shortfall} 金）`;

  const actions: DebtAction[] = [];

  if (canFullRepay) {
    actions.push({
      id: 'repay-all',
      label: `立即还清 ${debt} 金`,
      hint: '资金已足够，手动还款即可清零欠薪并解除招募限制。',
      primary: true,
    });
    return {
      hasDebt: true,
      debt,
      money,
      shortfall: 0,
      repayMax,
      canFullRepay: true,
      status: 'can_repay_full',
      summary: `欠薪 ${debt} 金 · 现有 ${money} 金 · 差 0 金（新收入须手动还款）`,
      repayButtonLabel,
      actions,
    };
  }

  if (repayMax > 0) {
    actions.push({
      id: 'repay-all',
      label: `先还 ${repayMax} 金`,
      hint: `先减少欠薪至 ${shortfall} 金；剩余欠薪需筹钱后手动偿还。`,
      primary: true,
    });
  }

  // 1. 优先检查可领任务奖励
  if (isFirstAmmoTaskClaimable(s)) {
    actions.push({
      id: 'open-tasks',
      label: `领取任务 +${ECONOMY.firstAmmoTaskReward} 金`,
      hint: '首批弹药奖励待领取，领到后请手动点击偿还欠薪。',
      primary: actions.length === 0,
    });
  }

  // 2. 检查可整批出售的弹药库存（提示出征保留弹药）
  const pistolBatches = Math.floor(s.ammo.pistol1 / RECIPES.pistol1.roundsPerBatch);
  const rifleBatches = Math.floor(s.ammo.rifle1 / RECIPES.rifle1.roundsPerBatch);
  if (pistolBatches > 0 || rifleBatches > 0) {
    const parts: string[] = [];
    if (pistolBatches > 0) parts.push(`手枪弹 ${pistolBatches} 批`);
    if (rifleBatches > 0) parts.push(`步枪弹 ${rifleBatches} 批`);
    actions.push({
      id: 'go-market',
      label: '去黑市卖弹筹钱',
      hint: `可售库存：${parts.join('、')}（建议留意出征所需备弹；售出后须手动还款）。`,
      primary: actions.length === 0,
    });
  } else {
    // 3. 检查是否可出售多余零件（不碰教学保护件）
    const canSellDevParts = s.workbench.deployed && s.deviceParts > 0;
    const canSellGunParts = s.workbench.firstRifleRepaired && s.gunParts > 0;
    if (canSellDevParts || canSellGunParts) {
      const partHint = canSellDevParts
        ? `可售设备零件 ${s.deviceParts} 个（3 金/个）`
        : `可售枪械零件 ${s.gunParts} 个（2 金/个）`;
      actions.push({
        id: 'go-market',
        label: '去黑市卖零件筹钱',
        hint: `${partHint}（售出后须手动还款）。`,
        primary: actions.length === 0,
      });
    }
  }

  // 4. 检查生产间是否确实能产弹赚钱（不空口建议无人/无料/断路产线）
  const diag = diagnoseWorkshopGrid(s.workshop);
  const hasConnectedPress = diag.ok && diag.connectedPressIds.length > 0;
  const presses = Object.entries(s.workshop.layout).filter(
    ([id, c]) => c.type === 'press' && diag.connectedPressIds.includes(id),
  );
  const minMatCost = presses.reduce((min, [, c]) => {
    const r = RECIPES[c.recipe ?? 'pistol1'];
    return Math.min(min, r.materialsPerBatch);
  }, Infinity);
  const hasWorkingStaff =
    s.captain.kind !== 'contract' || s.workers > 0 || idleWorkers(s) > 0;
  const hasInProgressOrBuffer = presses.some(([, c]) => Boolean(c.inProgress) || (c.inputBuffer ?? 0) > 0);
  const canSupplyMat =
    hasInProgressOrBuffer ||
    (Number.isFinite(minMatCost) && s.materials >= minMatCost) ||
    (Number.isFinite(minMatCost) && s.money >= minMatCost * ECONOMY.materialPrice);

  if (hasConnectedPress && hasWorkingStaff && canSupplyMat) {
    actions.push({
      id: 'go-production',
      label: '去生产间产弹售卖',
      hint: '产线具备续产条件：生产成批弹药并在黑市出售或开启直售，有收入后手动还款。',
      primary: actions.length === 0,
    });
  }

  const hasEarningPath = actions.some((a) => a.id !== 'repay-all');
  const status = !hasEarningPath
    ? repayMax > 0
      ? 'can_repay_partial'
      : 'no_path'
    : repayMax > 0
      ? 'can_repay_partial'
      : 'need_income';

  const summary =
    status === 'no_path'
      ? `欠薪 ${debt} 金 · 现有 ${money} 金 · 差 ${shortfall} 金（新收入须手动还款；当前无待领奖励、整批可售物资或可续产条件）`
      : `欠薪 ${debt} 金 · 现有 ${money} 金 · 差 ${shortfall} 金（新收入须手动还款）`;

  return {
    hasDebt: true,
    debt,
    money,
    shortfall,
    repayMax,
    canFullRepay: false,
    status,
    summary,
    repayButtonLabel,
    actions,
  };
}
