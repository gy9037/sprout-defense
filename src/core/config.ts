// 首测初值（PRD v1.1）。改初值需重新走通首轮资源账（PRD 第 05 节）。

export const MINUTE_MS = 60_000;
export const OFFLINE_CAP_MS = 8 * 60 * MINUTE_MS;

export type RecipeId = 'pistol1' | 'rifle1';
export type WeaponId = 'pistol' | 'ak47';

export interface Recipe {
  id: RecipeId;
  name: string;
  materialsPerBatch: number;
  roundsPerBatch: number;
  /** 五段（领料、装填、冲压、检测、入库）基础时长，毫秒 */
  stageMs: readonly [number, number, number, number, number];
  recipePrice: number; // 黑市配方价；0 表示注册赠送
  buyBatchPrice: number;
  sellBatchPrice: number;
}

export const STAGE_NAMES = ['领料', '装填', '冲压', '检测', '入库'] as const;

export const RECIPES: Record<RecipeId, Recipe> = {
  pistol1: {
    id: 'pistol1',
    name: '一级手枪弹',
    materialsPerBatch: 2,
    roundsPerBatch: 12,
    stageMs: [4000, 8000, 8000, 6000, 4000],
    recipePrice: 0,
    buyBatchPrice: 10,
    sellBatchPrice: 8,
  },
  rifle1: {
    id: 'rifle1',
    name: '一级步枪弹',
    materialsPerBatch: 3,
    roundsPerBatch: 12,
    stageMs: [6000, 12000, 12000, 9000, 6000],
    recipePrice: 8,
    buyBatchPrice: 14,
    sellBatchPrice: 11,
  },
};

export interface WeaponDef {
  id: WeaponId;
  name: string;
  ammoRecipe: RecipeId;
  defaultRounds: number;
}

export const WEAPONS: Record<WeaponId, WeaponDef> = {
  pistol: { id: 'pistol', name: '手枪', ammoRecipe: 'pistol1', defaultRounds: 12 },
  ak47: { id: 'ak47', name: 'AK-47', ammoRecipe: 'rifle1', defaultRounds: 12 },
};

export interface ProficiencyTier {
  name: string;
  minBatches: number;
  speedBonusPct: number;
  extraLines: number;
}

export const PROFICIENCY_TIERS: readonly ProficiencyTier[] = [
  { name: '学徒工', minBatches: 0, speedBonusPct: 0, extraLines: 0 },
  { name: '初级工', minBatches: 3, speedBonusPct: 10, extraLines: 0 },
  { name: '中级工', minBatches: 10, speedBonusPct: 20, extraLines: 0 },
  { name: '高级工', minBatches: 25, speedBonusPct: 35, extraLines: 1 },
  { name: '技师', minBatches: 55, speedBonusPct: 50, extraLines: 2 },
  { name: '高级技师', minBatches: 105, speedBonusPct: 70, extraLines: 3 },
  { name: '特级技师', minBatches: 180, speedBonusPct: 90, extraLines: 4 },
  { name: '首席技师', minBatches: 300, speedBonusPct: 120, extraLines: 5 },
];

/** 机械师等级 Ⅰ–Ⅳ 对应的普通人力上限（队长另计） */
export const WORKER_CAP_BY_LEVEL: readonly number[] = [0, 3, 5, 7, 10];

export const ECONOMY = {
  startMaterials: 2,
  materialPrice: 2,
  recruitFee: 6,
  wagePerWorkerPerMinute: 1,
  contractMs: 30_000,
  contractPay: 2,
  firstAmmoTaskReward: 40,
  sparePistolPrice: 12,
} as const;

export const WORKBENCH = {
  researchMoneyCost: 4,
  researchBlueprintCost: 1,
  deployDevicePartsCost: 3,
  dismantleGunPartsYield: 2,
  repairGunPartsCost: 2,
  repairMoneyCost: 4,
  gunPartSellPrice: 2,
  damagedWeaponSellPrice: 2,
} as const;

export const TUTORIAL_WRECK_LOOT = {
  workbenchBlueprint: 1,
  deviceParts: 3,
  damagedTutorialAk47: 1,
  damagedWeapons: 1,
  materials: 3,
} as const;

export const EXPEDITION = {
  tutorialWreckDurationMs: 10_000,
  resourcePointYieldPerMinute: 3,
} as const;

export const MAP_TILE_IDS = {
  ark: '1,2',
  tutorialWreck: '2,2',
  salvageYard: '3,2',
  exploreNorth: '2,1',
  exploreSouth: '3,3',
} as const;
