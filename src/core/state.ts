import { ECONOMY, RECIPES, type RecipeId } from './config.ts';

export const SAVE_VERSION = 1;

export interface Batch {
  id: number;
  recipe: RecipeId;
  /** 当前所在段 0–4 */
  stage: number;
  /** 本段进度，单位 ms×100（已乘产速系数，整数避免浮点误差） */
  progress: number;
  /** 本段已完成，下游工位被占，等待移交；不占人 */
  waitingHandoff: boolean;
}

export interface Line {
  id: string;
  /** base：队长提供的通用基础线；apprentice：某配方的专用学徒线 */
  kind: 'base' | 'apprentice';
  /** 当前要开的新批次配方；apprentice 线固定 */
  recipe: RecipeId | null;
  /** 是否持续开新批 */
  active: boolean;
  /** 该线上普通制造人力数量（不含队长） */
  staff: number;
  /** 五个工位，各自最多一批 */
  stations: (Batch | null)[];
}

export type CaptainPost = { kind: 'idle' } | { kind: 'line'; lineId: string } | { kind: 'contract' };

export interface GameState {
  version: number;
  /** 游戏时钟（ms） */
  clockMs: number;
  /** 上次与真实时间对账的时刻（ms since epoch），用于离线 */
  lastRealMs: number;
  money: number;
  wageDebt: number;
  materials: number;
  /** 各配方成品弹库存（发） */
  ammo: Record<RecipeId, number>;
  learned: Record<RecipeId, boolean>;
  /** 「子弹类型 × 等级」累计完成批次 */
  proficiency: Record<RecipeId, number>;
  mechanicLevel: number;
  /** 普通人力在册总数 */
  workers: number;
  /** 出征中（战斗保护）人数，M2/M3 使用 */
  deployed: number;
  captain: CaptainPost;
  /** 代加工当前单进度（ms） */
  contractProgressMs: number;
  lines: Line[];
  nextBatchId: number;
  flags: {
    firstAmmoTaskPaid: boolean;
  };
  pistols: number;
}

export function newGame(nowRealMs: number): GameState {
  return {
    version: SAVE_VERSION,
    clockMs: 0,
    lastRealMs: nowRealMs,
    money: 0,
    wageDebt: 0,
    materials: ECONOMY.startMaterials,
    ammo: { pistol1: 0, rifle1: 0 },
    learned: { pistol1: true, rifle1: false },
    proficiency: { pistol1: 0, rifle1: 0 },
    mechanicLevel: 1,
    workers: 0,
    deployed: 0,
    captain: { kind: 'idle' },
    contractProgressMs: 0,
    lines: [makeLine('base', 'base', null)],
    nextBatchId: 1,
    flags: { firstAmmoTaskPaid: false },
    pistols: 1,
  };
}

export function makeLine(id: string, kind: Line['kind'], recipe: RecipeId | null): Line {
  return { id, kind, recipe, active: false, staff: 0, stations: [null, null, null, null, null] };
}

export function productionWorkers(s: GameState): number {
  return s.lines.reduce((n, l) => n + l.staff, 0);
}

export function idleWorkers(s: GameState): number {
  return s.workers - productionWorkers(s) - s.deployed;
}

export function recipeIds(): RecipeId[] {
  return Object.keys(RECIPES) as RecipeId[];
}
