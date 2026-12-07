import type { RecipeId } from './config.ts';

/** 一段时间推进的账单；在线推进与离线返回共用 */
export interface Report {
  elapsedMs: number;
  income: number;
  wagesDue: number;
  wagesPaid: number;
  debtAdded: number;
  dismissedIdle: number;
  dismissedProduction: number;
  materialsUsed: number;
  materialsGained: number;
  batchesCompleted: number;
  contractsCompleted: number;
  ammoProduced: Record<RecipeId, number>;
  events: string[];
}

export function emptyReport(): Report {
  return {
    elapsedMs: 0,
    income: 0,
    wagesDue: 0,
    wagesPaid: 0,
    debtAdded: 0,
    dismissedIdle: 0,
    dismissedProduction: 0,
    materialsUsed: 0,
    materialsGained: 0,
    batchesCompleted: 0,
    contractsCompleted: 0,
    ammoProduced: { pistol1: 0, rifle1: 0 },
    events: [],
  };
}
