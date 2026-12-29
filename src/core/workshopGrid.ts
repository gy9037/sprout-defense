import {
  ECONOMY,
  MINUTE_MS,
  RECIPES,
  WORKSHOP_GRID_BY_LEVEL,
  type RecipeId,
} from './config.ts';
import { getAmmoSellTierInfo, sellDirectAmmoBatch } from './market.ts';
import { speedFactor } from './production.ts';
import { emptyReport, type Report } from './report.ts';
import type { GameState } from './state.ts';

export type WorkshopTileType = 'belt' | 'splitter' | 'source' | 'loader' | 'press' | 'bin';
/** 0: 东 →, 1: 南 ↓, 2: 西 ←, 3: 北 ↑ */
export type Dir = 0 | 1 | 2 | 3;

export const DIR_ARROWS: readonly string[] = ['→', '↓', '←', '↑'];
export const DIR_NAMES: readonly string[] = ['东', '南', '西', '北'];
export const PRESS_MAX_STAFF = 3;
/** 单台装料台/加工台 0/1/2/3 人运转速度倍率（0 人停机待命，1 人 1.0×，2 人 1.6×，3 人 2.2×） */
export const PRESS_STAFF_MULTIPLIERS: readonly number[] = [0, 1.0, 1.6, 2.2];
/** 装料台基础耗时（3 秒/批） */
export const LOADER_BASE_MS = 3000;
/** RC6 工坊存档架构版本（2 = 含装料台两工序，用于精准区分 RC4/RC5 老存档与玩家主动拆除装料台） */
export const WORKSHOP_SCHEMA_VERSION = 2;
/** 单台加工台待加工半成品药筒缓冲上限（严格 ≤ 2 批） */
export const PRESS_BUFFER_CAP = 2;
/** 兼容别名 */
export const SEMI_BUFFER_CAP_PER_PRESS = PRESS_BUFFER_CAP;
/** SD-8172837597 (#91)：原料架 → 装料台每条独立供料路径真实 FIFO 排队上限 */
export const BELT_RAW_QUEUE_CAP = 6;
/** 单格输送带标准像素长度（与 workshopVisual.TILE_UNIT 严格一致） */
export const RAW_BELT_TILE_PX = 166;
/** 原料箱沿真实路径长度推进的基准速度（px/s，与 workshopVisual.RAW_CRATE_SPEED_PX_PER_SEC 一致） */
export const RAW_BELT_SPEED_PX_PER_SEC = 240;
/** 原料架逐件出仓上带的最小节拍间隔（毫秒；严禁单 tick while 瞬时灌满） */
export const RAW_FEED_INTERVAL_MS = 350;

/** 单件在途原料（严格 FIFO 排队单位） */
export interface RawBeltQueueItem {
  /** 全局递增序号，用于 FIFO 顺序校验与守恒追踪 */
  seq: number;
  /** 原料离开仓库上带时的游戏时刻（毫秒） */
  enqueuedAtMs: number;
  /** 单件数量（固定 1 份原料） */
  qty: 1;
  /** 0..1 沿真实路径推进的物理进度（0=原料架出口，1=装料台入口；从堵点向上游堆积） */
  progress?: number;
}

/** 计算指定路径长度下相邻排队原料箱之间的归一化槽位间距 */
export function rawQueueSlotStep(totalLengthPx: number): number {
  const len = Math.max(1, totalLengthPx);
  const headMargin = Math.min(0.10, 18 / len);
  const tailMargin = Math.min(0.06, 10 / len);
  const usableSpan = Math.max(0.20, 1 - headMargin - tailMargin);
  return usableSpan / Math.max(1, BELT_RAW_QUEUE_CAP - 1);
}

/** 计算 FIFO 原料队列第 queueIndex 个（0=最老队头近装料台，越大越新近原料架）在真实路径上的归一化目标槽位 */
export function rawQueueSlotTarget(queueIndex: number, totalLengthPx: number): number {
  const len = Math.max(1, totalLengthPx);
  const headMargin = Math.min(0.10, 18 / len);
  const tailMargin = Math.min(0.06, 10 / len);
  const slotStep = rawQueueSlotStep(len);
  const idx = Math.max(0, Math.min(BELT_RAW_QUEUE_CAP - 1, queueIndex));
  return Math.max(tailMargin, 1 - headMargin - idx * slotStep);
}

/** 按路径格数估算实际像素总长度（直线与 L 型转角格中心间距均为 RAW_BELT_TILE_PX） */
export function computeRawPathLengthPx(path: string[]): number {
  return Math.max(1, Math.max(0, path.length - 1) * RAW_BELT_TILE_PX);
}

/** 与视觉层一致的当前原料带推进速度（px/s） */
export function rawBeltSpeedForSnap(snap: WorkshopStaffSnapshot): number {
  let maxLoaderStaff = 1;
  for (const lid of snap.runningLoaderIds) {
    maxLoaderStaff = Math.max(maxLoaderStaff, snap.loaderStaff[lid] ?? 1);
  }
  return Math.min(480, RAW_BELT_SPEED_PX_PER_SEC * (1 + (maxLoaderStaff - 1) * 0.35));
}

/** 统计队列中已从下游堵点堆齐并到达自身槽位（可被装料台安全领用）的连续队头件数 */
function getArrivedHeadCount(arr: RawBeltQueueItem[], totalLengthPx: number): number {
  const eps = 1e-3;
  let count = 0;
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i]!;
    const prog = typeof it.progress === 'number' ? it.progress : rawQueueSlotTarget(i, totalLengthPx);
    if (prog + eps >= rawQueueSlotTarget(i, totalLengthPx)) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

/** 输送带选中弹窗/诊断所需的队列状态快照 */
export interface BeltQueueStatus {
  /** 是否属于原料架 → 装料台原料供料路径 */
  isRawFeedPath: boolean;
  /** 当前展示的排队原料件数（单路径为精确值；共用干道取首个阻塞/活跃分支） */
  count: number;
  /** 单路径容量上限（6） */
  cap: number;
  /** 是否处于带满阻塞 */
  full: boolean;
  /** 当前阻塞或等待原因文案 */
  reason: string;
  /** 关联的供料路径 key 列表（`${sourceId}->${loaderId}`） */
  pathKeys: string[];
  /** 多分支共用干道时的分路径明细 */
  branches: Array<{
    pathKey: string;
    sourceId: string;
    loaderId: string;
    count: number;
    cap: number;
    full: boolean;
    reason: string;
  }>;
}


/** RC9 v17：纯视觉过料事件（不写入 GameState/存档，仅由真实分配/改派/到达/产出事件触发） */
export interface WorkshopFlowEvent {
  kind: 'pickup' | 'assign' | 'deliver' | 'produce' | 'raw-enqueue' | 'raw-claim' | 'raw-refund';
  fromId: string;
  toId?: string;
  recipe: RecipeId;
  reassigned?: boolean;
  clockMs: number;
  /** 事件实际发生/完工时的真实游戏时刻（毫秒），避免单步大 dt 推进时误用推进前时钟 */
  atClockMs?: number;
  /** SD-8138752852 (#22): 与 #91 rawQueues FIFO 严格 1:1 对应的纯视觉路径/序号信息 */
  pathKey?: string;
  seq?: number;
  seqs?: number[];
  qty?: number;
}

type WorkshopFlowListener = (ev: WorkshopFlowEvent) => void;
const flowListeners = new Set<WorkshopFlowListener>();
let flowEventSuppressDepth = 0;

export function subscribeWorkshopFlowEvents(fn: WorkshopFlowListener): () => void {
  flowListeners.add(fn);
  return () => {
    flowListeners.delete(fn);
  };
}

/** 隔离离线试算/预览克隆，严禁非真实运行态向全局过料事件总线派发事件 */
export function withSuppressedWorkshopFlowEvents<T>(fn: () => T): T {
  flowEventSuppressDepth += 1;
  try {
    return fn();
  } finally {
    flowEventSuppressDepth = Math.max(0, flowEventSuppressDepth - 1);
  }
}

function emitWorkshopFlowEvent(ev: WorkshopFlowEvent): void {
  if (flowEventSuppressDepth > 0 || flowListeners.size === 0) return;
  for (const fn of flowListeners) fn(ev);
}

export function pressSpeedMultiplier(staff: number): number {
  const n = Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(staff)));
  return PRESS_STAFF_MULTIPLIERS[n] ?? 0;
}

export const DIR_DELTAS: readonly [number, number][] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

export const WORKSHOP_TILE_META: Record<
  WorkshopTileType,
  { name: string; detail: string; cap: number }
> = {
  belt: { name: '输送带', detail: '沿箭头送至相邻一格', cap: 40 },
  splitter: { name: '分流器', detail: '1 进最多 3 出，自动均衡分流（支持 1:2 / 1:3）', cap: 6 },
  source: { name: '原料架', detail: '向箭头方向持续供料（同仓共用）', cap: 4 },
  loader: { name: '装料台', detail: '3s/批装配药筒，须接在原料架与加工台之间（可派驻 1~3 人加速）', cap: 6 },
  press: { name: '加工台', detail: '接半成品按所选配方压制成品弹药（可派驻 1~3 人加速）', cap: 8 },
  bin: { name: '收货箱', detail: '接收输送带送来的全部成品入仓（同仓共用）', cap: 4 },
};

export interface WorkshopCell {
  type: WorkshopTileType;
  dir: Dir;
  /** 仅 press 使用：单台独立配方（未解锁步枪弹前仅可选 pistol1） */
  recipe?: RecipeId;
  /** 仅 press 使用：本台独立半成品输入缓冲（0..PRESS_BUFFER_CAP，严格按连通可达性隔离） */
  inputBuffer?: number;
  /** 仅 loader / press 运行态使用：是否正在推进本批 */
  inProgress?: boolean;
  /** 仅 loader / press 运行态使用：当前在制批次锁定的配方（搬移或存档重载时完整保留） */
  inProgressRecipe?: RecipeId;
  /** 仅 loader 使用：本次在制批次预留的目标加工台格 ID（防止多装料台超额启批） */
  targetPressId?: string;
  /** 仅 loader 只读诊断使用：在途目标因撤人/停工被清空前的最后一次实际派料目标格 ID（不影响派料/扣料/结算/存档版本） */
  lastTargetPressId?: string;
  /** 仅 loader 公平轮询使用：上一次实际派料的下游加工台格 ID（同空闲同负载时轮转避免饿死） */
  lastAssignedPressId?: string;
  /** 仅 loader 使用：已装完但因下游全满而挂起待交货的半成品配方（不吞料、不超塞） */
  pendingDeliveryRecipe?: RecipeId | null;
  /** 仅 loader / press 使用：目标派驻人数（0~3；0=停机待命，1=1.0×，2=1.6×，3=2.2×） */
  staff?: number;
  /** 仅 loader / press 运行态使用：本批已推进毫秒数 */
  progressMs?: number;
  /** RC7 #22 仅 press 使用：单台独立缺料自动买料开关 */
  autoBuyMaterials?: boolean;
  /** RC7 #22 仅 press 使用：单台独立自动卖弹开关 */
  autoSellAmmo?: boolean;
  /** RC7 #22 仅 press 使用：单台独立自动卖弹保留阈值（发） */
  autoSellKeepRounds?: number;
}

export interface WorkshopGridState {
  /** 工坊布局架构版本（2 = RC6 两工序，显式标识以防止误迁移玩家手铺布局） */
  schemaVersion: number;
  /** 是否由网格工坊驱动生产（为保持旧单测零回归，newGame 默认 false，玩家端与 RC4+ 激活为 true） */
  active: boolean;
  cols: number;
  rows: number;
  layout: Record<string, WorkshopCell>;
  history: Record<string, WorkshopCell>[];
  autoBuyMaterials: boolean;
  autoSellAmmo: boolean;
  autoSellKeepRounds: number;
  /** RC7-fix3 #23：从产线抽调到待命、暂不自动回填工坊的雇佣人数（不修改任何机台编制，出征或手动增员时自动释放） */
  reservedIdleWorkers?: number;
  /** RC7-fix4 #23：玩家手动点击「+」指定的优先获配机台顺序（确保抽调后手动给装料台加人准确落到目标机台，重载持久） */
  staffPriority?: string[];
  /** SD-8172837597 (#91)：原料架 → 装料台各独立路径的真实 FIFO 排队（key=`${sourceId}->${loaderId}`，单路径容量上限 6） */
  rawQueues?: Record<string, RawBeltQueueItem[]>;
  /** 原料排队自增序号 */
  rawQueueSeq?: number;
  /** 各原料架多出口轮询游标（key=sourceId），自动跳过带满/阻塞/停工分支 */
  rawFeedRrIndex?: Record<string, number>;
  /** 各原料架下次允许逐件出仓上带的游戏时刻（毫秒） */
  rawFeedNextMs?: Record<string, number>;
}

export function cellId(x: number, y: number): string {
  return `${x},${y}`;
}

export function parseCellId(id: string): [number, number] {
  const [x, y] = id.split(',').map(Number);
  return [x ?? 0, y ?? 0];
}

export function cellCode(id: string): string {
  const [x, y] = parseCellId(id);
  return String.fromCharCode(65 + x) + (y + 1);
}

export function nextCellId(id: string, dir: Dir): string {
  const [x, y] = parseCellId(id);
  const [dx, dy] = DIR_DELTAS[dir]!;
  return `${x + dx},${y + dy}`;
}

export function inBounds(ws: Pick<WorkshopGridState, 'cols' | 'rows'>, id: string): boolean {
  const [x, y] = parseCellId(id);
  return x >= 0 && x < ws.cols && y >= 0 && y < ws.rows;
}

export function gridCapForLevel(level: number): { cols: number; rows: number; label: string } {
  const idx = Math.max(1, Math.min(WORKSHOP_GRID_BY_LEVEL.length - 1, level));
  return WORKSHOP_GRID_BY_LEVEL[idx]!;
}

/**
 * 创建默认 6×4 两工序入门连通工坊布局：
 * (0,3) 原料架↑ → (0,2) 输送带↑ → (0,1) 装料台→ → (1,1) 输送带→ → (2,1) 加工台(手枪弹)→ → (3,1) 输送带→ → (4,1) 收货箱
 * 上方第 0 行留空，玩家可直接在 (1,1) 替换为分流器快速扩建 1 装料 : 2 加工平衡线。
 */
export function createDefaultWorkshopGrid(active = false): WorkshopGridState {
  return {
    schemaVersion: WORKSHOP_SCHEMA_VERSION,
    active,
    cols: 6,
    rows: 4,
    layout: {
      '0,3': { type: 'source', dir: 3 },
      '0,2': { type: 'belt', dir: 3 },
      '0,1': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': {
        type: 'press',
        dir: 0,
        recipe: 'pistol1',
        inputBuffer: 0,
        staff: 1,
        inProgress: false,
        progressMs: 0,
        autoBuyMaterials: false,
        autoSellAmmo: false,
        autoSellKeepRounds: 24,
      },
      '3,1': { type: 'belt', dir: 0 },
      '4,1': { type: 'bin', dir: 0 },
    },
    history: [],
    autoBuyMaterials: false,
    autoSellAmmo: false,
    autoSellKeepRounds: 24,
  };
}

export function cloneLayout(layout: Record<string, WorkshopCell>): Record<string, WorkshopCell> {
  const out: Record<string, WorkshopCell> = {};
  for (const [k, v] of Object.entries(layout)) {
    out[k] = { ...v };
  }
  return out;
}

/**
 * 仅克隆工坊布局结构（type / dir / recipe / staff），剥离所有运行时在制品、缓冲与进度字段。
 * 确保撤销布局（history）绝不会把旧在制批次“凭空复制”回棋盘导致重复退料或重复产出。
 */
export interface LegacyWorkshopAutomation {
  autoBuyMaterials: boolean;
  autoSellAmmo: boolean;
  autoSellKeepRounds: number;
}

export function cloneStructuralLayout(
  layout: Record<string, WorkshopCell>,
  legacyAuto?: LegacyWorkshopAutomation,
): Record<string, WorkshopCell> {
  const out: Record<string, WorkshopCell> = {};
  for (const [k, v] of Object.entries(layout)) {
    if (!v) continue;
    if (v.type === 'press') {
      out[k] = {
        type: 'press',
        dir: v.dir,
        recipe: v.recipe ?? 'pistol1',
        inputBuffer: 0,
        staff: v.staff === undefined ? 1 : v.staff,
        inProgress: false,
        progressMs: 0,
        autoBuyMaterials:
          v.autoBuyMaterials !== undefined ? Boolean(v.autoBuyMaterials) : Boolean(legacyAuto?.autoBuyMaterials),
        autoSellAmmo:
          v.autoSellAmmo !== undefined ? Boolean(v.autoSellAmmo) : Boolean(legacyAuto?.autoSellAmmo),
        autoSellKeepRounds: Math.max(
          0,
          Math.floor(v.autoSellKeepRounds ?? legacyAuto?.autoSellKeepRounds ?? 24),
        ),
      };
    } else if (v.type === 'loader') {
      out[k] = {
        type: 'loader',
        dir: v.dir,
        staff: v.staff === undefined ? 1 : v.staff,
        inProgress: false,
        progressMs: 0,
      };
    } else {
      out[k] = { type: v.type, dir: v.dir };
    }
  }
  return out;
}

/** 退还单个格子内尚未产出的在制品、缓冲与待交批次对应的原料，并清空运行时状态 */
function refundCellWipMaterials(s: GameState, cell: WorkshopCell | undefined): void {
  if (!cell) return;
  if (cell.type === 'press') {
    const rec: RecipeId = cell.recipe ?? 'pistol1';
    const buf = Math.max(0, Math.floor(cell.inputBuffer ?? 0));
    if (buf > 0) {
      s.materials += buf * RECIPES[rec].materialsPerBatch;
    }
    if (cell.inProgress) {
      const runningRec: RecipeId = cell.inProgressRecipe ?? rec;
      s.materials += RECIPES[runningRec].materialsPerBatch;
    }
    cell.inputBuffer = 0;
    cell.inProgress = false;
    cell.inProgressRecipe = undefined;
    cell.progressMs = 0;
  } else if (cell.type === 'loader') {
    if (cell.pendingDeliveryRecipe) {
      s.materials += RECIPES[cell.pendingDeliveryRecipe].materialsPerBatch;
    }
    if (cell.inProgress) {
      const runningRec: RecipeId = cell.inProgressRecipe ?? 'pistol1';
      s.materials += RECIPES[runningRec].materialsPerBatch;
    }
    cell.pendingDeliveryRecipe = null;
    cell.inProgress = false;
    cell.inProgressRecipe = undefined;
    cell.targetPressId = undefined;
    cell.lastTargetPressId = undefined;
    cell.progressMs = 0;
  }
}

export function rawQueuePathKey(sourceId: string, loaderId: string): string {
  return `${sourceId}->${loaderId}`;
}

export function parseRawQueuePathKey(key: string): [string, string] | null {
  const idx = key.indexOf('->');
  if (idx <= 0 || idx >= key.length - 2) return null;
  return [key.slice(0, idx), key.slice(idx + 2)];
}

export function cloneRawQueues(
  queues?: Record<string, RawBeltQueueItem[]>,
): Record<string, RawBeltQueueItem[]> {
  if (!queues || typeof queues !== 'object') return {};
  const out: Record<string, RawBeltQueueItem[]> = {};
  for (const [k, arr] of Object.entries(queues)) {
    if (!Array.isArray(arr) || arr.length === 0) continue;
    out[k] = arr.map((it) => ({ seq: it.seq, enqueuedAtMs: it.enqueuedAtMs, qty: 1, ...(typeof it.progress === 'number' ? { progress: it.progress } : {}) }));
  }
  return out;
}

export function getTotalQueuedRawMaterials(ws: WorkshopGridState): number {
  const queues = ws.rawQueues;
  if (!queues) return 0;
  let total = 0;
  for (const arr of Object.values(queues)) {
    if (!Array.isArray(arr)) continue;
    for (const it of arr) total += it?.qty ?? 1;
  }
  return total;
}

export function getRawQueueLengthForPath(ws: WorkshopGridState, sourceId: string, loaderId: string): number {
  const arr = ws.rawQueues?.[rawQueuePathKey(sourceId, loaderId)];
  return Array.isArray(arr) ? arr.length : 0;
}

export function getRawQueueLengthForLoader(ws: WorkshopGridState, loaderId: string): number {
  const queues = ws.rawQueues;
  if (!queues) return 0;
  let total = 0;
  for (const [k, arr] of Object.entries(queues)) {
    const parsed = parseRawQueuePathKey(k);
    if (parsed && parsed[1] === loaderId && Array.isArray(arr)) {
      total += arr.length;
    }
  }
  return total;
}

/** 退还某条原料排队路径上所有未领用原料回仓库并删除队列（严格幂等，绝不重复退料） */
function refundRawQueuePath(s: GameState, pathKey: string): number {
  const queues = s.workshop.rawQueues;
  if (!queues) return 0;
  const arr = queues[pathKey];
  if (!Array.isArray(arr) || arr.length === 0) {
    delete queues[pathKey];
    return 0;
  }
  let qty = 0;
  for (const it of arr) qty += it?.qty ?? 1;
  if (qty > 0) s.materials += qty;
  delete queues[pathKey];
  if (qty > 0) {
    const parsed = parseRawQueuePathKey(pathKey);
    if (parsed) {
      emitWorkshopFlowEvent({
        kind: 'raw-refund',
        fromId: parsed[0],
        toId: parsed[1],
        recipe: 'pistol1',
        pathKey,
        qty,
        clockMs: s.clockMs,
        atClockMs: s.clockMs,
      });
    }
  }
  return qty;
}

/** 退还指定装料台所有上游未领用原料排队回仓库 */
function refundRawQueuesForLoader(s: GameState, loaderId: string): number {
  const queues = s.workshop.rawQueues;
  if (!queues) return 0;
  let refunded = 0;
  for (const k of Object.keys(queues)) {
    const parsed = parseRawQueuePathKey(k);
    if (parsed && parsed[1] === loaderId) {
      refunded += refundRawQueuePath(s, k);
    }
  }
  return refunded;
}

/** 退还所有原料排队中的未领用原料回仓库并清空队列（用于撤销布局） */
function refundAllRawQueues(s: GameState): number {
  const queues = s.workshop.rawQueues;
  if (!queues) return 0;
  let refunded = 0;
  for (const k of Object.keys(queues)) {
    refunded += refundRawQueuePath(s, k);
  }
  s.workshop.rawQueues = {};
  s.workshop.rawFeedRrIndex = {};
  s.workshop.rawFeedNextMs = {};
  return refunded;
}

/** 校验所有在途原料排队：若路径因拆格/转向/改布局断开，立即一次性退还该路径未领用原料回仓库 */
function settleBrokenRawQueues(s: GameState): number {
  const queues = s.workshop.rawQueues;
  if (!queues) return 0;
  let refunded = 0;
  for (const k of Object.keys(queues)) {
    const parsed = parseRawQueuePathKey(k);
    if (!parsed) {
      refunded += refundRawQueuePath(s, k);
      continue;
    }
    const [sourceId, loaderId] = parsed;
    const srcCell = s.workshop.layout[sourceId];
    const ldrCell = s.workshop.layout[loaderId];
    if (
      !srcCell ||
      srcCell.type !== 'source' ||
      !ldrCell ||
      ldrCell.type !== 'loader' ||
      !findRawSourcePath(s.workshop, loaderId, sourceId)
    ) {
      refunded += refundRawQueuePath(s, k);
    }
  }
  return refunded;
}

/** 查找全部已通过 ≥1 格输送带/分流器连通的 source → loader 供料路径 */
export function findSourceToLoaderPaths(
  ws: WorkshopGridState,
): Array<{ sourceId: string; loaderId: string; path: string[]; pathKey: string }> {
  const sources = Object.keys(ws.layout)
    .filter((id) => ws.layout[id]?.type === 'source')
    .sort();
  const results: Array<{ sourceId: string; loaderId: string; path: string[]; pathKey: string }> = [];
  for (const sourceId of sources) {
    const q: Array<{ id: string; path: string[]; passedConveyor: boolean }> = [
      { id: sourceId, path: [sourceId], passedConveyor: false },
    ];
    const seen = new Set<string>([`${sourceId}|0`]);
    const reachedLoaders = new Set<string>();
    while (q.length > 0) {
      const cur = q.shift()!;
      for (const d of outgoingDirs(ws, cur.id)) {
        const nxt = nextCellId(cur.id, d);
        if (!inBounds(ws, nxt) || cur.path.includes(nxt)) continue;
        const target = ws.layout[nxt];
        if (!target) continue;
        if (target.type === 'belt' || target.type === 'splitter') {
          const key = `${nxt}|1`;
          if (!seen.has(key)) {
            seen.add(key);
            q.push({ id: nxt, path: [...cur.path, nxt], passedConveyor: true });
          }
        } else if (target.type === 'loader' && cur.passedConveyor && !reachedLoaders.has(nxt)) {
          reachedLoaders.add(nxt);
          const fullPath = [...cur.path, nxt];
          results.push({
            sourceId,
            loaderId: nxt,
            path: fullPath,
            pathKey: rawQueuePathKey(sourceId, nxt),
          });
        }
      }
    }
  }
  results.sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.loaderId.localeCompare(b.loaderId));
  return results;
}

/** 诊断单个输送带格的原料 FIFO 排队件数、容量上限（6）及阻塞/等待原因 */
export function getBeltCellQueueStatus(s: GameState, targetCellId: string): BeltQueueStatus {
  const ws = s.workshop;
  const allPaths = findSourceToLoaderPaths(ws);
  const matching = allPaths.filter((p) => p.path.includes(targetCellId));
  if (matching.length === 0) {
    return {
      isRawFeedPath: false,
      count: 0,
      cap: BELT_RAW_QUEUE_CAP,
      full: false,
      reason: '半成品输送段（沿用原有缓冲）',
      pathKeys: [],
      branches: [],
    };
  }
  const snap = getWorkshopStaffSnapshot(s);
  const runningLoaderSet = new Set(snap.runningLoaderIds);
  const branches = matching.map((p) => {
    const arr = ws.rawQueues?.[p.pathKey];
    const count = Array.isArray(arr) ? arr.length : 0;
    const full = count >= BELT_RAW_QUEUE_CAP;
    const loaderCell = ws.layout[p.loaderId];
    const loaderStaff = Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(snap.loaderStaff[p.loaderId] ?? loaderCell?.staff ?? 0)));
    const loaderStopped = !loaderCell || loaderCell.type !== 'loader' || loaderStaff <= 0 || !runningLoaderSet.has(p.loaderId);
    let reason: string;
    if (full) {
      reason = `带满阻塞（${count}/${BELT_RAW_QUEUE_CAP}）`;
    } else if (loaderStopped) {
      reason = '装料台无人值守/停工';
    } else if (loaderCell?.pendingDeliveryRecipe) {
      reason = '下游满载阻塞';
    } else if (s.materials < 1 && count === 0) {
      reason = '缺料';
    } else {
      reason = '正常运输';
    }
    return {
      pathKey: p.pathKey,
      sourceId: p.sourceId,
      loaderId: p.loaderId,
      count,
      cap: BELT_RAW_QUEUE_CAP,
      full,
      reason,
    };
  });
  // 单路径直接展示；多分支共用干道仅在全部分支满带时标记 full=true，避免停工/满带支路掩盖活跃支路状态
  const allFull = branches.every((b) => b.full);
  const primary =
    (allFull ? branches[0] : undefined) ??
    branches.find((b) => b.full) ??
    branches.find((b) => b.reason === '装料台无人值守/停工') ??
    branches.find((b) => b.reason === '缺料') ??
    branches[0]!;
  return {
    isRawFeedPath: true,
    count: primary.count,
    cap: BELT_RAW_QUEUE_CAP,
    full: allFull,
    reason: primary.reason,
    pathKeys: branches.map((b) => b.pathKey),
    branches,
  };
}

/**
 * 原料架 → 装料台真实 FIFO 供料：
 * - 仅消耗仓库已有 s.materials，绝不为了填满 6 格带队而触发自动买料；
 * - 单条独立路径最多 6 件；
 * - 同原料架分出多条路径时按轮询均衡投料，自动跳过带满 6/6、阻塞或无人值守/停工分支，其余分支继续供料。
 */
/**
 * 推进所有在带原料箱沿真实路径长度向下游装料台移动，并严格从下游堵点向上游堆积：
 * - 队头（idx=0）停靠在 rawQueueSlotTarget(0, len)；
 * - 后续每箱停靠在前箱后方至少 slotStep 处，绝不重叠、绝不超越、绝不瞬移。
 */
function stepRawQueues(s: GameState, dt: number, snap: WorkshopStaffSnapshot): void {
  const ws = s.workshop;
  const queues = ws.rawQueues;
  if (!queues || dt <= 0) return;
  const beltSpeed = rawBeltSpeedForSnap(snap);
  const dtSec = dt / 1000;
  for (const pathKey of Object.keys(queues).sort()) {
    const arr = queues[pathKey];
    if (!Array.isArray(arr) || arr.length === 0) continue;
    const parsed = parseRawQueuePathKey(pathKey);
    if (!parsed) continue;
    const [sourceId, loaderId] = parsed;
    const path = findRawSourcePath(ws, loaderId, sourceId);
    if (!path) continue;
    const totalLen = computeRawPathLengthPx(path);
    const slotStep = rawQueueSlotStep(totalLen);
    const maxStep = (beltSpeed * dtSec) / totalLen;
    let prevProgress = 1;
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i]!;
      const slotTarget = rawQueueSlotTarget(i, totalLen);
      const ceiling = i === 0 ? slotTarget : Math.min(slotTarget, Math.max(0, prevProgress - slotStep));
      // 旧存档缺省 progress 时按自身目标槽位平滑承接，新出仓物料始终从 0 开始推进
      const cur = typeof it.progress === 'number' ? it.progress : slotTarget;
      let nextProg: number;
      if (cur < ceiling) {
        nextProg = Math.min(ceiling, cur + maxStep);
      } else {
        // 已越过目标（例如前箱被领用或路径变化），仅向 ceiling 收敛，绝不瞬移到 0
        nextProg = Math.min(cur, slotTarget);
        if (i > 0 && nextProg > ceiling) nextProg = ceiling;
      }
      it.progress = nextProg;
      prevProgress = nextProg;
    }
  }
}

/**
 * 原料架 → 装料台按节拍逐件真实 FIFO 供料（return-8174664600）：
 * - 每个原料架每次仅在达到 rawFeedNextMs[sourceId] 节拍时出仓 1 件（progress=0），绝不单 tick while 瞬时灌满 6 格；
 * - 仅消耗仓库已有 s.materials，绝不为了填满 6 格带队而触发自动买料；
 * - 多分支按轮询均衡投料，自动跳过带满 6/6、阻塞或无人值守/停工分支，停工/满带支路不占轮询配额。
 */
