import {
  ECONOMY,
  MINUTE_MS,
  RECIPES,
  WORKSHOP_GRID_BY_LEVEL,
  type RecipeId,
} from './config.ts';
import { getAmmoSellTierInfo, sellAmmoBatches } from './market.ts';
import { speedFactor } from './production.ts';
import type { Report } from './report.ts';
import type { GameState } from './state.ts';

export type WorkshopTileType = 'belt' | 'splitter' | 'source' | 'press' | 'bin';
/** 0: 东 →, 1: 南 ↓, 2: 西 ←, 3: 北 ↑ */
export type Dir = 0 | 1 | 2 | 3;

export const DIR_ARROWS: readonly string[] = ['→', '↓', '←', '↑'];
export const DIR_NAMES: readonly string[] = ['东', '南', '西', '北'];
export const PRESS_MAX_STAFF = 3;
/** 单台加工台 0/1/2/3 人运转速度倍率（0 人停机待命，1 人 1.0×，2 人 1.6×，3 人 2.2×） */
export const PRESS_STAFF_MULTIPLIERS: readonly number[] = [0, 1.0, 1.6, 2.2];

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
  press: { name: '加工台', detail: '接料后按所选配方加工并向箭头出料（可派驻 1~3 人加速）', cap: 8 },
  bin: { name: '收货箱', detail: '接收输送带送来的全部成品入仓（同仓共用）', cap: 4 },
};

export interface WorkshopCell {
  type: WorkshopTileType;
  dir: Dir;
  /** 仅 press 使用：单台独立配方（未解锁步枪弹前仅可选 pistol1） */
  recipe?: RecipeId;
  /** 仅 press 运行态使用：是否已领料正在加工本批 */
  inProgress?: boolean;
  /** 仅 press 使用：目标派驻人数（0~3；0=停机待命，1=1.0×，2=1.6×，3=2.2×） */
  staff?: number;
  /** 仅 press 运行态使用：本批已推进毫秒数 */
  progressMs?: number;
}

