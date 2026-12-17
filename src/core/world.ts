import { MAP_TILE_IDS, RESOURCE_POINT_SPECS, type ResourcePointSpec } from './config.ts';

export type MapTileKind = 'ark' | 'tutorial_wreck' | 'resource_point' | 'explore_spot' | 'fog';

export type LootGrade = 'common' | 'uncommon' | 'rare';

/**
 * 普通探索点分品级配额（PRD 第 01、06、11 节）。
 * 当前为明确标注的「测试用」配额结构，用于检验 A11 逻辑，不作为正式掉落表。
 */
export interface ExploreQuota {
  isTestQuota: true;
  label: string;
  initial: Record<LootGrade, number>;
  remaining: Record<LootGrade, number>;
}

export interface ResourcePointState {
  owner: 'neutral' | 'player';
  captureProgress: number;
  lastYieldClockMs: number | null;
  yieldMaterialsPerMin: number;
  /** RC4 周期产出金币（沿岸回收场 0，废弃灯塔哨所 1，近海油轮残骸 2） */
  yieldMoneyPerMin: number;
  /** 守军上限（回收场 6 / 灯塔 8 / 油轮 10） */
  garrisonMax: number;
  /** 巡逻守军上限（回收场 4 / 灯塔 5 / 油轮 6） */
  patrolMax: number;
  /** 巢穴增援上限（回收场 2 / 灯塔 3 / 油轮 4） */
  nestMax: number;
  /** 当前剩余巡逻守军 */
  patrolAlive: number;
  /** 当前剩余巢穴增援 */
  nestAlive: number;
  /** 当前总存活守军 = patrolAlive + nestAlive */
  garrisonAlive: number;
  /** 守军恢复计时累计（每满 3,600,000 ms 恢复 1 只，优先补巢穴再补巡逻） */
  garrisonRegenMs: number;
}

export interface MapTile {
  id: string;
  x: number;
  y: number;
  kind: MapTileKind;
  name: string;
  revealed: boolean;
  testQuota?: ExploreQuota;
  /** 普通探索点已访问次数（用于确定性测试配额轮转） */
  exploreVisits?: number;
  resourcePoint?: ResourcePointState;
}

export interface WorldState {
  width: 5;
  height: 5;
  /** 教学残骸独立一次性领取标记（PRD 第 06 节） */
  tutorialWreckClaimed: boolean;
  tiles: MapTile[];
}

export const LOOT_GRADE_NAMES: Record<LootGrade, string> = {
  common: '普通',
  uncommon: '精良',
  rare: '稀有',
};

function makeTestQuota(label: string, common: number, uncommon: number, rare: number): ExploreQuota {
  return {
    isTestQuota: true,
    label,
    initial: { common, uncommon, rare },
    remaining: { common, uncommon, rare },
  };
}

export function makeResourcePointState(spec: ResourcePointSpec): ResourcePointState {
  return {
    owner: 'neutral',
    captureProgress: 0,
    lastYieldClockMs: null,
    yieldMaterialsPerMin: spec.yieldMaterialsPerMin,
    yieldMoneyPerMin: spec.yieldMoneyPerMin,
    garrisonMax: spec.garrisonMax,
    patrolMax: spec.patrolMax,
    nestMax: spec.nestMax,
    patrolAlive: spec.patrolMax,
    nestAlive: spec.nestMax,
    garrisonAlive: spec.garrisonMax,
    garrisonRegenMs: 0,
  };
}

