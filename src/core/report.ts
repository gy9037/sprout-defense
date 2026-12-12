import type { RecipeId } from './config.ts';

/** 一段时间推进的账单；在线推进与离线返回共用 */
export interface Report {
  elapsedMs: number;
  /** 离线对账前的原始真实时间差（在线推进时为 0） */
  rawGapMs: number;
  /** 是否触发 8 小时离线结算上限（A12 / A21） */
  cappedByOfflineLimit: boolean;
  income: number;
  wagesDue: number;
  wagesPaid: number;
  debtAdded: number;
  dismissedIdle: number;
  dismissedProduction: number;
  materialsUsed: number;
  materialsGained: number;
  /** 已占领资源点周期产出的子弹原料数量（A10 / A12 / A21） */
  resourceMaterialsGained: number;
  batchesCompleted: number;
  contractsCompleted: number;
  ammoProduced: Record<RecipeId, number>;
  /** 离开期间或结算末产线停工原因（A12 离线账单） */
  stopReasons: string[];
  events: string[];
}

export function emptyReport(): Report {
  return {
    elapsedMs: 0,
    rawGapMs: 0,
    cappedByOfflineLimit: false,
    income: 0,
    wagesDue: 0,
    wagesPaid: 0,
    debtAdded: 0,
    dismissedIdle: 0,
    dismissedProduction: 0,
    materialsUsed: 0,
    materialsGained: 0,
    resourceMaterialsGained: 0,
    batchesCompleted: 0,
    contractsCompleted: 0,
    ammoProduced: { pistol1: 0, rifle1: 0 },
    stopReasons: [],
    events: [],
  };
}
