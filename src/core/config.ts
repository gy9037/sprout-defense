// 首测初值（PRD v1.1 + RC3/RC4 演进）。改初值需重新走通首轮资源账（PRD 第 05 节）。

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
  /** RC4 网格工坊单台加工台基础周期（ms）：手枪弹 6s/批、步枪弹 9s/批 */
  pressMs: number;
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
    pressMs: 6000,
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
    pressMs: 9000,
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
export const WORKER_CAP_BY_LEVEL: readonly number[] = [0, 5, 8, 12, 18];

/** RC4 机械师等级 Ⅰ–Ⅳ 对应的手铺输送带工坊网格尺寸（6×4 → 8×4 → 10×5 → 12×5） */
export const WORKSHOP_GRID_BY_LEVEL: readonly { cols: number; rows: number; label: string }[] = [
  { cols: 6, rows: 4, label: '起始小仓' },
  { cols: 6, rows: 4, label: 'Ⅰ 级舱段' },
  { cols: 8, rows: 4, label: 'Ⅱ 级扩舱' },
  { cols: 10, rows: 5, label: 'Ⅲ 级主舱' },
  { cols: 12, rows: 5, label: 'Ⅳ 级全舱' },
];

export interface AmmoSellTier {
  /** 本档累计上限（含，批）；兜底档为 Infinity */
  upto: number;
  /** 单批收购价（金/批，1 批 = 12 发） */
  price: number;
}

/** 24 小时自然日分弹种独立阶梯收购价（防通胀且绝不亏本） */
export const AMMO_SELL_TIERS: Record<RecipeId, readonly AmmoSellTier[]> = {
  pistol1: [
    { upto: 600, price: 8 },
    { upto: 1500, price: 6 },
    { upto: Infinity, price: 5 },
  ],
  rifle1: [
    { upto: 600, price: 11 },
    { upto: 1400, price: 9 },
    { upto: Infinity, price: 8 },
  ],
};

export const AUTO_SELL_KEEP_OPTIONS = [0, 24, 48, 96] as const;