function feedSourceRawQueues(s: GameState, snap: WorkshopStaffSnapshot): number {
  const ws = s.workshop;
  if (!ws.active || s.materials < 1) return 0;
  const allPaths = findSourceToLoaderPaths(ws);
  if (allPaths.length === 0) return 0;

  if (!ws.rawQueues) ws.rawQueues = {};
  if (!ws.rawFeedRrIndex) ws.rawFeedRrIndex = {};
  if (!ws.rawFeedNextMs) ws.rawFeedNextMs = {};
  const runningLoaderSet = new Set(snap.runningLoaderIds);

  // 按 sourceId 分组
  const bySource = new Map<string, Array<{ sourceId: string; loaderId: string; path: string[]; pathKey: string }>>();
  for (const p of allPaths) {
    const arr = bySource.get(p.sourceId) ?? [];
    arr.push(p);
    bySource.set(p.sourceId, arr);
  }

  let fed = 0;
  const sourceIds = [...bySource.keys()].sort();
  for (const sourceId of sourceIds) {
    if (s.materials < 1) break;
    const nextAllowed = ws.rawFeedNextMs[sourceId] ?? 0;
    if (s.clockMs < nextAllowed) continue;

    const branches = bySource.get(sourceId)!;
    const n = branches.length;
    if (n === 0) continue;
    const startIdx = (ws.rawFeedRrIndex[sourceId] ?? 0) % n;
    for (let step = 0; step < n; step++) {
      const idx = (startIdx + step) % n;
      const b = branches[idx]!;
      const loaderCell = ws.layout[b.loaderId];
      if (!loaderCell || loaderCell.type !== 'loader') continue;
      // 跳过停工/无人值守或下游挂起阻塞的分支
      if (!runningLoaderSet.has(b.loaderId)) continue;
      if (loaderCell.pendingDeliveryRecipe) continue;
      const q = ws.rawQueues[b.pathKey] ?? [];
      if (q.length >= BELT_RAW_QUEUE_CAP) continue;
      // 入口净空检查：尾箱必须离开原料架出口至少半个槽位间距，避免长带/极端情况下在 0 处堆叠
      if (q.length > 0) {
        const totalLen = computeRawPathLengthPx(b.path);
        const minClearance = Math.min(0.08, rawQueueSlotStep(totalLen) * 0.5);
        const tailProg = typeof q[q.length - 1]!.progress === 'number' ? q[q.length - 1]!.progress! : 1;
        if (tailProg < minClearance) continue;
      }

      // 真正扣减仓库原料 1 件，从出口 progress=0 入 FIFO 队尾
      s.materials -= 1;
      const seq = (ws.rawQueueSeq ?? 0) + 1;
      ws.rawQueueSeq = seq;
      q.push({ seq, enqueuedAtMs: s.clockMs, qty: 1, progress: 0 });
      ws.rawQueues[b.pathKey] = q;
      ws.rawFeedRrIndex[sourceId] = (idx + 1) % n;
      ws.rawFeedNextMs[sourceId] = s.clockMs + RAW_FEED_INTERVAL_MS;
      const targetRec: RecipeId =
        (loaderCell.targetPressId ? ws.layout[loaderCell.targetPressId]?.recipe : undefined) ??
        loaderCell.inProgressRecipe ??
        'pistol1';
      emitWorkshopFlowEvent({
        kind: 'raw-enqueue',
        fromId: b.sourceId,
        toId: b.loaderId,
        recipe: targetRec,
        pathKey: b.pathKey,
        seq,
        qty: 1,
        clockMs: s.clockMs,
        atClockMs: s.clockMs,
      });
      fed += 1;
      break;
    }
  }
  return fed;
}

/** 退还整张工坊布局中全部未产出的在制品、缓冲原料与在途原料队列（保证撤销布局时物料 100% 守恒） */
function refundAllLayoutWipMaterials(s: GameState): void {
  for (const cell of Object.values(s.workshop.layout)) {
    refundCellWipMaterials(s, cell);
  }
  refundAllRawQueues(s);
}

export function pushWorkshopHistory(ws: WorkshopGridState): void {
  ws.history.push(cloneStructuralLayout(ws.layout));
  if (ws.history.length > 40) ws.history.shift();
}

export function remainingQuota(ws: WorkshopGridState, type: WorkshopTileType): number {
  const used = Object.values(ws.layout).filter((c) => c.type === type).length;
  return Math.max(0, WORKSHOP_TILE_META[type].cap - used);
}

/** 获取某个格子的下游输出方向集合：分流器最多 3 个非来向出口，其余单向，收货箱无出口 */
export function outgoingDirs(ws: WorkshopGridState, id: string): Dir[] {
  const cell = ws.layout[id];
  if (!cell || cell.type === 'bin') return [];
  if (cell.type !== 'splitter') return [cell.dir];
  const backDir = ((cell.dir + 2) % 4) as Dir;
  const candidates: Dir[] = [
    cell.dir,
    ((cell.dir + 1) % 4) as Dir,
    ((cell.dir + 3) % 4) as Dir,
  ];
  return candidates.filter((d) => {
    if (d === backDir) return false;
    const nxt = nextCellId(id, d);
    if (!inBounds(ws, nxt)) return false;
    const target = ws.layout[nxt];
    if (!target || target.type === 'source') return false;
    if (target.type === 'belt' && target.dir === ((d + 2) % 4)) return false;
    return true;
  });
}

export type SplitterOutletStatus =
  | 'ok'
  | 'feeding'
  | 'missing'
  | 'out_of_bounds'
  | 'source'
  | 'reversed'
  | 'dead_end'
  | 'no_bin'
  | 'unstaffed'
  | 'recipe_mismatch'
  | 'full';

export interface SplitterOutletDiag {
  dir: Dir;
  targetId: string | null;
  targetType: WorkshopTileType | null;
  /** 物理邻接（已接非反向非空非原料架） */
  adjacent: boolean;
  /** 全链可达（沿该出口可达至少一台完整接通收货箱的加工台/装料台或收货箱） */
  chainReachable: boolean;
  /** 本批正在供料（当前确有在途/待交付批次经该出口送往目标） */
  feedingNow: boolean;
  /** 该出口当前是否仍可接收新批次（扣除在途预留后仍有缓冲空位且可运转） */
  canAccept?: boolean;
  status: SplitterOutletStatus;
  /** 可达目标 ID 列表（多级分支时列出下游加工台） */
  reachablePressIds: string[];
  reason: string;
  fixHint: string;
}

export interface SplitterDiagnosis {
  inletDir: Dir;
  inletConnected: boolean;
  inletTargetId: string | null;
  inletTargetType: WorkshopTileType | null;
  outletDirs: Dir[];
  outlets: SplitterOutletDiag[];
  connectedOutlets: Array<{ dir: Dir; targetId: string; targetType: WorkshopTileType }>;
  reversedOutlets: Array<{ dir: Dir; targetId: string }>;
  connectedCount: number;
  /** 全链可达出口数 */
  reachableCount: number;
  /** 本批正在供料出口数 */
  feedingCount: number;
  /** 至少有一路可用时为 true（单支路可用不应将整个分流器判为停机） */
  hasUsableBranch: boolean;
  /** 实际指向该分流器的上游来料方向列表 */
  incomingFeederDirs: Dir[];
  /** 实际指向该分流器的上游来料方向数（>=2 表示多路汇流） */
  incomingFeederCount: number;
  /** 是否存在多路汇流 */
  hasMergeWarning: boolean;
  /** 至少有一路当前可接收来料（全链可达且未无人/未满载/配方匹配） */
  acceptingCount: number;
  /** 是否存在支路告警（反向/断头/未接/缺人/配方不符/满载/无入口/汇流） */
  hasBranchWarning: boolean;
  summary: string;
}

function traceOutletReachable(
  ws: WorkshopGridState,
  splitterId: string,
  outDir: Dir,
): {
  kind: 'press' | 'loader' | 'bin' | 'none';
  ids: string[];
  endAt: string | null;
  reason: string;
} {
  const startId = nextCellId(splitterId, outDir);
  if (!inBounds(ws, startId)) return { kind: 'none', ids: [], endAt: null, reason: '出口朝向舱壁' };
  const startCell = ws.layout[startId];
  if (!startCell) return { kind: 'none', ids: [], endAt: startId, reason: '出口前方为空格' };
  if (startCell.type === 'press') return { kind: 'press', ids: [startId], endAt: null, reason: '' };
  if (startCell.type === 'loader') return { kind: 'loader', ids: [startId], endAt: null, reason: '' };
  if (startCell.type === 'bin') return { kind: 'bin', ids: [startId], endAt: null, reason: '' };
  if (startCell.type === 'source') return { kind: 'none', ids: [], endAt: startId, reason: '出口不能顶向原料架' };
  if (startCell.type === 'belt' && startCell.dir === ((outDir + 2) % 4)) {
    return { kind: 'none', ids: [], endAt: startId, reason: '被反向输送带顶回' };
  }

  const q: string[] = [startId];
  const seen = new Set<string>([splitterId, startId]);
  const presses: string[] = [];
  const loaders: string[] = [];
  const bins: string[] = [];
  let lastDeadEnd: string | null = null;
  let lastReason = '末端未接设备';

  while (q.length > 0) {
    const cur = q.shift()!;
    const outs = outgoingDirs(ws, cur);
    if (outs.length === 0) {
      lastDeadEnd = cur;
      lastReason = '输送带末端未接设备';
      continue;
    }
    for (const d of outs) {
      const nxt = nextCellId(cur, d);
      if (!inBounds(ws, nxt)) {
        lastDeadEnd = cur;
        lastReason = '末端朝向舱壁';
        continue;
      }
      if (seen.has(nxt)) continue;
      const target = ws.layout[nxt];
      if (!target) {
        lastDeadEnd = nxt;
        lastReason = `格 ${cellCode(nxt)} 未铺设输送带或设备`;
        continue;
      }
      if (target.type === 'press') {
        seen.add(nxt);
        presses.push(nxt);
      } else if (target.type === 'loader') {
        seen.add(nxt);
        loaders.push(nxt);
      } else if (target.type === 'bin') {
        seen.add(nxt);
        bins.push(nxt);
      } else if (target.type === 'belt' || target.type === 'splitter') {
        if (target.type === 'belt' && target.dir === ((d + 2) % 4)) {
          lastDeadEnd = nxt;
          lastReason = `格 ${cellCode(nxt)} 输送带反向`;
          continue;
        }
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  if (presses.length > 0) return { kind: 'press', ids: sortCellIds(presses), endAt: null, reason: '' };
  if (bins.length > 0) return { kind: 'bin', ids: sortCellIds(bins), endAt: null, reason: '' };
  if (loaders.length > 0) return { kind: 'loader', ids: sortCellIds(loaders), endAt: null, reason: '' };
  return { kind: 'none', ids: [], endAt: lastDeadEnd, reason: lastReason };
}

function splitterOutletPassesToTarget(
  ws: WorkshopGridState,
  splitterId: string,
  outDir: Dir,
  targetId: string,
): boolean {
  const first = nextCellId(splitterId, outDir);
  if (!inBounds(ws, first)) return false;
  const firstCell = ws.layout[first];
  if (!firstCell || firstCell.type === 'source') return false;
  if (firstCell.type === 'belt' && firstCell.dir === ((outDir + 2) % 4)) return false;
  if (first === targetId) return true;
  if (firstCell.type !== 'belt' && firstCell.type !== 'splitter') return false;
  const q: string[] = [first];
  const seen = new Set<string>([splitterId, first]);
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const d of outgoingDirs(ws, cur)) {
      const nxt = nextCellId(cur, d);
      if (!inBounds(ws, nxt) || seen.has(nxt)) continue;
      if (nxt === targetId) return true;
      const cell = ws.layout[nxt];
      if (!cell) continue;
      if (cell.type === 'belt' || cell.type === 'splitter') {
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  return false;
}

export const RAW_PARCEL_DURATION_MS = 850;

interface RawTransitRecord {
  fromId: string;
  toId: string;
  createdClockMs: number;
}

const rawTransitsByWs = new WeakMap<WorkshopGridState, RawTransitRecord[]>();

function findRawSourcePath(
  ws: WorkshopGridState,
  loaderId: string,
  preferredSourceId?: string,
): string[] | null {
  const sources =
    preferredSourceId && ws.layout[preferredSourceId]?.type === 'source'
      ? [preferredSourceId]
      : Object.keys(ws.layout)
          .filter((cid) => ws.layout[cid]?.type === 'source')
          .sort();
  if (sources.length === 0) return null;
  // 与 findConnectedPathFromSource 保持完全一致：必须经由至少一格输送带/分流器，确保双原料架布局下选路与真实原料箱一致
  const q: Array<{ id: string; path: string[]; passedConveyor: boolean }> = sources.map((id) => ({
    id,
    path: [id],
    passedConveyor: false,
  }));
  const seen = new Set<string>(sources.map((id) => `${id}|0`));
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const d of outgoingDirs(ws, cur.id)) {
      const nxt = nextCellId(cur.id, d);
      if (!inBounds(ws, nxt) || cur.path.includes(nxt)) continue;
      const cell = ws.layout[nxt];
      if (!cell) continue;
      if (nxt === loaderId && cur.passedConveyor) return [...cur.path, nxt];
      if (cell.type === 'belt' || cell.type === 'splitter') {
        const key = `${nxt}|1`;
        if (!seen.has(key)) {
          seen.add(key);
          q.push({ id: nxt, path: [...cur.path, nxt], passedConveyor: true });
        }
      }
    }
  }
  return null;
}

export function recordWorkshopRawTransit(
  ws: WorkshopGridState,
  fromId: string,
  toId: string,
  createdClockMs: number,
): void {
  if (flowEventSuppressDepth > 0) return;
  const path = findRawSourcePath(ws, toId, fromId);
  if (!path) return;
  const list = rawTransitsByWs.get(ws) ?? [];
  list.push({ fromId: path[0]!, toId, createdClockMs });
  rawTransitsByWs.set(ws, list);
}

export function dropWorkshopRawTransitsForLoader(ws: WorkshopGridState, loaderId: string): void {
  const list = rawTransitsByWs.get(ws);
  if (!list || list.length === 0) return;
  const next = list.filter((tr) => tr.toId !== loaderId);
  if (next.length > 0) {
    rawTransitsByWs.set(ws, next);
  } else {
    rawTransitsByWs.delete(ws);
  }
}

export function clearWorkshopRawTransits(ws: WorkshopGridState): void {
  rawTransitsByWs.delete(ws);
}

function pruneAndListWorkshopRawTransits(
  ws: WorkshopGridState,
  clockMs: number | undefined,
  connectedLoaderSet: Set<string>,
  runningLoaderSet: Set<string> | null,
): RawTransitRecord[] {
  const list = rawTransitsByWs.get(ws);
  if (!list || list.length === 0) return [];
  const alive: RawTransitRecord[] = [];
  for (const tr of list) {
    const lc = ws.layout[tr.toId];
    if (!lc || lc.type !== 'loader') continue;
    // 退料/撤批/仅剩待交付半成品（inProgress=false）时，不存在真实在途原料箱
    if (!lc.inProgress) continue;
    if (!connectedLoaderSet.has(tr.toId)) continue;
    if (runningLoaderSet && !runningLoaderSet.has(tr.toId)) continue;
    if (typeof clockMs === 'number') {
      const elapsed = clockMs - tr.createdClockMs;
      if (elapsed < 0 || elapsed >= RAW_PARCEL_DURATION_MS) continue;
    }
    const path = findRawSourcePath(ws, tr.toId, tr.fromId);
    if (!path) continue;
    alive.push(tr);
  }
  if (alive.length > 0) {
    rawTransitsByWs.set(ws, alive);
  } else {
    rawTransitsByWs.delete(ws);
  }
  return alive;
}

function findActualBatchPath(
  ws: WorkshopGridState,
  fromId: string,
  toId: string,
): string[] | null {
  if (fromId === toId) return [fromId];
  const q: Array<{ id: string; path: string[] }> = [{ id: fromId, path: [fromId] }];
  const seen = new Set<string>([fromId]);
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const d of outgoingDirs(ws, cur.id)) {
      const nxt = nextCellId(cur.id, d);
      if (!inBounds(ws, nxt) || seen.has(nxt)) continue;
      const cell = ws.layout[nxt];
      if (!cell) continue;
      if (nxt === toId) return [...cur.path, nxt];
      if (cell.type === 'belt' || cell.type === 'splitter') {
        seen.add(nxt);
        q.push({ id: nxt, path: [...cur.path, nxt] });
      }
    }
  }
  return null;
}

function getOutletDirAlongPath(path: string[], splitterId: string): Dir | null {
  const idx = path.indexOf(splitterId);
  if (idx < 0 || idx >= path.length - 1) return null;
  const [x0, y0] = parseCellId(path[idx]!);
  const [x1, y1] = parseCellId(path[idx + 1]!);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dirIdx = DIR_DELTAS.findIndex(([ox, oy]) => ox === dx && oy === dy);
  return dirIdx >= 0 ? (dirIdx as Dir) : null;
}

/** #22：分流器三层实时诊断（邻接 / 全链可达 / 本批正在供料），单支路可用时不误报整机停机 */
export function diagnoseSplitterCell(
  ws: WorkshopGridState,
  id: string,
  gameState?: GameState,
): SplitterDiagnosis | null {
  const cell = ws.layout[id];
  if (!cell || cell.type !== 'splitter') return null;
  const inletDir = ((cell.dir + 2) % 4) as Dir;
  const inletId = nextCellId(id, inletDir);
  const inletCell = inBounds(ws, inletId) ? ws.layout[inletId] : undefined;
  const inletConnected = Boolean(
    inletCell && inletCell.type !== 'bin' && outgoingDirs(ws, inletId).includes(cell.dir),
  );
  const outletDirs: Dir[] = [cell.dir, ((cell.dir + 1) % 4) as Dir, ((cell.dir + 3) % 4) as Dir];
  const connectedOutlets: Array<{ dir: Dir; targetId: string; targetType: WorkshopTileType }> = [];
  const reversedOutlets: Array<{ dir: Dir; targetId: string }> = [];
  const outlets: SplitterOutletDiag[] = [];

  const gridDiag = diagnoseWorkshopGrid(ws);
  const connectedPressSet = new Set(gridDiag.connectedPressIds);
  const connectedLoaderSet = new Set(gridDiag.connectedLoaderIds);
  const staffSnap = gameState ? getWorkshopStaffSnapshot(gameState) : null;

  // 辅助：沿反向来料链判定某个指向本分流器的相邻格是否真正接有上游设备（原料架/装料台/加工台）
  const hasUpstreamMachine = (startId: string): 'source' | 'machine' | null => {
    const q: string[] = [startId];
    const seen = new Set<string>([id, startId]);
    let foundMachine = false;
    while (q.length > 0) {
      const cur = q.shift()!;
      const c = ws.layout[cur];
      if (!c) continue;
      if (c.type === 'source') return 'source';
      if (c.type === 'loader' || c.type === 'press') {
        foundMachine = true;
      }
      if (cur !== startId && c.type !== 'belt' && c.type !== 'splitter') continue;
      for (let dIdx = 0; dIdx < 4; dIdx++) {
        const fd = dIdx as Dir;
        const nbId = nextCellId(cur, fd);
        if (!inBounds(ws, nbId) || seen.has(nbId)) continue;
        const nb = ws.layout[nbId];
        if (!nb || nb.type === 'bin') continue;
        const intoCur = ((fd + 2) % 4) as Dir;
        if (outgoingDirs(ws, nbId).includes(intoCur)) {
          seen.add(nbId);
          q.push(nbId);
        }
      }
    }
    return foundMachine ? 'machine' : null;
  };

  // 统计所有实际指向本分流器的上游来料方向（含后方标准入口与侧/前方汇流；同时记录是否接通原料架）
  const feederDirs: Dir[] = [];
  let hasUpstreamSource = false;
  for (let dIdx = 0; dIdx < 4; dIdx++) {
    const fd = dIdx as Dir;
    const nbId = nextCellId(id, fd);
    if (!inBounds(ws, nbId)) continue;
    const nb = ws.layout[nbId];
    if (!nb || nb.type === 'bin') continue;
    const intoSplitter = ((fd + 2) % 4) as Dir;
    if (outgoingDirs(ws, nbId).includes(intoSplitter)) {
      feederDirs.push(fd);
      if (hasUpstreamMachine(nbId) === 'source') hasUpstreamSource = true;
    }
  }
  const incomingFeederCount = feederDirs.length;
  const hasMergeWarning = incomingFeederCount >= 2;

  // 辅助：判断某上游装料台是否确实沿输送带经由本分流器到达指定目标加工台
  const loaderReachesSplitter = (loaderId: string): boolean => {
    if (loaderId === id) return false;
    const q: string[] = [loaderId];
    const seen = new Set<string>([loaderId]);
    while (q.length > 0) {
      const cur = q.shift()!;
      for (const od of outgoingDirs(ws, cur)) {
        const nxt = nextCellId(cur, od);
        if (!inBounds(ws, nxt) || seen.has(nxt)) continue;
        if (nxt === id) return true;
        const nc = ws.layout[nxt];
        if (!nc) continue;
        if (nc.type === 'belt' || nc.type === 'splitter') {
          seen.add(nxt);
          q.push(nxt);
        }
      }
    }
    return false;
  };

  // 收集当前正在通过此分流器的真实在途/待交付批次目标（按实际最短流路仅标注唯一出口方向）
  const activeFeedTargets: Array<{ targetId: string; recipe: RecipeId; chosenOutDir: Dir | null }> = [];
  if (incomingFeederCount > 0) {
    for (const [cid, c] of Object.entries(ws.layout)) {
      if (c.type !== 'loader') continue;
      if (staffSnap && (staffSnap.loaderStaff[cid] ?? 0) <= 0 && !c.pendingDeliveryRecipe) continue;
      if ((c.inProgress || c.pendingDeliveryRecipe) && c.targetPressId) {
        const rec: RecipeId = c.inProgressRecipe ?? c.pendingDeliveryRecipe ?? 'pistol1';
        const batchPath = findActualBatchPath(ws, cid, c.targetPressId);
        if (batchPath && batchPath.includes(id)) {
          activeFeedTargets.push({
            targetId: c.targetPressId,
            recipe: rec,
            chosenOutDir: getOutletDirAlongPath(batchPath, id),
          });
        } else if (!batchPath && loaderReachesSplitter(cid)) {
          activeFeedTargets.push({
            targetId: c.targetPressId,
            recipe: rec,
            chosenOutDir: null,
          });
        }
      }
    }
  }

  for (const d of outletDirs) {
    const dirName = DIR_NAMES[d]!;
    const nxt = nextCellId(id, d);
    if (!inBounds(ws, nxt)) {
      outlets.push({
        dir: d,
        targetId: null,
        targetType: null,
        adjacent: false,
        chainReachable: false,
        feedingNow: false,
        status: 'out_of_bounds',
        reachablePressIds: [],
        reason: `${dirName}侧朝向舱壁`,
        fixHint: '右键旋转分流器或仅使用其余出口',
      });
      continue;
    }
    const target = ws.layout[nxt];
    if (!target) {
      outlets.push({
        dir: d,
        targetId: null,
        targetType: null,
        adjacent: false,
        chainReachable: false,
        feedingNow: false,
        status: 'missing',
        reachablePressIds: [],
        reason: `${dirName}侧未接输送带`,
        fixHint: `在${dirName}侧 (${cellCode(nxt)}) 铺设输送带接向下游`,
      });
      continue;
    }
    if (target.type === 'source') {
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: false,
        chainReachable: false,
        feedingNow: false,
        status: 'source',
        reachablePressIds: [],
        reason: `${dirName}侧顶向原料架`,
        fixHint: '请移开原料架或旋转分流器方向',
      });
      continue;
    }
    if (target.type === 'belt' && target.dir === ((d + 2) % 4)) {
      reversedOutlets.push({ dir: d, targetId: nxt });
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: false,
        chainReachable: false,
        feedingNow: false,
        status: 'reversed',
        reachablePressIds: [],
        reason: `${dirName}侧被反向输送带顶回`,
        fixHint: `右键 (${cellCode(nxt)}) 输送带转向${dirName}`,
      });
      continue;
    }

    connectedOutlets.push({ dir: d, targetId: nxt, targetType: target.type });
    const trace = traceOutletReachable(ws, id, d);
    const feedingNow = activeFeedTargets.some((ft) =>
      ft.chosenOutDir !== null
        ? ft.chosenOutDir === d
        : splitterOutletPassesToTarget(ws, id, d, ft.targetId),
    );

    if (trace.kind === 'none') {
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: true,
        chainReachable: false,
        feedingNow: false,
        status: 'dead_end',
        reachablePressIds: [],
        reason: `${dirName}侧${trace.reason}`,
        fixHint: trace.endAt ? `从 (${cellCode(trace.endAt)}) 续铺输送带接至加工台` : `在${dirName}侧补接加工台与收货箱`,
      });
      continue;
    }

    if (trace.kind === 'bin') {
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: true,
        chainReachable: true,
        feedingNow,
        status: feedingNow ? 'feeding' : 'ok',
        reachablePressIds: [],
        reason: `${dirName}侧直通收货箱`,
        fixHint: '',
      });
      continue;
    }

    if (trace.kind === 'loader') {
      const okLoaders = trace.ids.filter((lid) => connectedLoaderSet.has(lid));
      const okLoaderSet = new Set(okLoaders);
      const runningLoaderSet = staffSnap ? new Set(staffSnap.runningLoaderIds) : null;
      const aliveRawTransits = hasUpstreamSource && okLoaders.length > 0
        ? pruneAndListWorkshopRawTransits(ws, gameState?.clockMs, connectedLoaderSet, runningLoaderSet)
        : [];
      const rawFeedingNow = aliveRawTransits.some((tr) => {
        if (!okLoaderSet.has(tr.toId)) return false;
        const path = findRawSourcePath(ws, tr.toId, tr.fromId);
        return path !== null && getOutletDirAlongPath(path, id) === d;
      });
      const loaderFeedingNow = feedingNow || rawFeedingNow;
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: true,
        chainReachable: okLoaders.length > 0,
        feedingNow: loaderFeedingNow,
        canAccept: okLoaders.length > 0,
        status: okLoaders.length === 0 ? 'no_bin' : loaderFeedingNow ? 'feeding' : 'ok',
        reachablePressIds: [],
        reason:
          okLoaders.length === 0
            ? `${dirName}侧装料台下游未接通收货箱`
            : loaderFeedingNow
              ? `${dirName}侧本批正在供料`
              : `${dirName}侧可达装料台`,
        fixHint: okLoaders.length > 0 ? '' : '补齐装料台→加工台→收货箱连线',
      });
      continue;
    }

    // trace.kind === 'press'
    const fullyConnected = trace.ids.filter((pid) => connectedPressSet.has(pid));
    if (fullyConnected.length === 0) {
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: true,
        chainReachable: false,
        feedingNow: false,
        status: 'no_bin',
        reachablePressIds: trace.ids,
        reason: `${dirName}侧加工台未接通收货箱`,
        fixHint: '从加工台出口补铺输送带接至收货箱',
      });
      continue;
    }

    // 检查是否因无人/配方不符/缓冲满载导致当前不可接收
    const unstaffedAll = staffSnap
      ? fullyConnected.every((pid) => (staffSnap.pressStaff[pid] ?? 0) <= 0)
      : false;
    const activeRecipes = new Set(activeFeedTargets.map((ft) => ft.recipe));
    const recipeMismatchAll =
      activeRecipes.size > 0 &&
      fullyConnected.every((pid) => {
        const rec = ws.layout[pid]?.recipe ?? 'pistol1';
        return !activeRecipes.has(rec);
      });
    const fullAll = fullyConnected.every((pid) => {
      const load =
        gameState && staffSnap
          ? effectivePressReservedLoad(gameState, pid, staffSnap)
          : Math.max(0, Math.floor(ws.layout[pid]?.inputBuffer ?? 0));
      return load >= PRESS_BUFFER_CAP;
    });

    if (unstaffedAll) {
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: true,
        chainReachable: true,
        feedingNow: false,
        canAccept: false,
        status: 'unstaffed',
        reachablePressIds: fullyConnected,
        reason: `${dirName}侧加工台无人值守`,
        fixHint: `点击加工台 (${fullyConnected.map(cellCode).join('、')}) 分配船员`,
      });
    } else if (fullAll && !feedingNow) {
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: true,
        chainReachable: true,
        feedingNow: false,
        canAccept: false,
        status: 'full',
        reachablePressIds: fullyConnected,
        reason: `${dirName}侧加工台缓冲已满`,
        fixHint: '等待加工台消耗或增加该台船员加速',
      });
    } else if (recipeMismatchAll && !feedingNow) {
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: true,
        chainReachable: true,
        feedingNow: false,
        canAccept: false,
        status: 'recipe_mismatch',
        reachablePressIds: fullyConnected,
        reason: `${dirName}侧配方与当前在途批不符`,
        fixHint: '核对各支路加工台配方或等待本批换料',
      });
    } else {
      outlets.push({
        dir: d,
        targetId: nxt,
        targetType: target.type,
        adjacent: true,
        chainReachable: true,
        feedingNow,
        canAccept: !fullAll,
        status: feedingNow ? 'feeding' : 'ok',
        reachablePressIds: fullyConnected,
        reason: feedingNow
          ? fullAll
            ? `${dirName}侧本批正在供料（缓冲已满，可接 0）`
            : `${dirName}侧本批正在供料`
          : `${dirName}侧全链可达`,
        fixHint: fullAll ? '等待加工台消耗或增加该台船员加速' : '',
      });
    }
  }

  const connectedCount = connectedOutlets.length;
  const reachableOutlets = outlets.filter((o) => o.chainReachable);
  const reachableCount = reachableOutlets.length;
  const feedingCount = outlets.filter((o) => o.feedingNow).length;
  const acceptingCount = reachableOutlets.filter(
    (o) => (o.status === 'ok' || o.status === 'feeding') && o.canAccept !== false,
  ).length;
  const hasUsableBranch = reachableCount > 0;
  const problemOutlets = outlets.filter(
    (o) =>
      o.status === 'reversed' ||
      o.status === 'dead_end' ||
      o.status === 'no_bin' ||
      o.status === 'source' ||
      o.status === 'unstaffed' ||
      o.status === 'recipe_mismatch' ||
      o.status === 'full',
  );
  const hasInletWarning = !inletConnected;
  const hasBranchWarning = problemOutlets.length > 0 || hasInletWarning || hasMergeWarning;
  const allReachableUnstaffed =
    reachableCount > 0 && reachableOutlets.every((o) => o.status === 'unstaffed');
  const allReachableFull =
    reachableCount > 0 && reachableOutlets.every((o) => o.status === 'full');

  let summary = `邻接 ${connectedCount}/3 · 全链可达 ${reachableCount}/3 · 本批供料 ${feedingCount}/3 · 可接 ${acceptingCount}/3`;
  if (!hasUsableBranch) {
    if (!inletConnected && incomingFeederCount === 0) {
      summary += ` · 入口未接上游供料，且无完整可达支路`;
    } else if (hasMergeWarning) {
      summary += ` · 检测到汇流（${incomingFeederCount} 路来料），且无完整可达支路`;
    } else if (reversedOutlets.length > 0) {
      summary += ` · 出口被反向输送带顶回，请右键转向`;
    } else if (connectedCount === 0) {
      summary = '尚未接通下游出口：在直行或左右两侧铺输送带接至加工台';
    } else {
      summary += ` · 无完整可达支路（${problemOutlets[0]?.reason ?? '请检查下游连线'}）`;
    }
  } else if (hasMergeWarning) {
    summary += ` · 检测到汇流（${incomingFeederCount} 路来料指向本分流器，建议保留单一标准入口）`;
    if (allReachableUnstaffed) {
      summary += `；全部 ${reachableCount} 路下游无人停机`;
    } else if (allReachableFull) {
      summary += `；全部 ${reachableCount} 路下游缓冲已满`;
    } else if (problemOutlets.length > 0) {
      summary += `；${problemOutlets[0]!.reason}`;
    }
  } else if (!inletConnected) {
    summary +=
      incomingFeederCount > 0
        ? ` · 标准入口（${DIR_NAMES[inletDir]}）未接上游，检测到侧向来料汇入，请调整分流器朝向`
        : ` · 入口未接上游供料，请连接原料架或装料台至${DIR_NAMES[inletDir]}侧`;
    if (allReachableUnstaffed) {
      summary += `；全部 ${reachableCount} 路下游无人停机`;
    } else if (allReachableFull) {
      summary += `；全部 ${reachableCount} 路下游缓冲已满`;
    }
  } else if (allReachableUnstaffed) {
    summary += ` · 全部 ${reachableCount} 路下游加工台无人值守（已停机）`;
  } else if (allReachableFull) {
    summary += ` · 全部 ${reachableCount} 路下游加工台缓冲已满`;
  } else if (acceptingCount === 0) {
    summary += ` · 当前无可用接收支路（${problemOutlets[0]?.reason ?? '请检查下游状态'}）`;
  } else if (problemOutlets.length > 0) {
    summary += ` · 可用支路正常；${problemOutlets[0]!.reason}（${problemOutlets[0]!.fixHint}）`;
  } else if (acceptingCount >= 2) {
    summary += `（1:${acceptingCount} 均衡分流）`;
  }

  return {
    inletDir,
    inletConnected,
    inletTargetId: inBounds(ws, inletId) && inletCell ? inletId : null,
    inletTargetType: inBounds(ws, inletId) && inletCell ? inletCell.type : null,
    outletDirs,
    outlets,
    connectedOutlets,
    reversedOutlets,
    connectedCount,
    reachableCount,
    feedingCount,
    incomingFeederDirs: feederDirs,
    incomingFeederCount,
    hasMergeWarning,
    acceptingCount,
    hasUsableBranch,
    hasBranchWarning,
    summary,
  };
}

