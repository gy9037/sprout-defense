import type { RecipeId } from './config.ts';

export type PressReturnState =
  | 'running'
  | 'waiting'
  | 'short_no_autobuy'
  | 'short_no_money'
  | 'unconnected'
  | 'unstaffed'
  | 'no_recipe';

/** #21：返回时单台加工台状态快照（仅反映返回此刻状态，绝不包含逐台产量） */
export interface PressReturnStatus {
  cellId: string;
  coord: string;
  recipe: RecipeId;
  autoBuyMaterials: boolean;
  autoSellAmmo: boolean;
  shortOfMaterials: boolean;
  shortOfMoney: boolean;
  waitingForMaterial: boolean;
  state: PressReturnState;
}

/** 一段时间推进的账单；在线推进与离线返回共用 */
export type Salvage = Partial<Record<'materials'|'deviceParts'|'gunParts'|'damagedWeapons'|'workbenchBlueprint'|'damagedTutorialAk47',number>>;
export interface Report {
  /** 本次探索新增物资。只供展示，不在开箱时再次结算。 */
  salvage?: Salvage;
  elapsedMs: number;
  /** 离线对账前的原始真实时间差（在线推进时为 0） */
  rawGapMs: number;
  /** 是否触发 8 小时离线结算上限（A12 / A21） */
  cappedByOfflineLimit: boolean;
  /** RC3 是否因离线前净亏损而触发离线锁定保护（0 收益、0 扣薪） */
  offlineFrozenForLoss: boolean;
  /** RC7 #21：结算前/后金币与弹药快照，确保账单收入 − 支出 === 实际金币净变化 */
  startMoney: number;
  endMoney: number;
  startAmmo: Record<RecipeId, number>;
  endAmmo: Record<RecipeId, number>;
  /** RC3 产线自动买料数量与花费 */
  autoBoughtMaterials: number;
  autoSpentMoney: number;
  /** RC3 产线自动卖弹批次、发数与收入 */
  autoSoldBatches: Record<RecipeId, number>;
  autoSoldRounds: Record<RecipeId, number>;
  autoSoldIncome: number;
  /** RC7-fix11 #22：试算推进中首笔自动卖弹与首次欠薪/遣散的先后时刻（ms），用于精确区分首卖前欠薪与首卖后欠薪 */
  firstAutoSaleElapsedMs: number | null;
  firstDebtOrDismissElapsedMs: number | null;
  /** RC7 #21：分项收入明细（autoSoldIncome + contractIncome + resourceMoneyGained + taskRewardIncome === income） */
  contractIncome: number;
  resourceMoneyGained: number;
  taskRewardIncome: number;
  /** RC3 期间恢复的守军数量 */
  garrisonRecovered: number;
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
  /** #21：按弹种汇总的实际完工批数 */
  batchesCompletedByRecipe: Record<RecipeId, number>;
  contractsCompleted: number;
  ammoProduced: Record<RecipeId, number>;
  /** RC9：逐台加工台实际完工发数映射（cellId -> rounds），供 UI 仅在真实完工格弹出 +12 */
  producedByPress: Record<string, number>;
  /** #21：返回时各台加工台状态快照（与离线实际产销严格分离） */
  pressReturnStatuses: PressReturnStatus[];
  /** 离开期间或结算末产线停工原因（A12 离线账单） */
  stopReasons: string[];
  events: string[];
}

export function emptyReport(): Report {
  return {
    elapsedMs: 0,
    rawGapMs: 0,
    cappedByOfflineLimit: false,
    offlineFrozenForLoss: false,
    startMoney: 0,
    endMoney: 0,
    startAmmo: { pistol1: 0, rifle1: 0 },
    endAmmo: { pistol1: 0, rifle1: 0 },
    autoBoughtMaterials: 0,
    autoSpentMoney: 0,
    autoSoldBatches: { pistol1: 0, rifle1: 0 },
    autoSoldRounds: { pistol1: 0, rifle1: 0 },
    autoSoldIncome: 0,
    firstAutoSaleElapsedMs: null,
    firstDebtOrDismissElapsedMs: null,
    contractIncome: 0,
    resourceMoneyGained: 0,
    taskRewardIncome: 0,
    garrisonRecovered: 0,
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
    batchesCompletedByRecipe: { pistol1: 0, rifle1: 0 },
    contractsCompleted: 0,
    ammoProduced: { pistol1: 0, rifle1: 0 },
    producedByPress: {},
    pressReturnStatuses: [],
    stopReasons: [],
    events: [],
  };
}
