import { ECONOMY, MINUTE_MS, RECIPES, type RecipeId } from './config.ts';
import { getAmmoSellTierInfo } from './market.ts';
import { linePersons, speedFactor } from './production.ts';
import type { GameState, Line } from './state.ts';
import { evaluateWorkshopForecast, getWorkshopStaffSnapshot, loaderTargetMs, pressTargetMs } from './workshopGrid.ts';

/**
 * 预计产量（发/分）。单人顺序生产 = 批量×60÷基础秒数×（1＋档位加成）；
 * 多人接力受最慢工位限制，不能直接乘人数（PRD 第 04 节）。
 */
export function lineRoundsPerMinute(s: GameState, line: Line, persons: number): number {
  if (!line.recipe || !line.active || !s.learned[line.recipe] || persons <= 0) return 0;
  const r = RECIPES[line.recipe];
  const total = r.stageMs.reduce((a, b) => a + b, 0);
  const slowest = Math.max(...r.stageMs);
  const batches = Math.min((Math.min(persons, 5) * MINUTE_MS) / total, MINUTE_MS / slowest);
  return (batches * r.roundsPerBatch * speedFactor(s, line.recipe)) / 100;
}

export interface Forecast {
  rounds: Record<RecipeId, number>;
  materialsPerMinute: number;
  /** 每分钟净收支：代加工收入 + 已占资源点金币 − 普通人力工资。自用或未售成品不计收入 */
  netPerMinute: number;
}

export interface ForecastChange {
  staff?: { lineId: string; staff: number };
  workersDelta?: number;
  captain?: GameState['captain'];
}

export function forecast(s: GameState, change: ForecastChange = {}): Forecast {
  const rounds: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };
  let materialsPerMinute = 0;
  const captain = change.captain ?? s.captain;
  if (s.workshop.active && !change.staff) {
    const wf = evaluateWorkshopForecast(s);
    rounds.pistol1 = wf.roundsPerMin.pistol1;
    rounds.rifle1 = wf.roundsPerMin.rifle1;
    materialsPerMinute = wf.materialsPerMin;
  } else {
    for (const line of s.lines) {
      const staff = change.staff?.lineId === line.id ? change.staff.staff : line.staff;
      const captainHere = captain.kind === 'line' && captain.lineId === line.id ? 1 : 0;
      const persons = staff + captainHere;
      const r = lineRoundsPerMinute(s, line, persons);
      if (line.recipe) {
        rounds[line.recipe] += r;
        materialsPerMinute += (r / RECIPES[line.recipe].roundsPerBatch) * RECIPES[line.recipe].materialsPerBatch;
      }
    }
  }
  const contractIncome = captain.kind === 'contract' ? (MINUTE_MS / ECONOMY.contractMs) * ECONOMY.contractPay : 0;
  let resourceMoney = 0;
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (rp && rp.owner === 'player') resourceMoney += rp.yieldMoneyPerMin ?? 0;
  }
  const workers = s.workers + (change.workersDelta ?? 0);
  return {
    rounds,
    materialsPerMinute,
    netPerMinute: contractIncome + resourceMoney - workers * ECONOMY.wagePerWorkerPerMinute,
  };
}

export interface ChangePreview {
  before: Forecast;
  after: Forecast;
  /** 玩家可读的前后对比，例如「手枪弹 24→48 发/分 · 净收支 −1→−1 金/分」 */
  text: string;
}

const fmtNet = (n: number): string => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

/** 调岗、招募、队长改岗前的前后对比（PRD 第 03、09 节：操作前显示预计产量与每分钟净收支） */
export function previewChange(s: GameState, change: ForecastChange): ChangePreview {
  const before = forecast(s);
  const after = forecast(s, change);
  const parts: string[] = [];
  for (const r of Object.keys(RECIPES) as RecipeId[]) {
    const b = Math.round(before.rounds[r]);
    const a = Math.round(after.rounds[r]);
    if (b || a) parts.push(`${RECIPES[r].name.replace('一级', '')} ${b}→${a} 发/分`);
  }
  if (!parts.length) parts.push('产量 0→0 发/分');
  parts.push(`净收支 ${fmtNet(before.netPerMinute)}→${fmtNet(after.netPerMinute)} 金/分`);
  return { before, after, text: parts.join(' · ') };
}