export type BalanceStatus = 'balanced' | 'jammed' | 'starved' | 'idle';

export interface SubnetworkBalance {
  loaderIds: string[];
  pressIds: string[];
  /** 装料端名义总供给（批/分） */
  loaderRatePerMin: number;
  /** 加工端名义总消耗（批/分） */
  pressDemandPerMin: number;
  /** 装料端受下游节流后的实际运转比例（0..1） */
  loaderRatio: number;
  /** 加工端受上游半成品限制后的实际运转比例（0..1） */
  pressRatio: number;
  status: BalanceStatus;
  hint: string;
}

export interface WorkshopDiagnosis {
  /** 已接通完整链路（原料架→装料台→加工台→收货箱）的装料台坐标列表 */
  connectedLoaderIds: string[];
  /** 已接通完整链路（原料架→装料台→加工台→收货箱）的加工台坐标列表 */
  connectedPressIds: string[];
  /** 每个已连通加工台的一条完整展示路径（原料架→…→装料台→…→加工台→…→收货箱） */
  pressPaths: Record<string, string[]>;
  /** 装料台 → 可达加工台映射（用于计算各连通子网的真实配比与瓶颈） */
  loaderToPresses: Record<string, string[]>;
  /** 参与已连通流路的所有格子（用于显示绿色接缝接头） */
  connectedCells: Set<string>;
  /** 各分流器的有效分流出口数（例如 2 表示 1:2 分流） */
  splitterBranches: Record<string, number>;
  /** 若未接通，指示首个缺口格坐标与期望铺设类型 */
  gap: string | null;
  expected: WorkshopTileType | null;
  ok: boolean;
  hint: string;
}

function sortCellIds(ids: Iterable<string>): string[] {
  return [...ids].sort((a, b) => {
    const [ax, ay] = parseCellId(a);
    const [bx, by] = parseCellId(b);
    return ay - by || ax - bx;
  });
}

/**
 * 实时两工序流路诊断（支持分流器 1:2 / 1:3 与多线合流）：
 * 原料架(source) → [带/分流] → 装料台(loader) → [带/分流] → 加工台(press) → [带/分流] → 收货箱(bin)
 */
export function diagnoseWorkshopGrid(ws: WorkshopGridState): WorkshopDiagnosis {
  const sources = sortCellIds(
    Object.entries(ws.layout)
      .filter(([, c]) => c.type === 'source')
      .map(([id]) => id),
  );

  const empty: WorkshopDiagnosis = {
    connectedLoaderIds: [],
    connectedPressIds: [],
    pressPaths: {},
    loaderToPresses: {},
    connectedCells: new Set<string>(),
    splitterBranches: {},
    gap: null,
    expected: null,
    ok: false,
    hint: '请先在空仓位放置「原料架」。',
  };

  if (!sources.length) {
    empty.expected = 'source';
    return empty;
  }

  const splitterBranches: Record<string, number> = {};
  for (const [id, cell] of Object.entries(ws.layout)) {
    if (cell.type === 'splitter') {
      splitterBranches[id] = outgoingDirs(ws, id).length;
    }
  }

  interface QueueNode {
    id: string;
    path: string[];
    passedConveyor: boolean;
  }

  // 1. source → (≥1 belt/splitter) → loader
  const loaderUpPath = new Map<string, string[]>();
  const q1: QueueNode[] = sources.map((id) => ({ id, path: [id], passedConveyor: false }));
  const seen1 = new Set<string>(sources.map((s) => `${s}|0`));

  while (q1.length > 0) {
    const cur = q1.shift()!;
    for (const d of outgoingDirs(ws, cur.id)) {
      const nxt = nextCellId(cur.id, d);
      if (!inBounds(ws, nxt) || cur.path.includes(nxt)) continue;
      const target = ws.layout[nxt];
      if (!target) continue;
      if (target.type === 'belt' || target.type === 'splitter') {
        const key = `${nxt}|1`;
        if (!seen1.has(key)) {
          seen1.add(key);
          q1.push({ id: nxt, path: [...cur.path, nxt], passedConveyor: true });
        }
      } else if (target.type === 'loader' && cur.passedConveyor) {
        if (!loaderUpPath.has(nxt)) {
          loaderUpPath.set(nxt, [...cur.path, nxt]);
        }
      }
    }
  }

  // 2. each reached loader → (≥1 belt/splitter) → press
  const pressMidPath = new Map<string, string[]>();
  const loaderToCandidatePresses = new Map<string, Set<string>>();

  for (const lid of sortCellIds(loaderUpPath.keys())) {
    const up = loaderUpPath.get(lid)!;
    const q2: QueueNode[] = [{ id: lid, path: [lid], passedConveyor: false }];
    const seen2 = new Set<string>([`${lid}|0`]);
    const reached = new Set<string>();

    while (q2.length > 0) {
      const cur = q2.shift()!;
      for (const d of outgoingDirs(ws, cur.id)) {
        const nxt = nextCellId(cur.id, d);
        if (!inBounds(ws, nxt) || cur.path.includes(nxt)) continue;
        const target = ws.layout[nxt];
        if (!target) continue;
        if (target.type === 'belt' || target.type === 'splitter') {
          const key = `${nxt}|1`;
          if (!seen2.has(key)) {
            seen2.add(key);
            q2.push({ id: nxt, path: [...cur.path, nxt], passedConveyor: true });
          }
        } else if (target.type === 'press' && cur.passedConveyor) {
          reached.add(nxt);
          if (!pressMidPath.has(nxt)) {
            pressMidPath.set(nxt, [...up, ...cur.path.slice(1), nxt]);
          }
        }
      }
    }
    if (reached.size > 0) loaderToCandidatePresses.set(lid, reached);
  }

  // 3. each reached press → (≥1 belt/splitter) → bin
  const connectedPressIds: string[] = [];
  const pressPaths: Record<string, string[]> = {};
  const connectedCells = new Set<string>();

  for (const pid of sortCellIds(pressMidPath.keys())) {
    const mid = pressMidPath.get(pid)!;
    const q3: QueueNode[] = [{ id: pid, path: [pid], passedConveyor: false }];
    const seen3 = new Set<string>([`${pid}|0`]);
    let foundDown: string[] | null = null;

    while (q3.length > 0) {
      const cur = q3.shift()!;
      for (const d of outgoingDirs(ws, cur.id)) {
        const nxt = nextCellId(cur.id, d);
        if (!inBounds(ws, nxt) || cur.path.includes(nxt)) continue;
        const target = ws.layout[nxt];
        if (!target) continue;
        if (target.type === 'belt' || target.type === 'splitter') {
          const key = `${nxt}|1`;
          if (!seen3.has(key)) {
            seen3.add(key);
            q3.push({ id: nxt, path: [...cur.path, nxt], passedConveyor: true });
          }
        } else if (target.type === 'bin' && cur.passedConveyor) {
          foundDown = [...cur.path, nxt];
          break;
        }
      }
      if (foundDown) break;
    }

    if (foundDown) {
      connectedPressIds.push(pid);
      const fullPath = [...mid, ...foundDown.slice(1)];
      pressPaths[pid] = fullPath;
      for (const c of fullPath) connectedCells.add(c);
    }
  }

  const connectedPressSet = new Set(connectedPressIds);
  const loaderToPresses: Record<string, string[]> = {};
  const connectedLoaderIds: string[] = [];
  for (const [lid, pSet] of loaderToCandidatePresses.entries()) {
    const validPresses = sortCellIds([...pSet].filter((pid) => connectedPressSet.has(pid)));
    if (validPresses.length > 0) {
      connectedLoaderIds.push(lid);
      loaderToPresses[lid] = validPresses;
      // 确保所有参与有效链路的装料台上行路径也点亮
      for (const c of loaderUpPath.get(lid) ?? []) connectedCells.add(c);
    }
  }

  if (connectedPressIds.length > 0 && connectedLoaderIds.length > 0) {
    const activeSplitters = Object.entries(splitterBranches).filter(
      ([id, cnt]) => connectedCells.has(id) && cnt >= 2,
    );
    const splitNote = activeSplitters.length
      ? `（含分流器 1:${Math.max(...activeSplitters.map(([, c]) => c))} 分流）`
      : '';
    return {
      connectedLoaderIds: sortCellIds(connectedLoaderIds),
      connectedPressIds,
      pressPaths,
      loaderToPresses,
      connectedCells,
      splitterBranches,
      gap: null,
      expected: null,
      ok: true,
      hint: `已连通 ${connectedLoaderIds.length} 台装料台 → ${connectedPressIds.length} 台加工台${splitNote}，通料且有人力时自动持续运转。`,
    };
  }

  const trace = traceFirstGap(ws, sources[0]!);
  return {
    connectedLoaderIds: [],
    connectedPressIds: [],
    pressPaths: {},
    loaderToPresses: {},
    connectedCells: new Set<string>(trace.path),
    splitterBranches,
    gap: trace.gap,
    expected: trace.expected,
    ok: false,
    hint: trace.hint,
  };
}

function traceFirstGap(
  ws: WorkshopGridState,
  root: string,
): { path: string[]; gap: string | null; expected: WorkshopTileType | null; hint: string } {
  const path = [root];
  const seen = new Set<string>(path);
  let expected: 'loader' | 'press' | 'bin' = 'loader';
  let conveyorCount = 0;

  while (true) {
    const at = path[path.length - 1]!;
    const from = ws.layout[at]!;
    const dir = from.dir;
    const nxt = nextCellId(at, dir);
    const label = `${WORKSHOP_TILE_META[from.type].name}向${DIR_NAMES[dir]}`;

    if (!inBounds(ws, nxt)) {
      return { path, gap: null, expected: null, hint: `${label}，出口朝向舱壁；右键该格可顺时针转向。` };
    }
    if (seen.has(nxt)) {
      return { path, gap: null, expected: null, hint: `${label}，回流形成环线；请右键旋转出料口。` };
    }
    const target = ws.layout[nxt];
    if (!target) {
      return {
        path,
        gap: nxt,
        expected: 'belt',
        hint: `${label}前方空位尚未铺带。请铺设输送带接至${WORKSHOP_TILE_META[expected].name}。`,
      };
    }
    if (target.type === 'belt' || target.type === 'splitter') {
      conveyorCount += 1;
      seen.add(nxt);
      path.push(nxt);
      continue;
    }
    if (conveyorCount === 0) {
      return {
        path,
        gap: null,
        expected: 'belt',
        hint: `${WORKSHOP_TILE_META[from.type].name}与${WORKSHOP_TILE_META[target.type].name}直接相邻；设备间须经过至少一格输送带或分流器。`,
      };
    }
    if (target.type !== expected) {
      return {
        path,
        gap: null,
        expected,
        hint: `本段须先接入${WORKSHOP_TILE_META[expected].name}（当前遇到${WORKSHOP_TILE_META[target.type].name}）。`,
      };
    }
    seen.add(nxt);
    path.push(nxt);
    if (expected === 'bin') {
      return { path, gap: null, expected: null, hint: '两工序流水线已接通。' };
    }
    expected = expected === 'loader' ? 'press' : 'bin';
    conveyorCount = 0;
  }
}

/** 当前工坊可用的在岗总人力（免费核心技师（未派代加工时）+ 未出征雇佣工） */
export function workshopAvailablePersons(s: GameState): number {
  const core = s.captain.kind === 'contract' ? 0 : 1;
  const freeHired = Math.max(0, s.workers - s.deployed);
  return core + freeHired;
}

export interface WorkshopStaffSnapshot {
  diagnosis: WorkshopDiagnosis;
  availablePersons: number;
  /** 每台已连通装料台实际分到的在岗人数（0..3） */
  loaderStaff: Record<string, number>;
  /** 每台已连通加工台实际分到的在岗人数（0..3） */
  pressStaff: Record<string, number>;
  /** 实际消耗可用人力池的总人数（首台装料台的基础 1 人由免费核心技师兼顾，不重复扣减） */
  totalStaffAssigned: number;
  /** 工坊当前剩余可增派的待命总人数 */
  idlePersons: number;
  runningLoaderIds: string[];
  understaffedLoaderIds: string[];
  pausedLoaderIds: string[];
  runningPressIds: string[];
  understaffedPressIds: string[];
  pausedPressIds: string[];
  /** 核心技师是否在工坊值守 */
  coreInWorkshop: boolean;
  /** 占用的雇佣工人数（总消耗人力扣除免费核心技师） */
  hiredUsedInWorkshop: number;
  /** 获得核心技师兼顾基础 1 岗的装料台格 ID（技师不在工坊或代加工时为 null） */
  coreBonusLoaderId: string | null;
  /** 加工台 0 人、仅由核心技师独岗值守的装料台格 ID（其余情况为 null） */
  coreSoloLoaderId: string | null;
  /** 各连通机台实际显示在岗人数总和（含兼顾覆盖岗位） */
  coveredSlots: number;
  /** 兼顾去重岗位数（coveredSlots - totalStaffAssigned） */
  overlapSlots: number;
  /** 核心技师当前工坊状态短文案 */
  coreStatusLabel: string;
}

export function getWorkshopStaffSnapshot(s: GameState): WorkshopStaffSnapshot {
  const diagnosis = diagnoseWorkshopGrid(s.workshop);
  const availablePersons = workshopAvailablePersons(s);
  const coreFreeAvailable = s.captain.kind !== 'contract';
  const nonDeployedHired = Math.max(0, s.workers - s.deployed);
  const reservedIdle = Math.max(0, Math.min(nonDeployedHired, Math.floor(s.workshop.reservedIdleWorkers ?? 0)));

  const validPresses = diagnosis.connectedPressIds.filter((id) => {
    const recipe = s.workshop.layout[id]?.recipe ?? 'pistol1';
    return s.learned[recipe];
  });

  const loaderStaff: Record<string, number> = {};
  const pressStaff: Record<string, number> = {};
  const runningLoaderIds: string[] = [];
  const understaffedLoaderIds: string[] = [];
  const pausedLoaderIds: string[] = [];
  const runningPressIds: string[] = [];
  const understaffedPressIds: string[] = [];
  const pausedPressIds: string[] = [];

  let remaining = Math.max(0, availablePersons - reservedIdle);
  let totalStaffAssigned = 0;
  let coreLoaderBonusUsed = false;
  let coreBonusLoaderId: string | null = null;

  const allocPress = (id: string) => {
    const cell = s.workshop.layout[id];
    const desired = Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell?.staff ?? 1)));
    if (desired === 0) {
      pressStaff[id] = 0;
      pausedPressIds.push(id);
      return;
    }
    const alloc = Math.min(desired, remaining);
    pressStaff[id] = alloc;
    if (alloc > 0) {
      runningPressIds.push(id);
      remaining -= alloc;
      totalStaffAssigned += alloc;
    } else {
      understaffedPressIds.push(id);
    }
  };

  const allocLoader = (id: string) => {
    const cell = s.workshop.layout[id];
    const desired = Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell?.staff ?? 1)));
    if (desired === 0) {
      loaderStaff[id] = 0;
      pausedLoaderIds.push(id);
      return;
    }
    let alloc = 0;
    if (coreFreeAvailable && !coreLoaderBonusUsed) {
      coreLoaderBonusUsed = true;
      coreBonusLoaderId = id;
      alloc = 1;
      const extraDesired = desired - 1;
      if (extraDesired > 0) {
        const extraAlloc = Math.min(extraDesired, remaining);
        alloc += extraAlloc;
        remaining -= extraAlloc;
        totalStaffAssigned += extraAlloc;
      }
    } else {
      alloc = Math.min(desired, remaining);
      remaining -= alloc;
      totalStaffAssigned += alloc;
    }
    loaderStaff[id] = alloc;
    if (alloc > 0) {
      runningLoaderIds.push(id);
    } else {
      understaffedLoaderIds.push(id);
    }
  };

  // 0. 优先满足玩家手动点击「+」指定的连通机台（确保点谁加人就准确落到谁头上，重载一致）
  const handledPress = new Set<string>();
  const handledLoader = new Set<string>();
  const validPressSet = new Set(validPresses);
  const connectedLoaderSet = new Set(diagnosis.connectedLoaderIds);
  if (Array.isArray(s.workshop.staffPriority)) {
    for (const id of s.workshop.staffPriority) {
      if (validPressSet.has(id) && !handledPress.has(id)) {
        handledPress.add(id);
        allocPress(id);
      } else if (connectedLoaderSet.has(id) && !handledLoader.has(id)) {
        handledLoader.add(id);
        allocLoader(id);
      }
    }
  }

  // 1. 先为其余加工台分配人力（保证首台加工台优先获得免费核心技师）
  for (const id of validPresses) {
    if (handledPress.has(id)) continue;
    allocPress(id);
  }

  // 2. 为其余装料台分配人力
  for (const id of diagnosis.connectedLoaderIds) {
    if (handledLoader.has(id)) continue;
    allocLoader(id);
  }

  // 若没有任何加工台在岗而装料台占用了核心技师，则核心技师为主岗（计 1 人，不视作免费兼岗重叠）
  // 同时严格受 reservedIdle 约束：若加上核心技师主岗超过可派上限，先让渡该台额外雇佣工，再让渡其余装料台雇佣工以保证净增待命
  let coreSoloLoaderId: string | null = null;
  if (coreLoaderBonusUsed && runningPressIds.length === 0) {
    const maxAssignable = Math.max(0, availablePersons - reservedIdle);
    coreSoloLoaderId = coreBonusLoaderId;
    let excess = totalStaffAssigned + 1 - maxAssignable;
    if (excess > 0 && coreSoloLoaderId && (loaderStaff[coreSoloLoaderId] ?? 0) > 1) {
      const trim = Math.min((loaderStaff[coreSoloLoaderId] ?? 0) - 1, excess);
      loaderStaff[coreSoloLoaderId] = (loaderStaff[coreSoloLoaderId] ?? 0) - trim;
      totalStaffAssigned = Math.max(0, totalStaffAssigned - trim);
      excess -= trim;
    }
    if (excess > 0) {
      for (let i = runningLoaderIds.length - 1; i >= 0 && excess > 0; i--) {
        const lid = runningLoaderIds[i]!;
        if (lid === coreSoloLoaderId) continue;
        const cur = loaderStaff[lid] ?? 0;
        if (cur <= 0) continue;
        const trim = Math.min(cur, excess);
        loaderStaff[lid] = cur - trim;
        totalStaffAssigned = Math.max(0, totalStaffAssigned - trim);
        excess -= trim;
        if (loaderStaff[lid] === 0) {
          runningLoaderIds.splice(i, 1);
          understaffedLoaderIds.push(lid);
        }
      }
    }
    totalStaffAssigned = Math.min(availablePersons, totalStaffAssigned + 1);
    coreBonusLoaderId = null;
  }

  const coreInWorkshop = coreFreeAvailable && (totalStaffAssigned > 0 || coreLoaderBonusUsed);
  const hiredUsedInWorkshop = Math.max(0, totalStaffAssigned - (coreFreeAvailable && totalStaffAssigned > 0 ? 1 : 0));
  const idlePersons = Math.max(0, availablePersons - totalStaffAssigned);
  const coveredSlots =
    Object.values(loaderStaff).reduce((sum, n) => sum + n, 0) +
    Object.values(pressStaff).reduce((sum, n) => sum + n, 0);
  const overlapSlots = Math.max(0, coveredSlots - totalStaffAssigned);
  const coreStatusLabel =
    s.captain.kind === 'contract'
      ? '代加工中'
      : coreBonusLoaderId
        ? '工坊兼顾'
        : coreInWorkshop
          ? '工坊在岗'
          : '待命';

  return {
    diagnosis,
    availablePersons,
    loaderStaff,
    pressStaff,
    totalStaffAssigned,
    idlePersons,
    runningLoaderIds,
    understaffedLoaderIds,
    pausedLoaderIds,
    runningPressIds,
    understaffedPressIds,
    pausedPressIds,
    coreInWorkshop,
    hiredUsedInWorkshop,
    coreBonusLoaderId,
    coreSoloLoaderId,
    coveredSlots,
    overlapSlots,
    coreStatusLabel,
  };
}

/** 同步工坊占用的雇佣人数到 base 线 staff（确保待命/制造/出征统计与遣散顺序无缝联动） */
export function syncWorkshopStaffToBaseLine(s: GameState): void {
  if (!s.workshop.active) return;
  const snap = getWorkshopStaffSnapshot(s);
  const baseLine = s.lines.find((l) => l.id === 'base');
  if (!baseLine) return;
  for (const l of s.lines) {
    if (l.id !== 'base') l.staff = 0;
  }
  baseLine.staff = Math.min(snap.hiredUsedInWorkshop, Math.max(0, s.workers - s.deployed));
  if (s.captain.kind !== 'contract') {
    s.captain = snap.coreInWorkshop ? { kind: 'line', lineId: 'base' } : { kind: 'idle' };
  }
}

export function loaderTargetMs(staffCount = 1): number {
  const mult = pressSpeedMultiplier(Math.max(1, staffCount));
  return Math.max(500, Math.round(LOADER_BASE_MS / mult));
}

export function pressTargetMs(s: GameState, recipe: RecipeId, staffCount = 1): number {
  const baseMs = RECIPES[recipe].pressMs;
  const mult = pressSpeedMultiplier(Math.max(1, staffCount));
  return Math.max(500, Math.round((baseMs * 100) / (speedFactor(s, recipe) * mult)));
}

export interface WorkshopBalanceReport {
  subnetworks: SubnetworkBalance[];
  /** 每个连通装料台所属子网的平衡状态与节流比例 */
  loaderBalance: Record<string, SubnetworkBalance>;
  /** 每个连通加工台所属子网的平衡状态与节流比例 */
  pressBalance: Record<string, SubnetworkBalance>;
  /** 全局总装料速率（批/分） */
  totalLoaderRatePerMin: number;
  /** 全局总加工需求（批/分） */
  totalPressDemandPerMin: number;
  /** 全局实际瓶颈吞吐（批/分） */
  effectiveBatchesPerMin: number;
  overallStatus: BalanceStatus;
  overallHint: string;
}

/** 按连通子网计算「装料端供给速率 vs 加工端消耗速率」与真实堵料/缺半成品节流系数 */
export function evaluateWorkshopBalance(s: GameState, snap?: WorkshopStaffSnapshot): WorkshopBalanceReport {
  const st = snap ?? getWorkshopStaffSnapshot(s);
  const diag = st.diagnosis;
  const loaderBalance: Record<string, SubnetworkBalance> = {};
  const pressBalance: Record<string, SubnetworkBalance> = {};
  const subnetworks: SubnetworkBalance[] = [];

  // 构建装料台 ↔ 加工台无向邻接以划分独立连通子网
  const pressToLoaders = new Map<string, string[]>();
  for (const [lid, pids] of Object.entries(diag.loaderToPresses)) {
    for (const pid of pids) {
      const arr = pressToLoaders.get(pid) ?? [];
      arr.push(lid);
      pressToLoaders.set(pid, arr);
    }
  }

  const visitedL = new Set<string>();
  const visitedP = new Set<string>();

  for (const startL of diag.connectedLoaderIds) {
    if (visitedL.has(startL)) continue;
    const compL: string[] = [];
    const compP: string[] = [];
    const q: Array<{ kind: 'L' | 'P'; id: string }> = [{ kind: 'L', id: startL }];
    visitedL.add(startL);

    while (q.length > 0) {
      const cur = q.shift()!;
      if (cur.kind === 'L') {
        compL.push(cur.id);
        for (const pid of diag.loaderToPresses[cur.id] ?? []) {
          if (!visitedP.has(pid)) {
            visitedP.add(pid);
            q.push({ kind: 'P', id: pid });
          }
        }
      } else {
        compP.push(cur.id);
        for (const lid of pressToLoaders.get(cur.id) ?? []) {
          if (!visitedL.has(lid)) {
            visitedL.add(lid);
            q.push({ kind: 'L', id: lid });
          }
        }
      }
    }

    let loaderRatePerMin = 0;
    for (const lid of compL) {
      const eff = st.loaderStaff[lid] ?? 0;
      if (eff > 0) loaderRatePerMin += MINUTE_MS / loaderTargetMs(eff);
    }

    let pressDemandPerMin = 0;
    for (const pid of compP) {
      const eff = st.pressStaff[pid] ?? 0;
      const cell = s.workshop.layout[pid];
      const recipe: RecipeId = cell?.recipe ?? 'pistol1';
      if (eff > 0 && s.learned[recipe]) {
        pressDemandPerMin += MINUTE_MS / pressTargetMs(s, recipe, eff);
      }
    }

    const loaderRatio = loaderRatePerMin > 0 ? Math.min(1, pressDemandPerMin / loaderRatePerMin) : 0;
    const pressRatio = pressDemandPerMin > 0 ? Math.min(1, loaderRatePerMin / pressDemandPerMin) : 0;

    let status: BalanceStatus = 'idle';
    let hint = '机台未派人或暂未运转';
    if (loaderRatePerMin > 0 && pressDemandPerMin > 0) {
      const lTxt = Math.round(loaderRatePerMin * 10) / 10;
      const pTxt = Math.round(pressDemandPerMin * 10) / 10;
      if (loaderRatePerMin > pressDemandPerMin * 1.12) {
        status = 'jammed';
        hint = `堵料（装料 ${lTxt} > 加工 ${pTxt} 批/分）：接分流器加 1 台加工台，或给加工台 +人`;
      } else if (pressDemandPerMin > loaderRatePerMin * 1.12) {
        status = 'starved';
        hint = `装料不足（装料 ${lTxt} < 加工 ${pTxt} 批/分）：给装料台 +人，或加 1 台装料台`;
      } else {
        status = 'balanced';
        hint = `配比平衡 · 满载运转（装料 ${lTxt} ≈ 加工 ${pTxt} 批/分）`;
      }
    } else if (loaderRatePerMin === 0 && pressDemandPerMin > 0) {
      status = 'starved';
      hint = '装料台停机或无人，下游加工台缺半成品';
    } else if (loaderRatePerMin > 0 && pressDemandPerMin === 0) {
      status = 'jammed';
      hint = '下游加工台停机或无人，装料台堵料等待';
    }

    const sub: SubnetworkBalance = {
      loaderIds: sortCellIds(compL),
      pressIds: sortCellIds(compP),
      loaderRatePerMin,
      pressDemandPerMin,
      loaderRatio,
      pressRatio,
      status,
      hint,
    };
    subnetworks.push(sub);
    for (const lid of sub.loaderIds) loaderBalance[lid] = sub;
    for (const pid of sub.pressIds) pressBalance[pid] = sub;
  }

  const totalLoaderRatePerMin = subnetworks.reduce((a, b) => a + b.loaderRatePerMin, 0);
  const totalPressDemandPerMin = subnetworks.reduce((a, b) => a + b.pressDemandPerMin, 0);
  const effectiveBatchesPerMin = subnetworks.reduce(
    (a, b) => a + Math.min(b.loaderRatePerMin, b.pressDemandPerMin),
    0,
  );

  let overallStatus: BalanceStatus = 'idle';
  let overallHint = diag.ok ? '机台未派人运转' : diag.hint;
  if (subnetworks.length > 0) {
    const jammed = subnetworks.find((n) => n.status === 'jammed');
    const starved = subnetworks.find((n) => n.status === 'starved');
    const balanced = subnetworks.find((n) => n.status === 'balanced');
    if (jammed) {
      overallStatus = 'jammed';
      overallHint = jammed.hint;
    } else if (starved) {
      overallStatus = 'starved';
      overallHint = starved.hint;
    } else if (balanced) {
      overallStatus = 'balanced';
      overallHint = balanced.hint;
    }
  }

  return {
    subnetworks,
    loaderBalance,
    pressBalance,
    totalLoaderRatePerMin,
    totalPressDemandPerMin,
    effectiveBatchesPerMin,
    overallStatus,
    overallHint,
  };
}

/** 计算某台加工台当前已占用的缓冲与在途预留总数（物理库存 + 指向本台的在途/待交货装料批数） */
function effectivePressReservedLoad(
  s: GameState,
  pid: string,
  snap: WorkshopStaffSnapshot,
): number {
  const press = s.workshop.layout[pid];
  if (!press || press.type !== 'press') return PRESS_BUFFER_CAP;
  const pressRecipe: RecipeId = press.recipe ?? 'pistol1';
  let load = Math.max(0, Math.floor(press.inputBuffer ?? 0));
  for (const [lid, cell] of Object.entries(s.workshop.layout)) {
    if (cell.type !== 'loader') continue;
    if (cell.inProgress) {
      if (cell.targetPressId === pid) {
        load += 1;
      } else if (
        !cell.targetPressId &&
        cell.inProgressRecipe === pressRecipe &&
        (snap.diagnosis.loaderToPresses[lid] ?? []).includes(pid)
      ) {
        load += 1;
      }
    } else if (cell.pendingDeliveryRecipe) {
      if (cell.targetPressId === pid) {
        load += 1;
      } else if (
        !cell.targetPressId &&
        cell.pendingDeliveryRecipe === pressRecipe &&
        (snap.diagnosis.loaderToPresses[lid] ?? []).includes(pid)
      ) {
        load += 1;
      }
    }
  }
  return load;
}

/** 检查某台装料台当前是否仍有沿输送带可达的下游加工台接受指定配方 */
function hasReachablePressForRecipe(
  s: GameState,
  lid: string,
  recipe: RecipeId,
  diag: WorkshopDiagnosis,
): boolean {
  const reachable = diag.loaderToPresses[lid] ?? [];
  return reachable.some((pid) => {
    const pc = s.workshop.layout[pid];
    return pc && pc.type === 'press' && (pc.recipe ?? 'pistol1') === recipe;
  });
}

