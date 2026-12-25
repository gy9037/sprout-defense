import { ECONOMY, RECIPES, WORKBENCH, type RecipeId } from './config.ts';
import type { GameState } from './state.ts';
import { isFirstAmmoTaskClaimable } from './actions.ts';
import { isTutorialProtectionActive } from './workbench.ts';
import { diagnoseWorkshopGrid, getWorkshopStaffSnapshot } from './workshopGrid.ts';

export type DebtActionId = 'repay-all' | 'open-tasks' | 'go-market' | 'go-production' | 'contract-on';

export interface DebtAction {
  id: DebtActionId;
  label: string;
  hint: string;
  primary?: boolean;
  targetCellId?: string;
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
  passiveIncomeHint?: string;
  actions: DebtAction[];
}

export interface SellablePartsAssessment {
  devHardLocked: boolean;
  devLockedCount: number;
  devRecommendedKeep: number;
  devSellableCount: number;
  gunHardLocked: boolean;
  gunLockedCount: number;
  gunRecommendedKeep: number;
  gunSellableCount: number;
  gunPurelyExtra: number;
  hasAnySellable: boolean;
  onlyRecommendedKeep: boolean;
  hints: string[];
  label: string;
}

export interface ProductionReadiness {
  hasConnectedPress: boolean;
  minMatCost: number;
  hasRunningConnectedPress: boolean;
  hasInProgressOrBuffer: boolean;
  canSupplyMat: boolean;
  stalledLoaderIds: string[];
  stalledPressIds: string[];
  unstaffedTargetPressIds: string[];
  needRestaffLoader: boolean;
  needRestaffPress: boolean;
  canProduce: boolean;
  targetCellId?: string;
}

/**
 * 评估可手动出售的零件（与 workbench.ts 的保护规则严格一致），区分「可卖 / 建议保留 / 禁止出售」。
 * 纯函数，不修改状态，不自动出售。
 */
export function evaluateSellableParts(s: GameState): SellablePartsAssessment {
  const devHardLocked = !s.workbench.deployed && s.world.tutorialWreckClaimed;
  const devSellableCount = s.workbench.deployed
    ? s.deviceParts
    : devHardLocked
      ? Math.max(0, s.deviceParts - WORKBENCH.deployDevicePartsCost)
      : s.deviceParts;
  const devRecommendedKeep =
    !s.workbench.deployed && !devHardLocked
      ? Math.min(s.deviceParts, WORKBENCH.deployDevicePartsCost)
      : 0;
  const devLockedCount = devHardLocked
    ? Math.min(s.deviceParts, WORKBENCH.deployDevicePartsCost)
    : 0;

  // 与 workbench.ts:13 isTutorialProtectionActive 保持一致：只有尚未首修且仍持有待修 AK-47 时才硬锁定枪械零件。
  const gunHardLocked = isTutorialProtectionActive(s);
  const potentialGunParts = s.gunParts + s.damagedWeapons * WORKBENCH.dismantleGunPartsYield;
  const minKeepGunParts = gunHardLocked ? WORKBENCH.repairGunPartsCost : 0;
  const gunSellableCount = Math.min(
    s.gunParts,
    Math.max(0, potentialGunParts - minKeepGunParts),
  );
  const gunLockedCount = Math.max(0, s.gunParts - gunSellableCount);
  const gunRecommendedKeep =
    gunHardLocked && gunSellableCount > 0
      ? Math.max(0, Math.min(gunSellableCount, WORKBENCH.repairGunPartsCost - gunLockedCount))
      : 0;
  const gunPurelyExtra = Math.max(0, gunSellableCount - gunRecommendedKeep);

  const hints: string[] = [];
  if (devSellableCount > 0) {
    if (devRecommendedKeep > 0) {
      hints.push(`设备零件 ${devRecommendedKeep} 个可手动出售（${ECONOMY.devicePartSellPrice} 金/个），但建议保留用于部署整备台（不自动出售）`);
      const extraDev = devSellableCount - devRecommendedKeep;
      if (extraDev > 0) hints.push(`另有可卖设备零件 ${extraDev} 个（${ECONOMY.devicePartSellPrice} 金/个）`);
    } else {
      hints.push(`可卖设备零件 ${devSellableCount} 个（${ECONOMY.devicePartSellPrice} 金/个）`);
    }
  }
  if (devLockedCount > 0) {
    hints.push(`另 ${devLockedCount} 个设备零件不可售/禁止出售（部署保护）`);
  }
  if (gunSellableCount > 0) {
    if (gunRecommendedKeep > 0 && s.damagedWeapons > 0) {
      hints.push(`枪械零件 ${gunRecommendedKeep} 个可手动出售（${WORKBENCH.gunPartSellPrice} 金/个），有可拆坏枪 ${s.damagedWeapons} 把兜底首修但建议保留以免拆枪`);
      if (gunPurelyExtra > 0) hints.push(`另有可卖枪械零件 ${gunPurelyExtra} 个（${WORKBENCH.gunPartSellPrice} 金/个）`);
    } else {
      hints.push(`可卖枪械零件 ${gunSellableCount} 个（${WORKBENCH.gunPartSellPrice} 金/个）`);
    }
  }
  if (gunLockedCount > 0) {
    hints.push(`另 ${gunLockedCount} 个枪械零件不可售/禁止出售（首修保护）`);
  }

  const hasAnySellable = devSellableCount > 0 || gunSellableCount > 0;
  const onlyRecommendedKeep =
    hasAnySellable &&
    devSellableCount === devRecommendedKeep &&
    gunSellableCount === gunRecommendedKeep;

  return {
    devHardLocked,
    devLockedCount,
    devRecommendedKeep,
    devSellableCount,
    gunHardLocked,
    gunLockedCount,
    gunRecommendedKeep,
    gunSellableCount,
    gunPurelyExtra,
    hasAnySellable,
    onlyRecommendedKeep,
    hints,
    label: onlyRecommendedKeep ? '去黑市查看零件' : '去黑市卖零件筹钱',
  };
}

