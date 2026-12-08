import { ECONOMY, MINUTE_MS, RECIPES, type RecipeId } from './config.ts';
import { linePersons, speedFactor } from './production.ts';
import type { GameState, Line } from './state.ts';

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
  /** 每分钟净收支：代加工收入 − 普通人力工资。自用或未售成品不计收入 */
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
  const contractIncome = captain.kind === 'contract' ? (MINUTE_MS / ECONOMY.contractMs) * ECONOMY.contractPay : 0;
  const workers = s.workers + (change.workersDelta ?? 0);
  return {
    rounds,
    materialsPerMinute,
    netPerMinute: contractIncome - workers * ECONOMY.wagePerWorkerPerMinute,
  };
}

export { linePersons };