/** 尝试把装料台完工的 1 批半成品交付给沿输送带可达且在岗运转、配方匹配、缓冲未满的下游加工台 */
function tryDeliverFromLoader(
  s: GameState,
  lid: string,
  recipe: RecipeId,
  preferredPressId: string | undefined,
  snap: WorkshopStaffSnapshot,
  eventClockMs?: number,
): boolean {
  const runningPressSet = new Set(snap.runningPressIds);
  const reachable = snap.diagnosis.loaderToPresses[lid] ?? [];
  const candidates = reachable.filter((pid) => {
    if (!runningPressSet.has(pid)) return false;
    const pc = s.workshop.layout[pid];
    return (
      pc &&
      pc.type === 'press' &&
      (pc.recipe ?? 'pistol1') === recipe &&
      Math.max(0, Math.floor(pc.inputBuffer ?? 0)) < PRESS_BUFFER_CAP
    );
  });
  if (candidates.length === 0) return false;

  let chosenId: string | undefined =
    preferredPressId && candidates.includes(preferredPressId) ? preferredPressId : undefined;
  if (!chosenId) {
    const loaderCell = s.workshop.layout[lid];
    const lastId = loaderCell?.lastAssignedPressId;
    const orderedIds = [...candidates].sort((a, b) => a.localeCompare(b));
    const allSymmetric = orderedIds.length > 1 && orderedIds.every((cid) => {
      const c0 = s.workshop.layout[orderedIds[0]!]!;
      const cc = s.workshop.layout[cid]!;
      return (cc.recipe ?? 'pistol1') === (c0.recipe ?? 'pistol1') && (snap.pressStaff[cid] ?? 0) === (snap.pressStaff[orderedIds[0]!] ?? 0) && Boolean(cc.autoBuyMaterials) === Boolean(c0.autoBuyMaterials);
    });
    const rrRank = new Map<string, number>();
    if (allSymmetric && lastId && orderedIds.includes(lastId)) {
      const start = (orderedIds.indexOf(lastId) + 1) % orderedIds.length;
      for (let i = 0; i < orderedIds.length; i++) {
        rrRank.set(orderedIds[(start + i) % orderedIds.length]!, i);
      }
    } else {
      orderedIds.forEach((cid, i) => rrRank.set(cid, i));
    }
    candidates.sort((a, b) => {
      const pa = s.workshop.layout[a]!;
      const pb = s.workshop.layout[b]!;
      const idleA = !pa.inProgress && (pa.inputBuffer ?? 0) === 0 ? 0 : 1;
      const idleB = !pb.inProgress && (pb.inputBuffer ?? 0) === 0 ? 0 : 1;
      if (idleA !== idleB) return idleA - idleB;
      const bufA = Math.max(0, Math.floor(pa.inputBuffer ?? 0));
      const bufB = Math.max(0, Math.floor(pb.inputBuffer ?? 0));
      if (bufA !== bufB) return bufA - bufB;
      return (rrRank.get(a) ?? 0) - (rrRank.get(b) ?? 0);
    });
    chosenId = candidates[0];
  }
  if (!chosenId) return false;
  const target = s.workshop.layout[chosenId]!;
  target.inputBuffer = Math.min(PRESS_BUFFER_CAP, Math.max(0, Math.floor(target.inputBuffer ?? 0)) + 1);
  const atClockMs = eventClockMs ?? s.clockMs;
  emitWorkshopFlowEvent({
    kind: 'deliver',
    fromId: lid,
    toId: chosenId,
    recipe,
    reassigned: Boolean(preferredPressId && preferredPressId !== chosenId),
    clockMs: atClockMs,
    atClockMs,
  });
  return true;
}

/** 下一次工坊装料台或加工台完工的剩余毫秒数（供 advance 事件驱动步进，保证切片完全一致） */
export function nextWorkshopEventMs(s: GameState, precomputedSnap?: WorkshopStaffSnapshot): number {
  if (!s.workshop.active) return Infinity;
  const snap = precomputedSnap ?? getWorkshopStaffSnapshot(s);
  let next = Infinity;
  for (const lid of snap.runningLoaderIds) {
    const cell = s.workshop.layout[lid];
    if (!cell || !cell.inProgress) continue;
    const target = loaderTargetMs(snap.loaderStaff[lid] ?? 1);
    const rem = Math.max(1, target - (cell.progressMs ?? 0));
    if (rem < next) next = rem;
  }
  for (const id of snap.runningPressIds) {
    const cell = s.workshop.layout[id];
    if (!cell || !cell.inProgress) continue;
    const recipe = cell.inProgressRecipe ?? cell.recipe ?? 'pistol1';
    const target = pressTargetMs(s, recipe, snap.pressStaff[id] ?? 1);
    const rem = Math.max(1, target - (cell.progressMs ?? 0));
    if (rem < next) next = rem;
  }
  // 原料逐件上带节拍与在途箱到达装料台的离散事件唤醒，确保任意 dt 切片确定一致
  const runningLoaderSet = new Set(snap.runningLoaderIds);
  const allRawPaths = findSourceToLoaderPaths(s.workshop);
  if (s.materials >= 1 && allRawPaths.length > 0) {
    const eligibleSources = new Set<string>();
    for (const p of allRawPaths) {
      const lc = s.workshop.layout[p.loaderId];
      if (!lc || lc.type !== 'loader' || !runningLoaderSet.has(p.loaderId) || lc.pendingDeliveryRecipe) continue;
      if ((s.workshop.rawQueues?.[p.pathKey]?.length ?? 0) >= BELT_RAW_QUEUE_CAP) continue;
      eligibleSources.add(p.sourceId);
    }
    for (const sourceId of eligibleSources) {
      const nextAllowed = s.workshop.rawFeedNextMs?.[sourceId] ?? 0;
      const rem = nextAllowed > s.clockMs ? Math.max(1, Math.ceil(nextAllowed - s.clockMs)) : 1;
      if (rem < next) next = rem;
    }
  }
  const queues = s.workshop.rawQueues;
  if (queues) {
    const beltSpeed = rawBeltSpeedForSnap(snap);
    for (const [pathKey, arr] of Object.entries(queues)) {
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const parsed = parseRawQueuePathKey(pathKey);
      if (!parsed) continue;
      const path = findRawSourcePath(s.workshop, parsed[1], parsed[0]);
      if (!path) continue;
      const totalLen = computeRawPathLengthPx(path);
      const slotStep = rawQueueSlotStep(totalLen);
      let prevProg = 1;
      for (let i = 0; i < arr.length; i++) {
        const it = arr[i]!;
        const slotTarget = rawQueueSlotTarget(i, totalLen);
        const ceiling = i === 0 ? slotTarget : Math.min(slotTarget, Math.max(0, prevProg - slotStep));
        const cur = typeof it.progress === 'number' ? it.progress : slotTarget;
        if (cur + 1e-4 < ceiling) {
          const remMs = Math.max(1, Math.ceil((((ceiling - cur) * totalLen) / beltSpeed) * 1000));
          if (remMs < next) next = remMs;
        }
        prevProg = Math.min(cur, ceiling);
      }
    }
  }
  return next;
}

function getLoaderRawQueueKeys(ws: WorkshopGridState, loaderId: string): string[] {
  const queues = ws.rawQueues;
  if (!queues) return [];
  const keys: string[] = [];
  for (const [k, arr] of Object.entries(queues)) {
    if (!Array.isArray(arr) || arr.length === 0) continue;
    const parsed = parseRawQueuePathKey(k);
    if (parsed && parsed[1] === loaderId) keys.push(k);
  }
  keys.sort();
  return keys;
}

function tryConsumeMaterialsForRecipe(
  s: GameState,
  recipe: RecipeId,
  report: Report,
  allowAutoBuy: boolean,
  pressId?: string,
  onAutoBuy?: (cost: number, mats: number, pressId: string) => void,
  loaderId?: string,
): boolean {
  if (!s.learned[recipe]) return false;
  const need = RECIPES[recipe].materialsPerBatch;
  const ws = s.workshop;
  const connectedRawPaths = loaderId
    ? findSourceToLoaderPaths(ws).filter((p) => p.loaderId === loaderId)
    : [];
  const hasRawBelt = connectedRawPaths.length > 0;
  const queueKeys = loaderId ? getLoaderRawQueueKeys(ws, loaderId) : [];
  let queuedTotal = 0;
  for (const k of queueKeys) {
    queuedTotal += ws.rawQueues?.[k]?.length ?? 0;
  }
  const availableTotal = queuedTotal + s.materials;
  if (availableTotal < need && allowAutoBuy) {
    // 严格仅按本批真实缺口自动购料，绝不额外购料去填满 6 格输送带队列
    const missing = need - availableTotal;
    const cost = missing * ECONOMY.materialPrice;
    if (s.money >= cost) {
      s.money -= cost;
      s.materials += missing;
      report.autoBoughtMaterials += missing;
      report.autoSpentMoney += cost;
      report.materialsGained += missing;
      if (onAutoBuy) onAutoBuy(cost, missing, pressId ?? '');
    }
  }

  // 若装料台已接通原料输送带，严格只允许领取「已到带头/已堆齐到达槽位」的原料，绝不跨带瞬移领仓料
  if (hasRawBelt) {
    const arrivedByKey = new Map<string, number>();
    let totalArrived = 0;
    for (const p of connectedRawPaths) {
      const arr = ws.rawQueues?.[p.pathKey];
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const len = computeRawPathLengthPx(p.path);
      const cnt = getArrivedHeadCount(arr, len);
      arrivedByKey.set(p.pathKey, cnt);
      totalArrived += cnt;
    }
    if (totalArrived < need) return false;

    let remaining = need;
    for (const k of queueKeys) {
      if (remaining <= 0) break;
      const arr = ws.rawQueues?.[k];
      const availArrived = arrivedByKey.get(k) ?? 0;
      if (!Array.isArray(arr) || availArrived <= 0) continue;
      const take = Math.min(remaining, availArrived);
      const taken = arr.splice(0, take);
      if (arr.length === 0 && ws.rawQueues) delete ws.rawQueues[k];
      if (taken.length > 0) {
        const parsed = parseRawQueuePathKey(k);
        if (parsed) {
          emitWorkshopFlowEvent({
            kind: 'raw-claim',
            fromId: parsed[0],
            toId: parsed[1],
            recipe,
            pathKey: k,
            seqs: taken.map((it) => it.seq),
            qty: taken.length,
            clockMs: s.clockMs,
            atClockMs: s.clockMs,
          });
        }
      }
      remaining -= take;
    }
    report.materialsUsed += need;
    return true;
  }

  // 未接通原料输送带（断路或旧测试兼容场景）：直接从仓库补料
  if (s.materials < need) return false;
  s.materials -= need;
  report.materialsUsed += need;
  return true;
}

/** 装料台仅针对沿输送带可达、且「物理库存 + 在途预留 < 2」的下游加工台领原料开批 */
function tryStartLoaderBatch(
  s: GameState,
  lid: string,
  cell: WorkshopCell,
  snap: WorkshopStaffSnapshot,
  report: Report,
  onAutoBuy?: (cost: number, mats: number, pressId: string) => void,
): boolean {
  if (cell.inProgress || cell.pendingDeliveryRecipe) return false;
  const runningPressSet = new Set(snap.runningPressIds);
  const reachablePresses = (snap.diagnosis.loaderToPresses[lid] ?? []).filter((pid) => {
    if (!runningPressSet.has(pid)) return false;
    const pc = s.workshop.layout[pid];
    if (!pc || pc.type !== 'press') return false;
    const rec: RecipeId = pc.recipe ?? 'pistol1';
    if (!s.learned[rec]) return false;
    return effectivePressReservedLoad(s, pid, snap) < PRESS_BUFFER_CAP;
  });
  if (reachablePresses.length === 0) return false;

  const orderedIds = [...reachablePresses].sort((a, b) => a.localeCompare(b));
  const allSymmetric = orderedIds.length > 1 && orderedIds.every((cid) => {
    const c0 = s.workshop.layout[orderedIds[0]!]!;
    const cc = s.workshop.layout[cid]!;
    return (cc.recipe ?? 'pistol1') === (c0.recipe ?? 'pistol1') && (snap.pressStaff[cid] ?? 0) === (snap.pressStaff[orderedIds[0]!] ?? 0) && Boolean(cc.autoBuyMaterials) === Boolean(c0.autoBuyMaterials);
  });
  const rrRank = new Map<string, number>();
  if (allSymmetric && cell.lastAssignedPressId && orderedIds.includes(cell.lastAssignedPressId)) {
    const start = (orderedIds.indexOf(cell.lastAssignedPressId) + 1) % orderedIds.length;
    for (let i = 0; i < orderedIds.length; i++) {
      rrRank.set(orderedIds[(start + i) % orderedIds.length]!, i);
    }
  } else {
    orderedIds.forEach((cid, i) => rrRank.set(cid, i));
  }
  reachablePresses.sort((a, b) => {
    const pa = s.workshop.layout[a]!;
    const pb = s.workshop.layout[b]!;
    const loadA = effectivePressReservedLoad(s, a, snap);
    const loadB = effectivePressReservedLoad(s, b, snap);
    const idleA = !pa.inProgress && loadA === 0 ? 0 : 1;
    const idleB = !pb.inProgress && loadB === 0 ? 0 : 1;
    if (idleA !== idleB) return idleA - idleB;
    if (loadA !== loadB) return loadA - loadB;
    return (rrRank.get(a) ?? 0) - (rrRank.get(b) ?? 0);
  });

  for (const pid of reachablePresses) {
    const pc = s.workshop.layout[pid]!;
    const rec: RecipeId = pc.recipe ?? 'pistol1';
    const allowAutoBuy = pc.autoBuyMaterials !== undefined ? Boolean(pc.autoBuyMaterials) : Boolean(s.workshop.autoBuyMaterials);
    if (!tryConsumeMaterialsForRecipe(s, rec, report, allowAutoBuy, pid, onAutoBuy, lid)) continue;
    cell.inProgress = true;
    cell.progressMs = 0;
    cell.inProgressRecipe = rec;
    cell.targetPressId = pid;
    cell.lastTargetPressId = undefined;
    cell.lastAssignedPressId = pid;
    cell.pendingDeliveryRecipe = null;
    const rawSourcePath = findRawSourcePath(s.workshop, lid);
    const rawFromId = rawSourcePath?.[0] ?? 'source';
    recordWorkshopRawTransit(s.workshop, rawFromId, lid, s.clockMs);
    emitWorkshopFlowEvent({
      kind: 'pickup',
      fromId: rawFromId,
      toId: lid,
      recipe: rec,
      clockMs: s.clockMs,
      atClockMs: s.clockMs,
    });
    emitWorkshopFlowEvent({
      kind: 'assign',
      fromId: lid,
      toId: pid,
      recipe: rec,
      clockMs: s.clockMs,
      atClockMs: s.clockMs,
    });
    return true;
  }
  return false;
}

/** 加工台仅从自身 inputBuffer 领取 1 批半成品正式开工（严格隔离，绝不跨线串料） */
function tryStartPressBatch(s: GameState, cell: WorkshopCell): boolean {
  const recipe: RecipeId = cell.recipe ?? 'pistol1';
  if (!s.learned[recipe]) return false;
  const buf = Math.max(0, Math.floor(cell.inputBuffer ?? 0));
  if (buf <= 0) return false;
  cell.inputBuffer = buf - 1;
  cell.inProgress = true;
  cell.inProgressRecipe = recipe;
  cell.progressMs = 0;
  return true;
}

/** 尝试将所有挂起待交货的装料台半成品送入可达下游空位；若可达下游已全部换配方不再接收则退还原料解堵 */
function flushPendingLoaderDeliveries(s: GameState, snap: WorkshopStaffSnapshot): void {
  const loaderIds = Object.keys(s.workshop.layout)
    .filter((id) => s.workshop.layout[id]?.type === 'loader')
    .sort();
  for (const lid of loaderIds) {
    const cell = s.workshop.layout[lid]!;
    if (!cell.pendingDeliveryRecipe) continue;
    const rec = cell.pendingDeliveryRecipe;
    if (tryDeliverFromLoader(s, lid, rec, cell.targetPressId, snap)) {
      cell.pendingDeliveryRecipe = null;
      cell.targetPressId = undefined;
      cell.lastTargetPressId = undefined;
    } else if (
      (snap.diagnosis.loaderToPresses[lid] ?? []).length > 0 &&
      !hasReachablePressForRecipe(s, lid, rec, snap.diagnosis)
    ) {
      s.materials += RECIPES[rec].materialsPerBatch;
      cell.pendingDeliveryRecipe = null;
      cell.targetPressId = undefined;
      cell.lastTargetPressId = undefined;
    }
  }
}

/**
 * 校验并回填所有在途装料台的目标加工台：
 * - 若原目标被撤人、换配方或断路不可达，尝试改派给可用邻台或释放无效预留；
 * - 若此前因断路/满载清空了 targetPressId，一旦复接并存在可接收下游加工台，立即回填 targetPressId，
 *   保证在途货物恢复沿有效路径显示且与最终 deliver 目标完全一致（无重复扣料、无双次入仓）。
 */
function reassignInvalidInProgressLoaders(s: GameState, snap: WorkshopStaffSnapshot): void {
  const runningPressSet = new Set(snap.runningPressIds);
  const loaderIds = Object.keys(s.workshop.layout)
    .filter((id) => s.workshop.layout[id]?.type === 'loader')
    .sort();
  for (const lid of loaderIds) {
    const cell = s.workshop.layout[lid]!;
    if (!cell.inProgress) continue;
    const rec: RecipeId = cell.inProgressRecipe ?? 'pistol1';
    const reachable = snap.diagnosis.loaderToPresses[lid] ?? [];
    const curTarget = cell.targetPressId ? s.workshop.layout[cell.targetPressId] : undefined;
    const stillValid = Boolean(
      cell.targetPressId &&
        reachable.includes(cell.targetPressId) &&
        runningPressSet.has(cell.targetPressId) &&
        curTarget &&
        curTarget.type === 'press' &&
        (curTarget.recipe ?? 'pistol1') === rec,
    );
    if (stillValid) continue;

    // 尝试改派或回填沿输送带可达、在岗且配方匹配、未满预留上限的目标加工台
    const candidates = reachable.filter((pid) => {
      if (!runningPressSet.has(pid)) return false;
      const pc = s.workshop.layout[pid];
      if (!pc || pc.type !== 'press' || (pc.recipe ?? 'pistol1') !== rec) return false;
      return effectivePressReservedLoad(s, pid, snap) < PRESS_BUFFER_CAP;
    });
    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        const pa = s.workshop.layout[a]!;
        const pb = s.workshop.layout[b]!;
        const loadA = effectivePressReservedLoad(s, a, snap);
        const loadB = effectivePressReservedLoad(s, b, snap);
        const idleA = !pa.inProgress && loadA === 0 ? 0 : 1;
        const idleB = !pb.inProgress && loadB === 0 ? 0 : 1;
        if (idleA !== idleB) return idleA - idleB;
        if (loadA !== loadB) return loadA - loadB;
        return a.localeCompare(b);
      });
      const nextTarget = candidates[0]!;
      cell.targetPressId = nextTarget;
      cell.lastTargetPressId = undefined;
      emitWorkshopFlowEvent({
        kind: 'assign',
        fromId: lid,
        toId: nextTarget,
        recipe: rec,
        reassigned: true,
        clockMs: s.clockMs,
        atClockMs: s.clockMs,
      });
    } else {
      if (cell.targetPressId && !cell.lastTargetPressId) {
        cell.lastTargetPressId = cell.targetPressId;
      }
      cell.targetPressId = undefined;
    }
  }
}

/** 尝试为所有空闲加工台领半成品开批，并为所有空闲装料台按在途预留上限领原料开批 */
export function settleWorkshopGrid(
  s: GameState,
  report: Report,
  precomputedSnap?: WorkshopStaffSnapshot,
  onAutoBuy?: (cost: number, mats: number, pressId: string) => void,
): void {
  if (!s.workshop.active) return;
  if (!precomputedSnap) syncWorkshopStaffToBaseLine(s);
  const snap = precomputedSnap ?? getWorkshopStaffSnapshot(s);

  reassignInvalidInProgressLoaders(s, snap);
  settleBrokenRawQueues(s);
  flushPendingLoaderDeliveries(s, snap);

  for (const id of snap.runningPressIds) {
    const cell = s.workshop.layout[id];
    if (!cell || cell.inProgress) continue;
    tryStartPressBatch(s, cell);
  }

  flushPendingLoaderDeliveries(s, snap);
  feedSourceRawQueues(s, snap);

  for (const lid of snap.runningLoaderIds) {
    const cell = s.workshop.layout[lid];
    if (!cell || cell.inProgress || cell.pendingDeliveryRecipe) continue;
    tryStartLoaderBatch(s, lid, cell, snap, report, onAutoBuy);
  }
  feedSourceRawQueues(s, snap);
}

/** 推进网格工坊装料台与加工台真实进度、按连通可达性投递半成品、结算成品与自动卖弹 */
export function stepWorkshopGrid(
  s: GameState,
  dt: number,
  report: Report,
  precomputedSnap?: WorkshopStaffSnapshot,
): void {
  if (!s.workshop.active || dt <= 0) return;
  const snap = precomputedSnap ?? getWorkshopStaffSnapshot(s);
  pruneAndListWorkshopRawTransits(
    s.workshop,
    s.clockMs,
    new Set(snap.diagnosis.connectedLoaderIds),
    new Set(snap.runningLoaderIds),
  );
  stepRawQueues(s, dt, snap);

  for (const lid of snap.runningLoaderIds) {
    const cell = s.workshop.layout[lid];
    if (!cell || !cell.inProgress) continue;
    const target = loaderTargetMs(snap.loaderStaff[lid] ?? 1);
    cell.progressMs = (cell.progressMs ?? 0) + dt;
    if (cell.progressMs >= target) {
      const overshoot = Math.max(0, cell.progressMs - target);
      const atClockMs = s.clockMs + Math.max(0, dt - overshoot);
      const rec: RecipeId = cell.inProgressRecipe ?? 'pistol1';
      const pref = cell.targetPressId;
      cell.inProgress = false;
      cell.progressMs = 0;
      cell.inProgressRecipe = undefined;
      if (tryDeliverFromLoader(s, lid, rec, pref, snap, atClockMs)) {
        cell.pendingDeliveryRecipe = null;
        cell.targetPressId = undefined;
        cell.lastTargetPressId = undefined;
      } else if (
        (snap.diagnosis.loaderToPresses[lid] ?? []).length > 0 &&
        !hasReachablePressForRecipe(s, lid, rec, snap.diagnosis)
      ) {
        s.materials += RECIPES[rec].materialsPerBatch;
        cell.pendingDeliveryRecipe = null;
        cell.targetPressId = undefined;
        cell.lastTargetPressId = undefined;
      } else {
        cell.pendingDeliveryRecipe = rec;
      }
    }
  }

  for (const id of snap.runningPressIds) {
    const cell = s.workshop.layout[id];
    if (!cell || !cell.inProgress) continue;
    const recipe: RecipeId = cell.inProgressRecipe ?? cell.recipe ?? 'pistol1';
    const target = pressTargetMs(s, recipe, snap.pressStaff[id] ?? 1);
    cell.progressMs = (cell.progressMs ?? 0) + dt;
    if (cell.progressMs >= target) {
      const overshoot = Math.max(0, cell.progressMs - target);
      const atClockMs = s.clockMs + Math.max(0, dt - overshoot);
      const r = RECIPES[recipe];
      cell.inProgress = false;
      cell.progressMs = 0;
      cell.inProgressRecipe = undefined;
      s.proficiency[recipe] += 1;
      report.batchesCompleted += 1;
      if (!report.batchesCompletedByRecipe) report.batchesCompletedByRecipe = { pistol1: 0, rifle1: 0 };
      report.batchesCompletedByRecipe[recipe] = (report.batchesCompletedByRecipe[recipe] ?? 0) + 1;
      report.ammoProduced[recipe] += r.roundsPerBatch;
      if (!report.producedByPress) report.producedByPress = {};
      report.producedByPress[id] = (report.producedByPress[id] ?? 0) + r.roundsPerBatch;
      emitWorkshopFlowEvent({
        kind: 'produce',
        fromId: id,
        recipe,
        clockMs: atClockMs,
        atClockMs,
      });
      if (!s.flags.firstAmmoTaskPaid && !s.flags.firstAmmoTaskCompleted) {
        s.flags.firstAmmoTaskCompleted = true;
        report.events.push(`首批弹药完工：可前往「任务」手动领取 +${ECONOMY.firstAmmoTaskReward} 金`);
      }
      const pressAutoSell =
        cell.autoSellAmmo !== undefined ? Boolean(cell.autoSellAmmo) : Boolean(s.workshop.autoSellAmmo);
      if (pressAutoSell) {
        // #22：仅按该台完工瞬间开关直售本台新产批次（100% 直售，绝不入仓、绝不触碰既有仓库库存）
        const sold = sellDirectAmmoBatch(s, recipe, 1, s.lastRealMs);
        if (sold.ok && sold.batchesSold > 0) {
          report.income += sold.revenue;
          report.autoSoldBatches[recipe] += sold.batchesSold;
          report.autoSoldRounds[recipe] += sold.batchesSold * r.roundsPerBatch;
          report.autoSoldIncome += sold.revenue;
        }
      } else {
        s.ammo[recipe] += r.roundsPerBatch;
      }
    }
  }
}

export type WorkshopSupplyStatus = 'sustainable' | 'blocked' | 'finite_stock' | 'no_supply' | 'low_cash' | 'idle';

export interface WorkshopForecast {
  roundsPerMin: Record<RecipeId, number>;
  /** 稳态未自动售出、进入仓库的各弹种产出（发/分） */
  stockedRoundsPerMin: Record<RecipeId, number>;
  materialsPerMin: number;
  /** 已占领资源点免费原料供给（份/分） */
  freeMaterialsPerMin: number;
  /** 已占领资源点免费金币供给（金/分） */
  freeGoldPerMin: number;
  /** 核心技师代加工合同收入（金/分） */
  contractGoldPerMin: number;
  /** 存在有限库存耗尽风险时，库存充足期的短期工坊现金净流（金/分）；其余为 null */
  shortTermNetGoldPerMin: number | null;
  /** 存在有限库存耗尽风险时，预计仓库原料耗尽所需分钟数；其余为 null */
  stockRunwayMins: number | null;
  /** 存在有限库存耗尽风险时，预计仓库原料首次归零或降至不足一批所需精确秒数；其余为 null */
  stockRunwaySecs: number | null;
  /** 有限库存触底时的最低余料数：0 表示真正归零，>0 表示仅降至不足单批消耗（如余 1 料，不归零）；其余为 null */
  stockDepletedRemainder: number | null;
  /** 稳态自动卖弹预计现金销售收入（金/分；仅计入可持续供料且开启 autoSellAmmo 的运转压弹台） */
  autoSellIncomePerMin: number;
  /** 稳态自动买料预计现金支出（金/分；已扣减免费资源点原料抵扣） */
  autoBuyExpensePerMin: number;
  /** 船员工资现金支出（金/分；核心技师免薪，全局仅扣一次） */
  wagesPerMin: number;
  /** 稳态预计现金净流（金/分）= autoSellIncomePerMin - autoBuyExpensePerMin - wagesPerMin */
  netGoldPerMin: number;
  /** 稳态未售入库货值（金/分；按当前阶梯收购价折算，仅计入关闭 autoSellAmmo 的运转压弹台，不计现金收入） */
  stockedValuePerMin: number;
  /** 逐台加工台稳态可持续完工速率（批/分；严格按真实传送带/分流器路由、背压与单台供料核算） */
  batchesByPress: Record<string, number>;
  /** 因在途物料无法卸货而导致共享线路堵死的实际受阻加工台坐标列表 */
  blockedPressIds: string[];
  /** 同线可复员改派的停工同配方加工台坐标列表（与实际堵点严格分离） */
  reassignablePressIds?: string[];
  /** 存在在途堵料但无法追溯实际派料目标时为 true（UI 提示「线路等待接料」） */
  blockedTargetUntraceable?: boolean;
  /** 供料可持续状态 */
  supplyStatus: WorkshopSupplyStatus;
  /** 供料状态或瞬态不可靠估算原因提示 */
  supplyNote: string | null;
  /** 当前预估是否属于可长期维持的稳态估算（有限库存耗尽前或资金见底风险时为 false） */
  isReliableSteadyState: boolean;
  connectedLoaderCount: number;
  runningLoaderCount: number;
  connectedPressCount: number;
  runningPressCount: number;
  understaffedPressCount: number;
  effectiveBatchesPerMin: number;
  balanceStatus: BalanceStatus;
  /** 资金受限/低现金态下对下一笔自动买料的显式预测字段（其余状态为 null） */
  nextAutoBuy?: NextAutoBuyPrediction | null;
}

interface BlockedLoaderInfo {
  loaderId: string;
  recipe: RecipeId;
  blockedPressIds: string[];
  reassignablePressIds: string[];
  targetUntraceable: boolean;
}

interface SteadyProbeResult {
  batchesByPress: Record<string, number>;
  autoSpentMoneyPerMin: number;
  totalBatchesPerMin: number;
  warmupBatches: number;
  warmupSpentMoney: number;
  warmupEndMoney: number;
  lastMinBatches: number;
  endMoney: number;
  endMaterials: number;
  firstMatZeroMs: number | null;
  firstMatDepletedMs: number | null;
  matAtDepleted: number | null;
  zeroTriggeredByAutoBuy: boolean;
  lastMinAutoSpent: number;
  firstDismissalMs: number | null;
  firstDismissalCount: number;
  dismissedWorkers: number;
  endWorkers: number;
  postDismissalBatchesByPress: Record<string, number> | null;
  postDismissalAutoSpentPerMin: number | null;
  postDismissalEndWorkers: number | null;
  settledCycleBatchesByPress: Record<string, number> | null;
  settledCycleTotalBatchesPerMin: number | null;
  settledCycleAutoSpentPerMin: number | null;
  settledCycleLastMinAutoSpent: number | null;
  settledCycleEndMoney: number | null;
  settledCycleTransitionMins: number | null;
  settledCycleEstimatedBurn: boolean;
  settledCyclePurchaseAutoSpentPerMin: number | null;
  settledCycleStockConsumeMins: number | null;
  settledCycleStockConsumeSec: number | null;
  settledCycleEstimatedDismissal: number;
  settledCycleEstimatedEndWorkers: number | null;
  firstResumeWorkMs: number | null;
  firstResumeByFreeSupply: boolean;
  firstPaidBuyMs: number | null;
  blockedLoaders: BlockedLoaderInfo[];
}

/**
 * 纯无副作用稳态微模拟：
 * - 完整保留真实在途物料/队列/装料状态（cloneLayout）、真实工资周期相位（initialClockMs）、
 *   核心技师代加工回款与欠薪遣散后核心技师续产（与 sim.ts:advance 事件顺序完全同源）；
 * - 冻结熟练度与当日阶梯价，先预热 1 分钟再采样 4 分钟（末分钟单独统计以识别中途耗尽资金），
 *   并记录首次余料归零精确时刻，得出与实机 100% 同源的逐台稳态吞吐。
 */
