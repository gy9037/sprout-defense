import { BATTLE, EXPEDITION, MAP_TILE_IDS } from './config.ts';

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
  /** RC3 守军上限（6 只：4 巡逻 + 2 增援巢穴） */
  garrisonMax: number;
  /** 当前剩余巡逻守军（0..4） */
  patrolAlive: number;
  /** 当前剩余巢穴增援（0..2） */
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

/** 生成 5×5 共 25 格近海区域图：方舟 1、教学残骸 1、可占回收场 1、普通探索点 2、航道/迷雾 20 */
export function createInitialWorld(): WorldState {
  const tiles: MapTile[] = [];
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 5; x++) {
      const id = `${x},${y}`;
      if (id === MAP_TILE_IDS.ark) {
        tiles.push({ id, x, y, kind: 'ark', name: '方舟', revealed: true });
      } else if (id === MAP_TILE_IDS.tutorialWreck) {
        tiles.push({ id, x, y, kind: 'tutorial_wreck', name: '教学残骸', revealed: true });
      } else if (id === MAP_TILE_IDS.salvageYard) {
        tiles.push({
          id,
          x,
          y,
          kind: 'resource_point',
          name: '沿岸回收场',
          revealed: true,
          resourcePoint: {
            owner: 'neutral',
            captureProgress: 0,
            lastYieldClockMs: null,
            yieldMaterialsPerMin: EXPEDITION.resourcePointYieldPerMinute,
            garrisonMax: BATTLE.garrisonMax,
            patrolAlive: BATTLE.patrolMax,
            nestAlive: BATTLE.nestMax,
            garrisonAlive: BATTLE.garrisonMax,
            garrisonRegenMs: 0,
          },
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