/** 生成 5×5 共 25 格近海区域图：方舟 1、教学残骸 1、可占资源点 3（回收场/灯塔/油轮）、普通探索点 2、航道/迷雾 18 */
export function createInitialWorld(): WorldState {
  const tiles: MapTile[] = [];
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 5; x++) {
      const id = `${x},${y}`;
      const rpSpec = RESOURCE_POINT_SPECS[id];
      if (id === MAP_TILE_IDS.ark) {
        tiles.push({ id, x, y, kind: 'ark', name: '方舟', revealed: true });
      } else if (id === MAP_TILE_IDS.tutorialWreck) {
        tiles.push({ id, x, y, kind: 'tutorial_wreck', name: '近海漂浮残骸', revealed: true });
      } else if (rpSpec) {
        tiles.push({
          id,
          x,
          y,
          kind: 'resource_point',
          name: rpSpec.name,
          revealed: true,
          resourcePoint: makeResourcePointState(rpSpec),
        });
      } else if (id === MAP_TILE_IDS.exploreNorth) {
        tiles.push({
          id,
          x,
          y,
          kind: 'explore_spot',
          name: '北礁漂浮点',
          revealed: true,
          exploreVisits: 0,
          testQuota: makeTestQuota('测试用配额·浅海 Ⅰ 级', 2, 1, 0),
        });
      } else if (id === MAP_TILE_IDS.exploreSouth) {
        tiles.push({
          id,
          x,
          y,
          kind: 'explore_spot',
          name: '南滩沉船点',
          revealed: true,
          exploreVisits: 0,
          testQuota: makeTestQuota('测试用配额·浅海 Ⅱ 级', 2, 1, 1),
        });
      } else {
        tiles.push({ id, x, y, kind: 'fog', name: '迷雾航道', revealed: false });
      }
    }
  }
  return {
    width: 5,
    height: 5,
    tutorialWreckClaimed: false,
    tiles,
  };
}

/** 老存档迁移补齐 RC4 新增高阶占领点（不影响已占领的沿岸回收场及其他节点） */
export function patchWorldResourcePoints(world: WorldState): void {
  for (const tile of world.tiles) {
    if (tile.id === MAP_TILE_IDS.tutorialWreck || tile.kind === 'tutorial_wreck') {
      tile.name = '近海漂浮残骸';
    }
    const spec = RESOURCE_POINT_SPECS[tile.id];
    if (!spec) continue;
    if (tile.kind !== 'resource_point' || !tile.resourcePoint) {
      tile.kind = 'resource_point';
      tile.name = spec.name;
      tile.revealed = true;
      tile.resourcePoint = makeResourcePointState(spec);
    } else {
      const rp = tile.resourcePoint;
      rp.yieldMoneyPerMin = rp.yieldMoneyPerMin ?? spec.yieldMoneyPerMin;
      rp.garrisonMax = rp.garrisonMax ?? spec.garrisonMax;
      rp.patrolMax = rp.patrolMax ?? spec.patrolMax;
      rp.nestMax = rp.nestMax ?? spec.nestMax;
      if (rp.owner === 'player') {
        rp.patrolAlive = rp.patrolAlive ?? 0;
        rp.nestAlive = rp.nestAlive ?? 0;
        rp.garrisonAlive = rp.garrisonAlive ?? 0;
      } else {
        rp.patrolAlive = rp.patrolAlive ?? rp.patrolMax;
        rp.nestAlive = rp.nestAlive ?? rp.nestMax;
        rp.garrisonAlive = rp.garrisonAlive ?? rp.patrolAlive + rp.nestAlive;
      }
      rp.garrisonRegenMs = rp.garrisonRegenMs ?? 0;
    }
  }
}

export function findTile(world: WorldState, tileId: string): MapTile | undefined {
  return world.tiles.find((t) => t.id === tileId);
}

export function totalQuotaRemaining(q: ExploreQuota): number {
  return q.remaining.common + q.remaining.uncommon + q.remaining.rare;
}

export function totalQuotaInitial(q: ExploreQuota): number {
  return q.initial.common + q.initial.uncommon + q.initial.rare;
}

export function isExploreSpotClosed(tile: MapTile): boolean {
  return tile.kind === 'explore_spot' && !!tile.testQuota && totalQuotaRemaining(tile.testQuota) <= 0;
}