function runWorkshopSteadyProbe(
  s: GameState,
  snap: WorkshopStaffSnapshot,
  nowRealMs: number | undefined,
  opts: {
    freeMatPerMin: number;
    freeGoldPerMin: number;
    initialMaterials: number;
    initialMoney: number;
    wagesPerMin: number;
    allowAutoBuy: boolean;
    preserveRuntimeWip: boolean;
    initialClockMs?: number;
    simulateContract?: boolean;
    simulateDismissal?: boolean;
    minRecipeNeed?: number;
    rpSchedules?: Array<{ nextYieldMs: number; mat: number; gold: number }>;
    cycleWalletCap?: number;
    cycleEstimateGuard?: boolean;
  },
): SteadyProbeResult {
  const clonedLayout = opts.preserveRuntimeWip
    ? cloneLayout(s.workshop.layout)
    : cloneStructuralLayout(s.workshop.layout);
  if (!opts.allowAutoBuy) {
    for (const cell of Object.values(clonedLayout)) {
      if (cell.type === 'press') cell.autoBuyMaterials = false;
    }
  }
  const startClockMs = opts.initialClockMs ?? (opts.preserveRuntimeWip ? s.clockMs : 0);
  const sim: GameState = {
    ...s,
    clockMs: startClockMs,
    lastRealMs: nowRealMs ?? s.lastRealMs,
    money: Math.max(0, opts.initialMoney),
    materials: Math.max(0, opts.initialMaterials),
    workers: s.workers,
    contractProgressMs: opts.simulateContract ? s.contractProgressMs : 0,
    ammo: { pistol1: 0, rifle1: 0 },
    proficiency: { ...s.proficiency },
    learned: { ...s.learned },
    dailySales: s.dailySales
      ? { ...s.dailySales, batchesSold: { ...s.dailySales.batchesSold } }
      : s.dailySales,
    flags: { ...s.flags, firstAmmoTaskPaid: true },
    lines: s.lines.map((l) => ({ ...l })),
    workshop: {
      ...s.workshop,
      active: true,
      layout: clonedLayout,
      history: [],
      rawQueues: opts.preserveRuntimeWip ? cloneRawQueues(s.workshop.rawQueues) : {},
      rawFeedRrIndex: opts.preserveRuntimeWip && s.workshop.rawFeedRrIndex ? { ...s.workshop.rawFeedRrIndex } : {},
      rawFeedNextMs: opts.preserveRuntimeWip && s.workshop.rawFeedNextMs ? { ...s.workshop.rawFeedNextMs } : {},
    },
    recentCashLedger: [],
  };

  const WARMUP_MS = MINUTE_MS;
  const MEASURE_MINS = 4;
  const freeMat = Math.max(0, opts.freeMatPerMin);
  const freeGold = Math.max(0, opts.freeGoldPerMin);
  const wages = Math.max(0, opts.wagesPerMin);
  const simContract = Boolean(opts.simulateContract && sim.captain.kind === 'contract');
  const simDismissal = Boolean(opts.simulateDismissal && wages > 0);
  const activeRpSchedules =
    opts.rpSchedules && opts.rpSchedules.length > 0
      ? opts.rpSchedules.map((r) => ({ ...r }))
      : null;
  const hasMinuteTick = wages > 0 || (!activeRpSchedules && (freeMat > 0 || freeGold > 0));
  let nextMinAt = hasMinuteTick ? (Math.floor(sim.clockMs / MINUTE_MS) + 1) * MINUTE_MS : Infinity;
  let curSnap = snap;
  const needThreshold = Math.max(1, opts.minRecipeNeed ?? 2);
  let firstMatZeroMs: number | null = null;
  let firstMatDepletedMs: number | null = null;
  let matAtDepleted: number | null = null;
  let zeroTriggeredByAutoBuy = false;
  let cumulativeAutoSpent = 0;
  let firstDismissalMs: number | null = null;
  let firstDismissalCount = 0;
  let dismissedWorkers = 0;
  let firstResumeWorkMs: number | null = null;
  let firstResumeByFreeSupply = false;
  let firstPaidBuyMs: number | null = null;
  let firstSettledToCycleMin: number | null = null;
  const trackResume = Boolean(opts.preserveRuntimeWip);
  const checkResume = (repSpentNow: number) => {
    if (!trackResume) return;
    const totalSpent = cumulativeAutoSpent + repSpentNow;
    if (firstPaidBuyMs === null && totalSpent > 0) {
      firstPaidBuyMs = sim.clockMs - startClockMs;
    }
    if (firstResumeWorkMs === null) {
      const anyLoaderWorking = curSnap.runningLoaderIds.some((lid) => {
        const lc = sim.workshop.layout[lid];
        return Boolean(lc && (lc.inProgress || lc.pendingDeliveryRecipe));
      });
      if (anyLoaderWorking || totalSpent > 0) {
        firstResumeWorkMs = sim.clockMs - startClockMs;
        firstResumeByFreeSupply = totalSpent === 0;
      }
    }
  };

  const hasInitialMat = opts.initialMaterials > 0 || (opts.preserveRuntimeWip && getTotalQueuedRawMaterials(s.workshop) > 0);
  const checkMatZero = (repSpentNow: number) => {
    if (hasInitialMat) {
      const availNow = sim.materials + getTotalQueuedRawMaterials(sim.workshop);
      if (firstMatDepletedMs === null && availNow < needThreshold) {
        firstMatDepletedMs = sim.clockMs - startClockMs;
        matAtDepleted = availNow;
      }
      if (firstMatZeroMs === null && availNow === 0) {
        firstMatZeroMs = sim.clockMs - startClockMs;
        zeroTriggeredByAutoBuy = Boolean(opts.allowAutoBuy && cumulativeAutoSpent + repSpentNow > 0);
      }
    }
  };

  const runWindow = (durationMs: number): Report => {
    const rep = emptyReport();
    let rem = durationMs;
    settleWorkshopGrid(sim, rep, curSnap);
    checkMatZero(rep.autoSpentMoney);
    while (rem > 0) {
      let dt = Math.min(rem, nextWorkshopEventMs(sim, curSnap));
      if (hasMinuteTick) {
        dt = Math.min(dt, Math.max(1, nextMinAt - sim.clockMs));
      }
      if (activeRpSchedules) {
        for (const rps of activeRpSchedules) {
          dt = Math.min(dt, Math.max(1, rps.nextYieldMs - sim.clockMs));
        }
      }
      if (simContract) {
        dt = Math.min(dt, Math.max(1, ECONOMY.contractMs - sim.contractProgressMs));
      }
      if (!Number.isFinite(dt) || dt <= 0) break;
      stepWorkshopGrid(sim, dt, rep, curSnap);
      if (simContract) {
        sim.contractProgressMs += dt;
        while (sim.contractProgressMs >= ECONOMY.contractMs) {
          sim.contractProgressMs -= ECONOMY.contractMs;
          sim.money += ECONOMY.contractPay;
        }
      }
      // 冻结熟练度与当日阶梯销量，确保稳态采样严格锚定当前状态
      sim.proficiency.pistol1 = s.proficiency.pistol1;
      sim.proficiency.rifle1 = s.proficiency.rifle1;
      if (sim.dailySales && s.dailySales) {
        sim.dailySales.batchesSold.pistol1 = s.dailySales.batchesSold.pistol1;
        sim.dailySales.batchesSold.rifle1 = s.dailySales.batchesSold.rifle1;
      }
      sim.clockMs += dt;
      rem -= dt;
      const hitMinute = hasMinuteTick && sim.clockMs >= nextMinAt;
      if (activeRpSchedules) {
        for (const rps of activeRpSchedules) {
          while (sim.clockMs >= rps.nextYieldMs) {
            if (rps.mat > 0) sim.materials += rps.mat;
            if (rps.gold > 0) sim.money += rps.gold;
            rps.nextYieldMs += MINUTE_MS;
          }
        }
      } else if (hitMinute) {
        if (freeMat > 0) sim.materials += freeMat;
        if (freeGold > 0) sim.money += freeGold;
      }
      // 与 sim.ts:advance 保持同源事件顺序：同刻先结算工坊（装料/完工/买卖），再扣发工资与遣散
      settleWorkshopGrid(sim, rep, curSnap);
      checkMatZero(rep.autoSpentMoney);
      checkResume(rep.autoSpentMoney);
      if (hitMinute) {
        if (wages > 0) {
          const due = simDismissal ? sim.workers * ECONOMY.wagePerWorkerPerMinute : wages;
          if (sim.money >= due) {
            sim.money -= due;
          } else if (simDismissal) {
            const shortfall = due - sim.money;
            sim.money = 0;
            const cut = Math.min(sim.workers, shortfall);
            if (cut > 0) {
              if (firstDismissalMs === null) {
                firstDismissalMs = sim.clockMs - startClockMs;
                firstDismissalCount = cut;
              }
              sim.workers -= cut;
              dismissedWorkers += cut;
              curSnap = getWorkshopStaffSnapshot(sim);
            }
          } else {
            sim.money = Math.max(0, sim.money - due);
          }
        }
        nextMinAt += MINUTE_MS;
        settleWorkshopGrid(sim, rep, curSnap);
        checkMatZero(rep.autoSpentMoney);
        checkResume(rep.autoSpentMoney);
        if (
          opts.cycleWalletCap !== undefined &&
          firstSettledToCycleMin === null &&
          sim.money <= opts.cycleWalletCap
        ) {
          firstSettledToCycleMin = Math.max(1, Math.round((sim.clockMs - startClockMs) / MINUTE_MS));
        }
      }
    }
    cumulativeAutoSpent += rep.autoSpentMoney;
    return rep;
  };

  let warmupRep = emptyReport();
  let measurePreRep = emptyReport();
  let measureLastRep = emptyReport();
  let warmupEndMoney = sim.money;
  let mainEndMoney = sim.money;
  let mainEndMaterials = sim.materials;
  let mainEndWorkers = sim.workers;
  let mainDismissedWorkers = 0;
  let postDismissalBatchesByPress: Record<string, number> | null = null;
  let postDismissalAutoSpentPerMin: number | null = null;
  let postDismissalEndWorkers: number | null = null;
  let settledCycleBatchesByPress: Record<string, number> | null = null;
  let settledCycleTotalBatchesPerMin: number | null = null;
  let settledCycleAutoSpentPerMin: number | null = null;
  let settledCycleLastMinAutoSpent: number | null = null;
  let settledCycleEndMoney: number | null = null;
  let settledCycleTransitionMins: number | null = null;
  let settledCycleEstimatedBurn = false;
  let settledCyclePurchaseAutoSpentPerMin: number | null = null;
  let settledCycleStockConsumeMins: number | null = null;
  let settledCycleStockConsumeSec: number | null = null;
  let settledCycleEstimatedDismissal = 0;
  let settledCycleEstimatedEndWorkers: number | null = null;
  withSuppressedWorkshopFlowEvents(() => {
    warmupRep = runWindow(WARMUP_MS);
    warmupEndMoney = sim.money;
    measurePreRep = runWindow((MEASURE_MINS - 1) * MINUTE_MS);
    measureLastRep = runWindow(MINUTE_MS);
    mainEndMoney = sim.money;
    mainEndMaterials = sim.materials;
    mainEndWorkers = sim.workers;
    mainDismissedWorkers = dismissedWorkers;
    // 若 5 分钟窗口内发生欠薪遣散，先稳定 1 分钟再采样 4 分钟均值（覆盖 2 分钟交替补购周期，不污染前 4 分钟统计）
    if (simDismissal && firstDismissalMs !== null) {
      runWindow(MINUTE_MS);
      const POST_MEASURE_MINS = 4;
      const postRep = runWindow(POST_MEASURE_MINS * MINUTE_MS);
      const byPressPost = postRep.producedByPress ?? {};
      const postBpm: Record<string, number> = {};
      for (const pid of snap.runningPressIds) {
        const cell = s.workshop.layout[pid];
        if (!cell) continue;
        const rec: RecipeId = cell.recipe ?? 'pistol1';
        postBpm[pid] = (byPressPost[pid] ?? 0) / RECIPES[rec].roundsPerBatch / POST_MEASURE_MINS;
      }
      postDismissalBatchesByPress = postBpm;
      postDismissalAutoSpentPerMin = postRep.autoSpentMoney / POST_MEASURE_MINS;
      postDismissalEndWorkers = sim.workers;
    }
    // 大额一次性余金多分钟耗回稳态循环（如黑市连续卖 5/8/9/10 批弹至 68/76/84+ 金）：
    // 若 1 分钟预热结束时余额仍高于稳态循环上沿且未发生遣散，继续推进直至余额回落至稳态循环区间，
    // 再单独稳定 1 分钟并采样干净的 4 分钟稳态循环均值，彻底解耦过渡期余金消耗与长期稳态速率
    const minBatchCost = needThreshold * ECONOMY.materialPrice;
    if (
      opts.cycleWalletCap !== undefined &&
      opts.initialMoney > opts.cycleWalletCap &&
      warmupEndMoney >= minBatchCost &&
      mainDismissedWorkers === 0
    ) {
      const MAX_EXTRA_BURN_MINS = 30;
      let extraMins = 0;
      let nonDrainStreak = 0;
      let prevM = sim.money;
      while (
        sim.money > opts.cycleWalletCap &&
        dismissedWorkers === 0 &&
        extraMins < MAX_EXTRA_BURN_MINS
      ) {
        runWindow(MINUTE_MS);
        extraMins++;
        if (sim.money >= prevM) {
          nonDrainStreak++;
          if (nonDrainStreak >= 2) break;
        } else {
          nonDrainStreak = 0;
        }
        prevM = sim.money;
      }
      const capturePostDismissalSettledCycle = () => {
        if (sim.workers <= 0 || opts.cycleEstimateGuard) return;
        const dismissalMin = Math.max(
          1,
          Math.round((firstDismissalMs ?? (sim.clockMs - startClockMs)) / MINUTE_MS),
        );
        runWindow(MINUTE_MS);
        const POST_MEASURE_MINS = 4;
        const postRep = runWindow(POST_MEASURE_MINS * MINUTE_MS);
        const byPressPost = postRep.producedByPress ?? {};
        const postBpm: Record<string, number> = {};
        let postTotalBpm = 0;
        for (const pid of snap.runningPressIds) {
          const cell = s.workshop.layout[pid];
          if (!cell) continue;
          const rec: RecipeId = cell.recipe ?? 'pistol1';
          const bpm = (byPressPost[pid] ?? 0) / RECIPES[rec].roundsPerBatch / POST_MEASURE_MINS;
          postBpm[pid] = bpm;
          postTotalBpm += bpm;
        }
        if (postTotalBpm > 0) {
          settledCycleBatchesByPress = postBpm;
          settledCycleTotalBatchesPerMin = postTotalBpm;
          settledCycleAutoSpentPerMin = postRep.autoSpentMoney / POST_MEASURE_MINS;
          settledCycleLastMinAutoSpent = postRep.autoSpentMoney / POST_MEASURE_MINS;
          settledCycleEndMoney = sim.money;
          settledCycleTransitionMins = dismissalMin;
          settledCycleEstimatedBurn = true;
          settledCyclePurchaseAutoSpentPerMin =
            (measurePreRep.autoSpentMoney + measureLastRep.autoSpentMoney) / MEASURE_MINS;
          settledCycleEstimatedDismissal = Math.max(0, s.workers - sim.workers);
          settledCycleEstimatedEndWorkers = sim.workers;
        }
      };
      if (sim.money <= opts.cycleWalletCap && dismissedWorkers === 0) {
        runWindow(2 * MINUTE_MS);
        const SETTLED_MINS = 4;
        const sPre = runWindow((SETTLED_MINS - 1) * MINUTE_MS);
        const sLast = runWindow(MINUTE_MS);
        if (dismissedWorkers === 0) {
          const byPre = sPre.producedByPress ?? {};
          const byLast = sLast.producedByPress ?? {};
          const sBpm: Record<string, number> = {};
          let sTotalBpm = 0;
          for (const pid of snap.runningPressIds) {
            const cell = s.workshop.layout[pid];
            if (!cell) continue;
            const rec: RecipeId = cell.recipe ?? 'pistol1';
            const bpm = ((byPre[pid] ?? 0) + (byLast[pid] ?? 0)) / RECIPES[rec].roundsPerBatch / SETTLED_MINS;
            sBpm[pid] = bpm;
            sTotalBpm += bpm;
          }
          settledCycleBatchesByPress = sBpm;
          settledCycleTotalBatchesPerMin = sTotalBpm;
          settledCycleAutoSpentPerMin = (sPre.autoSpentMoney + sLast.autoSpentMoney) / SETTLED_MINS;
          settledCycleLastMinAutoSpent = sLast.autoSpentMoney;
          settledCycleEndMoney = sim.money;
          settledCycleTransitionMins = firstSettledToCycleMin ?? (5 + extraMins);
        } else {
          // 推进至稳态水位后的 2 分钟稳定窗或 4 分钟采样窗内发生欠薪遣散（如第 383–417 分钟）
          capturePostDismissalSettledCycle();
        }
      } else if (dismissedWorkers > 0) {
        // 30 分钟有限推进窗内已发生欠薪遣散：稳定 1 分钟再采样 4 分钟遣散后均值
        capturePostDismissalSettledCycle();
      } else if (sim.money > opts.cycleWalletCap && dismissedWorkers === 0 && !opts.cycleEstimateGuard) {
        // 大额一次性回款（如黑市「清仓留24」数万金）在 30 分钟有限窗内尚未耗回稳态水位：
        // 若初始库存仍在 5 分钟采样窗内消化（如连续手购 50/100 份料），不把库存消化期混入长期采购净耗，
        // 改为以 0 初始库存的富余现金探针测出干净的持续采购净耗速率，再准确推算回落分钟数
        let burnPerMin = (warmupEndMoney - mainEndMoney) / MEASURE_MINS;
        let sustainedAutoSpentPerMin =
          (measurePreRep.autoSpentMoney + measureLastRep.autoSpentMoney) / MEASURE_MINS;
        const hadSubstantialInitialStock =
          opts.initialMaterials > needThreshold &&
          Boolean(opts.allowAutoBuy) &&
          (firstPaidBuyMs === null || firstPaidBuyMs > MINUTE_MS);
        const zeroRpSchedules = activeRpSchedules
          ? activeRpSchedules.map((r) => ({
              nextYieldMs: Math.max(1, ((r.nextYieldMs - startClockMs) % MINUTE_MS + MINUTE_MS) % MINUTE_MS || MINUTE_MS),
              mat: r.mat,
              gold: r.gold,
            }))
          : undefined;
        let localStockConsumeMins: number | null = null;
        let localStockConsumeSec: number | null = null;
        let moneyAtStockExhaust = mainEndMoney;
        let stockExhaustMinFloat = 5;
        if (hadSubstantialInitialStock) {
          const sustProbe = runWorkshopSteadyProbe(s, snap, nowRealMs, {
            freeMatPerMin: opts.freeMatPerMin,
            freeGoldPerMin: opts.freeGoldPerMin,
            initialMaterials: 0,
            initialMoney: 1_000_000,
            wagesPerMin: opts.wagesPerMin,
            allowAutoBuy: opts.allowAutoBuy,
            preserveRuntimeWip: false,
            initialClockMs: 0,
            simulateContract: opts.simulateContract,
            simulateDismissal: false,
            minRecipeNeed: opts.minRecipeNeed,
            rpSchedules: zeroRpSchedules,
            cycleEstimateGuard: true,
          });
          const sustBurn = (sustProbe.warmupEndMoney - sustProbe.endMoney) / MEASURE_MINS;
          if (sustBurn > 0.05) {
            burnPerMin = sustBurn;
            sustainedAutoSpentPerMin = sustProbe.autoSpentMoneyPerMin;
            // 若 5 分钟主采样窗内尚未耗尽初始库存（如手购 250 / 500 / 1025 / 1100 份料），
            // 继续推进轻量尾窗捕获真实首次付费补料时刻（上限覆盖 8 小时离线窗 480 分钟，见首购或遣散即停）
            if (firstPaidBuyMs === null && dismissedWorkers === 0) {
              while (firstPaidBuyMs === null && dismissedWorkers === 0 && sim.clockMs - startClockMs < 480 * MINUTE_MS) {
                runWindow(MINUTE_MS);
              }
            }
            if (firstPaidBuyMs !== null) {
              localStockConsumeSec = Math.max(1, Math.round(firstPaidBuyMs / 1000));
              localStockConsumeMins = Math.max(1, Math.floor(firstPaidBuyMs / MINUTE_MS));
              if (firstPaidBuyMs > 5 * MINUTE_MS) {
                stockExhaustMinFloat = (sim.clockMs - startClockMs) / MINUTE_MS;
                moneyAtStockExhaust = sim.money;
              }
            } else {
              // 超出探测上限时严禁回退为误导性的固定「5 分钟」
              localStockConsumeMins = null;
              stockExhaustMinFloat = (sim.clockMs - startClockMs) / MINUTE_MS;
              moneyAtStockExhaust = sim.money;
            }
          }
        }
        if (burnPerMin > 0.05) {
          const estTransMins = hadSubstantialInitialStock
            ? stockExhaustMinFloat > 5
              ? Math.max(
                  5 + extraMins,
                  Math.ceil(stockExhaustMinFloat + (moneyAtStockExhaust - opts.cycleWalletCap) / burnPerMin),
                )
              : Math.max(
                  5 + extraMins,
                  5 + Math.ceil((mainEndMoney - opts.cycleWalletCap) / burnPerMin),
                )
            : Math.max(
                5 + extraMins,
                Math.ceil((warmupEndMoney - opts.cycleWalletCap) / burnPerMin) + 1,
              );
          const zeroProbe = runWorkshopSteadyProbe(s, snap, nowRealMs, {
            freeMatPerMin: opts.freeMatPerMin,
            freeGoldPerMin: opts.freeGoldPerMin,
            initialMaterials: 0,
            initialMoney: 0,
            wagesPerMin: opts.wagesPerMin,
            allowAutoBuy: opts.allowAutoBuy,
            preserveRuntimeWip: false,
            initialClockMs: 0,
            simulateContract: opts.simulateContract,
            simulateDismissal: opts.simulateDismissal,
            minRecipeNeed: opts.minRecipeNeed,
            rpSchedules: zeroRpSchedules,
            cycleEstimateGuard: true,
          });
          if (zeroProbe.totalBatchesPerMin > 0 && zeroProbe.endMoney <= opts.cycleWalletCap) {
            if (zeroProbe.dismissedWorkers === 0) {
              settledCycleBatchesByPress = zeroProbe.batchesByPress;
              settledCycleTotalBatchesPerMin = zeroProbe.totalBatchesPerMin;
              settledCycleAutoSpentPerMin = zeroProbe.autoSpentMoneyPerMin;
              settledCycleLastMinAutoSpent = zeroProbe.lastMinAutoSpent;
              settledCycleEndMoney = zeroProbe.endMoney;
              settledCycleTransitionMins = estTransMins;
              settledCycleEstimatedBurn = true;
              settledCyclePurchaseAutoSpentPerMin = sustainedAutoSpentPerMin;
              settledCycleStockConsumeMins = localStockConsumeMins;
              settledCycleStockConsumeSec = localStockConsumeSec;
            } else if (
              zeroProbe.endWorkers > 0 &&
              zeroProbe.postDismissalBatchesByPress !== null &&
              zeroProbe.postDismissalAutoSpentPerMin !== null &&
              zeroProbe.postDismissalEndWorkers !== null &&
              zeroProbe.postDismissalEndWorkers > 0
            ) {
              const postTotal = Object.values(zeroProbe.postDismissalBatchesByPress).reduce((a, b) => a + b, 0);
              if (postTotal > 0) {
                settledCycleBatchesByPress = zeroProbe.postDismissalBatchesByPress;
                settledCycleTotalBatchesPerMin = postTotal;
                settledCycleAutoSpentPerMin = zeroProbe.postDismissalAutoSpentPerMin;
                settledCycleLastMinAutoSpent = zeroProbe.postDismissalAutoSpentPerMin;
                settledCycleEndMoney = zeroProbe.endMoney;
                // 估算首次遣散分钟：当前采购期净耗至余额归零 + 次分钟欠薪遣散
                settledCycleTransitionMins = Math.max(
                  5 + extraMins,
                  Math.ceil(opts.initialMoney / burnPerMin) + 2,
                );
                settledCycleEstimatedBurn = true;
                settledCyclePurchaseAutoSpentPerMin = sustainedAutoSpentPerMin;
                settledCycleStockConsumeMins = localStockConsumeMins;
                settledCycleStockConsumeSec = localStockConsumeSec;
                settledCycleEstimatedDismissal = Math.max(0, s.workers - zeroProbe.postDismissalEndWorkers);
                settledCycleEstimatedEndWorkers = zeroProbe.postDismissalEndWorkers;
              }
            }
          }
        }
      }
    }
    // 有限仓料动态尾窗追踪：不改动前 4 分钟稳态速率统计，仅延长观察以捕获 >300s 的首次不足一批与首次归零时刻
    if (opts.preserveRuntimeWip && hasInitialMat && firstMatZeroMs === null) {
      const baseCapMs = 600_000;
      while (firstMatZeroMs === null) {
        const elapsedMs = sim.clockMs - startClockMs;
        const limitMs =
          firstMatDepletedMs !== null ? Math.min(1800_000, firstMatDepletedMs + 180_000) : baseCapMs;
        if (elapsedMs >= limitMs) break;
        const stepMs = Math.min(MINUTE_MS, limitMs - elapsedMs);
        if (stepMs <= 0) break;
        runWindow(stepMs);
      }
    }
  });

  const byPressPre = measurePreRep.producedByPress ?? {};
  const byPressLast = measureLastRep.producedByPress ?? {};
  const batchesByPress: Record<string, number> = {};
  let totalBatchesPerMin = 0;
  for (const pid of snap.runningPressIds) {
    const cell = s.workshop.layout[pid];
    if (!cell) continue;
    const rec: RecipeId = cell.recipe ?? 'pistol1';
    const r = RECIPES[rec];
    const totalRounds = (byPressPre[pid] ?? 0) + (byPressLast[pid] ?? 0);
    const bpm = totalRounds / r.roundsPerBatch / MEASURE_MINS;
    batchesByPress[pid] = bpm;
    totalBatchesPerMin += bpm;
  }

  // 检测预热与采样结束后仍被在途物料挂起堵死的装料台及其受阻加工台坐标。
  // 严格区分当前真实缺人堵死与未来欠薪遣散引发的挂起：若受阻加工台在当前 snap 仍在岗运转，
  // 且仅因模拟未来发薪遣散才停工，则不得将其误报为当前「缺人堵死、零产出」。
  const runningPressSet = new Set(curSnap.runningPressIds);
  const currentRunningPressSet = new Set(snap.runningPressIds);
  const blockedLoaders: BlockedLoaderInfo[] = [];
  for (const lid of curSnap.runningLoaderIds) {
    const lc = sim.workshop.layout[lid];
    if (!lc || !lc.pendingDeliveryRecipe) continue;
    const rec = lc.pendingDeliveryRecipe;
    const reachable = curSnap.diagnosis.loaderToPresses[lid] ?? [];
    const sameRecipeStopped = reachable.filter((pid) => {
      const pc = s.workshop.layout[pid];
      return pc && pc.type === 'press' && (pc.recipe ?? 'pistol1') === rec && !runningPressSet.has(pid);
    });
    // 按实际派料目标区分：仅追溯到的停工目标记为实际堵点，同线未派料停工台另列为可复员改派，
    // 无法追溯实际目标时不得把未派料台混报为实际堵点。
    const rawTargetId = lc.targetPressId ?? lc.lastTargetPressId ?? undefined;
    const tracedTargetValid = Boolean(
      rawTargetId &&
        reachable.includes(rawTargetId) &&
        s.workshop.layout[rawTargetId]?.type === 'press' &&
        (s.workshop.layout[rawTargetId]?.recipe ?? 'pistol1') === rec,
    );
    if (tracedTargetValid) {
      const targetId = rawTargetId!;
      const targetCurrentlyRunning = currentRunningPressSet.has(targetId);
      if (targetCurrentlyRunning) {
        if (mainDismissedWorkers > 0 || runningPressSet.has(targetId)) {
          continue;
        }
      }
      blockedLoaders.push({
        loaderId: lid,
        recipe: rec,
        blockedPressIds: [targetId],
        reassignablePressIds: sameRecipeStopped.filter((pid) => pid !== targetId),
        targetUntraceable: false,
      });
      continue;
    }
    const currentSameRecipeRunning = reachable.filter((pid) => {
      const pc = s.workshop.layout[pid];
      return pc && pc.type === 'press' && (pc.recipe ?? 'pistol1') === rec && currentRunningPressSet.has(pid);
    });
    if (currentSameRecipeRunning.length > 0) {
      // 存在当前在岗同配方加工台且未指定无人目标：仅可能是备用台闲置或未来减员风险
      continue;
    }
    blockedLoaders.push({
      loaderId: lid,
      recipe: rec,
      blockedPressIds: [],
      reassignablePressIds: sameRecipeStopped,
      targetUntraceable: true,
    });
  }

  return {
    batchesByPress,
    autoSpentMoneyPerMin: (measurePreRep.autoSpentMoney + measureLastRep.autoSpentMoney) / MEASURE_MINS,
    totalBatchesPerMin,
    warmupBatches: warmupRep.batchesCompleted,
    warmupSpentMoney: warmupRep.autoSpentMoney,
    warmupEndMoney,
    lastMinBatches: measureLastRep.batchesCompleted,
    lastMinAutoSpent: measureLastRep.autoSpentMoney,
    endMoney: mainEndMoney,
    endMaterials: mainEndMaterials,
    firstMatZeroMs,
    firstMatDepletedMs,
    matAtDepleted,
    zeroTriggeredByAutoBuy,
    firstDismissalMs,
    firstDismissalCount,
    dismissedWorkers: mainDismissedWorkers,
    endWorkers: mainEndWorkers,
    postDismissalBatchesByPress,
    postDismissalAutoSpentPerMin,
    postDismissalEndWorkers,
    settledCycleBatchesByPress,
    settledCycleTotalBatchesPerMin,
    settledCycleAutoSpentPerMin,
    settledCycleLastMinAutoSpent,
    settledCycleEndMoney,
    settledCycleTransitionMins,
    settledCycleEstimatedBurn,
    settledCyclePurchaseAutoSpentPerMin,
    settledCycleStockConsumeMins,
    settledCycleStockConsumeSec,
    settledCycleEstimatedDismissal,
    settledCycleEstimatedEndWorkers,
    firstResumeWorkMs,
    firstResumeByFreeSupply,
    firstPaidBuyMs,
    blockedLoaders,
  };
}

/** 预测当前状态下“下一笔自动买料”的真实结果（严格遵循实际装料顺序、在制占用、库存缺口与扣薪时点） */
export interface NextAutoBuyPrediction {
  affordable: boolean;
  /** 下一笔单笔补料成本（同刻多笔时取首笔单笔；0 表示当前库存足以直接开下一批） */
  cost: number | null;
  materialsNeeded: number;
  atMs: number | null;
  crossedPayday: boolean;
  pressId: string | null;
  /** 当前余额不足以直接支付，需等待未来自动售弹回款后才买得起 */
  awaitingSaleProceeds: boolean;
  /** 若跨发薪点：距离扣薪秒数 */
  paydayCountdownSec: number | null;
  /** 若跨发薪点：本次应扣工资总额 */
  paydayDue: number | null;
  /** 若跨发薪点：扣薪后的账户余额（夹紧至 >= 0） */
  postPaydayMoney: number | null;
  /** 当前账户现金 */
  currentMoney: number;
  /** 跨发薪点前或同刻预计先收到的售弹回款 */
  prePaydaySaleProceeds: number;
  /** 扣薪前账户现金（当前现金 + 薪前或同刻先到账回款等） */
  prePaydayMoney: number | null;
  /** 下一笔自动买料所需料款（与 cost 一致） */
  nextAutoBuyCost: number | null;
  /** 同一时刻依次发生的单笔自动买料成本列表（例如 [4, 6]） */
  sameTickCosts: number[];
  /** 同一时刻所有自动买料成本合计（例如 10；禁止把合计当作单笔） */
  sameTickTotal: number;
  /** 按装料优先级排在首位的候选台所需补料成本 */
  priorityCost: number | null;
  /** 除优先台外，可顺延复产的最低补料成本（仅在严格低于 priorityCost 时记录） */
  fallbackMinCost: number | null;
  /** 顺延最低成本对应的加工台 ID */
  fallbackPressId: string | null;
  /** 下一批仅使用仓库现有库存，无需采购 */
  usesStockOnly: boolean;
  /** 显式事件顺序状态：区分薪后恰够、须等回款、无回款不足等 */
  eventOrderStatus:
    | 'post_payday_affordable'
    | 'awaiting_sale_proceeds'
    | 'insufficient_no_proceeds'
    | 'stock_only'
    | 'affordable'
    | 'insufficient';
}