export interface WorkshopGridState {
  /** 是否由 RC4 网格工坊驱动生产（为保持旧单测零回归，newGame 默认 false，玩家端与 RC4 激活为 true） */
  active: boolean;
  cols: number;
  rows: number;
  layout: Record<string, WorkshopCell>;
  history: Record<string, WorkshopCell>[];
  autoBuyMaterials: boolean;
  autoSellAmmo: boolean;
  autoSellKeepRounds: number;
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

/** 创建默认 6×4 入门已连通工坊布局（A2 原料架 → B2 输送带 → C2 加工台(手枪弹) → D2 输送带 → E2 收货箱） */
export function createDefaultWorkshopGrid(active = false): WorkshopGridState {
  return {
    active,
    cols: 6,
    rows: 4,
    layout: {
      '0,1': { type: 'source', dir: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inProgress: false, progressMs: 0 },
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

export function pushWorkshopHistory(ws: WorkshopGridState): void {
  ws.history.push(cloneLayout(ws.layout));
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
  // 若背向以外有有效下游则按顺序输出；确保不回流到背向输入口
  return candidates.filter((d) => {
    if (d === backDir) return false;
    const nxt = nextCellId(id, d);
    if (!inBounds(ws, nxt)) return false;
    const target = ws.layout[nxt];
    if (!target || target.type === 'source') return false;
    // 防止紧邻反向输送带直接互顶死循环
    if (target.type === 'belt' && target.dir === ((d + 2) % 4)) return false;
    return true;
  });
}

export interface WorkshopDiagnosis {
  /** 已完整接通（原料架→带/分流器→加工台→带/分流器→收货箱）的加工台坐标列表 */
  connectedPressIds: string[];
  /** 每个已连通加工台的一条完整展示路径（用于包裹沿带移动动效） */
  pressPaths: Record<string, string[]>;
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

/**
 * 实时流路诊断（支持普通单线、分流器 1:2 / 1:3 并行支路与多线合流入箱）：
 * - 每段 source→press 与 press→bin 均须经过至少 1 格输送带或分流器。
 */
export function diagnoseWorkshopGrid(ws: WorkshopGridState): WorkshopDiagnosis {
  const sources = Object.entries(ws.layout)
    .filter(([, c]) => c.type === 'source')
    .map(([id]) => id)
    .sort();

  const empty: WorkshopDiagnosis = {
    connectedPressIds: [],
    pressPaths: {},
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

  // 1. 从所有原料架出发，BFS 寻找经过至少 1 格 belt/splitter 后可达的 press
  const pressUpstreamPath = new Map<string, string[]>();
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

  const queue: QueueNode[] = sources.map((id) => ({ id, path: [id], passedConveyor: false }));
  const visitedUp = new Set<string>(sources.map((s) => `${s}|0`));

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const cell = ws.layout[cur.id];
    if (!cell) continue;
    const dirs = outgoingDirs(ws, cur.id);
    for (const d of dirs) {
      const nxt = nextCellId(cur.id, d);
      if (!inBounds(ws, nxt)) continue;
      if (cur.path.includes(nxt)) continue;
      const target = ws.layout[nxt];
      if (!target) continue;
      if (target.type === 'belt' || target.type === 'splitter') {
        const key = `${nxt}|1`;
        if (!visitedUp.has(key)) {
          visitedUp.add(key);
          queue.push({ id: nxt, path: [...cur.path, nxt], passedConveyor: true });
        }
      } else if (target.type === 'press' && cur.passedConveyor) {
        if (!pressUpstreamPath.has(nxt)) {
          pressUpstreamPath.set(nxt, [...cur.path, nxt]);
        }
      }
    }
  }

  // 2. 对每个已接通上料的加工台，BFS 寻找经至少 1 格 belt/splitter 可达的 bin
  const connectedPressIds: string[] = [];
  const pressPaths: Record<string, string[]> = {};
  const connectedCells = new Set<string>();

  const candidatePresses = [...pressUpstreamPath.keys()].sort((a, b) => {
    const [ax, ay] = parseCellId(a);
    const [bx, by] = parseCellId(b);
    return ay - by || ax - bx;
  });

  for (const pid of candidatePresses) {
    const upPath = pressUpstreamPath.get(pid)!;
    const dq: QueueNode[] = [{ id: pid, path: [pid], passedConveyor: false }];
    const visitedDown = new Set<string>([`${pid}|0`]);
    let foundDown: string[] | null = null;

    while (dq.length > 0) {
      const cur = dq.shift()!;
      const dirs = outgoingDirs(ws, cur.id);
      for (const d of dirs) {
        const nxt = nextCellId(cur.id, d);
        if (!inBounds(ws, nxt)) continue;
        if (cur.path.includes(nxt)) continue;
        const target = ws.layout[nxt];
        if (!target) continue;
        if (target.type === 'belt' || target.type === 'splitter') {
          const key = `${nxt}|1`;
          if (!visitedDown.has(key)) {
            visitedDown.add(key);
            dq.push({ id: nxt, path: [...cur.path, nxt], passedConveyor: true });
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
      const fullPath = [...upPath, ...foundDown.slice(1)];
      pressPaths[pid] = fullPath;
      for (const c of fullPath) connectedCells.add(c);
    }
  }

  if (connectedPressIds.length > 0) {
    const activeSplitters = Object.entries(splitterBranches).filter(
      ([id, cnt]) => connectedCells.has(id) && cnt >= 2,
    );
    const splitNote = activeSplitters.length
      ? `（含分流器 1:${Math.max(...activeSplitters.map(([, c]) => c))} 平衡分流）`
      : '';
    return {
      connectedPressIds,
      pressPaths,
      connectedCells,
      splitterBranches,
      gap: null,
      expected: null,
      ok: true,
      hint: `已连通 ${connectedPressIds.length} 台加工台${splitNote}，通料且有人力时自动持续运转。`,
    };
  }

  // 3. 未连通时：从首个原料架顺流追踪首个断口用于斜纹金框引导
  const trace = traceFirstGap(ws, sources[0]!);
  return {
    connectedPressIds: [],
    pressPaths: {},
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
  let expected: 'press' | 'bin' = 'press';
  let conveyorCount = 0;

  while (true) {
    const at = path[path.length - 1]!;
    const from = ws.layout[at]!;
    const dir = from.dir;
    const nxt = nextCellId(at, dir);
    const label = `${cellCode(at)} ${WORKSHOP_TILE_META[from.type].name}向${DIR_NAMES[dir]}`;

    if (!inBounds(ws, nxt)) {
      return { path, gap: null, expected: null, hint: `${label}，出口朝向舱壁；可选中该格按 R 转向。` };
    }
    if (seen.has(nxt)) {
      return { path, gap: null, expected: null, hint: `${label}，回流至 ${cellCode(nxt)} 形成环线；请旋转出料口。` };
    }
    const target = ws.layout[nxt];
    if (!target) {
      return {
        path,
        gap: nxt,
        expected: 'belt',
        hint: `${label}，${cellCode(nxt)} 尚未铺带。请铺设输送带接至${WORKSHOP_TILE_META[expected].name}。`,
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
        hint: `${cellCode(at)} 与 ${cellCode(nxt)} 直接相邻；设备间须经过至少一格手铺输送带或分流器。`,
      };
    }
    if (target.type !== expected) {
      return {
        path,
        gap: null,
        expected,
        hint: `物资在 ${cellCode(nxt)} 遇到${WORKSHOP_TILE_META[target.type].name}；本段需接入${WORKSHOP_TILE_META[expected].name}。`,
      };
    }
    seen.add(nxt);
    path.push(nxt);
    if (expected === 'bin') {
      return { path, gap: null, expected: null, hint: '流水线已接通。' };
    }
    expected = 'bin';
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
  /** 每台已连通加工台实际分到的在岗人数（0..3） */
  pressStaff: Record<string, number>;
  /** 实际在岗总人数（所有运转加工台人数之和） */
  totalStaffAssigned: number;
  /** 工坊当前剩余可增派的待命总人数（含未上岗的核心技师与未出征雇佣工） */
  idlePersons: number;
  runningPressIds: string[];
  understaffedPressIds: string[];
  pausedPressIds: string[];
  /** 核心技师是否在工坊值守 */
  coreInWorkshop: boolean;
  /** 占用的雇佣工人数（总在岗人数扣除免费核心技师） */
  hiredUsedInWorkshop: number;
}

export function getWorkshopStaffSnapshot(s: GameState): WorkshopStaffSnapshot {
  const diagnosis = diagnoseWorkshopGrid(s.workshop);
  const availablePersons = workshopAvailablePersons(s);
  const validConnected = diagnosis.connectedPressIds.filter((id) => {
    const recipe = s.workshop.layout[id]?.recipe ?? 'pistol1';
    return s.learned[recipe];
  });

  const pressStaff: Record<string, number> = {};
  const runningPressIds: string[] = [];
  const understaffedPressIds: string[] = [];
  const pausedPressIds: string[] = [];
  let remaining = availablePersons;
  let totalStaffAssigned = 0;

  for (const id of validConnected) {
    const cell = s.workshop.layout[id];
    const desired = Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell?.staff ?? 1)));
    if (desired === 0) {
      pressStaff[id] = 0;
      pausedPressIds.push(id);
      continue;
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
  }

  const coreInWorkshop = s.captain.kind !== 'contract' && totalStaffAssigned > 0;
  const hiredUsedInWorkshop = Math.max(0, totalStaffAssigned - (coreInWorkshop ? 1 : 0));
  const idlePersons = Math.max(0, availablePersons - totalStaffAssigned);
  return {
    diagnosis,
    availablePersons,
    pressStaff,
    totalStaffAssigned,
    idlePersons,
    runningPressIds,
    understaffedPressIds,
    pausedPressIds,
    coreInWorkshop,
    hiredUsedInWorkshop,
  };
}

/** 同步工坊占用的雇佣人数到 base 线 staff（确保待命/制造/出征统计与遣散顺序无缝联动） */
export function syncWorkshopStaffToBaseLine(s: GameState): void {
  if (!s.workshop.active) return;
  const snap = getWorkshopStaffSnapshot(s);
  const baseLine = s.lines.find((l) => l.id === 'base');
  if (!baseLine) return;
  // 清零其他旧线 staff 并把工坊占用雇佣工记在 baseLine.staff
  for (const l of s.lines) {
    if (l.id !== 'base') l.staff = 0;
  }
  baseLine.staff = Math.min(snap.hiredUsedInWorkshop, Math.max(0, s.workers - s.deployed));
  if (s.captain.kind !== 'contract') {
    s.captain = snap.coreInWorkshop ? { kind: 'line', lineId: 'base' } : { kind: 'idle' };
  }
}

export function pressTargetMs(s: GameState, recipe: RecipeId, staffCount = 1): number {
  const baseMs = RECIPES[recipe].pressMs;
  const mult = pressSpeedMultiplier(Math.max(1, staffCount));
  return Math.max(500, Math.round((baseMs * 100) / (speedFactor(s, recipe) * mult)));
}

/** 下一次工坊加工台完工的剩余毫秒数（供 advance 事件驱动步进） */
export function nextWorkshopEventMs(s: GameState): number {
  if (!s.workshop.active) return Infinity;
  const snap = getWorkshopStaffSnapshot(s);
  let next = Infinity;
  for (const id of snap.runningPressIds) {
    const cell = s.workshop.layout[id];
    if (!cell || !cell.inProgress) continue;
    const recipe = cell.recipe ?? 'pistol1';
    const target = pressTargetMs(s, recipe, snap.pressStaff[id] ?? 1);
    const rem = Math.max(1, target - (cell.progressMs ?? 0));
    if (rem < next) next = rem;
  }
  return next;
}

function tryStartPressBatch(s: GameState, cell: WorkshopCell, report: Report): boolean {
  const recipe: RecipeId = cell.recipe ?? 'pistol1';
  if (!s.learned[recipe]) return false;
  const need = RECIPES[recipe].materialsPerBatch;
  if (s.materials < need && s.workshop.autoBuyMaterials) {
    const missing = need - s.materials;
    const cost = missing * ECONOMY.materialPrice;
    if (s.money >= cost) {
      s.money -= cost;
      s.materials += missing;
      report.autoBoughtMaterials += missing;
      report.autoSpentMoney += cost;
    }
  }
  if (s.materials < need) return false;
  s.materials -= need;
  report.materialsUsed += need;
  cell.inProgress = true;
  cell.progressMs = 0;
  return true;
}

/** 尝试为所有空闲但已连通且有人力的加工台领料开批 */
export function settleWorkshopGrid(s: GameState, report: Report): void {
  if (!s.workshop.active) return;
  syncWorkshopStaffToBaseLine(s);
  const snap = getWorkshopStaffSnapshot(s);
  for (const id of snap.runningPressIds) {
    const cell = s.workshop.layout[id];
    if (!cell || cell.inProgress) continue;
    tryStartPressBatch(s, cell, report);
  }
}

/** 推进网格工坊加工台进度、结算成品与自动卖弹 */
export function stepWorkshopGrid(s: GameState, dt: number, report: Report): void {
  if (!s.workshop.active || dt <= 0) return;
  const snap = getWorkshopStaffSnapshot(s);
  for (const id of snap.runningPressIds) {
    const cell = s.workshop.layout[id];
    if (!cell || !cell.inProgress) continue;
    const recipe: RecipeId = cell.recipe ?? 'pistol1';
    const target = pressTargetMs(s, recipe, snap.pressStaff[id] ?? 1);
    cell.progressMs = (cell.progressMs ?? 0) + dt;
    if (cell.progressMs >= target) {
      const r = RECIPES[recipe];
      cell.inProgress = false;
      cell.progressMs = 0;
      s.ammo[recipe] += r.roundsPerBatch;
      s.proficiency[recipe] += 1;
      report.batchesCompleted += 1;
      report.ammoProduced[recipe] += r.roundsPerBatch;
      if (!s.flags.firstAmmoTaskPaid) {
        s.flags.firstAmmoTaskPaid = true;
        s.money += ECONOMY.firstAmmoTaskReward;
        report.income += ECONOMY.firstAmmoTaskReward;
        report.events.push(`首批弹药完成，获得启动任务金 +${ECONOMY.firstAmmoTaskReward} 金`);
      }
      if (s.workshop.autoSellAmmo) {
        const keep = Math.max(0, s.workshop.autoSellKeepRounds);
        const excessBatches = Math.floor((s.ammo[recipe] - keep) / r.roundsPerBatch);
        if (excessBatches > 0) {
          const sold = sellAmmoBatches(s, recipe, excessBatches, s.lastRealMs);
          if (sold.ok && sold.batchesSold > 0) {
            report.income += sold.revenue;
            report.autoSoldBatches[recipe] += sold.batchesSold;
            report.autoSoldIncome += sold.revenue;
          }
        }
      }
    }
  }
}

export interface WorkshopForecast {
  roundsPerMin: Record<RecipeId, number>;
  materialsPerMin: number;
  netGoldPerMin: number;
  connectedPressCount: number;
  runningPressCount: number;
  understaffedPressCount: number;
}

/** 稳态每分钟工坊产量与净产金预览（联动离线盈利/防亏冻结判定） */
export function evaluateWorkshopForecast(s: GameState, nowRealMs?: number): WorkshopForecast {
  const snap = getWorkshopStaffSnapshot(s);
  const roundsPerMin: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };
  let materialsPerMin = 0;
  let netGoldPerMin = 0;

  for (const id of snap.runningPressIds) {
    const cell = s.workshop.layout[id];
    if (!cell) continue;
    const recipe: RecipeId = cell.recipe ?? 'pistol1';
    if (!s.learned[recipe]) continue;
    const r = RECIPES[recipe];
    const target = pressTargetMs(s, recipe, snap.pressStaff[id] ?? 1);
    const batchesPerMin = MINUTE_MS / target;
    roundsPerMin[recipe] += batchesPerMin * r.roundsPerBatch;
    materialsPerMin += batchesPerMin * r.materialsPerBatch;
    const unitPrice = getAmmoSellTierInfo(s, recipe, nowRealMs).unitPrice;
    const netPerBatch = Math.max(0, unitPrice - r.materialsPerBatch * ECONOMY.materialPrice);
    netGoldPerMin += batchesPerMin * netPerBatch;
  }

  return {
    roundsPerMin,
    materialsPerMin,
    netGoldPerMin,
    connectedPressCount: snap.diagnosis.connectedPressIds.length,
    runningPressCount: snap.runningPressIds.length,
    understaffedPressCount: snap.understaffedPressIds.length,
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

  // 同格已有输送带且当前工具为输送带（非搬移）→ 原地改向
  if (!movingFrom && type === 'belt' && existing?.type === 'belt') {
    if (existing.dir === dir) return { ok: true, message: `${cellCode(id)} 已是同向输送带` };
    pushWorkshopHistory(ws);
    existing.dir = dir;
    ws.active = true;
    syncWorkshopStaffToBaseLine(s);
    return { ok: true, message: `${cellCode(id)} 输送带已转向${DIR_NAMES[dir]}` };
  }

  if (existing && id !== movingFrom) {
    return { ok: false, reason: `${cellCode(id)} 已有${WORKSHOP_TILE_META[existing.type].name}` };
  }
  if (!movingFrom && remainingQuota(ws, type) <= 0) {
    return { ok: false, reason: `${WORKSHOP_TILE_META[type].name}已全部装入舱内` };
  }

  pushWorkshopHistory(ws);
  let prevRecipe: RecipeId = 'pistol1';
  let prevStaff: number | undefined;
  let prevInProgress = false;
  let prevProgressMs = 0;
  if (movingFrom && ws.layout[movingFrom]) {
    const src = ws.layout[movingFrom]!;
    prevRecipe = src.recipe ?? 'pistol1';
    prevStaff = src.staff;
    prevInProgress = Boolean(src.inProgress);
    prevProgressMs = src.progressMs ?? 0;
    delete ws.layout[movingFrom];
  }
  const initialStaff =
    prevStaff !== undefined ? Math.max(0, Math.min(PRESS_MAX_STAFF, prevStaff)) : 1;
  ws.layout[id] =
    type === 'press'
      ? {
          type: 'press',
          dir,
          recipe: s.learned[prevRecipe] ? prevRecipe : 'pistol1',
          staff: initialStaff,
          inProgress: prevInProgress,
          progressMs: prevProgressMs,
        }
      : { type, dir };
  ws.active = true;
  syncWorkshopStaffToBaseLine(s);
  return { ok: true, message: `${WORKSHOP_TILE_META[type].name}已放置在 ${cellCode(id)}` };
}

export function rotateWorkshopCell(s: GameState, id: string, dir?: Dir): WorkshopOpResult {
  const ws = s.workshop;
  const cell = ws.layout[id];
  if (!cell) return { ok: false, reason: '未选中设备' };
  if (cell.type === 'bin') return { ok: false, reason: '收货箱四向收货，无需转向' };
  const nextDir = (dir !== undefined ? dir : ((cell.dir + 1) % 4)) as Dir;
  if (cell.dir === nextDir) return { ok: true, message: `${cellCode(id)} 已朝向${DIR_NAMES[nextDir]}` };
  pushWorkshopHistory(ws);
  cell.dir = nextDir;
  ws.active = true;
  syncWorkshopStaffToBaseLine(s);
  return { ok: true, message: `${cellCode(id)} 出料口已转向${DIR_NAMES[nextDir]}` };
}

export function removeWorkshopCell(s: GameState, id: string): WorkshopOpResult {
  const ws = s.workshop;
  const cell = ws.layout[id];
  if (!cell) return { ok: false, reason: '该格为空' };
  pushWorkshopHistory(ws);
  delete ws.layout[id];
  ws.active = true;
  syncWorkshopStaffToBaseLine(s);
  return { ok: true, message: `${cellCode(id)} ${WORKSHOP_TILE_META[cell.type].name}已收回` };
}

export function undoWorkshopLayout(s: GameState): WorkshopOpResult {
  const ws = s.workshop;
  const prev = ws.history.pop();
  if (!prev) return { ok: false, reason: '没有可撤销的布局记录' };
  ws.layout = prev;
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
  cell.recipe = recipe;
  cell.inProgress = false;
  cell.progressMs = 0;
  ws.active = true;
  return { ok: true, message: `${cellCode(id)} 加工台已切换为「${RECIPES[recipe].name}」` };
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
  ws.active = true;
  return { ok: true, message: '工坊自动化配置已更新' };
}


/** 调整单台加工台在岗人数（0~3 人，严格受当前工坊可用总人力约束） */
export function setPressStaff(s: GameState, id: string, target: number): WorkshopOpResult {
  const ws = s.workshop;
  const cell = ws.layout[id];
  if (!cell || cell.type !== 'press') return { ok: false, reason: '请选择加工台' };
  const desired = Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(target)));
  const snap = getWorkshopStaffSnapshot(s);
  const curEffective = snap.pressStaff[id] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell.staff ?? 1)));
  if (desired > curEffective) {
    const needExtra = desired - curEffective;
    if (snap.idlePersons < needExtra) {
      return { ok: false, reason: `待命人力不足：当前仅剩 ${snap.idlePersons} 名空闲人力（可先招募雇佣工或从其他台调出）` };
    }
  }
  pushWorkshopHistory(ws);
  cell.staff = desired;
  ws.active = true;
  syncWorkshopStaffToBaseLine(s);
  const mult = pressSpeedMultiplier(desired);
  return {
    ok: true,
    message:
      desired === 0
        ? '该加工台已设为 0 人停机待命'
        : `该加工台已派驻 ${desired}/${PRESS_MAX_STAFF} 人（${mult.toFixed(1)}× 速）`,
  };
}

export function adjustPressStaff(s: GameState, id: string, delta: number): WorkshopOpResult {
  const cell = s.workshop.layout[id];
  if (!cell || cell.type !== 'press') return { ok: false, reason: '请选择加工台' };
  const snap = getWorkshopStaffSnapshot(s);
  const base = snap.pressStaff[id] !== undefined ? snap.pressStaff[id]! : Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell.staff ?? 1)));
  const next = base + Math.trunc(delta);
  if (next < 0) return { ok: false, reason: '该加工台当前已为 0 人' };
  if (next > PRESS_MAX_STAFF) return { ok: false, reason: `单台加工台最多派驻 ${PRESS_MAX_STAFF} 人` };
  return setPressStaff(s, id, next);
}