export interface ProfitabilitySummary {
  expectedIncomePerMin: number;
  productionNetGoldPerMin: number;
  resourceValuePerMin: number;
  contractIncomePerMin: number;
  wagesPerMin: number;
  netGoldPerMin: number;
  /** RC7-fix1 #21/#22：每分钟实际可变现现金净流（仅计自动卖弹实收 + 代加工 + 资源点金币 − 自动买料支出 − 工资） */
  actualCashNetPerMin: number;
  /** 未开启自动卖弹时的理论库存估值（不计已到账现金） */
  unsoldValuePerMin: number;
  /** 若当前存在缺料停产、只买不卖耗现金、或余额不足跨过保留量，给出明确原因 */
  stopReason: string | null;
  /** 预计收益 < 总工资或实际现金流持续净流出时为净亏损，离线结算将自动锁定防亏 */
  isLoss: boolean;
}

/**
 * RC3/RC4/RC7-fix1 评估当前稳态每分钟净收益与现金流健康度（用于顶栏显示与离线防亏冻结保护）：
 * - 区分「实际现金流」与「未售库存估值」
 * - 缺料且无自动买料/资源点供料 -> 实际产出 0，触发停产与防亏保护
 * - 开自动买料但未开自动卖弹 -> 持续消耗现金且无卖弹入账，触发防亏保护
 * - 开自动买料+自动卖弹但现有金币不足以补齐保留阈值前原料 -> 触发防亏保护
 */