interface UnaffordablePeekResult {
  cost: number;
  materialsNeeded: number;
  pressId: string;
  priorityCost: number;
  fallbackMinCost: number | null;
  fallbackPressId: string | null;
}

function peekNextUnaffordableAutoBuy(
  sim: GameState,
  snap: WorkshopStaffSnapshot,
): UnaffordablePeekResult | null {
  const runningPressSet = new Set(snap.runningPressIds);
  const candidates: Array<{ cost: number; materialsNeeded: number; pressId: string }> = [];
  for (const lid of snap.runningLoaderIds) {
    const lCell = sim.workshop.layout[lid];
    if (!lCell || lCell.inProgress || lCell.pendingDeliveryRecipe) continue;
    const reachable = (snap.diagnosis.loaderToPresses[lid] ?? []).filter((pid) => {
      if (!runningPressSet.has(pid)) return false;
      const pc = sim.workshop.layout[pid];
      if (!pc || pc.type !== 'press') return false;
      const rec: RecipeId = pc.recipe ?? 'pistol1';
      if (!sim.learned[rec]) return false;
      return effectivePressReservedLoad(sim, pid, snap) < PRESS_BUFFER_CAP;
    });
    if (reachable.length === 0) continue;
    reachable.sort((a, b) => {
      const pa = sim.workshop.layout[a]!;
      const pb = sim.workshop.layout[b]!;
      const loadA = effectivePressReservedLoad(sim, a, snap);
      const loadB = effectivePressReservedLoad(sim, b, snap);
      const idleA = !pa.inProgress && loadA === 0 ? 0 : 1;
      const idleB = !pb.inProgress && loadB === 0 ? 0 : 1;
      if (idleA !== idleB) return idleA - idleB;
      if (loadA !== loadB) return loadA - loadB;
      return a.localeCompare(b);
    });
    for (const pid of reachable) {
      const pc = sim.workshop.layout[pid]!;
      const allowAutoBuy =
        pc.autoBuyMaterials !== undefined
          ? Boolean(pc.autoBuyMaterials)
          : Boolean(sim.workshop.autoBuyMaterials);
      if (!allowAutoBuy) continue;
      const rec: RecipeId = pc.recipe ?? 'pistol1';
      const need = RECIPES[rec].materialsPerBatch;
      const missing = Math.max(0, need - (sim.materials + getTotalQueuedRawMaterials(sim.workshop)));
      candidates.push({
        cost: missing * ECONOMY.materialPrice,
        materialsNeeded: missing,
        pressId: pid,
      });
    }
  }
  if (candidates.length === 0) return null;
  const priority = candidates[0]!;
  let fallback: { cost: number; materialsNeeded: number; pressId: string } | null = null;
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i]!;
    if (c.cost < priority.cost && (!fallback || c.cost < fallback.cost)) {
      fallback = c;
    }
  }
  return {
    cost: priority.cost,
    materialsNeeded: priority.materialsNeeded,
    pressId: priority.pressId,
    priorityCost: priority.cost,
    fallbackMinCost: fallback ? fallback.cost : null,
    fallbackPressId: fallback ? fallback.pressId : null,
  };
}

function predictNextAutoBuy(
  s: GameState,
  snap: WorkshopStaffSnapshot,
  nowRealMs: number | undefined,
  wagesPerMin: number,
  rpSchedules: Array<{ nextYieldMs: number; mat: number; gold: number }>,
): NextAutoBuyPrediction {
  const startClockMs = s.clockMs;
  const startMoney = Math.max(0, s.money);
  const sim: GameState = {
    ...s,
    clockMs: startClockMs,
    lastRealMs: nowRealMs ?? s.lastRealMs,
    money: startMoney,
    materials: Math.max(0, s.materials),
    workers: s.workers,
    contractProgressMs: s.contractProgressMs,
    ammo: { ...s.ammo },
    proficiency: { ...s.proficiency },
    learned: { ...s.learned },
    dailySales: s.dailySales
      ? { ...s.dailySales, batchesSold: { ...s.dailySales.batchesSold } }
      : s.dailySales,
    flags: { ...s.flags, firstAmmoTaskPaid: true },
    lines: s.lines.map((l) => ({ ...l })),
    workshop: {
      ...s.workshop,
      active: true,
      layout: cloneLayout(s.workshop.layout),
      history: [],
      rawQueues: cloneRawQueues(s.workshop.rawQueues),
      rawFeedRrIndex: s.workshop.rawFeedRrIndex ? { ...s.workshop.rawFeedRrIndex } : {},
      rawFeedNextMs: s.workshop.rawFeedNextMs ? { ...s.workshop.rawFeedNextMs } : {},
    },
    recentCashLedger: [],
  };

  const MAX_LOOKAHEAD_MS = 2 * MINUTE_MS;
  const wages = Math.max(0, wagesPerMin);
  const simContract = sim.captain.kind === 'contract';
  const activeRpSchedules =
    rpSchedules.length > 0 ? rpSchedules.map((r) => ({ ...r })) : null;
  const hasMinuteTick = wages > 0;
  let nextMinAt = hasMinuteTick ? (Math.floor(sim.clockMs / MINUTE_MS) + 1) * MINUTE_MS : Infinity;
  let curSnap = snap;
  let crossedPayday = false;
  let paydayCountdownSec: number | null = null;
  let paydayDue: number | null = null;
  let prePaydayMoney: number | null = null;
  let postPaydayMoney: number | null = null;
  let saleProceedsReceived = 0;
  let saleProceedsBeforePayday = 0;
  let bestShortfall: {
    cost: number;
    materialsNeeded: number;
    pressId: string;
    atMs: number;
    crossedPayday: boolean;
    paydayCountdownSec: number | null;
    paydayDue: number | null;
    prePaydayMoney: number | null;
    postPaydayMoney: number | null;
    priorityCost: number;
    fallbackMinCost: number | null;
    fallbackPressId: string | null;
  } | null = null;
  let result: NextAutoBuyPrediction | null = null;

  const inspectAfterSettle = (
    rep: Report,
    tickPurchases: Array<{ cost: number; mats: number; pressId: string }>,
  ) => {
    if (result) return;
    if (rep.autoSpentMoney > 0) {
      const sameTickCosts =
        tickPurchases.length > 0 ? tickPurchases.map((p) => p.cost) : [rep.autoSpentMoney];
      const sameTickTotal = sameTickCosts.reduce((a, b) => a + b, 0);
      const firstCost = sameTickCosts[0] ?? rep.autoSpentMoney;
      const firstMats = tickPurchases[0]?.mats ?? rep.autoBoughtMaterials;
      const firstPressId = tickPurchases[0]?.pressId || null;
      const saleProceedsAfterPayday = Math.max(0, saleProceedsReceived - saleProceedsBeforePayday);
      const effectiveBeforeSale =
        crossedPayday && postPaydayMoney !== null
          ? postPaydayMoney
          : startMoney;
      // 发薪前/同刻已先到账并计入 postPaydayMoney 的售弹回款不再视为“须等回款”；
      // 仅当发薪后仍不足、需依赖发薪后到账的售弹回款时，才标为 awaiting_sale_proceeds。
      const awaitingSaleProceeds = crossedPayday
        ? saleProceedsAfterPayday > 0 && effectiveBeforeSale < firstCost
        : saleProceedsReceived > 0 && effectiveBeforeSale < firstCost;
      const eventOrderStatus = awaitingSaleProceeds
        ? 'awaiting_sale_proceeds'
        : crossedPayday
          ? 'post_payday_affordable'
          : 'affordable';
      result = {
        affordable: !awaitingSaleProceeds,
        cost: firstCost,
        materialsNeeded: firstMats,
        atMs: sim.clockMs - startClockMs,
        crossedPayday,
        pressId: firstPressId,
        awaitingSaleProceeds,
        paydayCountdownSec,
        paydayDue,
        postPaydayMoney,
        currentMoney: startMoney,
        prePaydaySaleProceeds: saleProceedsBeforePayday,
        prePaydayMoney,
        nextAutoBuyCost: firstCost,
        sameTickCosts,
        sameTickTotal,
        priorityCost: firstCost,
        fallbackMinCost: null,
        fallbackPressId: null,
        usesStockOnly: false,
        eventOrderStatus,
      };
      return;
    }
    if (rep.materialsUsed > 0) {
      result = {
        affordable: true,
        cost: 0,
        materialsNeeded: 0,
        atMs: sim.clockMs - startClockMs,
        crossedPayday,
        pressId: null,
        awaitingSaleProceeds: false,
        paydayCountdownSec,
        paydayDue,
        postPaydayMoney,
        currentMoney: startMoney,
        prePaydaySaleProceeds: saleProceedsBeforePayday,
        prePaydayMoney,
        nextAutoBuyCost: 0,
        sameTickCosts: [],
        sameTickTotal: 0,
        priorityCost: 0,
        fallbackMinCost: null,
        fallbackPressId: null,
        usesStockOnly: true,
        eventOrderStatus: 'stock_only',
      };
      return;
    }
    const peek = peekNextUnaffordableAutoBuy(sim, curSnap);
    if (peek && !bestShortfall) {
      bestShortfall = {
        cost: peek.cost,
        materialsNeeded: peek.materialsNeeded,
        pressId: peek.pressId,
        atMs: sim.clockMs - startClockMs,
        crossedPayday,
        paydayCountdownSec,
        paydayDue,
        prePaydayMoney,
        postPaydayMoney,
        priorityCost: peek.priorityCost,
        fallbackMinCost: peek.fallbackMinCost,
        fallbackPressId: peek.fallbackPressId,
      };
    }
  };

  withSuppressedWorkshopFlowEvents(() => {
    const rep0 = emptyReport();
    const tickPurchases0: Array<{ cost: number; mats: number; pressId: string }> = [];
    settleWorkshopGrid(sim, rep0, curSnap, (cost, mats, pressId) => {
      tickPurchases0.push({ cost, mats, pressId });
    });
    inspectAfterSettle(rep0, tickPurchases0);

    while (!result && sim.clockMs - startClockMs < MAX_LOOKAHEAD_MS) {
      const rem = MAX_LOOKAHEAD_MS - (sim.clockMs - startClockMs);
      let dt = Math.min(rem, nextWorkshopEventMs(sim, curSnap));
      if (hasMinuteTick) {
        dt = Math.min(dt, Math.max(1, nextMinAt - sim.clockMs));
      }
      if (activeRpSchedules) {
        for (const rps of activeRpSchedules) {
          dt = Math.min(dt, Math.max(1, rps.nextYieldMs - sim.clockMs));
        }
      }
      if (simContract) {
        dt = Math.min(dt, Math.max(1, ECONOMY.contractMs - sim.contractProgressMs));
      }
      if (!Number.isFinite(dt) || dt <= 0) break;

      const rep = emptyReport();
      stepWorkshopGrid(sim, dt, rep, curSnap);
      if (rep.autoSoldIncome > 0) {
        saleProceedsReceived += rep.autoSoldIncome;
        if (!crossedPayday) {
          saleProceedsBeforePayday += rep.autoSoldIncome;
        }
      }
      if (simContract) {
        sim.contractProgressMs += dt;
        while (sim.contractProgressMs >= ECONOMY.contractMs) {
          sim.contractProgressMs -= ECONOMY.contractMs;
          sim.money += ECONOMY.contractPay;
        }
      }
      sim.proficiency.pistol1 = s.proficiency.pistol1;
      sim.proficiency.rifle1 = s.proficiency.rifle1;
      if (sim.dailySales && s.dailySales) {
        sim.dailySales.batchesSold.pistol1 = s.dailySales.batchesSold.pistol1;
        sim.dailySales.batchesSold.rifle1 = s.dailySales.batchesSold.rifle1;
      }
      sim.clockMs += dt;
      if (activeRpSchedules) {
        for (const rps of activeRpSchedules) {
          while (sim.clockMs >= rps.nextYieldMs) {
            if (rps.mat > 0) sim.materials += rps.mat;
            if (rps.gold > 0) sim.money += rps.gold;
            rps.nextYieldMs += MINUTE_MS;
          }
        }
      }
      const tickPurchases: Array<{ cost: number; mats: number; pressId: string }> = [];
      settleWorkshopGrid(sim, rep, curSnap, (cost, mats, pressId) => {
        tickPurchases.push({ cost, mats, pressId });
      });
      inspectAfterSettle(rep, tickPurchases);
      if (result) break;

      if (hasMinuteTick && sim.clockMs >= nextMinAt) {
        const due = sim.workers * ECONOMY.wagePerWorkerPerMinute;
        if (!crossedPayday) {
          crossedPayday = true;
          paydayDue = due;
          prePaydayMoney = sim.money;
          postPaydayMoney = Math.max(0, sim.money - due);
          paydayCountdownSec = Math.max(1, Math.ceil((nextMinAt - startClockMs) / 1000));
        }
        if (sim.money >= due) {
          sim.money -= due;
        } else {
          const shortfall = due - sim.money;
          sim.money = 0;
          const cut = Math.min(sim.workers, shortfall);
          if (cut > 0) {
            sim.workers -= cut;
            curSnap = getWorkshopStaffSnapshot(sim);
          }
        }
        nextMinAt += MINUTE_MS;
        const repPost = emptyReport();
        const tickPurchasesPost: Array<{ cost: number; mats: number; pressId: string }> = [];
        settleWorkshopGrid(sim, repPost, curSnap, (cost, mats, pressId) => {
          tickPurchasesPost.push({ cost, mats, pressId });
        });
        inspectAfterSettle(repPost, tickPurchasesPost);
        if (result) break;
      }
    }
  });

  if (result) return result;
  if (bestShortfall) {
    const sf = bestShortfall as {
      cost: number;
      materialsNeeded: number;
      pressId: string;
      atMs: number;
      crossedPayday: boolean;
      paydayCountdownSec: number | null;
      paydayDue: number | null;
      prePaydayMoney: number | null;
      postPaydayMoney: number | null;
      priorityCost: number;
      fallbackMinCost: number | null;
      fallbackPressId: string | null;
    };
    return {
      affordable: false,
      cost: sf.cost,
      materialsNeeded: sf.materialsNeeded,
      atMs: sf.atMs,
      crossedPayday: sf.crossedPayday,
      pressId: sf.pressId,
      awaitingSaleProceeds: false,
      paydayCountdownSec: sf.paydayCountdownSec,
      paydayDue: sf.paydayDue,
      postPaydayMoney: sf.postPaydayMoney,
      currentMoney: startMoney,
      prePaydaySaleProceeds: saleProceedsBeforePayday,
      prePaydayMoney: sf.prePaydayMoney,
      nextAutoBuyCost: sf.cost,
      sameTickCosts: [],
      sameTickTotal: 0,
      priorityCost: sf.priorityCost,
      fallbackMinCost: sf.fallbackMinCost,
      fallbackPressId: sf.fallbackPressId,
      usesStockOnly: false,
      eventOrderStatus: 'insufficient_no_proceeds',
    };
  }
  return {
    affordable: false,
    cost: null,
    materialsNeeded: 0,
    atMs: null,
    crossedPayday,
    pressId: null,
    awaitingSaleProceeds: false,
    paydayCountdownSec,
    paydayDue,
    postPaydayMoney,
    currentMoney: startMoney,
    prePaydaySaleProceeds: saleProceedsBeforePayday,
    prePaydayMoney,
    nextAutoBuyCost: null,
    sameTickCosts: [],
    sameTickTotal: 0,
    priorityCost: null,
    fallbackMinCost: null,
    fallbackPressId: null,
    usesStockOnly: false,
    eventOrderStatus: saleProceedsReceived === 0 ? 'insufficient_no_proceeds' : 'insufficient',
  };
}

/**
 * 稳态每分钟工坊产量、预计现金流与入库货值预览：
 * 1. 保留真实在途物料、队列与工资周期相位，准确检测在途撤人堵料死锁与发薪前临界资金断流；
 * 2. 显式分离有限库存短期收益与 0 初始仓料长期可持续收益（含据点免费料/金），杜绝短期盈利误标为可持续；
 * 3. 稳态速率采用相位无关干净采样，消除运行态离散批数抖动，船员工资全局仅扣一次。
 */