export const ECONOMY = {
  startMaterials: 6,
  materialPrice: 2,
  recruitFee: 6,
  wagePerWorkerPerMinute: 1,
  contractMs: 30_000,
  contractPay: 2,
  firstAmmoTaskTargetBatches: 3,
  firstAmmoTaskReward: 40,
  sparePistolPrice: 12,
  devicePartBuyPrice: 6,
  devicePartSellPrice: 3,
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

/**
 * 非战斗探索/打捞多人时长配置表（暂定待拍板：1 人严格保持 10s / 8s 基线）。
 * 人数仅影响航程耗时，不影响掉落品类、数量、成功率、次数或航程距离。
 */
export const NON_COMBAT_OUTING_CONFIG = {
  /** 可配置人数上限（待拍板试算值） */
  maxHeadcount: 5,
  /** 最低航程下限（ms，待拍板试算值） */
  minDurationMs: 4_000,
  /** 相对 1 人基线时长的收益递减系数表（index = headcount） */
  durationMultiplierByHeadcount: {
    1: 1.0,
    2: 0.85,
    3: 0.75,
    4: 0.68,
    5: 0.62,
  } as Record<number, number>,
} as const;

export function computeNonCombatOutingDurationMs(baseMs: number, headcount: number): number {
  const n = Math.max(1, Math.min(NON_COMBAT_OUTING_CONFIG.maxHeadcount, Math.floor(headcount) || 1));
  if (n <= 1) return baseMs;
  const mult =
    NON_COMBAT_OUTING_CONFIG.durationMultiplierByHeadcount[n] ??
    NON_COMBAT_OUTING_CONFIG.durationMultiplierByHeadcount[NON_COMBAT_OUTING_CONFIG.maxHeadcount] ??
    1.0;
  return Math.max(NON_COMBAT_OUTING_CONFIG.minDurationMs, Math.round((baseMs * mult) / 100) * 100);
}

export const EXPEDITION = {
  tutorialWreckDurationMs: 10_000,
  exploreSpotDurationMs: 8_000,
  exploreSpotResourceMaterials: 2,
  resourcePointYieldPerMinute: 3,
} as const;

export const BATTLE = {
  gridW: 24,
  gridH: 12,
  /** 中央不可通行货棚障碍，留出上下两条可行路径 */
  shed: { x1: 9.2, y1: 4.1, x2: 14.4, y2: 7.9 },
  /** 左侧我方战前部署区（格单位） */
  deployZone: { x1: 0.9, y1: 2.6, x2: 4.3, y2: 9.4 },
  /** 右侧占领圈与信标 */
  captureCircle: { x: 19.5, y: 6.0, radius: 2.6 },
  /** 右侧巢穴增援口坐标（格单位，占领达 50% 时增援怪从此口出现） */
  reinforcementPoint: { x: 22.8, y: 6.0 },
  /** 初期守军警戒感知半径（格单位） */
  mutantAggroRadius: 7.4,
  garrisonMax: 6,
  patrolMax: 4,
  nestMax: 2,
  garrisonRegenIntervalMs: 3_600_000,
  captureTargetMs: 20_000,
  retreatDurationMs: 8_000,
  unitMaxHp: 100,
  unitSpeed: 3.6,
  weapons: {
    pistol: { range: 5.5, intervalMs: 900, damage: 22 },
    ak47: { range: 7.2, intervalMs: 650, damage: 34 },
  },
  /** RC7 #24：提升近战变异怪基础血量至 130，并引入静止/移动开火命中率 */
  hitChanceStationary: 1.0,
  hitChanceMoving: 0.55,
  mutant: {
    maxHp: 130,
    speed: 2.15,
    range: 1.15,
    intervalMs: 1000,
    damage: 15,
  },
} as const;

export const MAP_TILE_IDS = {
  ark: '1,2',
  tutorialWreck: '2,2',
  salvageYard: '3,2',
  exploreNorth: '2,1',
  exploreSouth: '3,3',
  /** RC4 新增高阶战斗占领点 1：废弃灯塔哨所（8 守军：5 巡逻 + 3 巢穴，产出 2 料 + 1 金/分） */
  lighthouseOutpost: '4,1',
  /** RC4 新增高阶战斗占领点 2：近海油轮残骸（10 守军：6 巡逻 + 4 巢穴，产出 4 料 + 2 金/分） */
  oilTankerWreck: '4,3',
} as const;

export interface ResourcePointSpec {
  id: string;
  name: string;
  patrolMax: number;
  nestMax: number;
  garrisonMax: number;
  yieldMaterialsPerMin: number;
  yieldMoneyPerMin: number;
}

export const RESOURCE_POINT_SPECS: Record<string, ResourcePointSpec> = {
  [MAP_TILE_IDS.salvageYard]: {
    id: MAP_TILE_IDS.salvageYard,
    name: '沿岸回收场',
    patrolMax: BATTLE.patrolMax,
    nestMax: BATTLE.nestMax,
    garrisonMax: BATTLE.garrisonMax,
    yieldMaterialsPerMin: EXPEDITION.resourcePointYieldPerMinute,
    yieldMoneyPerMin: 0,
  },
  [MAP_TILE_IDS.lighthouseOutpost]: {
    id: MAP_TILE_IDS.lighthouseOutpost,
    name: '废弃灯塔哨所',
    patrolMax: 5,
    nestMax: 3,
    garrisonMax: 8,
    yieldMaterialsPerMin: 2,
    yieldMoneyPerMin: 1,
  },
  [MAP_TILE_IDS.oilTankerWreck]: {
    id: MAP_TILE_IDS.oilTankerWreck,
    name: '近海油轮残骸',
    patrolMax: 6,
    nestMax: 4,
    garrisonMax: 10,
    yieldMaterialsPerMin: 4,
    yieldMoneyPerMin: 2,
  },
};
