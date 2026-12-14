import { ECONOMY, MINUTE_MS, RECIPES, type RecipeId } from './config.ts';
import { getAmmoSellTierInfo } from './market.ts';
import { linePersons, speedFactor } from './production.ts';
import type { GameState, Line } from './state.ts';
import { evaluateWorkshopForecast } from './workshopGrid.ts';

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
  /** 预计收益 < 总工资时为净亏损，离线结算将自动锁定防亏 */
  isLoss: boolean;
}

/**
 * RC3/RC4 评估当前稳态每分钟净收益（用于顶栏亏损预警与离线亏损冻结保护）：
 * - 已连通且有人力的网格工坊 / 启用产线的预计每分钟净产金
 * - 已占领资源点的被动产出价值（原料/分 × 2 金 + 金币/分）
 * - 核心技师代加工收入（4 金/分）
 * vs 每分钟总雇佣工资（普通人力 × 1 金/分）。
 */
export function evaluateOfflineProfitability(s: GameState, nowRealMs?: number): ProfitabilitySummary {
  let productionNetGoldPerMin = 0;
  if (s.workshop.active) {
    productionNetGoldPerMin = evaluateWorkshopForecast(s, nowRealMs).netGoldPerMin;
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
    }
  }

  let resourceValuePerMin = 0;
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (rp && rp.owner === 'player') {
      resourceValuePerMin += rp.yieldMaterialsPerMin * ECONOMY.materialPrice + (rp.yieldMoneyPerMin ?? 0);
    }
  }

  const contractIncomePerMin =
    s.captain.kind === 'contract' ? (MINUTE_MS / ECONOMY.contractMs) * ECONOMY.contractPay : 0;
  const wagesPerMin = s.workers * ECONOMY.wagePerWorkerPerMinute;
  const expectedIncomePerMin = productionNetGoldPerMin + resourceValuePerMin + contractIncomePerMin;
  const netGoldPerMin = expectedIncomePerMin - wagesPerMin;
  return {
    expectedIncomePerMin,
    productionNetGoldPerMin,
    resourceValuePerMin,
    contractIncomePerMin,
    wagesPerMin,
    netGoldPerMin,
    isLoss: expectedIncomePerMin < wagesPerMin,
  };
}

export { linePersons };