export function evaluateWorkshopForecast(s: GameState, nowRealMs?: number): WorkshopForecast {
  const snap = getWorkshopStaffSnapshot(s);
  const bal = evaluateWorkshopBalance(s, snap);
  const wagesPerMin = s.workers * ECONOMY.wagePerWorkerPerMinute;
  let freeMaterialsPerMin = 0;
  let freeGoldPerMin = 0;
  const rpSchedules: Array<{ nextYieldMs: number; mat: number; gold: number }> = [];
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (rp && rp.owner === 'player') {
      const mat = Math.max(0, rp.yieldMaterialsPerMin ?? 0);
      const gold = Math.max(0, rp.yieldMoneyPerMin ?? 0);
      freeMaterialsPerMin += mat;
      freeGoldPerMin += gold;
      if (mat > 0 || gold > 0) {
        const lastMs = rp.lastYieldClockMs ?? s.clockMs;
        let nextYieldMs = lastMs + MINUTE_MS;
        while (nextYieldMs <= s.clockMs) nextYieldMs += MINUTE_MS;
        rpSchedules.push({ nextYieldMs, mat, gold });
      }
    }
  }
  const contractGoldPerMin =
    s.captain.kind === 'contract' ? (MINUTE_MS / ECONOMY.contractMs) * ECONOMY.contractPay : 0;

  const roundsPerMin: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };
  const stockedRoundsPerMin: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };
  const batchesByPress: Record<string, number> = {};
  let materialsPerMin = 0;
  let autoSellIncomePerMin = 0;
  let autoBuyExpensePerMin = 0;
  let stockedValuePerMin = 0;

  const activePressIds = snap.runningPressIds.filter((pid) => {
    const cell = s.workshop.layout[pid];
    if (!cell || cell.type !== 'press') return false;
    const rec: RecipeId = cell.recipe ?? 'pistol1';
    return Boolean(s.learned[rec]);
  });

  if (!s.workshop.active || snap.runningLoaderIds.length === 0 || activePressIds.length === 0) {
    return {
      roundsPerMin,
      stockedRoundsPerMin,
      materialsPerMin: 0,
      freeMaterialsPerMin,
      freeGoldPerMin,
      contractGoldPerMin,
      shortTermNetGoldPerMin: null,
      stockRunwayMins: null,
      stockRunwaySecs: null,
      stockDepletedRemainder: null,
      autoSellIncomePerMin: 0,
      autoBuyExpensePerMin: 0,
      wagesPerMin,
      netGoldPerMin: -wagesPerMin,
      stockedValuePerMin: 0,
      batchesByPress,
      blockedPressIds: [],
      reassignablePressIds: [],
      blockedTargetUntraceable: false,
      supplyStatus: 'idle',
      supplyNote: !snap.diagnosis.ok
        ? '流水线未连通（仅计工资）'
        : '装料台或加工台无人值守（仅计工资）',
      isReliableSteadyState: true,
      connectedLoaderCount: snap.diagnosis.connectedLoaderIds.length,
      runningLoaderCount: snap.runningLoaderIds.length,
      connectedPressCount: snap.diagnosis.connectedPressIds.length,
      runningPressCount: snap.runningPressIds.length,
      understaffedPressCount: snap.understaffedPressIds.length,
      effectiveBatchesPerMin: 0,
      balanceStatus: bal.overallStatus,
    };
  }

  let anyAutoBuyPress = false;
  let anyNoBuyPress = false;
  let minRecipeNeed = Infinity;

  for (const pid of activePressIds) {
    const cell = s.workshop.layout[pid]!;
    const rec: RecipeId = cell.recipe ?? 'pistol1';
    const need = RECIPES[rec].materialsPerBatch;
    if (need < minRecipeNeed) minRecipeNeed = need;
    if (cell.autoBuyMaterials) {
      anyAutoBuyPress = true;
    } else {
      anyNoBuyPress = true;
    }
  }
  if (!Number.isFinite(minRecipeNeed)) minRecipeNeed = 2;

  const summarizeProbe = (
    p: SteadyProbeResult,
    sumOpts?: { useActualAutoSpent?: boolean; wagesOverride?: number },
  ) => {
    let sell = 0;
    let buy = 0;
    let mat = 0;
    let stockVal = 0;
    const rPerMin: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };
    const sRounds: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };
    const bByPress: Record<string, number> = {};
    const useActual = Boolean(sumOpts?.useActualAutoSpent || freeMaterialsPerMin > 0);
    const effWages = sumOpts?.wagesOverride ?? wagesPerMin;
    for (const pid of activePressIds) {
      const cell = s.workshop.layout[pid]!;
      const rec: RecipeId = cell.recipe ?? 'pistol1';
      const r = RECIPES[rec];
      const bpm = p.batchesByPress[pid] ?? 0;
      bByPress[pid] = bpm;
      const rounds = bpm * r.roundsPerBatch;
      rPerMin[rec] += rounds;
      mat += bpm * r.materialsPerBatch;
      const unitPrice = getAmmoSellTierInfo(s, rec, nowRealMs).unitPrice;
      const batchValue = bpm * unitPrice;
      if (cell.autoSellAmmo) {
        sell += batchValue;
      } else {
        sRounds[rec] += rounds;
        stockVal += batchValue;
      }
      if (!useActual && cell.autoBuyMaterials) {
        buy += bpm * r.materialsPerBatch * ECONOMY.materialPrice;
      }
    }
    if (useActual) {
      buy = p.autoSpentMoneyPerMin;
    }
    return {
      sell,
      buy,
      mat,
      stockVal,
      net: sell - buy - effWages,
      rPerMin,
      sRounds,
      bByPress,
    };
  };

  const fmtSigned = (n: number): string => {
    const v = Math.round(n * 10) / 10;
    return v > 0 ? `+${v}` : v < 0 ? `−${Math.abs(v)}` : '0';
  };
  const fmtSigned2 = (n: number): string => {
    const v = Math.round(n * 100) / 100;
    return v > 0 ? `+${v}` : v < 0 ? `−${Math.abs(v)}` : '0';
  };

  const anyNoBuyAutoSellPress = activePressIds.some((pid) => {
    const cell = s.workshop.layout[pid]!;
    return !cell.autoBuyMaterials && Boolean(cell.autoSellAmmo);
  });
  const anyNonSellingAutoBuyPress = activePressIds.some((pid) => {
    const cell = s.workshop.layout[pid]!;
    return Boolean(cell.autoBuyMaterials) && !cell.autoSellAmmo;
  });
  const runningPressIdSet = new Set(activePressIds);
  const connectedPressIdSet = new Set(snap.diagnosis.connectedPressIds);
  const anyUnstaffedAutoSellPress = snap.diagnosis.connectedPressIds.some((pid) => {
    if (runningPressIdSet.has(pid)) return false;
    const cell = s.workshop.layout[pid];
    return Boolean(cell && cell.type === 'press' && cell.autoSellAmmo);
  });
  const anyDisconnectedAutoSellPress = Object.entries(s.workshop.layout).some(([pid, cell]) => {
    if (connectedPressIdSet.has(pid)) return false;
    if (!cell || cell.type !== 'press') return false;
    const allowSell = cell.autoSellAmmo !== undefined ? Boolean(cell.autoSellAmmo) : Boolean(s.workshop.autoSellAmmo);
    return allowSell;
  });
  const hasActiveWip =
    snap.runningLoaderIds.some((lid) => {
      const lc = s.workshop.layout[lid];
      return Boolean(lc && (lc.inProgress || lc.pendingDeliveryRecipe));
    }) ||
    activePressIds.some((pid) => {
      const pc = s.workshop.layout[pid];
      return Boolean(pc && (pc.inProgress || Math.max(0, Math.floor(pc.inputBuffer ?? 0)) > 0));
    });
  const availMats = Math.max(0, s.materials) + getTotalQueuedRawMaterials(s.workshop);
  const canAffordAnyAutoBuyBatch = activePressIds.some((pid) => {
    const cell = s.workshop.layout[pid]!;
    if (!cell.autoBuyMaterials) return false;
    const need = RECIPES[cell.recipe ?? 'pistol1'].materialsPerBatch;
    const missing = Math.max(0, need - availMats);
    return s.money >= missing * ECONOMY.materialPrice;
  });

  const minBuyCost = minRecipeNeed * ECONOMY.materialPrice;
  const fixedCashSurplus = Math.max(0, freeGoldPerMin + contractGoldPerMin - wagesPerMin);
  const cycleWalletCap = minBuyCost + fixedCashSurplus;
  const maxCycleSingleMinBuy = Math.max(
    minBuyCost,
    Math.ceil(Math.max(1, fixedCashSurplus) / Math.max(1, minBuyCost)) * minBuyCost,
  );
  // 1. 真实钱包 + 真实在途态 + 真实工资周期相位 + 代加工回款 + 遣散续产探测（Step A）
  let realProbe: SteadyProbeResult | null = null;
  if (anyAutoBuyPress || freeMaterialsPerMin > 0) {
    realProbe = runWorkshopSteadyProbe(s, snap, nowRealMs, {
      freeMatPerMin: freeMaterialsPerMin,
      freeGoldPerMin,
      initialMaterials: s.materials,
      initialMoney: s.money,
      wagesPerMin,
      allowAutoBuy: anyAutoBuyPress,
      preserveRuntimeWip: true,
      initialClockMs: s.clockMs,
      simulateContract: s.captain.kind === 'contract',
      simulateDismissal: true,
      minRecipeNeed,
      rpSchedules,
      cycleWalletCap:
        anyAutoBuyPress &&
        (freeGoldPerMin + contractGoldPerMin >= wagesPerMin ||
          (freeGoldPerMin + contractGoldPerMin >= ECONOMY.wagePerWorkerPerMinute &&
            !activePressIds.some((pid) => Boolean(s.workshop.layout[pid]?.autoSellAmmo)) &&
            s.money > cycleWalletCap))
          ? cycleWalletCap
          : undefined,
    });
  } else {
    // 全部关买料且无免费料时，也检测是否存在在途堵料死锁
    const hasAnyWip = snap.runningLoaderIds.some((lid) => {
      const lc = s.workshop.layout[lid];
      return Boolean(lc && (lc.inProgress || lc.pendingDeliveryRecipe));
    });
    if (hasAnyWip) {
      realProbe = runWorkshopSteadyProbe(s, snap, nowRealMs, {
        freeMatPerMin: 0,
        freeGoldPerMin: 0,
        initialMaterials: 0,
        initialMoney: 0,
        wagesPerMin: 0,
        allowAutoBuy: false,
        preserveRuntimeWip: true,
        initialClockMs: s.clockMs,
      });
    }
  }

  const blockedLoaders = realProbe?.blockedLoaders ?? [];
  const blockedPressIdSet = new Set<string>();
  const reassignablePressIdSet = new Set<string>();
  let blockedTargetUntraceable = false;
  for (const bl of blockedLoaders) {
    for (const pid of bl.blockedPressIds) blockedPressIdSet.add(pid);
    for (const pid of bl.reassignablePressIds) {
      if (!blockedPressIdSet.has(pid)) reassignablePressIdSet.add(pid);
    }
    if (bl.targetUntraceable) blockedTargetUntraceable = true;
  }
  const blockedPressIds = [...blockedPressIdSet];
  const reassignablePressIds = [...reassignablePressIdSet].filter((pid) => !blockedPressIdSet.has(pid));

  // 检测真实钱包是否因资金耗尽（含发薪前扣款断流或非售卖台耗尽）而在采样末分钟停摆
  const realStalledLowCash = Boolean(
    anyAutoBuyPress &&
      realProbe &&
      blockedLoaders.length === 0 &&
      (realProbe.totalBatchesPerMin <= 0 ||
        (realProbe.lastMinBatches <= 0 && realProbe.endMoney < minBuyCost && freeMaterialsPerMin === 0)),
  );
  // 严格区分「下一次发薪即遣散（如 t=57s）」与「后续分钟才首次欠薪遣散（如 329 金全员撑 4 分钟后第 5 分钟遣散）」
  const nextPaydayRemMs = MINUTE_MS - (s.clockMs % MINUTE_MS);
  const dismissalAtNextPayday = Boolean(
    realProbe &&
      realProbe.dismissedWorkers > 0 &&
      realProbe.firstDismissalMs !== null &&
      realProbe.firstDismissalMs <= nextPaydayRemMs + 1000,
  );
  const laterDismissalInProbe = Boolean(
    anyAutoBuyPress &&
      realProbe &&
      !realStalledLowCash &&
      blockedLoaders.length === 0 &&
      realProbe.dismissedWorkers > 0 &&
      realProbe.firstDismissalMs !== null &&
      realProbe.firstDismissalMs > nextPaydayRemMs + 1000,
  );
  // 检测临近发薪触发遣散但在线仍可持续续产（如 t=57s 核心技师直售续产 +75/分，或据点免费料续产）
  const paydayDismissOnlineContinues = Boolean(
    anyAutoBuyPress &&
      realProbe &&
      !realStalledLowCash &&
      blockedLoaders.length === 0 &&
      dismissalAtNextPayday &&
      realProbe.lastMinBatches > 0,
  );
  // 检测 5 分钟主探针内后续分钟（>60s）将欠薪遣散，但遣散后核心技师/剩余工人仍可续产（如持仓料第 415–418 分钟）
  const laterDismissalOnlineContinues = Boolean(
    laterDismissalInProbe &&
      !paydayDismissOnlineContinues &&
      s.captain.kind !== 'contract' &&
      availMats >= minRecipeNeed &&
      realProbe &&
      realProbe.postDismissalBatchesByPress !== null &&
      realProbe.postDismissalAutoSpentPerMin !== null &&
      realProbe.postDismissalEndWorkers !== null &&
      realProbe.postDismissalEndWorkers > 0 &&
      Object.values(realProbe.postDismissalBatchesByPress).reduce((a, b) => a + b, 0) > 0 &&
      realProbe.postDismissalAutoSpentPerMin <= maxCycleSingleMinBuy,
  );
  // 检测当前已资金见底导致自动买料完全停止、仅剩已占领资源点免费料维持产线（严禁把未来才停购提前报成当前状态）
  const autoBuyStoppedByLowCash = Boolean(
    anyAutoBuyPress &&
      realProbe &&
      !realStalledLowCash &&
      !paydayDismissOnlineContinues &&
      blockedLoaders.length === 0 &&
      freeMaterialsPerMin > 0 &&
      s.money < minBuyCost &&
      realProbe.warmupSpentMoney === 0 &&
      realProbe.autoSpentMoneyPerMin === 0 &&
      realProbe.endMoney < minBuyCost,
  );
  // 检测当前已处于（或一次性余金在预热内即回落至）现金约束自维持循环：
  // 1) 稳态循环内余额在 [0, minBuyCost + fixedCashSurplus] 振荡（如双据点 +3 金 −1 薪 = +2 金/分时，
  //    到账瞬间余额可触及 5 金再购 1 批回落至 1 金，绝不能因 endMoney > minBuyCost 误退回无限资金长探针）；
  // 2) 一次性余金（如手动黑市卖弹 4→12 金）在 1 分钟预热内即耗回稳态循环，后续 4 分钟实测均值即为真实稳态。
  const directCashConstrainedCycle = Boolean(
    anyAutoBuyPress &&
      realProbe &&
      !realStalledLowCash &&
      !paydayDismissOnlineContinues &&
      !autoBuyStoppedByLowCash &&
      blockedLoaders.length === 0 &&
      realProbe.dismissedWorkers === 0 &&
      realProbe.totalBatchesPerMin > 0 &&
      realProbe.endMoney <= cycleWalletCap &&
      realProbe.lastMinAutoSpent <= maxCycleSingleMinBuy &&
      realProbe.autoSpentMoneyPerMin <= maxCycleSingleMinBuy,
  );
  const settledCashConstrainedCycle = Boolean(
    anyAutoBuyPress &&
      realProbe &&
      !realStalledLowCash &&
      !paydayDismissOnlineContinues &&
      !autoBuyStoppedByLowCash &&
      blockedLoaders.length === 0 &&
      realProbe.dismissedWorkers === 0 &&
      realProbe.settledCycleBatchesByPress !== null &&
      realProbe.settledCycleTotalBatchesPerMin !== null &&
      realProbe.settledCycleTotalBatchesPerMin > 0 &&
      realProbe.settledCycleAutoSpentPerMin !== null &&
      realProbe.settledCycleLastMinAutoSpent !== null &&
      realProbe.settledCycleEndMoney !== null &&
      realProbe.settledCycleEndMoney <= cycleWalletCap &&
      realProbe.settledCycleLastMinAutoSpent <= maxCycleSingleMinBuy &&
      realProbe.settledCycleAutoSpentPerMin <= maxCycleSingleMinBuy,
  );
  const cashConstrainedCycle = directCashConstrainedCycle || settledCashConstrainedCycle;
  const cashTransitionAboveCycle = Boolean(
    cashConstrainedCycle &&
      realProbe &&
      s.money > cycleWalletCap &&
      (settledCashConstrainedCycle ||
        (realProbe.endMoney < s.money && realProbe.warmupSpentMoney > maxCycleSingleMinBuy)),
  );
  // 检测代加工期间当前停产等待（资金不足单批采购且无在制/仓料），但后续发薪仍会触发遣散并收敛到遣散后长期均值
  const contractWaitingLaterDismissal = Boolean(
    laterDismissalInProbe &&
      s.captain.kind === 'contract' &&
      anyAutoBuyPress &&
      !hasActiveWip &&
      !canAffordAnyAutoBuyBatch &&
      availMats < minRecipeNeed &&
      realProbe &&
      realProbe.postDismissalBatchesByPress !== null &&
      realProbe.postDismissalAutoSpentPerMin !== null &&
      realProbe.postDismissalEndWorkers !== null,
  );
  // 保留各已占据点之间的真实错时相位差（相对偏移），防止多据点错时供料被拍平为同步供料
  const longRpSchedules =
    rpSchedules.length > 0
      ? rpSchedules.map((r) => ({
          nextYieldMs: Math.max(1, r.nextYieldMs - s.clockMs),
          mat: r.mat,
          gold: r.gold,
        }))
      : undefined;

  // 2. 长期稳态采样（Step B：保留多据点错时相对相位；现金约束自维持循环直接采用真实钱包 4 分钟稳态均值）
  let longProbe: SteadyProbeResult | null = null;
  if (settledCashConstrainedCycle && realProbe) {
    longProbe = {
      ...realProbe,
      batchesByPress: realProbe.settledCycleBatchesByPress!,
      totalBatchesPerMin: realProbe.settledCycleTotalBatchesPerMin!,
      autoSpentMoneyPerMin: realProbe.settledCycleAutoSpentPerMin!,
      lastMinAutoSpent: realProbe.settledCycleLastMinAutoSpent!,
      endMoney: realProbe.settledCycleEndMoney!,
    };
  } else if ((paydayDismissOnlineContinues || directCashConstrainedCycle) && realProbe) {
    longProbe = realProbe;
  } else if (laterDismissalOnlineContinues && realProbe) {
    const postTotal = Object.values(realProbe.postDismissalBatchesByPress!).reduce((a, b) => a + b, 0);
    longProbe = {
      ...realProbe,
      batchesByPress: realProbe.postDismissalBatchesByPress!,
      totalBatchesPerMin: postTotal,
      autoSpentMoneyPerMin: realProbe.postDismissalAutoSpentPerMin!,
      lastMinAutoSpent: realProbe.postDismissalAutoSpentPerMin!,
      endWorkers: realProbe.postDismissalEndWorkers!,
    };
  } else if (contractWaitingLaterDismissal && realProbe) {
    longProbe = {
      ...realProbe,
      batchesByPress: realProbe.postDismissalBatchesByPress!,
      autoSpentMoneyPerMin: realProbe.postDismissalAutoSpentPerMin!,
      endWorkers: realProbe.postDismissalEndWorkers!,
    };
  } else if (realProbe && !realStalledLowCash && blockedLoaders.length === 0 && (anyAutoBuyPress || freeMaterialsPerMin > 0)) {
    const preservePhaseForMixedRp = rpSchedules.length > 0 && anyAutoBuyPress && anyNoBuyPress;
    longProbe = runWorkshopSteadyProbe(s, snap, nowRealMs, {
      freeMatPerMin: freeMaterialsPerMin,
      freeGoldPerMin: 0,
      initialMaterials: 0,
      initialMoney: 1_000_000,
      wagesPerMin: 0,
      allowAutoBuy: anyAutoBuyPress && !autoBuyStoppedByLowCash,
      preserveRuntimeWip: preservePhaseForMixedRp,
      initialClockMs: preservePhaseForMixedRp ? s.clockMs : 0,
      rpSchedules: preservePhaseForMixedRp ? rpSchedules : longRpSchedules,
    });
  } else if (realProbe && !realStalledLowCash && realProbe.totalBatchesPerMin > 0) {
    // 局部支路堵料但仍有独立支路产出时，沿用真实在途探测结果
    longProbe = realProbe;
  }

  const probe = longProbe;
  const sustainableBatches = probe?.totalBatchesPerMin ?? 0;
  let effectiveWagesPerMin = wagesPerMin;

  if (probe && sustainableBatches > 0) {
    if (
      settledCashConstrainedCycle &&
      realProbe &&
      realProbe.settledCycleEstimatedEndWorkers !== null
    ) {
      effectiveWagesPerMin = realProbe.settledCycleEstimatedEndWorkers * ECONOMY.wagePerWorkerPerMinute;
    } else if (
      (paydayDismissOnlineContinues || laterDismissalOnlineContinues || contractWaitingLaterDismissal) &&
      realProbe
    ) {
      effectiveWagesPerMin =
        ((laterDismissalOnlineContinues || contractWaitingLaterDismissal) &&
        realProbe.postDismissalEndWorkers !== null
          ? realProbe.postDismissalEndWorkers
          : realProbe.endWorkers) * ECONOMY.wagePerWorkerPerMinute;
    }
    const sum = summarizeProbe(probe, {
      useActualAutoSpent:
        paydayDismissOnlineContinues ||
        laterDismissalOnlineContinues ||
        cashConstrainedCycle ||
        contractWaitingLaterDismissal ||
        freeMaterialsPerMin > 0,
      wagesOverride: effectiveWagesPerMin,
    });
    roundsPerMin.pistol1 = sum.rPerMin.pistol1;
    roundsPerMin.rifle1 = sum.rPerMin.rifle1;
    stockedRoundsPerMin.pistol1 = sum.sRounds.pistol1;
    stockedRoundsPerMin.rifle1 = sum.sRounds.rifle1;
    materialsPerMin = sum.mat;
    autoSellIncomePerMin = sum.sell;
    autoBuyExpensePerMin = sum.buy;
    stockedValuePerMin = sum.stockVal;
    for (const pid of activePressIds) batchesByPress[pid] = sum.bByPress[pid] ?? 0;
  } else {
    for (const pid of activePressIds) batchesByPress[pid] = 0;
  }

  const formatBlockedNote = (): string => {
    const first = blockedLoaders[0]!;
    const recName = RECIPES[first.recipe].name.replace('一级', '');
    const reassignTxt = reassignablePressIds.map((id) => `(${id})`).join('、');
    if (blockedPressIds.length === 0) {
      return reassignTxt
        ? `线路等待接料：在途${recName}料原目标不可追溯（0 产出），${reassignTxt}为可复员改派台，请复员、调整配方或清理线路`
        : `线路等待接料：在途${recName}料原目标不可追溯（0 产出），请为下游复员、调整配方或清理线路`;
    }
    const targetTxt = blockedPressIds.map((id) => `(${id})`).join('、');
    const sparePart = reassignTxt ? `；${reassignTxt}为可复员改派台` : '';
    return `在途${recName}料堵死共享线路，实际堵点为${targetTxt}（停工/缺人，0 产出）${sparePart}，请复员、调整配方或清理线路`;
  };

  let supplyStatus: WorkshopSupplyStatus = 'sustainable';
  let supplyNote: string | null = null;
  let isReliableSteadyState = true;
  let shortTermNetGoldPerMin: number | null = null;
  let stockRunwayMins: number | null = null;
  let stockRunwaySecs: number | null = null;
  let stockDepletedRemainder: number | null = null;
  let nextAutoBuy: NextAutoBuyPrediction | null = null;

  // 3. 堵料死锁、资金不足（含发薪前断流/遣散续产/代加工回款）、有限库存（纯库存期与耗尽后长期分离）与缺料状态判定
  if (sustainableBatches <= 0) {
    if (blockedLoaders.length > 0) {
      supplyStatus = 'blocked';
      isReliableSteadyState = true;
      supplyNote = formatBlockedNote();
    } else if (anyAutoBuyPress) {
      supplyStatus = 'low_cash';
      isReliableSteadyState = false;
      const wageRemMs = MINUTE_MS - (s.clockMs % MINUTE_MS);
      let causedByPaydayPhase = false;
      if (wagesPerMin > 0 && wageRemMs < MINUTE_MS) {
        const phase0Probe = runWorkshopSteadyProbe(s, snap, nowRealMs, {
          freeMatPerMin: freeMaterialsPerMin,
          freeGoldPerMin,
          initialMaterials: s.materials,
          initialMoney: s.money,
          wagesPerMin,
          allowAutoBuy: anyAutoBuyPress,
          preserveRuntimeWip: true,
          initialClockMs: 0,
          simulateContract: s.captain.kind === 'contract',
          simulateDismissal: true,
          minRecipeNeed,
        });
        causedByPaydayPhase = phase0Probe.totalBatchesPerMin > 0 && phase0Probe.lastMinBatches > 0;
      }
      const nextBuy = predictNextAutoBuy(s, snap, nowRealMs, wagesPerMin, rpSchedules);
      nextAutoBuy = nextBuy;
      const sameTickTxt =
        nextBuy.sameTickCosts.length > 1
          ? `同刻${nextBuy.sameTickCosts.map((c, i) => (i === 0 ? `先付 ${c} 金` : `再付 ${c} 金`)).join('，')}（合计 ${nextBuy.sameTickTotal} 金）`
          : null;
      const nextCostTxt = sameTickTxt
        ? sameTickTxt
        : nextBuy.cost !== null
          ? nextBuy.cost > 0
            ? `下一笔补料（${nextBuy.cost} 金）`
            : '下一批原料（库存够用）'
          : '下一笔补料';
      const paydayDetailTxt =
        nextBuy.crossedPayday &&
        nextBuy.paydayDue !== null &&
        nextBuy.paydayCountdownSec !== null &&
        nextBuy.postPaydayMoney !== null
          ? nextBuy.eventOrderStatus === 'post_payday_affordable' &&
            nextBuy.prePaydaySaleProceeds > 0 &&
            nextBuy.prePaydayMoney !== null
            ? `（当前 ${nextBuy.currentMoney} 金 → 薪前或同刻预计先收 ${nextBuy.prePaydaySaleProceeds} 金 → 扣薪前有 ${nextBuy.prePaydayMoney} 金 → 扣薪 ${nextBuy.paydayDue} 金余 ${nextBuy.postPaydayMoney} 金 → 可付料款 ${nextBuy.nextAutoBuyCost ?? nextBuy.cost ?? 0} 金）`
            : `（${nextBuy.paydayCountdownSec} 秒后扣薪 ${nextBuy.paydayDue} 金，当前 ${s.money} 金 → 薪后余 ${nextBuy.postPaydayMoney} 金）`
          : '';
      const fallbackSuffix =
        !nextBuy.affordable &&
        nextBuy.priorityCost !== null &&
        nextBuy.fallbackMinCost !== null &&
        nextBuy.fallbackMinCost < nextBuy.priorityCost
          ? `（优先台需 ${nextBuy.priorityCost} 金，顺延最低 ${nextBuy.fallbackMinCost} 金可复产）`
          : '';
      if (nextBuy.usesStockOnly) {
        supplyNote = hasActiveWip
          ? '当前有在制批，下一批原料（库存够用），使用现有库存，无需采购'
          : '下一批原料（库存够用），使用现有库存，无需采购';
      } else if (
        nextBuy.awaitingSaleProceeds &&
        nextBuy.crossedPayday &&
        nextBuy.paydayDue !== null &&
        nextBuy.paydayCountdownSec !== null &&
        nextBuy.postPaydayMoney !== null
      ) {
        const wipLead = hasActiveWip ? '当前有在制批，' : '';
        const waitNeedTxt = sameTickTxt ?? `才可付 ${nextBuy.cost ?? 0} 金`;
        supplyNote = `${wipLead}${nextBuy.paydayCountdownSec} 秒后扣薪 ${nextBuy.paydayDue} 金（扣薪前 ${s.money} 金 → 扣薪后余 ${nextBuy.postPaydayMoney} 金），扣薪后余额不足，须等售弹到账后${waitNeedTxt}`;
      } else if (nextBuy.awaitingSaleProceeds) {
        const waitNeedTxt = sameTickTxt ?? `需 ${nextBuy.cost ?? 0} 金`;
        supplyNote = hasActiveWip
          ? `当前有在制批，当前余额 ${s.money} 金暂不足直接支付，等待售弹回款后自动补料（${waitNeedTxt}）`
          : `当前余额 ${s.money} 金暂不足直接支付，等待售弹回款后自动补料（${waitNeedTxt}）`;
      } else if (nextBuy.affordable) {
        const payLead = nextBuy.crossedPayday ? '扣薪后仍可支付' : '可支付';
        if (causedByPaydayPhase) {
          const remSec = Math.max(1, Math.ceil(wageRemMs / 1000));
          supplyNote = hasActiveWip
            ? `当前有在制批且余额${payLead}${nextCostTxt}${paydayDetailTxt}，但临近发薪（${remSec}s 后扣薪 ${wagesPerMin} 金），后续周转不足以持续买料（稳态按停产仅计工资）`
            : `当前余额${payLead}${nextCostTxt}${paydayDetailTxt}，但临近发薪（${remSec}s 后扣薪 ${wagesPerMin} 金），后续周转不足以持续买料（稳态按停产仅计工资）`;
        } else if (hasActiveWip) {
          supplyNote = `当前有在制批且余额${payLead}${nextCostTxt}${paydayDetailTxt}，但后续周转不足以持续买料（稳态按停产仅计工资）`;
        } else {
          supplyNote = `当前余额${payLead}${nextCostTxt}${paydayDetailTxt}，但后续周转不足以持续买料（稳态按停产仅计工资）`;
        }
      } else if (
        nextBuy.crossedPayday &&
        nextBuy.cost !== null &&
        nextBuy.paydayDue !== null &&
        nextBuy.paydayCountdownSec !== null &&
        nextBuy.postPaydayMoney !== null
      ) {
        const wipLead = hasActiveWip ? '当前有在制批，' : '';
        supplyNote = `${wipLead}${nextBuy.paydayCountdownSec} 秒后扣薪 ${nextBuy.paydayDue} 金（当前 ${s.money} 金 → 薪后余 ${nextBuy.postPaydayMoney} 金），扣薪后余额不足以支付下一笔补料（需 ${nextBuy.cost} 金）${fallbackSuffix}，完批后将停开新批（稳态按停产仅计工资）`;
      } else if (causedByPaydayPhase) {
        const remSec = Math.max(1, Math.ceil(wageRemMs / 1000));
        supplyNote = anyNonSellingAutoBuyPress
          ? `临近发薪（${remSec}s 后扣薪 ${wagesPerMin} 金），发薪与非直售采购后余额不足以采购下一批直售料，无法维持生产${fallbackSuffix}（稳态按停产仅计工资）`
          : `临近发薪（${remSec}s 后扣薪 ${wagesPerMin} 金），扣薪后余额不足以采购下一批原料，无法维持生产${fallbackSuffix}（稳态按停产仅计工资）`;
      } else if (hasActiveWip && nextBuy.cost !== null) {
        const reasonLead = nextBuy.crossedPayday ? '扣薪后余额不足以支付' : '但余额不足以支付';
        supplyNote = `当前有在制批，${reasonLead}下一笔补料（需 ${nextBuy.cost} 金）${fallbackSuffix}，完批后将停开新批（稳态按停产仅计工资）`;
      } else if (nextBuy.cost !== null && fallbackSuffix) {
        supplyNote = `当前余额 ${s.money} 金不足以支付下一笔补料${fallbackSuffix}，停开新批（稳态按停产仅计工资）`;
      } else if (anyNonSellingAutoBuyPress && realProbe && realProbe.warmupSpentMoney > 0) {
        supplyNote = '当前金币按实际采购顺序将被非售卖台耗尽，无法形成持续现金回流（稳态按停产仅计工资）';
      } else if (realProbe && realProbe.warmupSpentMoney > 0) {
        supplyNote = '当前金币不足以在扣薪后维持持续买料，无法形成持续现金回流（稳态按停产仅计工资）';
      } else {
        supplyNote = '金币不足以补齐首批原料，停开新批（仅计工资）';
      }
    } else if (availMats >= minRecipeNeed) {
      // 仅靠仓库现有库存短期维持：展示当前在产发数/未售入库货值，但绝不把有限库存计为稳态卖弹现金盈利
      const shortProbe = runWorkshopSteadyProbe(s, snap, nowRealMs, {
        freeMatPerMin: 0,
        freeGoldPerMin: 0,
        initialMaterials: 100_000,
        initialMoney: 0,
        wagesPerMin: 0,
        allowAutoBuy: false,
        preserveRuntimeWip: false,
        initialClockMs: 0,
      });
      for (const pid of activePressIds) {
        const cell = s.workshop.layout[pid]!;
        const rec: RecipeId = cell.recipe ?? 'pistol1';
        const r = RECIPES[rec];
        const bpm = shortProbe.batchesByPress[pid] ?? 0;
        const rounds = bpm * r.roundsPerBatch;
        roundsPerMin[rec] += rounds;
        materialsPerMin += bpm * r.materialsPerBatch;
        if (!cell.autoSellAmmo) {
          const unitPrice = getAmmoSellTierInfo(s, rec, nowRealMs).unitPrice;
          stockedRoundsPerMin[rec] += rounds;
          stockedValuePerMin += bpm * unitPrice;
        }
      }
      const shortTermBatches = Math.floor(availMats / minRecipeNeed);
      supplyStatus = 'finite_stock';
      isReliableSteadyState = false;
      supplyNote = `仅靠现有 ${availMats} 份库存短期维持（约可产 ${shortTermBatches} 批，耗尽后将停产），稳态现金按 0 产计`;
    } else {
      supplyStatus = 'no_supply';
      isReliableSteadyState = true;
      supplyNote = '缺原料且未开自动买料，当前停产（仅计工资）';
    }
  } else {
    const netCheck = autoSellIncomePerMin - autoBuyExpensePerMin - effectiveWagesPerMin;
    // 检测存在有限仓料缓冲且正在净消耗（无论单台还是双台开买料）：
    // 用纯库存充足稳态核算库存期收益，与耗尽/不足一批后的长期工坊及含据点账户净额严格分离，并区分归零(0)与不足一批(如余1料)
    let finiteStockDrift = false;
    if (
      availMats >= minRecipeNeed &&
      realProbe &&
      blockedLoaders.length === 0 &&
      !paydayDismissOnlineContinues &&
      !laterDismissalOnlineContinues &&
      !(cashConstrainedCycle && (cashTransitionAboveCycle || s.materials <= freeMaterialsPerMin))
    ) {
      const abundantProbe = runWorkshopSteadyProbe(s, snap, nowRealMs, {
        freeMatPerMin: freeMaterialsPerMin,
        freeGoldPerMin: 0,
        initialMaterials: 100_000,
        initialMoney: 1_000_000,
        wagesPerMin: 0,
        allowAutoBuy: anyAutoBuyPress,
        preserveRuntimeWip: false,
        initialClockMs: 0,
      });
      const abundantSum = summarizeProbe(abundantProbe, { useActualAutoSpent: true });
      const abundantNetDrainPerMin = abundantSum.mat - freeMaterialsPerMin;
      const stockDraining = abundantNetDrainPerMin > 0.05;
      const longWorseThanShort =
        netCheck < abundantSum.net - 0.5 || sustainableBatches < abundantProbe.totalBatchesPerMin - 0.05;
      if (stockDraining && longWorseThanShort) {
        finiteStockDrift = true;
        // 区分真正归零（按实际供料来源区分补购后归零 vs 免费供料归零）与有限观察期内未归零（严禁写绝对“不归零”）
        let remAfterDeplete = 0;
        let zeroAfterAutoBuy = false;
        let depletedBeforeZeroSec: number | null = null;
        if (realProbe.firstMatZeroMs !== null) {
          remAfterDeplete = 0;
          const hadPriorLow =
            realProbe.firstMatDepletedMs !== null && realProbe.firstMatZeroMs > realProbe.firstMatDepletedMs;
          if (hadPriorLow && realProbe.firstMatDepletedMs !== null) {
            depletedBeforeZeroSec = Math.max(1, Math.round(realProbe.firstMatDepletedMs / 1000));
          }
          zeroAfterAutoBuy = Boolean(hadPriorLow && realProbe.zeroTriggeredByAutoBuy);
          stockRunwaySecs = Math.max(1, Math.round(realProbe.firstMatZeroMs / 1000));
        } else if (realProbe.firstMatDepletedMs !== null) {
          remAfterDeplete = Math.max(0, realProbe.matAtDepleted ?? 0);
          stockRunwaySecs = Math.max(1, Math.round(realProbe.firstMatDepletedMs / 1000));
        } else {
          const keepsOddRemainder =
            !anyAutoBuyPress &&
            freeMaterialsPerMin % minRecipeNeed === 0 &&
            s.materials % minRecipeNeed !== 0;
          remAfterDeplete = keepsOddRemainder ? s.materials % minRecipeNeed : 0;
          const drainable = Math.max(minRecipeNeed, s.materials - remAfterDeplete);
          stockRunwaySecs = Math.max(1, Math.round((drainable / abundantNetDrainPerMin) * 60));
        }
        stockDepletedRemainder = remAfterDeplete;
        stockRunwayMins = Math.max(1, Math.round(stockRunwaySecs / 60));
        shortTermNetGoldPerMin = Math.round(abundantSum.net * 10) / 10;
        supplyStatus = 'finite_stock';
        isReliableSteadyState = false;
        const runwayTxt =
          stockRunwaySecs <= 600
            ? `约 ${Math.max(0.1, Math.round((stockRunwaySecs / 60) * 10) / 10)} 分钟（${stockRunwaySecs}s）`
            : `约 ${stockRunwayMins} 分钟`;
        const depleteTxt =
          remAfterDeplete > 0
            ? `${runwayTxt}后降至不足一批（当前最低余 ${remAfterDeplete} 料，观察期内未归零）`
            : zeroAfterAutoBuy
              ? `${depletedBeforeZeroSec !== null ? `约 ${depletedBeforeZeroSec}s 降至不足一批、` : ''}${runwayTxt}补购后归零`
              : !anyAutoBuyPress && freeMaterialsPerMin > 0
                ? `（含据点免费供料）${runwayTxt}归零`
                : `${runwayTxt}归零`;
        const fixedExtraGold = freeGoldPerMin + contractGoldPerMin;
        const extraSrcLabel =
          freeGoldPerMin > 0 && contractGoldPerMin > 0
            ? '含据点+代加工'
            : freeGoldPerMin > 0
              ? '含据点'
              : '含代加工';
        const shortAcctTxt =
          fixedExtraGold > 0 ? `（${extraSrcLabel}账户 ${fmtSigned(abundantSum.net + fixedExtraGold)} 金/分）` : '';
        const longAcctTxt =
          fixedExtraGold > 0
            ? `（${extraSrcLabel} +${fixedExtraGold} 金/分，账户净 ${fmtSigned(netCheck + fixedExtraGold)} 金/分）`
            : '';
        const afterLabel = remAfterDeplete > 0 ? '此后长期工坊' : '耗尽后长期工坊';
        supplyNote = `现有 ${s.materials} 份库存${depleteTxt}：库存期工坊 ${fmtSigned(abundantSum.net)} 金/分${shortAcctTxt}，${afterLabel} ${fmtSigned(netCheck)} 金/分${longAcctTxt}`;
      }
    }

    if (blockedLoaders.length > 0) {
      supplyNote = formatBlockedNote();
    } else if (laterDismissalOnlineContinues && realProbe && realProbe.firstDismissalMs !== null) {
      const disMin = Math.max(1, Math.round(realProbe.firstDismissalMs / MINUTE_MS));
      const fixedExtraGold = freeGoldPerMin + contractGoldPerMin;
      const extraSrcLabel =
        freeGoldPerMin > 0 && contractGoldPerMin > 0
          ? '含据点+代加工'
          : freeGoldPerMin > 0
            ? '含据点'
            : '含代加工';
      const curWages = s.workers * ECONOMY.wagePerWorkerPerMinute;
      // 只要已定位到余额耗尽并触发首次欠薪遣散的完整时段（如第 410/414/416/417 分钟），
      // 均按完整时段真实均值（-s.money / disMin）计算，避免仅取 4 分钟尾窗均值导致跨段偏差
      const buyPhaseAcct =
        realProbe.firstDismissalMs !== null && realProbe.postDismissalEndWorkers !== null
          ? -s.money / disMin
          : -realProbe.autoSpentMoneyPerMin - curWages + fixedExtraGold;
      const buyPhaseNet = buyPhaseAcct - fixedExtraGold;
      const buyAcctTxt =
        fixedExtraGold > 0 ? `、${extraSrcLabel}账户 ${fmtSigned2(buyPhaseAcct)} 金/分` : '';
      const acctTxt =
        fixedExtraGold > 0
          ? `，${extraSrcLabel} +${fixedExtraGold} 金/分，账户净 ${fmtSigned(netCheck + fixedExtraGold)} 金/分`
          : '';
      isReliableSteadyState = false;
      supplyNote = `当前余额 ${s.money} 金含一次性余金（当前采购期前 ${disMin} 分钟预计工坊 ${fmtSigned2(buyPhaseNet)} 金/分${buyAcctTxt}，直接离线将触发防亏冻结）；约 ${disMin} 分钟末将欠薪遣散 ${realProbe.firstDismissalCount} 人（降至 ${realProbe.postDismissalEndWorkers} 人），此后长期现金约束循环稳态工坊 ${fmtSigned(netCheck)} 金/分${acctTxt}`;
    } else if (paydayDismissOnlineContinues && realProbe) {
      const remSec = Math.max(1, Math.ceil((MINUTE_MS - (s.clockMs % MINUTE_MS)) / 1000));
      const fixedExtraGold = freeGoldPerMin + contractGoldPerMin;
      const extraSrcLabel =
        freeGoldPerMin > 0 && contractGoldPerMin > 0
          ? '含据点+代加工'
          : freeGoldPerMin > 0
            ? '含据点'
            : '含代加工';
      const acctTxt =
        fixedExtraGold > 0 ? `，${extraSrcLabel}账户 ${fmtSigned(netCheck + fixedExtraGold)} 金/分` : '';
      isReliableSteadyState = false;
      supplyNote = `临近发薪（${remSec}s 后扣薪 ${wagesPerMin} 金）将欠薪遣散 ${realProbe.firstDismissalCount} 名雇佣工：离线将触发防亏冻结，在线遣散后核心技师仍可续产（预计工坊 ${fmtSigned(netCheck)} 金/分${acctTxt}）`;
    } else if (!finiteStockDrift && cashConstrainedCycle) {
      const fixedExtraGold = freeGoldPerMin + contractGoldPerMin;
      const extraSrcLabel =
        freeGoldPerMin > 0 && contractGoldPerMin > 0
          ? '含据点+代加工'
          : freeGoldPerMin > 0
            ? '含据点'
            : '含代加工';
      const remTxt =
        s.captain.kind === 'contract'
          ? `，待代加工回款（约 ${Math.max(1, Math.ceil((ECONOMY.contractMs - s.contractProgressMs) / 1000))}s）循环补购`
          : '';
      const acctTxt =
        fixedExtraGold > 0
          ? `，${extraSrcLabel} +${fixedExtraGold} 金/分，账户净 ${fmtSigned(netCheck + fixedExtraGold)} 金/分`
          : '';
      if (cashTransitionAboveCycle && realProbe) {
        isReliableSteadyState = false;
        const firstMinDrop = Math.max(0, s.money - realProbe.warmupEndMoney);
        const transMins =
          settledCashConstrainedCycle &&
          realProbe.settledCycleTransitionMins !== null &&
          realProbe.settledCycleTransitionMins > 1
            ? realProbe.settledCycleTransitionMins
            : 1;
        if (realProbe.settledCycleEstimatedBurn && realProbe.settledCyclePurchaseAutoSpentPerMin !== null) {
          const curWages = s.workers * ECONOMY.wagePerWorkerPerMinute;
          const buyPhaseNet = -realProbe.settledCyclePurchaseAutoSpentPerMin - curWages;
          const buyPhaseAcct = buyPhaseNet + fixedExtraGold;
          const buyAcctTxt =
            fixedExtraGold > 0 ? `、${extraSrcLabel}账户 ${fmtSigned(buyPhaseAcct)} 金/分` : '';
          if (realProbe.settledCycleEstimatedDismissal > 0 && realProbe.settledCycleEstimatedEndWorkers !== null) {
            // 只要已定位到余额耗尽并触发首次欠薪遣散的完整时段（如第 360 及 382–414 分钟），
            // 均按完整时段真实均值（-s.money / transMins）计算，避免仅取短尾窗均值导致高估亏损
            const disBuyPhaseAcct = transMins > 0 ? -s.money / transMins : buyPhaseAcct;
            const disBuyPhaseNet = disBuyPhaseAcct - fixedExtraGold;
            const disBuyAcctTxt =
              fixedExtraGold > 0 ? `、${extraSrcLabel}账户 ${fmtSigned2(disBuyPhaseAcct)} 金/分` : '';
            supplyNote = `当前余额 ${s.money} 金含一次性余金（当前采购期前 ${transMins} 分钟预计工坊 ${fmtSigned2(disBuyPhaseNet)} 金/分${disBuyAcctTxt}，直接离线将触发防亏冻结）；约 ${transMins} 分钟末将欠薪遣散 ${realProbe.settledCycleEstimatedDismissal} 人（降至 ${realProbe.settledCycleEstimatedEndWorkers} 人），此后长期现金约束循环稳态工坊 ${fmtSigned(netCheck)} 金/分${acctTxt}`;
          } else if (realProbe.settledCycleStockConsumeMins !== null && realProbe.settledCycleStockConsumeMins > 0) {
            const cMins = realProbe.settledCycleStockConsumeMins;
            const firstBuySecTxt =
              realProbe.settledCycleStockConsumeSec !== null && realProbe.settledCycleStockConsumeSec > 0
                ? `（约第 ${realProbe.settledCycleStockConsumeSec}s 首次付费补料）`
                : '';
            supplyNote = `当前余额 ${s.money} 金含一次性余金（前约 ${cMins} 分钟先消耗库存${firstBuySecTxt}，实际离线冻结临界取决于离开状态与离线时长，不等同于首次付料时刻；随后持续采购期预计工坊 ${fmtSigned(buyPhaseNet)} 金/分${buyAcctTxt}，持续采购期离线将触发防亏冻结）；约 ${transMins} 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结），长期现金约束循环稳态工坊 ${fmtSigned(netCheck)} 金/分${acctTxt}`;
          } else {
            supplyNote = `当前余额 ${s.money} 金含一次性余金（当前采购期前 ${transMins} 分钟预计工坊 ${fmtSigned(buyPhaseNet)} 金/分${buyAcctTxt}，直接离线将触发防亏冻结）；约 ${transMins} 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结），长期现金约束循环稳态工坊 ${fmtSigned(netCheck)} 金/分${acctTxt}`;
          }
        } else {
          const settleLead =
            transMins > 1
              ? `约 ${transMins} 分钟耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结）`
              : '耗回稳态循环（回稳后仍按离开状态和离线时长判断是否冻结）';
          supplyNote = `当前余额 ${s.money} 金含一次性余金（非稳态过渡期，首分钟预计净耗 ${firstMinDrop} 金至 ${realProbe.warmupEndMoney} 金，直接离线将触发防亏冻结）；${settleLead}，长期现金约束循环稳态工坊 ${fmtSigned(netCheck)} 金/分${acctTxt}`;
        }
      } else {
        const balanceLead =
          s.money < minBuyCost
            ? `即时余额 ${s.money} 金暂不足单批采购${remTxt}`
            : `当前余额 ${s.money} 金仅够启动少量批次${remTxt}`;
        supplyNote = `${balanceLead}；长期现金约束循环稳态工坊 ${fmtSigned(netCheck)} 金/分${acctTxt}`;
      }
    } else if (
      !finiteStockDrift &&
      s.captain.kind === 'contract' &&
      anyAutoBuyPress &&
      !hasActiveWip &&
      !canAffordAnyAutoBuyBatch &&
      availMats < minRecipeNeed
    ) {
      const rawContractRemSec = Math.max(1, Math.ceil((ECONOMY.contractMs - s.contractProgressMs) / 1000));
      const actualResumeMs =
        realProbe && realProbe.firstResumeWorkMs !== null && realProbe.firstResumeWorkMs > 0
          ? realProbe.firstResumeWorkMs
          : null;
      const remSec = actualResumeMs !== null ? Math.max(1, Math.round(actualResumeMs / 1000)) : rawContractRemSec;
      isReliableSteadyState = false;
      const resumeCore =
        actualResumeMs !== null && realProbe?.firstResumeByFreeSupply
          ? `待据点免费供料（约 ${remSec}s）后自动复产${
              realProbe.firstPaidBuyMs !== null && realProbe.firstPaidBuyMs > actualResumeMs
                ? `（约 ${Math.max(1, Math.round(realProbe.firstPaidBuyMs / 1000))}s 后首次付费采购）`
                : ''
            }`
          : `待代加工回款（约 ${remSec}s）后自动复产`;
      if (contractWaitingLaterDismissal && realProbe && realProbe.firstDismissalMs !== null) {
        const firstDisSec = Math.max(1, Math.round(realProbe.firstDismissalMs / 1000));
        const remWorkers = Math.max(0, s.workers - realProbe.firstDismissalCount);
        const fixedExtraGold = freeGoldPerMin + contractGoldPerMin;
        const extraSrcLabel =
          freeGoldPerMin > 0 && contractGoldPerMin > 0
            ? '含据点+代加工'
            : freeGoldPerMin > 0
              ? '含据点'
              : '含代加工';
        const postAcctTxt =
          fixedExtraGold > 0
            ? `（${extraSrcLabel}账户 ${fmtSigned(netCheck + fixedExtraGold)} 金/分）`
            : '';
        supplyNote = `当前处于停产等待过渡期（非稳态），暂时资金不足，${resumeCore}；约 ${firstDisSec}s 后欠薪遣散 ${realProbe.firstDismissalCount} 人（降至 ${remWorkers} 人），离线将触发防亏冻结（0），在线遣散后长期均值工坊 ${fmtSigned(netCheck)} 金/分${postAcctTxt}`;
      } else {
        supplyNote = `暂时资金不足，${resumeCore}（稳态工坊 ${fmtSigned(netCheck)} 金/分）`;
      }
    } else if (!finiteStockDrift && netCheck < 0 && autoBuyExpensePerMin > 0) {
      const fixedExtraGold = freeGoldPerMin + contractGoldPerMin;
      const acctNetCheck = netCheck + fixedExtraGold;
      const extraSrcLabel =
        freeGoldPerMin > 0 && contractGoldPerMin > 0
          ? '含据点+代加工'
          : freeGoldPerMin > 0
            ? '含据点'
            : '含代加工';
      const runwayMins = s.money / Math.abs(acctNetCheck < 0 ? acctNetCheck : netCheck);
      if (laterDismissalInProbe && realProbe && realProbe.firstDismissalMs !== null) {
        const firstDisSec = Math.max(1, Math.round(realProbe.firstDismissalMs / 1000));
        const firstDisMin = Math.max(1, Math.round(firstDisSec / 60));
        const remWorkers = Math.max(0, s.workers - realProbe.firstDismissalCount);
        const postProbe: SteadyProbeResult =
          realProbe.postDismissalBatchesByPress !== null &&
          realProbe.postDismissalAutoSpentPerMin !== null &&
          realProbe.postDismissalEndWorkers !== null
            ? {
                ...realProbe,
                batchesByPress: realProbe.postDismissalBatchesByPress,
                autoSpentMoneyPerMin: realProbe.postDismissalAutoSpentPerMin,
                endWorkers: realProbe.postDismissalEndWorkers,
              }
            : realProbe;
        const postSum = summarizeProbe(postProbe, {
          useActualAutoSpent: true,
          wagesOverride: postProbe.endWorkers * ECONOMY.wagePerWorkerPerMinute,
        });
        const postAcctTxt =
          fixedExtraGold > 0
            ? `（${extraSrcLabel}账户 ${fmtSigned(postSum.net + fixedExtraGold)} 金/分）`
            : '';
        isReliableSteadyState = false;
        supplyNote = `遣散前全员在岗工坊 ${fmtSigned(netCheck)} 金/分${fixedExtraGold > 0 ? `（${extraSrcLabel}账户 ${fmtSigned(acctNetCheck)} 金/分）` : ''}；按当前余额预计约 ${firstDisMin} 分钟（${firstDisSec}s）后首次欠薪遣散 ${realProbe.firstDismissalCount} 人（降至 ${remWorkers} 人），遣散后工坊 ${fmtSigned(postSum.net)} 金/分${postAcctTxt}`;
      } else if (runwayMins < 5) {
        const minsTxt = Math.max(0.1, Math.round(runwayMins * 10) / 10);
        supplyStatus = runwayMins < 1 ? 'low_cash' : 'sustainable';
        isReliableSteadyState = false;
        supplyNote = `现金持续净流出，按当前余额预计约 ${minsTxt} 分钟后见底`;
      } else if (anyNoBuyPress && freeMaterialsPerMin === 0) {
        supplyNote =
          availMats >= minRecipeNeed
            ? `未开买料机台在现有 ${availMats} 份库存耗尽后停产；稳态仅计可持续供料机台`
            : anyNoBuyAutoSellPress
              ? '直售机台未开买料且缺料（稳态 0 产），其余买料机台与工资持续净流出'
              : '未开买料机台无可持续供料（稳态 0 产），开买料机台持续净流出';
      } else if (anyDisconnectedAutoSellPress && autoSellIncomePerMin <= 0) {
        supplyNote = '直售机台断路（请检查出料方向及输送带，稳态 0 产），其余买料机台与工资持续净流出';
      } else if (anyUnstaffedAutoSellPress && autoSellIncomePerMin <= 0) {
        supplyNote = '直售机台无人值守（稳态 0 产），其余买料机台与工资持续净流出';
      }
    } else if (!finiteStockDrift && autoBuyStoppedByLowCash) {
      const fixedExtraGold = freeGoldPerMin + contractGoldPerMin;
      const extraSrcLabel =
        freeGoldPerMin > 0 && contractGoldPerMin > 0
          ? '含据点+代加工'
          : freeGoldPerMin > 0
            ? '含据点'
            : '含代加工';
      supplyNote =
        fixedExtraGold > 0
          ? `资金不足已停止自动买料，当前仅靠已占领资源点免费供料（+${freeMaterialsPerMin} 份/分）维持产线（工坊 ${fmtSigned(netCheck)} 金/分，${extraSrcLabel} +${fixedExtraGold} 金/分，账户净 ${fmtSigned(netCheck + fixedExtraGold)} 金/分）`
          : `资金不足已停止自动买料，当前仅靠已占领资源点免费供料（+${freeMaterialsPerMin} 份/分）维持产线（工坊 ${fmtSigned(netCheck)} 金/分）`;
    } else if (!finiteStockDrift && freeMaterialsPerMin > 0 && !anyAutoBuyPress) {
      const fixedExtraGold = freeGoldPerMin + contractGoldPerMin;
      const extraSrcLabel =
        freeGoldPerMin > 0 && contractGoldPerMin > 0
          ? '含据点+代加工'
          : freeGoldPerMin > 0
            ? '含据点'
            : '含代加工';
      supplyNote =
        fixedExtraGold > 0
          ? `由已占领资源点免费供料（+${freeMaterialsPerMin} 份/分）维持稳态（${extraSrcLabel} +${fixedExtraGold} 金/分，账户净 ${fmtSigned(netCheck + fixedExtraGold)} 金/分）`
          : `由已占领资源点免费供料（+${freeMaterialsPerMin} 份/分）维持稳态`;
    } else if (!finiteStockDrift && anyNoBuyPress && freeMaterialsPerMin === 0) {
      supplyNote =
        availMats >= minRecipeNeed
          ? `未开买料机台在现有 ${availMats} 份库存耗尽后停产；稳态仅计可持续供料机台`
          : anyNoBuyAutoSellPress
            ? '直售机台未开买料且缺料（稳态 0 产）'
            : '未开买料机台缺料停产（稳态 0 产）';
    } else if (!finiteStockDrift && netCheck < 0 && anyDisconnectedAutoSellPress && autoSellIncomePerMin <= 0) {
      supplyNote = '直售机台断路（请检查出料方向及输送带，稳态 0 产），其余买料机台与工资持续净流出';
    } else if (!finiteStockDrift && netCheck < 0 && anyUnstaffedAutoSellPress && autoSellIncomePerMin <= 0) {
      supplyNote = '直售机台无人值守（稳态 0 产），其余买料机台与工资持续净流出';
    }
  }

  const netGoldPerMin = autoSellIncomePerMin - autoBuyExpensePerMin - effectiveWagesPerMin;

  return {
    roundsPerMin,
    stockedRoundsPerMin,
    materialsPerMin,
    freeMaterialsPerMin,
    freeGoldPerMin,
    contractGoldPerMin,
    shortTermNetGoldPerMin,
    stockRunwayMins,
    stockRunwaySecs,
    stockDepletedRemainder,
    autoSellIncomePerMin,
    autoBuyExpensePerMin,
    wagesPerMin: effectiveWagesPerMin,
    netGoldPerMin,
    stockedValuePerMin,
    batchesByPress,
    blockedPressIds,
    reassignablePressIds,
    blockedTargetUntraceable,
    supplyStatus,
    supplyNote,
    isReliableSteadyState,
    connectedLoaderCount: snap.diagnosis.connectedLoaderIds.length,
    runningLoaderCount: snap.runningLoaderIds.length,
    connectedPressCount: snap.diagnosis.connectedPressIds.length,
    runningPressCount: snap.runningPressIds.length,
    understaffedPressCount: snap.understaffedPressIds.length,
    effectiveBatchesPerMin: sustainableBatches,
    balanceStatus: bal.overallStatus,
    nextAutoBuy,
  };
}