/**
 * 评估生产间是否确实能开工/续产，并按在途批次的实际配方与可达目标检测停工机台。
 * 无关配方/路径的在岗加工台不会掩盖另一个配方的缺人停工。
 */
export function evaluateProductionReadiness(s: GameState): ProductionReadiness {
  const diag = diagnoseWorkshopGrid(s.workshop);
  const staffSnap = getWorkshopStaffSnapshot(s);
  const hasConnectedPress = diag.ok && diag.connectedPressIds.length > 0;
  const presses = Object.entries(s.workshop.layout).filter(
    ([id, c]) => c.type === 'press' && diag.connectedPressIds.includes(id),
  );
  const loaders = Object.entries(s.workshop.layout).filter(
    ([id, c]) => c.type === 'loader' && diag.connectedLoaderIds.includes(id),
  );
  const staffedPresses = presses.filter(([id]) => (staffSnap.pressStaff[id] ?? 0) > 0);
  const loaderIdsByPress = new Map<string, string[]>();
  for (const [lid] of loaders) {
    for (const pid of diag.loaderToPresses[lid] ?? []) {
      const list = loaderIdsByPress.get(pid);
      if (list) list.push(lid);
      else loaderIdsByPress.set(pid, [lid]);
    }
  }

  // 同线可执行：同一条连通产线同时具备在岗装料台 + 在岗加工台
  const runnableLines: Array<{ lid: string; pid: string; matCost: number }> = [];
  for (const [lid] of loaders) {
    if ((staffSnap.loaderStaff[lid] ?? 0) <= 0) continue;
    for (const pid of diag.loaderToPresses[lid] ?? []) {
      const pc = s.workshop.layout[pid];
      if (!pc || pc.type !== 'press' || !diag.connectedPressIds.includes(pid)) continue;
      if ((staffSnap.pressStaff[pid] ?? 0) <= 0) continue;
      const matCost = RECIPES[pc.recipe ?? 'pistol1'].materialsPerBatch;
      runnableLines.push({ lid, pid, matCost });
    }
  }

  const minMatCost = (
    runnableLines.length > 0
      ? runnableLines.map((l) => l.matCost)
      : staffedPresses.map(([, c]) => RECIPES[c.recipe ?? 'pistol1'].materialsPerBatch)
  ).reduce((min, v) => Math.min(min, v), Infinity);

  const hasRunningConnectedPress = staffedPresses.length > 0;
  const stalledLoaderIds = loaders
    .filter(
      ([id, c]) =>
        (Boolean(c.inProgress) || Boolean(c.pendingDeliveryRecipe)) &&
        (staffSnap.loaderStaff[id] ?? 0) === 0,
    )
    .map(([id]) => id);
  const stalledPressIds = presses
    .filter(
      ([id, c]) =>
        (Boolean(c.inProgress) || (c.inputBuffer ?? 0) > 0) &&
        (staffSnap.pressStaff[id] ?? 0) === 0,
    )
    .map(([id]) => id);

  // 边界 A：加工台有人在岗但无在制/余料，且其可达装料台全部无人时，定位缺人的装料台
  if (stalledLoaderIds.length === 0 && runnableLines.length === 0) {
    for (const [pid, pc] of staffedPresses) {
      if (pc.inProgress || (pc.inputBuffer ?? 0) > 0) continue;
      const matCost = RECIPES[pc.recipe ?? 'pistol1'].materialsPerBatch;
      const canAfford =
        s.materials >= matCost || s.money >= Math.max(0, matCost - s.materials) * ECONOMY.materialPrice;
      if (!canAfford) continue;
      const feedingLoaders = loaderIdsByPress.get(pid) ?? [];
      if (feedingLoaders.length === 0) continue;
      const anyStaffedLoader = feedingLoaders.some((lid) => (staffSnap.loaderStaff[lid] ?? 0) > 0);
      if (!anyStaffedLoader) {
        const lid = feedingLoaders[0]!;
        if (!stalledLoaderIds.includes(lid)) stalledLoaderIds.push(lid);
      }
    }
  }

  const unstaffedTargetPressIds: string[] = [];
  for (const [lid, c] of loaders) {
    if (!c.inProgress && !c.pendingDeliveryRecipe) continue;
    const batchRecipe: RecipeId = c.pendingDeliveryRecipe ?? c.inProgressRecipe ?? 'pistol1';
    const reachable = diag.loaderToPresses[lid] ?? [];
    const matchingPressIds = reachable.filter((pid) => {
      const pc = s.workshop.layout[pid];
      return pc && pc.type === 'press' && (pc.recipe ?? 'pistol1') === batchRecipe;
    });
    if (matchingPressIds.length === 0) continue;
    const hasStaffedMatching = matchingPressIds.some((pid) => (staffSnap.pressStaff[pid] ?? 0) > 0);
    if (!hasStaffedMatching) {
      const preferred =
        c.targetPressId && matchingPressIds.includes(c.targetPressId)
          ? c.targetPressId
          : matchingPressIds[0]!;
      if (!unstaffedTargetPressIds.includes(preferred)) {
        unstaffedTargetPressIds.push(preferred);
      }
    }
  }

  const hasActiveLoaderBatch = loaders.some(
    ([, c]) => Boolean(c.inProgress) || Boolean(c.pendingDeliveryRecipe),
  );
  const hasInProgressOrBuffer =
    presses.some(([, c]) => Boolean(c.inProgress) || (c.inputBuffer ?? 0) > 0) ||
    hasActiveLoaderBatch;
  const hasActiveRunnableInProgress =
    presses.some(([id, c]) => (Boolean(c.inProgress) || (c.inputBuffer ?? 0) > 0) && (staffSnap.pressStaff[id] ?? 0) > 0) ||
    loaders.some(([lid, c]) => {
      if (!c.inProgress && !c.pendingDeliveryRecipe) return false;
      if ((staffSnap.loaderStaff[lid] ?? 0) <= 0) return false;
      const batchRecipe: RecipeId = c.pendingDeliveryRecipe ?? c.inProgressRecipe ?? 'pistol1';
      return (diag.loaderToPresses[lid] ?? []).some((pid) => {
        const pc = s.workshop.layout[pid];
        return pc && pc.type === 'press' && (pc.recipe ?? 'pistol1') === batchRecipe && (staffSnap.pressStaff[pid] ?? 0) > 0;
      });
    });

  const canStartNewBatch = runnableLines.some((l) => {
    const missing = Math.max(0, l.matCost - s.materials);
    return s.materials >= l.matCost || s.money >= missing * ECONOMY.materialPrice;
  });
  const canSupplyMat = hasInProgressOrBuffer || canStartNewBatch;

  const needRestaffLoader = stalledLoaderIds.length > 0;
  const needRestaffPress = stalledPressIds.length > 0 || unstaffedTargetPressIds.length > 0;
  const canProduce = hasConnectedPress && (hasActiveRunnableInProgress || canStartNewBatch);
  const targetCellId =
    stalledLoaderIds[0] ??
    unstaffedTargetPressIds[0] ??
    stalledPressIds[0] ??
    runnableLines[0]?.pid ??
    staffedPresses[0]?.[0] ??
    presses[0]?.[0];

  return {
    hasConnectedPress,
    minMatCost,
    hasRunningConnectedPress,
    hasInProgressOrBuffer,
    canSupplyMat,
    stalledLoaderIds,
    stalledPressIds,
    unstaffedTargetPressIds,
    needRestaffLoader,
    needRestaffPress,
    canProduce,
    ...(targetCellId ? { targetCellId } : {}),
  };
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
    // 3. 检查是否可出售零件，严格与 workbench.ts 保护判定对齐，区分「可卖 / 建议保留 / 禁止出售」
    const partsAssess = evaluateSellableParts(s);
    if (partsAssess.hasAnySellable) {
      actions.push({
        id: 'go-market',
        label: partsAssess.label,
        hint: `${partsAssess.hints.join('；')}（售出后须手动还款）。`,
        primary: actions.length === 0,
      });
    }
  }

  // 4. 检查生产间是否确实能产弹赚钱（含装料台/加工台已扣料在制批次，按实际停工配方/目标机台引回复员）
  const prod = evaluateProductionReadiness(s);

  if (prod.hasConnectedPress && (prod.needRestaffLoader || prod.needRestaffPress)) {
    const stalledNames: string[] = [];
    if (prod.needRestaffLoader) stalledNames.push('装料台');
    if (prod.needRestaffPress) stalledNames.push('加工台');
    const targetDesc = stalledNames.join('、');
    actions.push({
      id: 'go-production',
      label: `去生产间复员/${targetDesc}补工`,
      hint: prod.hasInProgressOrBuffer
        ? `已投料的在制批次因${targetDesc}无人在岗而停工。请前往生产间为${targetDesc}恢复人手（复员/补工），同批可继续产出（不重复扣料）。`
        : `${targetDesc}无人在岗，产线无法开工。请前往生产间为${targetDesc}补工（复员）后再产弹筹钱。`,
      primary: actions.length === 0,
      ...(prod.targetCellId ? { targetCellId: prod.targetCellId } : {}),
    });
  } else if (prod.canProduce) {
    actions.push({
      id: 'go-production',
      label: prod.hasInProgressOrBuffer && s.materials < prod.minMatCost ? '查看在制批次' : '去生产间产弹售卖',
      hint: prod.hasInProgressOrBuffer && s.materials < prod.minMatCost
        ? '已投入原料的在制批次正在加工，等待完工成批后前往黑市售卖并手动还款。'
        : '产线具备续产条件：生产成批弹药并在黑市出售或开启直售，有收入后手动还款。',
      primary: actions.length === 0,
      ...(prod.targetCellId ? { targetCellId: prod.targetCellId } : {}),
    });
  }

  // 5. 核心技师代加工（未开启时提供真实可执行入口并提示工坊影响；已开启时提示周期入账）
  if (s.captain.kind !== 'contract') {
    actions.push({
      id: 'contract-on',
      label: `开启代加工 +${ECONOMY.contractPay * (60000 / ECONOMY.contractMs)}金/分`,
      hint: `手动开启后每 ${ECONOMY.contractMs / 1000} 秒入账 ${ECONOMY.contractPay} 金；核心技师将暂离工坊，工坊产线速度会受影响（无其他在岗人员时将停工）。到账后请手动还款。`,
      primary: actions.length === 0,
    });
  }
  const passiveIncomeHint =
    s.captain.kind === 'contract'
      ? `临时船长合同收益：每 ${ECONOMY.contractMs / 1000} 秒入账 ${ECONOMY.contractPay} 金（核心技师已暂离工坊），到账后请手动还款。`
      : undefined;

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
    ...(passiveIncomeHint ? { passiveIncomeHint } : {}),
    actions,
  };
}