export function evaluateOfflineProfitability(s: GameState, nowRealMs?: number): ProfitabilitySummary {
  let resourceValuePerMin = 0;
  let resourceMatPerMin = 0;
  let resourceGoldPerMin = 0;
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (rp && rp.owner === 'player') {
      resourceMatPerMin += rp.yieldMaterialsPerMin;
      resourceGoldPerMin += rp.yieldMoneyPerMin ?? 0;
      resourceValuePerMin += rp.yieldMaterialsPerMin * ECONOMY.materialPrice + (rp.yieldMoneyPerMin ?? 0);
    }
  }


  const contractIncomePerMin =
    s.captain.kind === 'contract' ? (MINUTE_MS / ECONOMY.contractMs) * ECONOMY.contractPay : 0;
  const wagesPerMin = s.workers * ECONOMY.wagePerWorkerPerMinute;
  const fixedCashNetPerMin = contractIncomePerMin + resourceGoldPerMin - wagesPerMin;

  let productionNetGoldPerMin = 0;
  let realizedWorkshopCashPerMin = 0;
  let unsoldValuePerMin = 0;
  let stopReason: string | null = null;
  let anyAutoBuyWithoutSell = false;
  let cashStarvedForKeep = false;

  if (s.workshop.active) {
    const snap = getWorkshopStaffSnapshot(s);
    const totalLoaderBatchesPerMin = snap.runningLoaderIds.reduce(
      (sum, lid) => sum + MINUTE_MS / loaderTargetMs(snap.loaderStaff[lid] ?? 1),
      0,
    );
    const totalPressDemand = snap.runningPressIds.reduce((sum, pid) => {
      const pc = s.workshop.layout[pid];
      if (!pc || pc.type !== 'press') return sum;
      const rec: RecipeId = pc.recipe ?? 'pistol1';
      if (!s.learned[rec]) return sum;
      return sum + MINUTE_MS / pressTargetMs(s, rec, snap.pressStaff[pid] ?? 1);
    }, 0);
    const scale = totalPressDemand > 0 ? Math.min(1, totalLoaderBatchesPerMin / totalPressDemand) : 0;

    let anyRunnablePress = false;
    let starvedPressCount = 0;
    let totalRunningPresses = 0;

    for (const pid of snap.runningPressIds) {
      const pc = s.workshop.layout[pid];
      if (!pc || pc.type !== 'press') continue;
      const rec: RecipeId = pc.recipe ?? 'pistol1';
      if (!s.learned[rec]) continue;
      totalRunningPresses += 1;
      const r = RECIPES[rec];
      const batchesPerMin = (MINUTE_MS / pressTargetMs(s, rec, snap.pressStaff[pid] ?? 1)) * scale;
      if (batchesPerMin <= 0) continue;

      const allowBuy = pc.autoBuyMaterials !== undefined ? Boolean(pc.autoBuyMaterials) : Boolean(s.workshop.autoBuyMaterials);
      const allowSell = pc.autoSellAmmo !== undefined ? Boolean(pc.autoSellAmmo) : Boolean(s.workshop.autoSellAmmo);

      // RC7-fix3 #21：仅统计「已连通且在岗运转」机台的同配方已付费在制品（装料中、待投递、加工台缓冲、加工中），
      // 既避免断线机台在制品被误算为可售量导致扣薪遣散，也避免仅有装料台已付费在制且余额为 0 时被误判缺资金冻结
      let wipBatches = 0;
      for (const lid of snap.runningLoaderIds) {
        const lc = s.workshop.layout[lid];
        if (!lc || lc.type !== 'loader') continue;
        if (lc.inProgress && (lc.inProgressRecipe ?? 'pistol1') === rec) wipBatches += 1;
        if (lc.pendingDeliveryRecipe === rec) wipBatches += 1;
      }
      for (const rid of snap.runningPressIds) {
        const rc = s.workshop.layout[rid];
        if (!rc || rc.type !== 'press') continue;
        const cRec: RecipeId = rc.recipe ?? 'pistol1';
        if (rc.inProgress && (rc.inProgressRecipe ?? cRec) === rec) wipBatches += 1;
        if (cRec === rec) wipBatches += Math.max(0, Math.floor(rc.inputBuffer ?? 0));
      }
      const wipRounds = wipBatches * r.roundsPerBatch;

      const hasLocalSupply =
        s.materials >= r.materialsPerBatch ||
        resourceMatPerMin > 0 ||
        wipBatches > 0;

      if (!allowBuy && !hasLocalSupply) {
        starvedPressCount += 1;
        continue;
      }
      if (allowBuy && !hasLocalSupply && s.money < (r.materialsPerBatch - s.materials) * ECONOMY.materialPrice) {
        starvedPressCount += 1;
        if (!stopReason) stopReason = '工坊：缺原料且金币不足，无法自动买料';
        continue;
      }

      anyRunnablePress = true;
      const unitPrice = getAmmoSellTierInfo(s, rec, nowRealMs).unitPrice;
      const matCostPerBatch = r.materialsPerBatch * ECONOMY.materialPrice;
      const netPerBatch = Math.max(0, unitPrice - matCostPerBatch);

      let effectiveKeep = Math.max(0, Math.floor(pc.autoSellKeepRounds ?? s.workshop.autoSellKeepRounds ?? 24));
      if (allowSell) {
        for (const other of Object.values(s.workshop.layout)) {
          if (other.type !== 'press' || (other.recipe ?? 'pistol1') !== rec) continue;
          const oSell = other.autoSellAmmo !== undefined ? Boolean(other.autoSellAmmo) : Boolean(s.workshop.autoSellAmmo);
          if (!oSell) continue;
          effectiveKeep = Math.max(
            effectiveKeep,
            Math.max(0, Math.floor(other.autoSellKeepRounds ?? s.workshop.autoSellKeepRounds ?? 24)),
          );
        }
      }

      if (allowBuy && !allowSell) {
        anyAutoBuyWithoutSell = true;
        realizedWorkshopCashPerMin -= batchesPerMin * matCostPerBatch;
        unsoldValuePerMin += batchesPerMin * unitPrice;
        if (!stopReason) stopReason = '工坊：已开自动买料但未开自动卖弹，持续消耗现金';
      } else if (allowBuy && allowSell) {
        // 已付费在制品 + 现有弹药均计入保留量进度，仅对剩余缺口计算首笔售出前的原料现金需求
        const fundedRounds = s.ammo[rec] + wipRounds;
        const needRoundsToSell = Math.max(0, effectiveKeep + r.roundsPerBatch - fundedRounds);
        const needBatchesToSell = Math.ceil(needRoundsToSell / r.roundsPerBatch);
        const needMats = Math.max(0, needBatchesToSell * r.materialsPerBatch - s.materials);
        const cashToFirstSale = needMats * ECONOMY.materialPrice;
        // RC7-fix6 #22：若尚未领取首批弹药启动任务金（40 金）且首批已开工或资金/原料足以开工，则计入即将到账的首奖资金
        const firstBatchMatNeed = wipBatches > 0 ? 0 : Math.max(0, r.materialsPerBatch - s.materials);
        const canEarnFirstReward = !s.flags.firstAmmoTaskPaid && s.money >= firstBatchMatNeed * ECONOMY.materialPrice;
        const availableCashForFirstSale = s.money + (canEarnFirstReward ? ECONOMY.firstAmmoTaskReward : 0);
        // RC7-fix7 #22：若固定净现金流（队长代工 + 资源点金币 − 工资）> 0，则成交前持续入账可补齐首卖原料缺口
        const canFundFirstSale = availableCashForFirstSale >= cashToFirstSale || fixedCashNetPerMin > 0;
        if (!canFundFirstSale) {
          cashStarvedForKeep = true;
          realizedWorkshopCashPerMin -= batchesPerMin * matCostPerBatch;
          if (!stopReason) stopReason = `工坊：余额不足以在保留 ${effectiveKeep} 发前完成首笔自动卖弹`;
        } else {
          productionNetGoldPerMin += batchesPerMin * netPerBatch;
          realizedWorkshopCashPerMin += batchesPerMin * netPerBatch;
        }
      } else if (!allowBuy && allowSell) {
        // 关买开卖且无资源点持续供料时：若有限原料 + 在制品总量甚至无法超过保留量成交，则无法产生任何售弹现金，必须按防亏拦截
        if (resourceMatPerMin <= 0) {
          const maxTotalRounds = s.ammo[rec] + wipRounds + Math.floor(s.materials / r.materialsPerBatch) * r.roundsPerBatch;
          if (maxTotalRounds < effectiveKeep + r.roundsPerBatch) {
            starvedPressCount += 1;
            anyRunnablePress = false;
            if (!stopReason) stopReason = `工坊：有限原料与在制品不足以跨过保留 ${effectiveKeep} 发成交，停产预警`;
            continue;
          }
          if (s.materials < r.materialsPerBatch) {
            // 仓库已无新原料，仅剩当前在制批次，无法持续稳态产金
            starvedPressCount += 1;
            if (!stopReason) stopReason = '工坊：仓库原料耗尽且未开自动买料，完批后将停产';
            continue;
          }
        }
        productionNetGoldPerMin += batchesPerMin * netPerBatch;
        realizedWorkshopCashPerMin += batchesPerMin * unitPrice;
      } else {
        // 不买料不卖弹，仅消耗已有/资源点原料产出库存估值
        productionNetGoldPerMin += batchesPerMin * netPerBatch;
        unsoldValuePerMin += batchesPerMin * netPerBatch;
      }
    }

    if (snap.diagnosis.connectedPressIds.length === 0) {
      stopReason = '工坊：未连通完整流水线，停产';
    } else if (snap.runningLoaderIds.length === 0) {
      stopReason = '工坊：装料台无人值守，停产';
    } else if (totalRunningPresses === 0) {
      stopReason = '工坊：加工台无人值守，停产';
    } else if (!anyRunnablePress && starvedPressCount > 0 && !stopReason) {
      stopReason = '工坊：缺原料且未开自动买料，停开新批';
    }
  } else {
    for (const line of s.lines) {
      const persons = linePersons(s, line);
      if (!line.active || !line.recipe || !s.learned[line.recipe] || persons <= 0) continue;
      const r = RECIPES[line.recipe];
      const rpm = lineRoundsPerMinute(s, line, persons);
      const batchesPerMin = rpm / r.roundsPerBatch;
      const unitPrice = getAmmoSellTierInfo(s, line.recipe, nowRealMs).unitPrice;
      const netPerBatch = Math.max(0, unitPrice - r.materialsPerBatch * ECONOMY.materialPrice);
      productionNetGoldPerMin += batchesPerMin * netPerBatch;
      if (line.autoSellAmmo) {
        realizedWorkshopCashPerMin += batchesPerMin * (line.autoBuyMaterials ? netPerBatch : unitPrice);
      } else if (line.autoBuyMaterials) {
        anyAutoBuyWithoutSell = true;
        realizedWorkshopCashPerMin -= batchesPerMin * r.materialsPerBatch * ECONOMY.materialPrice;
        unsoldValuePerMin += batchesPerMin * unitPrice;
      } else {
        unsoldValuePerMin += batchesPerMin * netPerBatch;
      }
    }
  }


  const expectedIncomePerMin = productionNetGoldPerMin + resourceValuePerMin + contractIncomePerMin;
  const netGoldPerMin = expectedIncomePerMin - wagesPerMin;
  const actualCashNetPerMin =
    realizedWorkshopCashPerMin + resourceGoldPerMin + contractIncomePerMin - wagesPerMin;

  const isLoss =
    (anyAutoBuyWithoutSell && actualCashNetPerMin < 0) ||
    cashStarvedForKeep ||
    expectedIncomePerMin < wagesPerMin;

  return {
    expectedIncomePerMin,
    productionNetGoldPerMin,
    resourceValuePerMin,
    contractIncomePerMin,
    wagesPerMin,
    netGoldPerMin,
    actualCashNetPerMin,
    unsoldValuePerMin,
    stopReason,
    isLoss,
  };
}

export { linePersons };