// ---------- 工坊交互动作（纯状态函数） ----------

export type WorkshopOpResult = { ok: true; message: string } | { ok: false; reason: string };

export function placeWorkshopCell(
  s: GameState,
  id: string,
  type: WorkshopTileType,
  dir: Dir,
  movingFrom?: string | null,
): WorkshopOpResult {
  const ws = s.workshop;
  if (!inBounds(ws, id)) return { ok: false, reason: '超出当前舱室边界' };
  const existing = ws.layout[id];

  if (!movingFrom && type === 'belt' && existing?.type === 'belt') {
    if (existing.dir === dir) return { ok: true, message: '该格已是同向输送带' };
    pushWorkshopHistory(ws);
    existing.dir = dir;
    ws.active = true;
    settleBrokenRawQueues(s);
    syncWorkshopStaffToBaseLine(s);
    reassignInvalidInProgressLoaders(s, getWorkshopStaffSnapshot(s));
    return { ok: true, message: `输送带已转向${DIR_NAMES[dir]}` };
  }

  if (existing && id !== movingFrom) {
    return { ok: false, reason: `该仓位已有${WORKSHOP_TILE_META[existing.type].name}` };
  }
  if (!movingFrom && remainingQuota(ws, type) <= 0) {
    return { ok: false, reason: `${WORKSHOP_TILE_META[type].name}已全部装入舱内` };
  }

  pushWorkshopHistory(ws);
  let prevRecipe: RecipeId = 'pistol1';
  let prevStaff: number | undefined;
  let prevInProgress = false;
  let prevInProgressRecipe: RecipeId | undefined;
  let prevPendingDeliveryRecipe: RecipeId | null | undefined;
  let prevTargetPressId: string | undefined;
  let prevLastTargetPressId: string | undefined;
  let prevInputBuffer = 0;
  let prevProgressMs = 0;
  let prevAutoBuy = false;
  let prevAutoSell = false;
  let prevAutoKeep = 24;
  if (movingFrom && ws.layout[movingFrom]) {
    const src = ws.layout[movingFrom]!;
    prevRecipe = src.recipe ?? 'pistol1';
    prevStaff = src.staff;
    prevInProgress = Boolean(src.inProgress);
    prevInProgressRecipe = src.inProgressRecipe;
    prevPendingDeliveryRecipe = src.pendingDeliveryRecipe;
    prevTargetPressId = src.targetPressId;
    prevLastTargetPressId = src.lastTargetPressId;
    prevInputBuffer = Math.max(0, Math.min(PRESS_BUFFER_CAP, Math.floor(src.inputBuffer ?? 0)));
    prevProgressMs = src.progressMs ?? 0;
    prevAutoBuy = Boolean(src.autoBuyMaterials);
    prevAutoSell = Boolean(src.autoSellAmmo);
    prevAutoKeep = Math.max(0, Math.floor(src.autoSellKeepRounds ?? 24));
    delete ws.layout[movingFrom];
  }
  const initialStaff =
    prevStaff !== undefined ? Math.max(0, Math.min(PRESS_MAX_STAFF, prevStaff)) : 1;

  if (type === 'press') {
    ws.layout[id] = {
      type: 'press',
      dir,
      recipe: s.learned[prevRecipe] ? prevRecipe : 'pistol1',
      inputBuffer: prevInputBuffer,
      staff: initialStaff,
      inProgress: prevInProgress,
      ...(prevInProgressRecipe ? { inProgressRecipe: prevInProgressRecipe } : {}),
      progressMs: prevProgressMs,
      autoBuyMaterials: prevAutoBuy,
      autoSellAmmo: prevAutoSell,
      autoSellKeepRounds: prevAutoKeep,
    };
  } else if (type === 'loader') {
    ws.layout[id] = {
      type: 'loader',
      dir,
      staff: initialStaff,
      inProgress: prevInProgress,
      ...(prevInProgressRecipe ? { inProgressRecipe: prevInProgressRecipe } : {}),
      ...(prevPendingDeliveryRecipe ? { pendingDeliveryRecipe: prevPendingDeliveryRecipe } : {}),
      ...(prevTargetPressId ? { targetPressId: prevTargetPressId } : {}),
      ...(prevLastTargetPressId && (prevInProgress || Boolean(prevPendingDeliveryRecipe))
        ? { lastTargetPressId: prevLastTargetPressId }
        : {}),
      progressMs: prevProgressMs,
    };
  } else {
    ws.layout[id] = { type, dir };
  }

  ws.active = true;
  settleBrokenRawQueues(s);
  syncWorkshopStaffToBaseLine(s);
  reassignInvalidInProgressLoaders(s, getWorkshopStaffSnapshot(s));
  return { ok: true, message: `${WORKSHOP_TILE_META[type].name}已部署` };
}

export function rotateWorkshopCell(s: GameState, id: string, dir?: Dir): WorkshopOpResult {
  const ws = s.workshop;
  const cell = ws.layout[id];
  if (!cell) return { ok: false, reason: '未选中设备' };
  if (cell.type === 'bin') return { ok: false, reason: '收货箱四向收货，无需转向' };
  const nextDir = (dir !== undefined ? dir : ((cell.dir + 1) % 4)) as Dir;
  if (cell.dir === nextDir) return { ok: true, message: `已朝向${DIR_NAMES[nextDir]}` };
  pushWorkshopHistory(ws);
  cell.dir = nextDir;
  ws.active = true;
  settleBrokenRawQueues(s);
  syncWorkshopStaffToBaseLine(s);
  reassignInvalidInProgressLoaders(s, getWorkshopStaffSnapshot(s));
  return { ok: true, message: `${WORKSHOP_TILE_META[cell.type].name}出料口已转向${DIR_NAMES[nextDir]}` };
}

export function removeWorkshopCell(s: GameState, id: string): WorkshopOpResult {
  const ws = s.workshop;
  const cell = ws.layout[id];
  if (!cell) return { ok: false, reason: '该格为空' };
  pushWorkshopHistory(ws);
  refundCellWipMaterials(s, cell);
  if (cell.type === 'loader') {
    dropWorkshopRawTransitsForLoader(ws, id);
    refundRawQueuesForLoader(s, id);
  }
  delete ws.layout[id];
  ws.active = true;
  settleBrokenRawQueues(s);
  syncWorkshopStaffToBaseLine(s);
  reassignInvalidInProgressLoaders(s, getWorkshopStaffSnapshot(s));
  return { ok: true, message: `${WORKSHOP_TILE_META[cell.type].name}已收回` };
}

export function undoWorkshopLayout(s: GameState): WorkshopOpResult {
  const ws = s.workshop;
  const prev = ws.history.pop();
  if (!prev) return { ok: false, reason: '没有可撤销的布局记录' };
  // 先退还当前布局中全部未产出的在制品/缓冲原料，再恢复纯结构历史快照（零在制品），确保物料绝对守恒
  refundAllLayoutWipMaterials(s);
  clearWorkshopRawTransits(ws);
  ws.layout = cloneStructuralLayout(prev);
  ws.active = true;
  syncWorkshopStaffToBaseLine(s);
  return { ok: true, message: '已撤销上一步布局' };
}

export function setPressRecipe(s: GameState, id: string, recipe: RecipeId): WorkshopOpResult {
  const ws = s.workshop;
  const cell = ws.layout[id];
  if (!cell || cell.type !== 'press') return { ok: false, reason: '请选择加工台' };
  if (!s.learned[recipe]) return { ok: false, reason: `尚未解锁「${RECIPES[recipe].name}」配方，请先在黑市购买` };
  if (cell.recipe === recipe) return { ok: true, message: `当前已选 ${RECIPES[recipe].name}` };
  pushWorkshopHistory(ws);

  const oldRec: RecipeId = cell.recipe ?? 'pistol1';
  // 1. 退还本台未消耗的旧配方缓冲与未完工在制批次的原料，保证严格守恒
  const oldBuf = Math.max(0, Math.floor(cell.inputBuffer ?? 0));
  if (oldBuf > 0) {
    s.materials += oldBuf * RECIPES[oldRec].materialsPerBatch;
  }
  if (cell.inProgress) {
    const runningRec: RecipeId = cell.inProgressRecipe ?? oldRec;
    s.materials += RECIPES[runningRec].materialsPerBatch;
  }

  cell.recipe = recipe;
  cell.inputBuffer = 0;
  cell.inProgress = false;
  cell.inProgressRecipe = undefined;
  cell.progressMs = 0;

  // 2. 扫描上游装料台：若旧在途/待交批次在切配方后已无任何可达下游加工台接收，退还原料并释放装料台防死锁
  const diag = diagnoseWorkshopGrid(ws);
  for (const [lid, lCell] of Object.entries(ws.layout)) {
    if (lCell.type !== 'loader') continue;
    if ((diag.loaderToPresses[lid] ?? []).includes(id)) {
      refundRawQueuesForLoader(s, lid);
    }
    if (lCell.pendingDeliveryRecipe) {
      const pRec = lCell.pendingDeliveryRecipe;
      if (!hasReachablePressForRecipe(s, lid, pRec, diag)) {
        s.materials += RECIPES[pRec].materialsPerBatch;
        lCell.pendingDeliveryRecipe = null;
        lCell.targetPressId = undefined;
        lCell.lastTargetPressId = undefined;
        dropWorkshopRawTransitsForLoader(ws, lid);
      } else if (lCell.targetPressId === id) {
        lCell.targetPressId = undefined;
      }
    }
    if (lCell.inProgress) {
      const iRec: RecipeId = lCell.inProgressRecipe ?? 'pistol1';
      if (!hasReachablePressForRecipe(s, lid, iRec, diag)) {
        s.materials += RECIPES[iRec].materialsPerBatch;
        lCell.inProgress = false;
        lCell.progressMs = 0;
        lCell.inProgressRecipe = undefined;
        lCell.targetPressId = undefined;
        lCell.lastTargetPressId = undefined;
        dropWorkshopRawTransitsForLoader(ws, lid);
      } else if (lCell.targetPressId === id) {
        lCell.targetPressId = undefined;
      }
    }
  }

  ws.active = true;
  return { ok: true, message: `加工台已切换为「${RECIPES[recipe].name}」` };
}

export function expandWorkshopGrid(s: GameState): WorkshopOpResult {
  const ws = s.workshop;
  const cap = gridCapForLevel(s.mechanicLevel);
  if (ws.cols >= cap.cols && ws.rows >= cap.rows) {
    const nextLv = Math.min(4, s.mechanicLevel + 1);
    if (s.mechanicLevel >= 4) return { ok: false, reason: '已扩展至最大舱室尺寸（12×5）' };
    const nextCap = gridCapForLevel(nextLv);
    return { ok: false, reason: `需先晋升机械师至 ${['', 'Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ'][nextLv]} 级，方可扩舱至 ${nextCap.cols}×${nextCap.rows}` };
  }
  ws.cols = cap.cols;
  ws.rows = cap.rows;
  ws.active = true;
  return { ok: true, message: `扩展舱门已开启：当前仓位 ${ws.cols}×${ws.rows}，原布局与库存完整保留` };
}

export interface PressAutomationSummary {
  pressCount: number;
  totalSwitches: number;
  buyOnCount: number;
  sellOnCount: number;
  onCount: number;
  state: 'empty' | 'off' | 'mixed' | 'on';
  label: string;
}

/** #22：汇总全部已放置加工台的「自动买料 / 自动卖弹」有状态总控状态 */
export function getPressAutomationSummary(ws: WorkshopGridState): PressAutomationSummary {
  const presses = Object.values(ws.layout).filter((c) => c.type === 'press');
  const pressCount = presses.length;
  const totalSwitches = pressCount * 2;
  if (pressCount === 0) {
    return {
      pressCount: 0,
      totalSwitches: 0,
      buyOnCount: 0,
      sellOnCount: 0,
      onCount: 0,
      state: 'empty',
      label: '无加工台，暂不可设',
    };
  }
  const buyOnCount = presses.filter((c) => Boolean(c.autoBuyMaterials)).length;
  const sellOnCount = presses.filter((c) => Boolean(c.autoSellAmmo)).length;
  const onCount = buyOnCount + sellOnCount;
  if (onCount === 0) {
    return { pressCount, totalSwitches, buyOnCount, sellOnCount, onCount, state: 'off', label: '全部开启' };
  }
  if (onCount === totalSwitches) {
    return { pressCount, totalSwitches, buyOnCount, sellOnCount, onCount, state: 'on', label: '全部关闭' };
  }
  return {
    pressCount,
    totalSwitches,
    buyOnCount,
    sellOnCount,
    onCount,
    state: 'mixed',
    label: `已开 ${onCount}/${totalSwitches}`,
  };
}

/** RC7 #22：按加工台独立配置自动买料、自动卖弹与保留发数 */
export function setPressAutomation(
  s: GameState,
  id: string,
  patch: { autoBuyMaterials?: boolean; autoSellAmmo?: boolean; autoSellKeepRounds?: number },
): WorkshopOpResult {
  const ws = s.workshop;
  const cell = ws.layout[id];
  if (!cell || cell.type !== 'press') return { ok: false, reason: '仅加工台支持自动买料与自动卖弹配置' };
  if (patch.autoBuyMaterials !== undefined) cell.autoBuyMaterials = Boolean(patch.autoBuyMaterials);
  if (patch.autoSellAmmo !== undefined) cell.autoSellAmmo = Boolean(patch.autoSellAmmo);
  if (patch.autoSellKeepRounds !== undefined) {
    cell.autoSellKeepRounds = Math.max(0, Math.floor(patch.autoSellKeepRounds));
  }
  // 同步摘要字段（仅供兼容旧检查器，实际运行严格以单台 press 字段为准）
  const presses = Object.values(ws.layout).filter((c) => c.type === 'press');
  ws.autoBuyMaterials = presses.some((c) => Boolean(c.autoBuyMaterials));
  ws.autoSellAmmo = presses.some((c) => Boolean(c.autoSellAmmo));
  ws.active = true;
  return { ok: true, message: '该加工台自动化配置已更新' };
}

/** 兼容旧全局接口：批量同步到当前工坊全部加工台 */
export function setWorkshopAutomation(
  s: GameState,
  patch: { autoBuyMaterials?: boolean; autoSellAmmo?: boolean; autoSellKeepRounds?: number },
): WorkshopOpResult {
  const ws = s.workshop;
  if (patch.autoBuyMaterials !== undefined) ws.autoBuyMaterials = patch.autoBuyMaterials;
  if (patch.autoSellAmmo !== undefined) ws.autoSellAmmo = patch.autoSellAmmo;
  if (patch.autoSellKeepRounds !== undefined) {
    ws.autoSellKeepRounds = Math.max(0, Math.floor(patch.autoSellKeepRounds));
  }
  for (const cell of Object.values(ws.layout)) {
    if (cell.type !== 'press') continue;
    if (patch.autoBuyMaterials !== undefined) cell.autoBuyMaterials = Boolean(patch.autoBuyMaterials);
    if (patch.autoSellAmmo !== undefined) cell.autoSellAmmo = Boolean(patch.autoSellAmmo);
    if (patch.autoSellKeepRounds !== undefined) {
      cell.autoSellKeepRounds = Math.max(0, Math.floor(patch.autoSellKeepRounds));
    }
  }
  ws.active = true;
  return { ok: true, message: '工坊自动化配置已更新' };
}

/** 调整单台装料台或加工台在岗人数（0~3 人，严格受当前工坊可用总人力约束） */
export function setMachineStaff(s: GameState, id: string, target: number): WorkshopOpResult {
  const ws = s.workshop;
  const cell = ws.layout[id];
  if (!cell || (cell.type !== 'press' && cell.type !== 'loader')) {
    return { ok: false, reason: '请选择装料台或加工台' };
  }
  const desired = Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(target)));
  const snap = getWorkshopStaffSnapshot(s);
  const curEffective =
    cell.type === 'loader'
      ? (snap.loaderStaff[id] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell.staff ?? 1))))
      : (snap.pressStaff[id] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell.staff ?? 1))));

  // 检查是否可免费恢复核心技师兼顾：
  // 1) 装料台 0→1 且当前无其他装料台占用免费兼顾（且加工台在岗，或该台为首台连通装料台）
  // 2) 加工台 0→1 且当前核心技师独岗守着装料台（加工台 0 人）——恢复加工台后核心技师主岗切回加工台并免费兼顾装料台
  const canRestoreLoaderBonus =
    cell.type === 'loader' &&
    s.captain.kind !== 'contract' &&
    !snap.coreBonusLoaderId &&
    snap.diagnosis.connectedLoaderIds.includes(id) &&
    (snap.runningPressIds.length > 0 || snap.diagnosis.connectedLoaderIds[0] === id);
  const canRestorePressDual =
    cell.type === 'press' &&
    s.captain.kind !== 'contract' &&
    snap.coreSoloLoaderId !== null &&
    snap.runningPressIds.length === 0 &&
    snap.diagnosis.connectedPressIds.includes(id);

  let releaseReserved = 0;
  if (desired > curEffective) {
    let needExtra = desired - curEffective;
    if ((canRestoreLoaderBonus || canRestorePressDual) && curEffective === 0 && desired >= 1) {
      needExtra -= 1;
    }
    if (needExtra > 0 && snap.idlePersons < needExtra) {
      return {
        ok: false,
        reason: `待命人力不足：当前仅剩 ${snap.idlePersons} 名空闲人力（可先招募雇佣工或从其他机台调出）`,
      };
    }
    if (needExtra > 0) releaseReserved = needExtra;
  }
  pushWorkshopHistory(ws);
  cell.staff = desired;
  ws.active = true;
  if (cell.type === 'loader' && desired === 0) {
    dropWorkshopRawTransitsForLoader(ws, id);
  }
  if (releaseReserved > 0 && ws.reservedIdleWorkers) {
    ws.reservedIdleWorkers = Math.max(0, Math.floor(ws.reservedIdleWorkers) - releaseReserved);
  }
  // 维护玩家手动优先分配顺序：增员置顶，清零移出
  const prevPrio = Array.isArray(ws.staffPriority) ? ws.staffPriority.filter((x) => x !== id) : [];
  if (desired > curEffective) {
    ws.staffPriority = [id, ...prevPrio];
  } else if (desired === 0) {
    ws.staffPriority = prevPrio;
  }
  syncWorkshopStaffToBaseLine(s);
  const afterSnap = getWorkshopStaffSnapshot(s);
  const actualAfter =
    cell.type === 'loader'
      ? (afterSnap.loaderStaff[id] ?? desired)
      : (afterSnap.pressStaff[id] ?? desired);
  const mult = pressSpeedMultiplier(Math.max(1, actualAfter));
  const name = WORKSHOP_TILE_META[cell.type].name;
  return {
    ok: true,
    message:
      actualAfter === 0
        ? `该${name}已设为 0 人停机待命`
        : `该${name}已派驻 ${actualAfter}/${PRESS_MAX_STAFF} 人（${mult.toFixed(1)}× 速）`,
  };
}

export function adjustMachineStaff(s: GameState, id: string, delta: number): WorkshopOpResult {
  const cell = s.workshop.layout[id];
  if (!cell || (cell.type !== 'press' && cell.type !== 'loader')) {
    return { ok: false, reason: '请选择装料台或加工台' };
  }
  const snap = getWorkshopStaffSnapshot(s);
  const eff = cell.type === 'loader' ? snap.loaderStaff[id] : snap.pressStaff[id];
  const base = eff !== undefined ? eff : Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell.staff ?? 1)));
  const next = base + Math.trunc(delta);
  if (next < 0) return { ok: false, reason: `该${WORKSHOP_TILE_META[cell.type].name}当前已为 0 人` };
  if (next > PRESS_MAX_STAFF) {
    return { ok: false, reason: `单台${WORKSHOP_TILE_META[cell.type].name}最多派驻 ${PRESS_MAX_STAFF} 人` };
  }
  return setMachineStaff(s, id, next);
}

export const setPressStaff = setMachineStaff;
export const adjustPressStaff = adjustMachineStaff;
