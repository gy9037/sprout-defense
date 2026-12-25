import type { BattleState } from './battle.ts';
import type { OnboardingTipId } from './onboarding.ts';
import { createDefaultLoadoutPresets, type LoadoutPreset } from './loadout.ts';
import { ECONOMY, RECIPES, type RecipeId, type WeaponId } from './config.ts';
import { localDayKey } from './market.ts';
import { createDefaultWorkshopGrid, type WorkshopGridState } from './workshopGrid.ts';
import { createInitialWorld, type WorldState } from './world.ts';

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
  /** RC3 缺料时若金币充足自动按黑市价补料 */
  autoBuyMaterials: boolean;
  /** RC3 成品超出保留阈值时自动按当前阶梯收购价卖出 */
  autoSellAmmo: boolean;
  /** RC3 自动卖弹保留发数（0 / 24 / 48 / 96，默认 24） */
  autoSellKeepRounds: number;
}

export type CaptainPost = { kind: 'idle' } | { kind: 'line'; lineId: string } | { kind: 'contract' };

export interface WorkbenchState {
  researched: boolean;
  deployed: boolean;
  /** 首把教学 AK-47 是否已修好；修好前开启 A18 教学防误拆/防误卖保护 */
  firstRifleRepaired: boolean;
}

export interface SquadMemberLoadout {
  weapon: WeaponId;
  ammo: number;
  /** 可选副武器备用手枪（主武器断弹时可切换，须带对应手枪弹） */
  backupPistol?: boolean;
  backupPistolAmmo?: number;
}

export interface ActiveExpedition {
  targetTileId: string;
  targetName: string;
  startedAtClockMs: number;
  durationMs: number;
  remainingMs: number;
  /** 出发后锁定的快照：不可增援、修改或中途调回 */
  snapshot: {
    workers: number;
    squad: SquadMemberLoadout[];
  };
}

export interface AutoLoopStats {
  tileId: string;
  tileName: string;
  runs: number;
  materials: number;
  items: string[];
}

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
  /** 出征中（战斗保护）人数 */
  deployed: number;
  captain: CaptainPost;
  /** 代加工当前单进度（ms） */
  contractProgressMs: number;
  lines: Line[];
  /** RC4 手铺输送带网格工坊状态 */
  workshop: WorkshopGridState;
  nextBatchId: number;
  flags: {
    /** 首批弹药是否已完工（完工只解锁可领任务，不自动发放 40 金） */
    firstAmmoTaskCompleted?: boolean;
    firstAmmoTaskPaid: boolean;
    /** RC9 轻引导全局跳过标记 */
    guideSkipped?: boolean;
    /** RC9 轻引导单次触发已读记录 */
    seenTips?: Partial<Record<OnboardingTipId, boolean>>;
    /** RC9 主线最高已达成里程碑（1..5），单调递增、持久化不倒退 */
    mainlineStepReached?: number;
    /** V0.1.1 任务框已读签名（变更时显示红点，打开后清除且刷新不重复提醒） */
    taskSeenSig?: string;
    /** V0.1.1 引导收尾前玩家是否已实际打开过任务框 */
    taskBoxOpenedOnce?: boolean;
    /** V0.1.1 Fix2 扩舱至 8×4 后玩家是否已实际打开任务框查看下一目标 */
    postExpandTaskSeen?: boolean;
    /** V0.1.1 是否已发生真实首笔售弹（跨日保留） */
    taskFirstSaleDone?: boolean;
  };
  pistols: number;
  /** 完好 AK-47 库存 */
  rifles: number;
  /** 整备台图纸（教学残骸固定奖励） */
  workbenchBlueprint: number;
  /** 设备零件（用于部署整备台，不可替代枪械零件） */
  deviceParts: number;
  /** 枪械零件（拆卸损坏武器获得，用于维修枪械或出售） */
  gunParts: number;
  /** 明确标识的教学待修 AK-47（首修前受 A18 保护） */
  damagedTutorialAk47: number;
  /** 待拆/常规损坏武器 */
  damagedWeapons: number;
  workbench: WorkbenchState;
  world: WorldState;
  expedition: ActiveExpedition | null;
  /** RC4 普通探索点自动循环探索开关（key: tileId） */
  autoLoopExplore: Record<string, boolean>;
  /** RC4 当前自动循环探索累计战利品统计 */
  autoLoopStats: AutoLoopStats | null;
  /** 进行中的资源点占领战状态（未正式结算前退出/刷新恢复战前快照） */
  activeBattle: BattleState | null;
  /** 备战页管理的装备配套方案（RC2） */
  loadoutPresets: LoadoutPreset[];
  /** 24 小时自然日分弹种累计售出批次数（RC3） */
  dailySales: {
    dayKey: string;
    batchesSold: Record<RecipeId, number>;
  };
  /** RC7-fix2 #22：近 60 秒实际现金流水账本（仅记录真实到账收入、自动买料与实付工资，不含未售库存） */
  recentCashLedger: CashLedgerEntry[];
}

export interface CashLedgerEntry {
  clockMs: number;
  income: number;
  autoBuy: number;
  wages: number;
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
    workshop: createDefaultWorkshopGrid(false),
    nextBatchId: 1,
    flags: { firstAmmoTaskCompleted: false, firstAmmoTaskPaid: false, guideSkipped: false, seenTips: {} },
    pistols: 1,
    rifles: 0,
    workbenchBlueprint: 0,
    deviceParts: 0,
    gunParts: 0,
    damagedTutorialAk47: 0,
    damagedWeapons: 0,
    workbench: {
      researched: false,
      deployed: false,
      firstRifleRepaired: false,
    },
    world: createInitialWorld(),
    expedition: null,
    autoLoopExplore: {},
    autoLoopStats: null,
    activeBattle: null,
    loadoutPresets: createDefaultLoadoutPresets(),
    dailySales: {
      dayKey: localDayKey(nowRealMs),
      batchesSold: { pistol1: 0, rifle1: 0 },
    },
    recentCashLedger: [],
  };
}

export function makeLine(id: string, kind: Line['kind'], recipe: RecipeId | null): Line {
  return {
    id,
    kind,
    recipe,
    active: false,
    staff: 0,
    stations: [null, null, null, null, null],
    autoBuyMaterials: false,
    autoSellAmmo: false,
    autoSellKeepRounds: 24,
  };
}

export function productionWorkers(s: GameState): number {
  return s.lines.reduce((n, l) => n + l.staff, 0);
}

export function idleWorkers(s: GameState): number {
  return Math.max(0, s.workers - productionWorkers(s) - s.deployed);
}

export function recipeIds(): RecipeId[] {
  return Object.keys(RECIPES) as RecipeId[];
}
