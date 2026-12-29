import {
  ECONOMY,
  MAP_TILE_IDS,
  RECIPES,
  WORKBENCH,
} from './config.ts';
import { evaluateMapDispatchReadiness } from './loadout.ts';
import { type GameState } from './state.ts';
import {
  BELT_RAW_QUEUE_CAP,
  rawQueueSlotTarget as gridRawQueueSlotTarget,
  DIR_DELTAS,
  PRESS_BUFFER_CAP,
  diagnoseSplitterCell,
  evaluateWorkshopBalance,
  getWorkshopStaffSnapshot,
  gridCapForLevel,
  inBounds,
  loaderTargetMs,
  nextCellId,
  outgoingDirs,
  parseCellId,
  parseRawQueuePathKey,
  rawQueuePathKey,
  type Dir,
  type WorkshopFlowEvent,
  type WorkshopGridState,
  type WorkshopTileType,
} from './workshopGrid.ts';
import { findTile } from './world.ts';

export const TILE_UNIT = 166;
export const HALF_TILE = TILE_UNIT / 2; // 83

const DIR_ANGLES: readonly number[] = [0, Math.PI / 2, Math.PI, -Math.PI / 2];

export function oppositeDir(d: Dir): Dir {
  return ((d + 2) % 4) as Dir;
}

export function dirToAngle(d: Dir): number {
  return DIR_ANGLES[d]!;
}

/** 预览 17 相同的缓和 90° 弯道弧长查找表（单位半径 r=1，blend=0.16，起止切线严格对齐坐标轴） */
const BLEND_STEPS = 120;
const BLEND_RATIO = 0.16;
const QUARTER_TABLE: Array<[number, number, number]> = (() => {
  const f = (u: number): number =>
    u < BLEND_RATIO
      ? (u * u) / (2 * BLEND_RATIO * (1 - BLEND_RATIO))
      : u > 1 - BLEND_RATIO
        ? 1 - f(1 - u)
        : (u - BLEND_RATIO / 2) / (1 - BLEND_RATIO);
  const half = Math.PI / 2;
  const ang = (u: number): number => f(u) * half; // 0 -> pi/2
  let x = 0;
  let y = 0;
  const raw: Array<[number, number, number]> = [[0, 0, 0]];
  for (let i = 1; i <= BLEND_STEPS; i++) {
    const q = ang((i - 0.5) / BLEND_STEPS);
    x += Math.cos(q);
    y += Math.sin(q);
    raw.push([x, y, ang(i / BLEND_STEPS)]);
  }
  // 归一化使终点精确落在 (1, 1)
  const scale = 1 / x;
  return raw.map(([px, py, a]) => [px * scale, py * scale, a]);
})();

/** 单位半径缓和 90° 弧长（约 1.5708 * 1.0005 ≈ 1.572，当 R=83 时弧长 ≈ 130.5） */
const QUARTER_ARC_UNIT_LEN = (() => {
  let acc = 0;
  for (let i = 1; i < QUARTER_TABLE.length; i++) {
    const [x0, y0] = QUARTER_TABLE[i - 1]!;
    const [x1, y1] = QUARTER_TABLE[i]!;
    acc += Math.hypot(x1 - x0, y1 - y0);
  }
  return acc;
})();

export interface BeltSample {
  x: number;
  y: number;
  angle: number;
}

export interface StraightSegment {
  kind: 'straight';
  cellId: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  angle: number;
  length: number;
  sStart: number;
}

export interface CurveSegment {
  kind: 'curve';
  cellId: string;
  /** 入口中点（166 格空间） */
  entryX: number;
  entryY: number;
  /** 进入格时的行进方向角 */
  entryAngle: number;
  /** +1 顺时针右转，-1 逆时针左转 */
  turnSign: 1 | -1;
  /** 曲率半径（166 格空间，严格 <= HALF_TILE = 83，确保永不越格） */
  radius: number;
  /** 入口前直段（若 radius < HALF_TILE） */
  leadIn: number;
  /** 出口后直段（若 radius < HALF_TILE） */
  leadOut: number;
  arcLength: number;
  length: number;
  sStart: number;
}

export type BeltSegment = StraightSegment | CurveSegment;

export interface BeltChain {
  id: string;
  cellIds: string[];
  segments: BeltSegment[];
  totalLength: number;
  /** 链条起点/终点是否贴靠设备或分流器套口 */
  startsAtPort: boolean;
  endsAtPort: boolean;
  /** 链条所承载的货物品类提示 */
  cargoKind: 'ingot' | 'semi' | 'rounds';
  /** 是否处于停机/未连通/堵料停滞态 */
  halted: boolean;
  /** 速度倍率（1.0 为基准） */
  speedScale: number;
}

export interface CouplerSpec {
  cellId: string;
  x: number;
  y: number;
  angle: number;
  machineType: Exclude<WorkshopTileType, 'belt'>;
}

export interface SplitterOutletVisual {
  dir: Dir;
  connected: boolean;
  /** 下游是否至少有 1 台可接料（在线且非全部停机/未连通） */
  receivable: boolean;
}

export interface SplitterVisualSpec {
  cellId: string;
  x: number;
  y: number;
  dir: Dir;
  inletDir: Dir;
  outlets: SplitterOutletVisual[];
}

export interface WorkshopVisualGraph {
  chains: BeltChain[];
  couplers: CouplerSpec[];
  splitters: SplitterVisualSpec[];
}

function sampleSegment(seg: BeltSegment, localS: number): BeltSample {
  const s = Math.max(0, Math.min(seg.length, localS));
  if (seg.kind === 'straight') {
    const t = seg.length > 0 ? s / seg.length : 0;
    return {
      x: seg.x0 + (seg.x1 - seg.x0) * t,
      y: seg.y0 + (seg.y1 - seg.y0) * t,
      angle: seg.angle,
    };
  }
  const cos0 = Math.cos(seg.entryAngle);
  const sin0 = Math.sin(seg.entryAngle);
  const nx = -sin0 * seg.turnSign;
  const ny = cos0 * seg.turnSign;

  if (s <= seg.leadIn) {
    return {
      x: seg.entryX + cos0 * s,
      y: seg.entryY + sin0 * s,
      angle: seg.entryAngle,
    };
  }
  if (s >= seg.leadIn + seg.arcLength) {
    const rem = s - seg.leadIn - seg.arcLength;
    const endAngle = seg.entryAngle + seg.turnSign * (Math.PI / 2);
    const ex = seg.entryX + cos0 * (seg.leadIn + seg.radius) + nx * seg.radius;
    const ey = seg.entryY + sin0 * (seg.leadIn + seg.radius) + ny * seg.radius;
    return {
      x: ex + Math.cos(endAngle) * rem,
      y: ey + Math.sin(endAngle) * rem,
      angle: endAngle,
    };
  }
  const uNorm = seg.arcLength > 0 ? (s - seg.leadIn) / seg.arcLength : 0;
  const idxF = uNorm * BLEND_STEPS;
  const idx = Math.min(BLEND_STEPS - 1, Math.floor(idxF));
  const frac = idxF - idx;
  const p0 = QUARTER_TABLE[idx]!;
  const p1 = QUARTER_TABLE[idx + 1]!;
  const lx = (p0[0] + (p1[0] - p0[0]) * frac) * seg.radius;
  const ly = (p0[1] + (p1[1] - p0[1]) * frac) * seg.radius;
  const la = p0[2] + (p1[2] - p0[2]) * frac;

  const baseX = seg.entryX + cos0 * seg.leadIn;
  const baseY = seg.entryY + sin0 * seg.leadIn;
  return {
    x: baseX + cos0 * lx + nx * ly,
    y: baseY + sin0 * lx + ny * ly,
    angle: seg.entryAngle + seg.turnSign * la,
  };
}

/** 沿任意自由布线链条按累计弧长 s 采样世界坐标（166 格空间）与切线角 */
export function sampleBeltChain(chain: BeltChain, s: number): BeltSample {
  if (chain.segments.length === 0) return { x: 0, y: 0, angle: 0 };
  const clamped = Math.max(0, Math.min(chain.totalLength, s));
  for (let i = 0; i < chain.segments.length; i++) {
    const seg = chain.segments[i]!;
    if (clamped <= seg.sStart + seg.length || i === chain.segments.length - 1) {
      return sampleSegment(seg, clamped - seg.sStart);
    }
  }
  const last = chain.segments[chain.segments.length - 1]!;
  return sampleSegment(last, last.length);
}

/** 查询所有向 id 格供料的相邻格方向（返回进入该格时的来向：从哪个邻居来） */
function incomingFeederDirs(ws: WorkshopGridState, id: string): Dir[] {
  const cell = ws.layout[id];
  if (!cell) return [];
  const res: Dir[] = [];
  for (let d = 0 as Dir; d < 4; d = (d + 1) as Dir) {
    if (cell.type === 'belt' && d === cell.dir) continue;
    const nbId = nextCellId(id, d);
    if (!inBounds(ws, nbId)) continue;
    const nb = ws.layout[nbId];
    if (!nb || nb.type === 'bin') continue;
    const outs = outgoingDirs(ws, nbId);
    if (outs.includes(oppositeDir(d))) {
      res.push(d);
    }
  }
  return res;
}

/** 构造单格输送带（直行或 90° 缓和弯道）几何段，供履带可视化与货物路径采样严格共享同一中心线 */
function buildBeltCellSegment(
  ws: WorkshopGridState | undefined,
  cid: string,
  inTravel: Dir,
  outDir: Dir,
  sStart: number,
  fallbackTight?: { prevIsPort: boolean; nextIsPort: boolean },
): BeltSegment {
  const [cx, cy] = parseCellId(cid);
  const centerX = (cx + 0.5) * TILE_UNIT;
  const centerY = (cy + 0.5) * TILE_UNIT;
  const [idx, idy] = DIR_DELTAS[inTravel]!;
  const [odx, ody] = DIR_DELTAS[outDir]!;
  const entryX = centerX - idx * HALF_TILE;
  const entryY = centerY - idy * HALF_TILE;
  const exitX = centerX + odx * HALF_TILE;
  const exitY = centerY + ody * HALF_TILE;

  if (inTravel === outDir) {
    return {
      kind: 'straight',
      cellId: cid,
      x0: entryX,
      y0: entryY,
      x1: exitX,
      y1: exitY,
      angle: dirToAngle(outDir),
      length: TILE_UNIT,
      sStart,
    };
  }

  const turnSign: 1 | -1 = ((inTravel + 1) % 4) === outDir ? 1 : -1;
  const prevId = nextCellId(cid, oppositeDir(inTravel));
  const nextId = nextCellId(cid, outDir);
  const prevCell = ws && inBounds(ws, prevId) ? ws.layout[prevId] : undefined;
  const nextCell = ws && inBounds(ws, nextId) ? ws.layout[nextId] : undefined;
  const prevIsPort = ws
    ? Boolean(prevCell && prevCell.type !== 'belt')
    : Boolean(fallbackTight?.prevIsPort);
  const nextIsPort = ws
    ? Boolean(nextCell && nextCell.type !== 'belt')
    : Boolean(fallbackTight?.nextIsPort);
  const tight = prevIsPort || nextIsPort;
  const radius = tight ? 72 : HALF_TILE;
  const lead = HALF_TILE - radius;
  const arcLength = radius * QUARTER_ARC_UNIT_LEN;
  const length = lead + arcLength + lead;
  return {
    kind: 'curve',
    cellId: cid,
    entryX,
    entryY,
    entryAngle: dirToAngle(inTravel),
    turnSign,
    radius,
    leadIn: lead,
    leadOut: lead,
    arcLength,
    length,
    sStart,
  };
}

/** 判定单格输送带的进入行进方向（与 cell.dir 相同=直行，±90°=弯道） */
function resolveBeltEntryTravelDir(ws: WorkshopGridState, id: string): Dir {
  const cell = ws.layout[id];
  if (!cell || cell.type !== 'belt') return 0;
  const outDir = cell.dir;
  const backDir = oppositeDir(outDir);
  const feeders = incomingFeederDirs(ws, id);
  // 若正后方有来料，优先直行
  if (feeders.includes(backDir)) return outDir;
  // 若侧向有来料，取首个侧向来料形成 90° 平滑弯道
  const side = feeders.find((d) => d !== backDir && d !== outDir);
  if (side !== undefined) return oppositeDir(side);
  return outDir;
}

/** 检查分流器某个出口下游是否连通且存在至少一台在线可运行加工台/收货箱/装料台 */
function isOutletReceivable(
  ws: WorkshopGridState,
  splitterId: string,
  dir: Dir,
  runningPressSet: Set<string>,
  runningLoaderSet: Set<string>,
): boolean {
  const start = nextCellId(splitterId, dir);
  if (!inBounds(ws, start)) return false;
  const first = ws.layout[start];
  if (!first || first.type === 'source') return false;
  if (first.type === 'belt' && first.dir === oppositeDir(dir)) return false;

  const q: string[] = [start];
  const seen = new Set<string>([splitterId, start]);
  while (q.length > 0) {
    const cur = q.shift()!;
    const c = ws.layout[cur];
    if (!c) continue;
    if (c.type === 'press') {
      const full = Math.max(0, Math.floor(c.inputBuffer ?? 0)) >= PRESS_BUFFER_CAP;
      if (runningPressSet.has(cur) && !full) return true;
      continue;
    }
    if (c.type === 'loader') {
      if (runningLoaderSet.has(cur)) return true;
      continue;
    }
    if (c.type === 'bin') return true;
    if (c.type === 'belt' || c.type === 'splitter') {
      for (const od of outgoingDirs(ws, cur)) {
        const nxt = nextCellId(cur, od);
        if (!inBounds(ws, nxt) || seen.has(nxt)) continue;
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  return false;
}

/** 检查某条履带链下游是否可达至少一台在岗可运行的消费机台（杜绝无人支路持续绘制假运货） */
function hasActiveDownstream(
  ws: WorkshopGridState,
  startId: string,
  fromId: string,
  runningPressSet: Set<string>,
  runningLoaderSet: Set<string>,
): boolean {
  if (!inBounds(ws, startId)) return false;
  const q: string[] = [startId];
  const seen = new Set<string>([fromId, startId]);
  while (q.length > 0) {
    const cur = q.shift()!;
    const c = ws.layout[cur];
    if (!c) continue;
    if (c.type === 'press') {
      if (runningPressSet.has(cur)) return true;
      continue;
    }
    if (c.type === 'loader') {
      if (runningLoaderSet.has(cur)) return true;
      continue;
    }
    if (c.type === 'bin') return true;
    if (c.type === 'belt' || c.type === 'splitter') {
      for (const od of outgoingDirs(ws, cur)) {
        const nxt = nextCellId(cur, od);
        if (!inBounds(ws, nxt) || seen.has(nxt)) continue;
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  return false;
}

/** 检查某条履带链上游是否可达至少一台在岗供料机台（原料架 / 在岗装料台 / 在岗加工台） */
function hasActiveUpstream(
  ws: WorkshopGridState,
  startId: string,
  toId: string,
  runningPressSet: Set<string>,
  runningLoaderSet: Set<string>,
): boolean {
  if (!inBounds(ws, startId)) return false;
  const q: string[] = [startId];
  const seen = new Set<string>([toId, startId]);
  while (q.length > 0) {
    const cur = q.shift()!;
    const c = ws.layout[cur];
    if (!c) continue;
    if (c.type === 'source') return true;
    if (c.type === 'loader') {
      if (runningLoaderSet.has(cur)) return true;
      continue;
    }
    if (c.type === 'press') {
      if (runningPressSet.has(cur)) return true;
      continue;
    }
    if (c.type === 'belt' || c.type === 'splitter') {
      for (const d of incomingFeederDirs(ws, cur)) {
        const prev = nextCellId(cur, d);
        if (!inBounds(ws, prev) || seen.has(prev)) continue;
        seen.add(prev);
        q.push(prev);
      }
    }
  }
  return false;
}

/** 构造整张工坊的连续履带链、套口与分流器渲染图（支持任意自由布线、贴边直角、连续反弯与短接头） */
export function buildBeltVisualGraph(
  ws: WorkshopGridState,
  opts?: {
    runningLoaderIds?: Set<string>;
    runningPressIds?: Set<string>;
    connectedCells?: Set<string>;
    halted?: boolean;
  },
): WorkshopVisualGraph {
  const runningLoaders = opts?.runningLoaderIds ?? new Set<string>();
  const runningPresses = opts?.runningPressIds ?? new Set<string>();
  const connected = opts?.connectedCells ?? new Set<string>();
  const globalHalt = Boolean(opts?.halted);

  const beltIds = Object.entries(ws.layout)
    .filter(([, c]) => c.type === 'belt')
    .map(([id]) => id)
    .sort((a, b) => {
      const [ax, ay] = parseCellId(a);
      const [bx, by] = parseCellId(b);
      return ay - by || ax - bx;
    });

  // 计算每格输送带的唯一前驱（同链连接）
  const beltEntryDir = new Map<string, Dir>();
  const prevBeltOf = new Map<string, string>();
  const nextBeltOf = new Map<string, string>();
  for (const id of beltIds) {
    const entryTravel = resolveBeltEntryTravelDir(ws, id);
    beltEntryDir.set(id, entryTravel);
    const fromNeighborDir = oppositeDir(entryTravel);
    const nbId = nextCellId(id, fromNeighborDir);
    const nb = inBounds(ws, nbId) ? ws.layout[nbId] : undefined;
    if (nb && nb.type === 'belt' && nb.dir === entryTravel && !nextBeltOf.has(nbId)) {
      prevBeltOf.set(id, nbId);
      nextBeltOf.set(nbId, id);
    }
  }

  // 从所有链首（无前驱输送带）出发拼接连续 BeltChain；同时覆盖纯闭环输送带
  const visited = new Set<string>();
  const rawChains: string[][] = [];

  for (const id of beltIds) {
    if (visited.has(id) || prevBeltOf.has(id)) continue;
    const seq: string[] = [];
    let cur: string | undefined = id;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      seq.push(cur);
      cur = nextBeltOf.get(cur);
    }
    if (seq.length > 0) rawChains.push(seq);
  }
  // 孤立环线兜底
  for (const id of beltIds) {
    if (visited.has(id)) continue;
    const seq: string[] = [];
    let cur: string | undefined = id;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      seq.push(cur);
      cur = nextBeltOf.get(cur);
    }
    if (seq.length > 0) rawChains.push(seq);
  }

  const chains: BeltChain[] = [];
  for (const seq of rawChains) {
    const firstId = seq[0]!;
    const lastId = seq[seq.length - 1]!;
    const firstEntryTravel = beltEntryDir.get(firstId)!;
    const upstreamId = nextCellId(firstId, oppositeDir(firstEntryTravel));
    const upstreamCell = inBounds(ws, upstreamId) ? ws.layout[upstreamId] : undefined;
    const startsAtPort = Boolean(
      upstreamCell &&
        upstreamCell.type !== 'belt' &&
        upstreamCell.type !== 'bin' &&
        outgoingDirs(ws, upstreamId).includes(firstEntryTravel),
    );

    const lastOutDir = ws.layout[lastId]!.dir;
    const downstreamId = nextCellId(lastId, lastOutDir);
    const downstreamCell = inBounds(ws, downstreamId) ? ws.layout[downstreamId] : undefined;
    const endsAtPort = Boolean(
      downstreamCell &&
        downstreamCell.type !== 'belt' &&
        downstreamCell.type !== 'source',
    );

    // 推断链条货物品类（source→loader 为原料锭，loader→press 为半成品，press→bin 为成品弹药箱）
    let cargoKind: 'ingot' | 'semi' | 'rounds' = 'ingot';
    if (upstreamCell?.type === 'press' || downstreamCell?.type === 'bin') {
      cargoKind = 'rounds';
    } else if (upstreamCell?.type === 'loader' || downstreamCell?.type === 'press') {
      cargoKind = 'semi';
    }

    const segments: BeltSegment[] = [];
    let sAcc = 0;

    for (let i = 0; i < seq.length; i++) {
      const cid = seq[i]!;
      const cell = ws.layout[cid]!;
      const inTravel = beltEntryDir.get(cid)!;
      const outDir = cell.dir;
      const seg = buildBeltCellSegment(ws, cid, inTravel, outDir, sAcc);
      segments.push(seg);
      sAcc += seg.length;
    }

    const anyConnected = seq.some((cid) => connected.has(cid));
    const hasStaffFilter = Boolean(opts?.runningPressIds || opts?.runningLoaderIds);
    const activeUp = !hasStaffFilter || hasActiveUpstream(ws, upstreamId, firstId, runningPresses, runningLoaders);
    const activeDown = !hasStaffFilter || hasActiveDownstream(ws, downstreamId, lastId, runningPresses, runningLoaders);
    const chainHalted = globalHalt || (connected.size > 0 && !anyConnected) || !activeUp || !activeDown;

    chains.push({
      id: `${firstId}->${lastId}`,
      cellIds: seq,
      segments,
      totalLength: sAcc,
      startsAtPort,
      endsAtPort,
      cargoKind,
      halted: chainHalted,
      speedScale: 1,
    });
  }

  // 汇流格支轨：为每一个额外指向该输送带格的邻格入口生成对应弯道/直带可见轨道，
  // 与 buildCellPathSegments 共享 buildBeltCellSegment 中心线几何（零偏离、零切线差）
  const hasStaffFilter = Boolean(opts?.runningPressIds || opts?.runningLoaderIds);
  for (const cid of beltIds) {
    const cell = ws.layout[cid]!;
    const primaryInTravel = beltEntryDir.get(cid)!;
    const outDir = cell.dir;
    const feeders = incomingFeederDirs(ws, cid);
    if (feeders.length <= 1) continue;

    const downstreamId = nextCellId(cid, outDir);
    const downstreamCell = inBounds(ws, downstreamId) ? ws.layout[downstreamId] : undefined;
    const endsAtPort = Boolean(
      downstreamCell &&
        downstreamCell.type !== 'belt' &&
        downstreamCell.type !== 'source',
    );
    const activeDown = !hasStaffFilter || hasActiveDownstream(ws, downstreamId, cid, runningPresses, runningLoaders);

    for (const fromDir of feeders) {
      const inTravel = oppositeDir(fromDir);
      if (inTravel === primaryInTravel) continue;
      const upstreamId = nextCellId(cid, fromDir);
      const upstreamCell = inBounds(ws, upstreamId) ? ws.layout[upstreamId] : undefined;
      const startsAtPort = Boolean(
        upstreamCell &&
          upstreamCell.type !== 'belt' &&
          upstreamCell.type !== 'bin' &&
          outgoingDirs(ws, upstreamId).includes(inTravel),
      );

      let cargoKind: 'ingot' | 'semi' | 'rounds' = 'ingot';
      if (upstreamCell?.type === 'press' || downstreamCell?.type === 'bin') {
        cargoKind = 'rounds';
      } else if (upstreamCell?.type === 'loader' || downstreamCell?.type === 'press') {
        cargoKind = 'semi';
      }

      const seg = buildBeltCellSegment(ws, cid, inTravel, outDir, 0);
      const branchConnected = connected.has(cid) && connected.has(upstreamId);
      const activeUp = !hasStaffFilter || hasActiveUpstream(ws, upstreamId, cid, runningPresses, runningLoaders);
      const branchHalted = globalHalt || (connected.size > 0 && !branchConnected) || !activeUp || !activeDown;

      chains.push({
        id: `${cid}:merge:${inTravel}->${outDir}`,
        cellIds: [cid],
        segments: [seg],
        totalLength: seg.length,
        startsAtPort,
        endsAtPort,
        cargoKind,
        halted: branchHalted,
        speedScale: 1,
      });
    }
  }

  // 构建所有设备与分流器的套口（coupler）及分流器描述
  const couplers: CouplerSpec[] = [];
  const splitters: SplitterVisualSpec[] = [];

  for (const [id, cell] of Object.entries(ws.layout)) {
    if (cell.type === 'belt') continue;
    const [cx, cy] = parseCellId(id);
    const x = (cx + 0.5) * TILE_UNIT;
    const y = (cy + 0.5) * TILE_UNIT;

    const portDirs = new Set<Dir>();
    // 出口方向有相连的输送带或分流器
    for (const d of outgoingDirs(ws, id)) {
      const nxt = nextCellId(id, d);
      if (!inBounds(ws, nxt)) continue;
      const target = ws.layout[nxt];
      if (target && (target.type === 'belt' || target.type === 'splitter')) {
        portDirs.add(d);
      }
    }
    // 入口方向有向本设备输料的输送带或分流器
    for (const d of incomingFeederDirs(ws, id)) {
      const nb = ws.layout[nextCellId(id, d)];
      if (nb && (nb.type === 'belt' || nb.type === 'splitter')) {
        portDirs.add(d);
      }
    }

    for (const d of portDirs) {
      couplers.push({
        cellId: id,
        x,
        y,
        angle: dirToAngle(d),
        machineType: cell.type,
      });
    }

    if (cell.type === 'splitter') {
      const diag = diagnoseSplitterCell(ws, id);
      const connSet = new Set(diag?.connectedOutlets.map((o) => o.dir) ?? []);
      const inletDir = oppositeDir(cell.dir);
      const outletDirs: Dir[] = [cell.dir, ((cell.dir + 1) % 4) as Dir, ((cell.dir + 3) % 4) as Dir];
      splitters.push({
        cellId: id,
        x,
        y,
        dir: cell.dir,
        inletDir,
        outlets: outletDirs.map((d) => ({
          dir: d,
          connected: connSet.has(d),
          receivable: connSet.has(d) && isOutletReceivable(ws, id, d, runningPresses, runningLoaders),
        })),
      });
    }
  }

  return { chains, couplers, splitters };
}

/** 沿真实布局查找到达目标的最短有效输送路径（供真实分配/到达事件驱动分流器出口亮灯） */
export function findConnectedCellPath(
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

/** 根据一条真实流路提取途经分流器及对应出口方向（用于驱动过料灯短暂亮起） */
export function extractSplitterPassesOnPath(
  ws: WorkshopGridState,
  path: string[],
): Array<{ splitterId: string; outDir: Dir }> {
  const out: Array<{ splitterId: string; outDir: Dir }> = [];
  for (let i = 0; i < path.length - 1; i++) {
    const id = path[i]!;
    const nxt = path[i + 1]!;
    const cell = ws.layout[id];
    if (!cell || cell.type !== 'splitter') continue;
    const [x0, y0] = parseCellId(id);
    const [x1, y1] = parseCellId(nxt);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dirIdx = DIR_DELTAS.findIndex(([ox, oy]) => ox === dx && oy === dy);
    if (dirIdx >= 0) {
      out.push({ splitterId: id, outDir: dirIdx as Dir });
    }
  }
  return out;
}

/** 沿真实布局查找任意原料架（或指定原料架）通往指定装料台的最短有效输送路径（仅在真实扣料启批时驱动原料箱） */
export function findConnectedPathFromSource(
  ws: WorkshopGridState,
  loaderId: string,
  preferredSourceId?: string,
): string[] | null {
  const sources = preferredSourceId
    ? ws.layout[preferredSourceId]?.type === 'source'
      ? [preferredSourceId]
      : []
    : Object.entries(ws.layout)
        .filter(([, c]) => c.type === 'source')
        .map(([id]) => id)
        .sort();
  if (sources.length === 0) return null;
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

/** 沿真实布局查找加工台通往最近收货箱的有效输送路径（仅在加工台实际完工产弹时驱动成品货物） */
export function findConnectedPathToBin(
  ws: WorkshopGridState,
  pressId: string,
): string[] | null {
  const q: Array<{ id: string; path: string[] }> = [{ id: pressId, path: [pressId] }];
  const seen = new Set<string>([pressId]);
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const d of outgoingDirs(ws, cur.id)) {
      const nxt = nextCellId(cur.id, d);
      if (!inBounds(ws, nxt) || seen.has(nxt)) continue;
      const cell = ws.layout[nxt];
      if (!cell) continue;
      if (cell.type === 'bin') return [...cur.path, nxt];
      if (cell.type === 'belt' || cell.type === 'splitter') {
        seen.add(nxt);
        q.push({ id: nxt, path: [...cur.path, nxt] });
      }
    }
  }
  return null;
}

/** 判断网格路径上相邻两格的行进方向（0=E, 1=S, 2=W, 3=N），非正交相邻返回 null */
function stepDirBetween(fromId: string, toId: string): Dir | null {
  const [x0, y0] = parseCellId(fromId);
  const [x1, y1] = parseCellId(toId);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const idx = DIR_DELTAS.findIndex(([ox, oy]) => ox === dx && oy === dy);
  return idx >= 0 ? (idx as Dir) : null;
}

/**
 * 将网格单元路径转换为与 buildBeltVisualGraph 完全同几何的连续段列（直段 + 90° 缓和弯道圆弧）：
 * - 中间每个弯道格严格采用与履带渲染一致的 QUARTER_TABLE / radius / leadIn / leadOut / turnSign；
 * - 覆盖全部 8 种转向（N→E, N→W, S→E, S→W, E→N, E→S, W→N, W→S），中心线偏离为 0，切线连续无 90° 跳变。
 */
export function buildCellPathSegments(
  path: readonly string[],
  ws?: WorkshopGridState,
): { segments: BeltSegment[]; totalLength: number } {
  if (path.length < 2) return { segments: [], totalLength: 0 };
  const segments: BeltSegment[] = [];
  let sAcc = 0;

  // 起点机台出口短直段（从套口内侧 28 单位滑出至格边中点）
  const firstDir = stepDirBetween(path[0]!, path[1]!);
  if (firstDir !== null) {
    const [fx, fy] = parseCellId(path[0]!);
    const [dx, dy] = DIR_DELTAS[firstDir]!;
    const cx = (fx + 0.5) * TILE_UNIT;
    const cy = (fy + 0.5) * TILE_UNIT;
    const stub = 28;
    segments.push({
      kind: 'straight',
      cellId: path[0]!,
      x0: cx + dx * (HALF_TILE - stub),
      y0: cy + dy * (HALF_TILE - stub),
      x1: cx + dx * HALF_TILE,
      y1: cy + dy * HALF_TILE,
      angle: dirToAngle(firstDir),
      length: stub,
      sStart: sAcc,
    });
    sAcc += stub;
  }

  // 中间每个网格单元（输送带或分流器）
  for (let i = 1; i < path.length - 1; i++) {
    const prevId = path[i - 1]!;
    const cid = path[i]!;
    const nextId = path[i + 1]!;
    const inTravel = stepDirBetween(prevId, cid);
    const outDir = stepDirBetween(cid, nextId);
    if (inTravel === null || outDir === null) continue;

    const seg = buildBeltCellSegment(ws, cid, inTravel, outDir, sAcc, {
      prevIsPort: i === 1,
      nextIsPort: i === path.length - 2,
    });
    segments.push(seg);
    sAcc += seg.length;
  }

  // 终点机台入口短直段（从格边中点滑入套口内侧 28 单位后消失）
  const lastDir = stepDirBetween(path[path.length - 2]!, path[path.length - 1]!);
  if (lastDir !== null) {
    const [lx, ly] = parseCellId(path[path.length - 1]!);
    const [dx, dy] = DIR_DELTAS[lastDir]!;
    const cx = (lx + 0.5) * TILE_UNIT;
    const cy = (ly + 0.5) * TILE_UNIT;
    const stub = 28;
    segments.push({
      kind: 'straight',
      cellId: path[path.length - 1]!,
      x0: cx - dx * HALF_TILE,
      y0: cy - dy * HALF_TILE,
      x1: cx - dx * (HALF_TILE - stub),
      y1: cy - dy * (HALF_TILE - stub),
      angle: dirToAngle(lastDir),
      length: stub,
      sStart: sAcc,
    });
    sAcc += stub;
  }

  return { segments, totalLength: sAcc };
}

/** 沿网格单元路径（含 90° 缓和弯道中心线）按进度 0..1 采样真实货物位置与连续切线朝向 */
export function sampleCellPathPoint(
  path: readonly string[],
  progress: number,
  ws?: WorkshopGridState,
): { x: number; y: number; angle: number } | null {
  const { segments, totalLength } = buildCellPathSegments(path, ws);
  if (segments.length === 0 || totalLength <= 1e-3) return null;
  const p = Math.max(0, Math.min(1, progress));
  const targetS = p * totalLength;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (targetS <= seg.sStart + seg.length || i === segments.length - 1) {
      return sampleSegment(seg, targetS - seg.sStart);
    }
  }
  const last = segments[segments.length - 1]!;
  return sampleSegment(last, last.length);
}

export type CargoAnimPhase = 'spawn' | 'travel' | 'receive';

export const RAW_CRATE_SPAWN_MS = 180;
export const RAW_CRATE_RECEIVE_MS = 200;
/** 原料箱沿真实路径长度推进的基准速度（px/s，TILE_UNIT=166 时约 1.45 格/秒） */
export const RAW_CRATE_SPEED_PX_PER_SEC = 240;

/** 计算 FIFO 原料队列第 queueIndex 个（0=最老队头近装料台，越大越新近原料架）在真实路径上的归一化目标槽位（与 workshopGrid 共享单一真相源） */
export const rawQueueSlotTarget = gridRawQueueSlotTarget;

export interface ActiveCargoParcel {
  id: string;
  kind: 'raw' | 'ingot' | 'rounds';
  fromId: string;
  toId: string;
  path: string[];
  /** 0..1 沿 path 进度 */
  progress: number;
  elapsedMs?: number;
  durationMs?: number;
  /** 产生该成品动画时的游戏时钟（毫秒），用于离开生产间/推进后按时间戳即时过期 */
  createdClockMs?: number;
  /** 产生该成品动画时的单调墙钟（毫秒），用于暂停/隐藏期间即时过期 */
  createdWallMs?: number;
  /** SD-8138752852 (#22): 与 #91 rawQueues 严格 1:1 对应的队列元数据与动画阶段 */
  pathKey?: string;
  seq?: number;
  queueIndex?: number;
  phase?: CargoAnimPhase;
  /** 0..1 当前动画阶段局部进度（spawn 出箱 / receive 收箱） */
  phaseProgress?: number;
  /** 0..1 目标 FIFO 槽位进度（箱体按实际路径长度追赶，严禁瞬移） */
  targetProgress?: number;
  /** 实际路径总像素长度 */
  pathLengthPx?: number;
  /** 0..1 在途被领用接续时的起始进度，保证后续推进单调不回弹 */
  startProgress?: number;
}

/**
 * 真实事件驱动的工坊在途货物追踪器：
 * - 严格区分「空带转动」与「真实货物移动」，绝不按 travel 周期性虚构假货；
 * - 原料段（source -> belt/splitter -> loader）：严格与 #91 ws.rawQueues 1:1 一致，
 *   数量、FIFO 顺序、路径与推进位置均随真实出仓（raw-enqueue）、在带推进、齐方领用（raw-claim）与退料（raw-refund）同步；
 *   出箱与收箱过渡严格受限，停线/拆带/转向/切配方时立即清除无鬼影；
 * - 进料段（loader -> splitter -> targetPress）：每帧按实时有效网格校验并重算路径；
 * - 出料段（press -> bin）：仅在真实 produce 完工事件发生时生成，严格按游戏时钟与墙钟双时间戳过期。
 */
export class WorkshopCargoTracker {
  private rawQueueParcels = new Map<string, ActiveCargoParcel>();
  private rawReceiveEffects: ActiveCargoParcel[] = [];
  private rawDirectEffects: ActiveCargoParcel[] = [];
  private feedParcels = new Map<string, ActiveCargoParcel>();
  private outputParcels: ActiveCargoParcel[] = [];
  private seq = 0;
  private lastStateRef: GameState | null = null;
  private lastWsRef: WorkshopGridState | null = null;

  /** 绑定/检测状态实例切换：切档、读档、重置新档时自动清空全部在途与成品缓冲 */
  private ensureStateRef(s: GameState): void {
    if (
      (this.lastStateRef !== null && this.lastStateRef !== s) ||
      (this.lastWsRef !== null && this.lastWsRef !== s.workshop)
    ) {
      this.clear();
    }
    this.lastStateRef = s;
    this.lastWsRef = s.workshop;
  }

  private rawParcelKey(pathKey: string, seq: number): string {
    return `${pathKey}:${seq}`;
  }

  private clearRawEffectsForPath(pathKey: string): void {
    if (this.rawReceiveEffects.length > 0) {
      this.rawReceiveEffects = this.rawReceiveEffects.filter((e) => e.pathKey !== pathKey);
    }
    if (this.rawDirectEffects.length > 0) {
      this.rawDirectEffects = this.rawDirectEffects.filter((e) => e.pathKey !== pathKey);
    }
    for (const [k, p] of [...this.rawQueueParcels.entries()]) {
      if (p.pathKey === pathKey) this.rawQueueParcels.delete(k);
    }
  }

  onFlowEvent(ws: WorkshopGridState, ev: WorkshopFlowEvent, nowMs?: number): void {
    if (this.lastWsRef !== null && this.lastWsRef !== ws) {
      this.clear();
    }
    this.lastWsRef = ws;

    // SD-8138752852 (#22): 原料入队（出箱）事件 -> 从原料架出口 progress=0 启动出箱动画
    if (ev.kind === 'raw-enqueue' && ev.toId && typeof ev.seq === 'number') {
      const pathKey = ev.pathKey ?? rawQueuePathKey(ev.fromId, ev.toId);
      const path = findConnectedPathFromSource(ws, ev.toId, ev.fromId);
      if (!path) return;
      const totalLen = Math.max(1, buildCellPathSegments(path, ws).totalLength);
      const eventClockMs = typeof ev.atClockMs === 'number' ? ev.atClockMs : ev.clockMs;
      const qArr = ws.rawQueues?.[pathKey];
      const qIdx = Array.isArray(qArr) ? qArr.findIndex((it) => it.seq === ev.seq) : -1;
      const queueIndex = qIdx >= 0 ? qIdx : Math.max(0, (qArr?.length ?? 1) - 1);
      const targetProgress = rawQueueSlotTarget(queueIndex, totalLen);
      const key = this.rawParcelKey(pathKey, ev.seq);
      this.rawQueueParcels.set(key, {
        id: `rawq:${key}`,
        kind: 'raw',
        fromId: path[0]!,
        toId: ev.toId,
        path,
        progress: 0,
        elapsedMs: 0,
        durationMs: RAW_CRATE_SPAWN_MS,
        createdClockMs: eventClockMs,
        createdWallMs: nowMs,
        pathKey,
        seq: ev.seq,
        queueIndex,
        phase: 'spawn',
        phaseProgress: 0,
        targetProgress,
        pathLengthPx: totalLen,
      });
      return;
    }

    // SD-8138752852 (#22): 原料领用（收箱）事件 -> 立即从在途队列移除并产生短暂收箱动画
    if (ev.kind === 'raw-claim' && ev.toId) {
      const pathKey = ev.pathKey ?? rawQueuePathKey(ev.fromId, ev.toId);
      const seqs = ev.seqs ?? (typeof ev.seq === 'number' ? [ev.seq] : []);
      const path = findConnectedPathFromSource(ws, ev.toId, ev.fromId);
      const totalLen = path ? Math.max(1, buildCellPathSegments(path, ws).totalLength) : 1;
      const eventClockMs = typeof ev.atClockMs === 'number' ? ev.atClockMs : ev.clockMs;
      for (const seq of seqs) {
        const key = this.rawParcelKey(pathKey, seq);
        const existing = this.rawQueueParcels.get(key);
        this.rawQueueParcels.delete(key);
        const effPath = path ?? existing?.path;
        if (!effPath) continue;
        const startProg = Math.max(0, Math.min(1, existing?.progress ?? 0));
        if (startProg < 0.85) {
          // 若在同刻/空带刚出仓就被领用，必须补播完整出发->移动->到站过程，严禁从末段起播或漏播
          const remainRatio = Math.max(0.15, 1 - startProg);
          const fullTravelMs = Math.max(220, (totalLen / RAW_CRATE_SPEED_PX_PER_SEC) * 1000);
          const spawnMs = startProg <= 0.001 ? RAW_CRATE_SPAWN_MS : 0;
          const travelMs = Math.max(120, fullTravelMs * remainRatio);
          this.rawDirectEffects.push({
            id: `rawdir:${key}:${++this.seq}`,
            kind: 'raw',
            fromId: effPath[0]!,
            toId: ev.toId,
            path: effPath,
            progress: startProg,
            startProgress: startProg,
            elapsedMs: spawnMs > 0 ? 0 : RAW_CRATE_SPAWN_MS,
            durationMs: RAW_CRATE_SPAWN_MS + travelMs + RAW_CRATE_RECEIVE_MS,
            createdClockMs: eventClockMs,
            createdWallMs: nowMs,
            pathKey,
            seq,
            phase: spawnMs > 0 ? 'spawn' : 'travel',
            phaseProgress: spawnMs > 0 ? 0 : 1,
            targetProgress: 1,
            pathLengthPx: totalLen,
          });
        } else {
          this.rawReceiveEffects.push({
            id: `rawrecv:${key}:${++this.seq}`,
            kind: 'raw',
            fromId: effPath[0]!,
            toId: ev.toId,
            path: effPath,
            progress: startProg,
            elapsedMs: 0,
            durationMs: RAW_CRATE_RECEIVE_MS,
            createdClockMs: eventClockMs,
            createdWallMs: nowMs,
            pathKey,
            seq,
            phase: 'receive',
            phaseProgress: 0,
            targetProgress: 1,
            pathLengthPx: totalLen,
          });
        }
      }
      return;
    }

    // SD-8138752852 (#22): 断带/停线/转向/切配方退料 -> 立即清空该路径队列与过渡效果，绝不空播或鬼影
    if (ev.kind === 'raw-refund' && ev.toId) {
      const pathKey = ev.pathKey ?? rawQueuePathKey(ev.fromId, ev.toId);
      this.clearRawEffectsForPath(pathKey);
      return;
    }

    // 仓内直领（如空带首批、空仓开买 4 金自动购料）触发纯视觉全程出箱/移动/收箱动画，保持 #91 rawQueues 1:1 不变
    if (ev.kind === 'pickup') {
      if ((ev.qty ?? 0) > 0 && ev.toId) {
        const path = findConnectedPathFromSource(ws, ev.toId, ev.fromId !== 'source' ? ev.fromId : undefined);
        if (path) {
          const pathKey = rawQueuePathKey(path[0]!, ev.toId);
          const totalLen = Math.max(1, buildCellPathSegments(path, ws).totalLength);
          const travelMs = Math.max(220, (totalLen / RAW_CRATE_SPEED_PX_PER_SEC) * 1000);
          const eventClockMs = typeof ev.atClockMs === 'number' ? ev.atClockMs : ev.clockMs;
          this.rawDirectEffects.push({
            id: `rawdir:${++this.seq}`,
            kind: 'raw',
            fromId: path[0]!,
            toId: ev.toId,
            path,
            progress: 0,
            elapsedMs: 0,
            durationMs: RAW_CRATE_SPAWN_MS + travelMs + RAW_CRATE_RECEIVE_MS,
            createdClockMs: eventClockMs,
            createdWallMs: nowMs,
            pathKey,
            phase: 'spawn',
            phaseProgress: 0,
            targetProgress: 1,
            pathLengthPx: totalLen,
          });
        }
      }
      return;
    }

    if (ev.kind === 'assign' && ev.toId) {
      const path = findConnectedCellPath(ws, ev.fromId, ev.toId);
      if (!path) {
        this.feedParcels.delete(ev.fromId);
        return;
      }
      const prev = this.feedParcels.get(ev.fromId);
      this.feedParcels.set(ev.fromId, {
        id: `feed:${ev.fromId}`,
        kind: 'ingot',
        fromId: ev.fromId,
        toId: ev.toId,
        path,
        progress: ev.reassigned && prev ? prev.progress : 0,
      });
      return;
    }

    if (ev.kind === 'deliver') {
      this.feedParcels.delete(ev.fromId);
      return;
    }

    if (ev.kind === 'produce') {
      const path = findConnectedPathToBin(ws, ev.fromId);
      if (!path) return;
      const toId = path[path.length - 1]!;
      // 成品入仓动画严格限制在 <= 1200ms，确保离开切回或超时后绝不补播已入库成品
      const durationMs = 1200;
      const eventClockMs = typeof ev.atClockMs === 'number' ? ev.atClockMs : ev.clockMs;
      this.outputParcels.push({
        id: `out:${++this.seq}`,
        kind: 'rounds',
        fromId: ev.fromId,
        toId,
        path,
        progress: 0,
        elapsedMs: 0,
        durationMs,
        createdClockMs: eventClockMs,
        createdWallMs: nowMs,
      });
    }
  }

  /** 与真实工坊状态同步（自动检测切档清零、严格 1:1 对账 ws.rawQueues、按实际路径长度推进位置） */
  sync(s: GameState, dtMs: number, nowMs?: number): void {
    this.ensureStateRef(s);
    const ws = s.workshop;
    const snap = getWorkshopStaffSnapshot(s);
    const activeLoaderIds = new Set<string>();

    for (const [id, cell] of Object.entries(ws.layout)) {
      if (cell.type !== 'loader') continue;
      if (cell.inProgress && cell.targetPressId) {
        // 每帧按实时有效网格重算有效连通路径：同目标改向立刻切绕路，断路立刻隐藏，复接后恢复
        const livePath = findConnectedCellPath(ws, id, cell.targetPressId);
        if (!livePath) {
          this.feedParcels.delete(id);
          continue;
        }
        activeLoaderIds.add(id);
        const target = loaderTargetMs(snap.loaderStaff[id] ?? 1);
        const progress = Math.max(0, Math.min(1, (cell.progressMs ?? 0) / Math.max(1, target)));
        this.feedParcels.set(id, {
          id: `feed:${id}`,
          kind: 'ingot',
          fromId: id,
          toId: cell.targetPressId,
          path: livePath,
          progress,
        });
      } else {
        this.feedParcels.delete(id);
      }
    }

    for (const lid of [...this.feedParcels.keys()]) {
      if (!activeLoaderIds.has(lid)) {
        this.feedParcels.delete(lid);
      }
    }

    const stepMs = Math.max(0, dtMs);
    const dtSec = stepMs / 1000;
    // 满员高速线同步提升原料推进视觉速度（保持有界，避免瞬移）
    let maxLoaderStaff = 1;
    for (const lid of snap.runningLoaderIds) {
      maxLoaderStaff = Math.max(maxLoaderStaff, snap.loaderStaff[lid] ?? 1);
    }
    const beltSpeedPxPerSec = Math.min(480, RAW_CRATE_SPEED_PX_PER_SEC * (1 + (maxLoaderStaff - 1) * 0.35));

    // SD-8138752852 (#22): 严格与 ws.rawQueues 1:1 对账（数量、顺序、路径、位置）
    const liveRawKeys = new Set<string>();
    const rawQueues = ws.rawQueues ?? {};
    const pathKeys = Object.keys(rawQueues).sort();
    const nextRawMap = new Map<string, ActiveCargoParcel>();

    for (const pathKey of pathKeys) {
      const arr = rawQueues[pathKey];
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const parsed = parseRawQueuePathKey(pathKey);
      if (!parsed) continue;
      const [sourceId, loaderId] = parsed;
      const livePath = findConnectedPathFromSource(ws, loaderId, sourceId);
      if (!livePath) continue;
      const totalLen = Math.max(1, buildCellPathSegments(livePath, ws).totalLength);
      const maxProgressStep = (beltSpeedPxPerSec * dtSec) / totalLen;

      // 保证同路径下严格单调有序：队头（idx=0）位置 >= 后方箱体
      let prevProgressCeiling = 1;
      for (let queueIndex = 0; queueIndex < arr.length; queueIndex++) {
        const item = arr[queueIndex]!;
        const key = this.rawParcelKey(pathKey, item.seq);
        liveRawKeys.add(key);
        const targetProgress = Math.min(prevProgressCeiling, rawQueueSlotTarget(queueIndex, totalLen));
        const existing = this.rawQueueParcels.get(key);

        if (existing) {
          const elapsedMs = (existing.elapsedMs ?? 0) + stepMs;
          let progress: number;
          if (typeof item.progress === 'number') {
            // 直接绑定核心模拟真实推进进度，确保箱体与 rawQueues 100% 物理一致
            progress = Math.max(0, Math.min(1, item.progress));
          } else {
            progress = existing.progress;
            if (progress < targetProgress) {
              progress = Math.min(targetProgress, progress + maxProgressStep);
            } else if (progress > targetProgress) {
              progress = Math.max(targetProgress, progress - maxProgressStep * 1.5);
            }
          }
          // 若同路径前后箱出现重叠，按真实最小间距约束保持 FIFO 顺序
          if (queueIndex > 0 && progress > prevProgressCeiling) {
            progress = prevProgressCeiling;
          }
          const phase: CargoAnimPhase = elapsedMs < RAW_CRATE_SPAWN_MS ? 'spawn' : 'travel';
          const phaseProgress =
            phase === 'spawn' ? Math.max(0, Math.min(1, elapsedMs / RAW_CRATE_SPAWN_MS)) : 1;
          nextRawMap.set(key, {
            ...existing,
            fromId: livePath[0]!,
            toId: loaderId,
            path: livePath,
            progress,
            elapsedMs,
            queueIndex,
            phase,
            phaseProgress,
            targetProgress,
            pathLengthPx: totalLen,
          });
          prevProgressCeiling = Math.max(0, progress - 1e-4);
        } else {
          // 读档/离线同步或首次直接发现的在带物料：优先使用真实 item.progress，否则按已入队时长估算
          const gameAgeMs = Math.max(0, s.clockMs - (item.enqueuedAtMs ?? s.clockMs));
          const initialProgress =
            typeof item.progress === 'number'
              ? Math.max(0, Math.min(1, item.progress))
              : Math.min(
                  targetProgress,
                  gameAgeMs <= RAW_CRATE_SPAWN_MS ? 0 : (beltSpeedPxPerSec * (gameAgeMs / 1000)) / totalLen,
                );
          const boundedProgress =
            queueIndex > 0 ? Math.min(prevProgressCeiling, initialProgress) : initialProgress;
          const phase: CargoAnimPhase = gameAgeMs < RAW_CRATE_SPAWN_MS ? 'spawn' : 'travel';
          const phaseProgress =
            phase === 'spawn' ? Math.max(0, Math.min(1, gameAgeMs / RAW_CRATE_SPAWN_MS)) : 1;
          nextRawMap.set(key, {
            id: `rawq:${key}`,
            kind: 'raw',
            fromId: livePath[0]!,
            toId: loaderId,
            path: livePath,
            progress: boundedProgress,
            elapsedMs: gameAgeMs,
            durationMs: RAW_CRATE_SPAWN_MS,
            createdClockMs: item.enqueuedAtMs ?? s.clockMs,
            createdWallMs: nowMs,
            pathKey,
            seq: item.seq,
            queueIndex,
            phase,
            phaseProgress,
            targetProgress,
            pathLengthPx: totalLen,
          });
          prevProgressCeiling = Math.max(0, boundedProgress - 1e-4);
        }
      }
    }
    this.rawQueueParcels = nextRawMap;

    // 推进收箱（raw-claim）短暂过渡效果，断路/停线/切档/超时立即丢弃
    if (this.rawReceiveEffects.length > 0) {
      const runningLoaderSet = new Set(snap.runningLoaderIds);
      const connectedLoaderSet = new Set(snap.diagnosis.connectedLoaderIds);
      const nextRecv: ActiveCargoParcel[] = [];
      for (const eff of this.rawReceiveEffects) {
        if (!runningLoaderSet.has(eff.toId) || !connectedLoaderSet.has(eff.toId)) continue;
        const livePath = findConnectedPathFromSource(ws, eff.toId, eff.fromId);
        if (!livePath) continue;
        const dur = Math.max(1, eff.durationMs ?? RAW_CRATE_RECEIVE_MS);
        const gameElapsed =
          typeof eff.createdClockMs === 'number' ? s.clockMs - eff.createdClockMs : -1;
        if (typeof eff.createdClockMs === 'number' && gameElapsed < 0) continue;
        const wallElapsed =
          nowMs !== undefined && typeof eff.createdWallMs === 'number'
            ? Math.max(0, nowMs - eff.createdWallMs)
            : 0;
        const stepElapsed = (eff.elapsedMs ?? 0) + stepMs;
        const elapsed = Math.max(
          stepElapsed,
          typeof eff.createdClockMs === 'number' ? gameElapsed : 0,
          wallElapsed,
        );
        if (elapsed < dur) {
          const pp = Math.max(0, Math.min(1, elapsed / dur));
          nextRecv.push({
            ...eff,
            path: livePath,
            elapsedMs: elapsed,
            progress: Math.min(1, (eff.progress ?? 0.92) + (1 - (eff.progress ?? 0.92)) * pp),
            phase: 'receive',
            phaseProgress: pp,
          });
        }
      }
      this.rawReceiveEffects = nextRecv;
    }

    // 推进仓内直领原料的全程视觉轨迹（spawn -> travel -> receive），断路/停线/超时立即丢弃
    if (this.rawDirectEffects.length > 0) {
      const runningLoaderSet = new Set(snap.runningLoaderIds);
      const connectedLoaderSet = new Set(snap.diagnosis.connectedLoaderIds);
      const nextDir: ActiveCargoParcel[] = [];
      for (const eff of this.rawDirectEffects) {
        if (!runningLoaderSet.has(eff.toId) || !connectedLoaderSet.has(eff.toId)) continue;
        const livePath = findConnectedPathFromSource(ws, eff.toId, eff.fromId);
        if (!livePath) continue;
        const totalLen = Math.max(1, buildCellPathSegments(livePath, ws).totalLength);
        const baseProg = Math.max(0, Math.min(1, eff.startProgress ?? 0));
        const fullTravelMs = Math.max(220, (totalLen / beltSpeedPxPerSec) * 1000);
        const travelMs =
          baseProg > 0.001 ? Math.max(120, fullTravelMs * Math.max(0.15, 1 - baseProg)) : fullTravelMs;
        const totalDur = RAW_CRATE_SPAWN_MS + travelMs + RAW_CRATE_RECEIVE_MS;
        const elapsed = (eff.elapsedMs ?? 0) + stepMs;
        if (elapsed >= totalDur) continue;
        let phase: CargoAnimPhase;
        let phaseProgress: number;
        let progress: number;
        if (elapsed < RAW_CRATE_SPAWN_MS) {
          phase = 'spawn';
          phaseProgress = Math.max(0, Math.min(1, elapsed / RAW_CRATE_SPAWN_MS));
          progress = baseProg;
        } else if (elapsed < RAW_CRATE_SPAWN_MS + travelMs) {
          phase = 'travel';
          phaseProgress = 1;
          const frac = Math.max(0, Math.min(1, (elapsed - RAW_CRATE_SPAWN_MS) / travelMs));
          progress = Math.max(baseProg, Math.min(1, baseProg + (1 - baseProg) * frac));
        } else {
          phase = 'receive';
          phaseProgress = Math.max(0, Math.min(1, (elapsed - RAW_CRATE_SPAWN_MS - travelMs) / RAW_CRATE_RECEIVE_MS));
          progress = 1;
        }
        nextDir.push({
          ...eff,
          path: livePath,
          pathLengthPx: totalLen,
          elapsedMs: elapsed,
          durationMs: totalDur,
          phase,
          phaseProgress,
          progress,
        });
      }
      this.rawDirectEffects = nextDir;
    }

    if (this.outputParcels.length > 0) {
      const nextOut: ActiveCargoParcel[] = [];
      for (const p of this.outputParcels) {
        if (!ws.layout[p.fromId] || !ws.layout[p.toId]) continue;
        // 校验出料路径是否仍连通；若改道则切至最新有效路径，断路则立即丢弃
        const liveOutPath = findConnectedPathToBin(ws, p.fromId);
        if (!liveOutPath) continue;
        p.path = liveOutPath;
        p.toId = liveOutPath[liveOutPath.length - 1]!;

        const dur = Math.max(1, p.durationMs ?? 800);
        const gameElapsed =
          typeof p.createdClockMs === 'number' ? s.clockMs - p.createdClockMs : -1;
        // 若游戏时钟回退（说明切换至更早存档），立即丢弃
        if (typeof p.createdClockMs === 'number' && gameElapsed < 0) continue;

        const wallElapsed =
          nowMs !== undefined && typeof p.createdWallMs === 'number'
            ? Math.max(0, nowMs - p.createdWallMs)
            : 0;
        const stepElapsed = (p.elapsedMs ?? 0) + stepMs;
        const elapsed = Math.max(
          stepElapsed,
          typeof p.createdClockMs === 'number' ? gameElapsed : 0,
          wallElapsed,
        );
        const progress = elapsed / dur;
        if (progress < 1) {
          p.elapsedMs = elapsed;
          p.progress = progress;
          nextOut.push(p);
        }
      }
      this.outputParcels = nextOut;
    }
  }

  /** 返回当前严格与真实队列/在制/未过期完工一致的在途货物列表（raw 严格 1:1 等于 ws.rawQueues） */
  getParcels(): ActiveCargoParcel[] {
    return [
      ...this.rawQueueParcels.values(),
      ...this.feedParcels.values(),
      ...this.outputParcels,
    ];
  }

  /** 返回短暂收箱与仓内直领全程过渡动画（仅供渲染层绘制，不计入在途 rawQueues 数量） */
  getCargoEffects(): ActiveCargoParcel[] {
    return [...this.rawDirectEffects, ...this.rawReceiveEffects];
  }

  clear(): void {
    this.rawQueueParcels.clear();
    this.rawReceiveEffects = [];
    this.rawDirectEffects = [];
    this.feedParcels.clear();
    this.outputParcels = [];
  }

  reset(nextState: GameState | null = null): void {
    this.clear();
    this.lastStateRef = nextState;
    this.lastWsRef = nextState ? nextState.workshop : null;
  }
}

// ---------- 4 类异常判定（缺料 / 堵料 / 断路 / 无人） ----------

export type WorkshopAlertKind = 'starved' | 'jammed' | 'disconnected' | 'unmanned';

export interface WorkshopCellAlert {
  cellId: string;
  kind: WorkshopAlertKind;
  label: string;
  severity: 'amber' | 'coral';
  detail: string;
}

export function evaluateWorkshopAlerts(s: GameState): {
  byCell: Record<string, WorkshopCellAlert>;
  count: number;
} {
  const ws = s.workshop;
  const snap = getWorkshopStaffSnapshot(s);
  const diag = snap.diagnosis;
  // 产能差只影响节拍，已付款的在途原料和正在加工的批次都不应触发停机告警。
  const supplied = new Set<string>();
  for (const lid of snap.runningLoaderIds) {
    const loader = ws.layout[lid];
    if (loader?.targetPressId && (loader.inProgress || loader.pendingDeliveryRecipe)) {
      supplied.add(loader.targetPressId);
    }
  }
  const hasWork = (id: string) =>
    supplied.has(id) || Boolean(ws.layout[id]?.inProgress) || (ws.layout[id]?.inputBuffer ?? 0) > 0;
  const byCell: Record<string, WorkshopCellAlert> = {};

  const setAlert = (a: WorkshopCellAlert) => {
    if (!byCell[a.cellId]) byCell[a.cellId] = a;
  };

  // 1. 若有明确断路缺口格，高亮断路
  if (!diag.ok && diag.gap) {
    setAlert({
      cellId: diag.gap,
      kind: 'disconnected',
      label: '断路',
      severity: 'coral',
      detail: diag.hint,
    });
  }

  for (const [id, cell] of Object.entries(ws.layout)) {
    if (cell.type === 'belt') continue;

    // 分流器三层诊断：至少有一路可用时仅标琥珀色「支路待补」，绝不误报整机断路停机
    if (cell.type === 'splitter') {
      const sd = diagnoseSplitterCell(ws, id, s);
      if (sd) {
        if (!sd.hasUsableBranch) {
          setAlert({
            cellId: id,
            kind: 'disconnected',
            label: '断路',
            severity: 'coral',
            detail: sd.summary,
          });
        } else if (sd.hasMergeWarning) {
          setAlert({
            cellId: id,
            kind: 'disconnected',
            label: '汇流',
            severity: 'amber',
            detail: sd.summary,
          });
        } else if (!sd.inletConnected) {
          setAlert({
            cellId: id,
            kind: 'disconnected',
            label: '无入口',
            severity: 'amber',
            detail: sd.summary,
          });
        } else if (sd.hasBranchWarning) {
          setAlert({
            cellId: id,
            kind: 'disconnected',
            label: '支路异常',
            severity: 'amber',
            detail: sd.summary,
          });
        }
      }
      continue;
    }

    // 未接入有效完整链路的设备
    if (!diag.connectedCells.has(id)) {
      setAlert({
        cellId: id,
        kind: 'disconnected',
        label: '断路',
        severity: 'coral',
        detail: `${cell.type === 'source' ? '原料架' : cell.type === 'loader' ? '装料台' : cell.type === 'press' ? '加工台' : '收货箱'}尚未连通完整产线`,
      });
      continue;
    }

    if (cell.type === 'loader') {
      const eff = snap.loaderStaff[id] ?? 0;
      if (eff <= 0) {
        setAlert({
          cellId: id,
          kind: 'unmanned',
          label: '无人',
          severity: 'amber',
          detail: '装料台当前无操作员值守，已停机待命',
        });
        continue;
      }
      const reachablePressIds = diag.loaderToPresses[id] ?? [];
      const allBuffersFull =
        reachablePressIds.length > 0 &&
        reachablePressIds.every((pid) => {
          const pc = ws.layout[pid];
          return pc && pc.type === 'press' && Math.max(0, Math.floor(pc.inputBuffer ?? 0)) >= PRESS_BUFFER_CAP;
        });
      if (Boolean(cell.pendingDeliveryRecipe) || allBuffersFull) {
        setAlert({
          cellId: id,
          kind: 'jammed',
          label: '堵料',
          severity: 'coral',
          detail: allBuffersFull
            ? '下游加工台缓冲已全部满载，装料台暂停上料'
            : '下游暂时无法接收，装料台等待送料',
        });
        continue;
      }
    }

    if (cell.type === 'press') {
      const eff = snap.pressStaff[id] ?? 0;
      if (eff <= 0) {
        setAlert({
          cellId: id,
          kind: 'unmanned',
          label: '无人',
          severity: 'amber',
          detail: '加工台当前无操作员值守，请分配船员',
        });
        continue;
      }
      const rec = cell.recipe ?? 'pistol1';
      const needMat = RECIPES[rec].materialsPerBatch;
      const missingMat = Math.max(0, needMat - s.materials);
      const canAffordAutoBuy = Boolean(cell.autoBuyMaterials) && s.money >= missingMat * ECONOMY.materialPrice;
      if (missingMat > 0 && !canAffordAutoBuy && !hasWork(id)) {
        setAlert({
          cellId: id,
          kind: 'starved',
          label: '缺料',
          severity: 'amber',
          detail: cell.autoBuyMaterials
              ? `原料不足且金币不足（需 ${missingMat * ECONOMY.materialPrice} 金自动采购），产线已停产`
              : `原料不足（每批需 ${needMat} 份），可补料或开启自动买料`,
        });
        continue;
      }
      if (!cell.inProgress && Math.max(0, Math.floor(cell.inputBuffer ?? 0)) >= PRESS_BUFFER_CAP) {
        setAlert({
          cellId: id,
          kind: 'jammed',
          label: '堵料',
          severity: 'coral',
          detail: '加工台半成品缓冲已满且未继续消耗，请检查配方或下游状态',
        });
        continue;
      }
    }

    if (cell.type === 'source') {
      const hasSupply = snap.runningPressIds.some((pid) => {
        const pc = ws.layout[pid];
        if (!pc || pc.type !== 'press') return false;
        const need = RECIPES[pc.recipe ?? 'pistol1'].materialsPerBatch;
        return hasWork(pid) || s.materials >= need || (pc.autoBuyMaterials && s.money >= (need - s.materials) * ECONOMY.materialPrice);
      });
      if (!hasSupply && snap.runningPressIds.length > 0) {
        const anyAutoBuyOn = Object.values(ws.layout).some((c) => c.type === 'press' && Boolean(c.autoBuyMaterials));
        setAlert({
          cellId: id,
          kind: 'starved',
          label: '缺料',
          severity: 'amber',
          detail: anyAutoBuyOn
            ? `原料与金币不足（当前 ${s.materials} 料 / ${s.money} 金），无法自动采购`
            : `原料仓存不足（当前 ${s.materials} 份），请购料或开启自动买料`,
        });
      }
    }
  }

  return { byCell, count: Object.keys(byCell).length };
}

// ---------- A2 甲板 cover 取景热区换算 ----------

export const DECK_A2_SIZE = { width: 1672, height: 941, posX: 0.5, posY: 0.44 } as const;

export interface DeckHotspotRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 按 background-size: cover + background-position: 50% 44% 将归一化原图热区精准换算为容器像素坐标 */
export function projectCoverHotspot(
  containerW: number,
  containerH: number,
  normRect: { x: number; y: number; w: number; h: number },
  imgW = DECK_A2_SIZE.width,
  imgH = DECK_A2_SIZE.height,
  posX = DECK_A2_SIZE.posX,
  posY = DECK_A2_SIZE.posY,
): DeckHotspotRect {
  const scale = Math.max(containerW / imgW, containerH / imgH);
  const drawW = imgW * scale;
  const drawH = imgH * scale;
  const offsetX = (containerW - drawW) * posX;
  const offsetY = (containerH - drawH) * posY;
  return {
    left: offsetX + normRect.x * drawW,
    top: offsetY + normRect.y * drawH,
    width: normRect.w * drawW,
    height: normRect.h * drawH,
  };
}

// ---------- 三分支研发视图（严格映射到工程真实解锁能力） ----------

export type ResearchStateKind = 'good' | 'next' | 'short' | 'busy' | 'lock';

export interface ResearchNodeView {
  index: number; // 0..11，对应 research-atlas.webp 4x3 格位
  branchIndex: 0 | 1 | 2;
  id: string;
  name: string;
  state: ResearchStateKind;
  /** 节点详情与提示使用的精确状态标题（区分「出征中/交战中」与「缺材料/缺弹药」） */
  statusLabel?: string;
  desc: string;
  costText: string;
  actionLabel: string;
  actionType: 'none' | 'expand' | 'wb-research' | 'recipe-rifle1' | 'wb-deploy' | 'jump';
  jumpTarget?: 'production' | 'market' | 'workbench' | 'region-wreck' | 'region-salvage' | 'region-lighthouse' | 'region-tanker';
  prereqIndex?: number;
  /** 若图集图标与真实工程能力语义不完全一致，记录缺口说明 */
  iconGapNote?: string;
}

export interface ResearchBranchView {
  index: 0 | 1 | 2;
  code: string;
  name: string;
  icon: 'wrench' | 'shell' | 'compass';
  nodes: ResearchNodeView[];
}

export function evaluateResearchTree(
  s: GameState,
  expeditionPresetCounts?: Readonly<Record<string, number>>,
): {
  branches: ResearchBranchView[];
  nodes: ResearchNodeView[];
  doneCount: number;
  readyCount: number;
} {
  const capNow = gridCapForLevel(s.mechanicLevel);
  const canExpandNow = s.workshop.cols < capNow.cols || s.workshop.rows < capNow.rows;
  const maxExpanded = s.workshop.cols >= 12 && s.workshop.rows >= 5;
  const nextLv = Math.min(4, s.mechanicLevel + 1);
  const nextCap = gridCapForLevel(nextLv);
  const expandReqText =
    s.mechanicLevel === 1
      ? '部署回收整备台晋升 Ⅱ 级'
      : s.mechanicLevel === 2
        ? '攻占沿岸回收场晋升 Ⅲ 级'
        : '攻占灯塔哨所或油轮残骸晋升 Ⅳ 级';

  const yardOwned = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint?.owner === 'player';
  const lighthouseOwned = findTile(s.world, MAP_TILE_IDS.lighthouseOutpost)?.resourcePoint?.owner === 'player';
  const tankerOwned = findTile(s.world, MAP_TILE_IDS.oilTankerWreck)?.resourcePoint?.owner === 'player';

  const nodes: ResearchNodeView[] = [
    // 分支 01：产线工艺
    {
      index: 0,
      branchIndex: 0,
      id: 'line-feed',
      name: '两工序基础供料',
      state: 'good',
      desc: '原料架 → 装料台 → 加工台 → 收货箱基础工艺已装配，支持 1~3 人加速运转。',
      costText: '已装配到方舟',
      actionLabel: '✓ 已完成',
      actionType: 'none',
    },
    {
      index: 1,
      branchIndex: 0,
      id: 'line-splitter',
      name: '1:3 自动分流',
      state: 'good',
      desc: '单台装料台可经分流器最多供 3 路加工台，优先给空闲缺料机台供料，停机或满载自动跳过。',
      costText: '已装配到方舟（生产间可用）',
      actionLabel: '✓ 已完成',
      actionType: 'none',
    },
    {
      index: 2,
      branchIndex: 0,
      id: 'line-auto',
      name: '单台自动供销',
      state: 'good',
      desc: '每台加工台可独立开启缺料自动买料与本台新产自动卖弹（不动既有库存），稳定维持离线正现金流。',
      costText: '已装配到方舟（加工台浮层配置）',
      actionLabel: '✓ 已完成',
      actionType: 'none',
    },
    {
      index: 3,
      branchIndex: 0,
      id: 'line-expand',
      name: maxExpanded ? '水密主舱（12×5 满舱）' : `水密扩舱（${s.workshop.cols}×${s.workshop.rows} → ${canExpandNow ? `${capNow.cols}×${capNow.rows}` : `${nextCap.cols}×${nextCap.rows}`}）`,
      state: maxExpanded ? 'good' : canExpandNow ? 'next' : 'lock',
      desc: maxExpanded
        ? '已开启全部四级水密舱段（真实满舱 12×5 共 60 格），可自由布置多条分流产线。'
        : canExpandNow
          ? `机械师已达 ${['', 'Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ'][s.mechanicLevel]} 级，可立即开启扩展舱门至 ${capNow.cols}×${capNow.rows}，原布局与库存完整保留。`
          : `下一段舱室（${nextCap.cols}×${nextCap.rows}）需先完成「${expandReqText}」。`,
      costText: maxExpanded ? '已扩至最大 12×5 舱段' : canExpandNow ? '免费扩舱（已满足机械师等级）' : `前置：${expandReqText}`,
      actionLabel: maxExpanded ? '✓ 已满舱' : canExpandNow ? `立即扩舱至 ${capNow.cols}×${capNow.rows}` : '查看前置条件',
      actionType: maxExpanded ? 'none' : canExpandNow ? 'expand' : 'jump',
      jumpTarget: maxExpanded || canExpandNow ? undefined : s.mechanicLevel === 1 ? 'workbench' : s.mechanicLevel === 2 ? 'region-salvage' : 'region-lighthouse',
    },

    // 分支 02：武装整备
    {
      index: 4,
      branchIndex: 1,
      id: 'arm-wb-research',
      name: '回收整备台研究',
      state: s.workbench.researched
        ? 'good'
        : s.workbenchBlueprint >= WORKBENCH.researchBlueprintCost && s.money >= WORKBENCH.researchMoneyCost
          ? 'next'
          : 'short',
      desc: '解析残骸中带回的整备台图纸，开启回收整备台部署与武器拆解维修能力。',
      costText: s.workbench.researched
        ? '已完成研究'
        : `图纸 ${s.workbenchBlueprint}/${WORKBENCH.researchBlueprintCost} · 金币 ${s.money}/${WORKBENCH.researchMoneyCost} 金`,
      actionLabel: s.workbench.researched
        ? '✓ 已完成'
        : s.workbenchBlueprint >= WORKBENCH.researchBlueprintCost && s.money >= WORKBENCH.researchMoneyCost
          ? `开始研发（${WORKBENCH.researchMoneyCost} 金）`
          : s.workbenchBlueprint < WORKBENCH.researchBlueprintCost
            ? '去区域图找图纸 →'
            : '去工坊筹集金币 →',
      actionType: s.workbench.researched
        ? 'none'
        : s.workbenchBlueprint >= WORKBENCH.researchBlueprintCost && s.money >= WORKBENCH.researchMoneyCost
          ? 'wb-research'
          : 'jump',
      jumpTarget:
        s.workbenchBlueprint < WORKBENCH.researchBlueprintCost ? 'region-wreck' : 'production',
    },
    {
      index: 5,
      branchIndex: 1,
      id: 'arm-pistol',
      name: '一级手枪弹制式',
      state: s.learned.pistol1 ? 'good' : 'lock',
      desc: '加工台可压制一级手枪弹（2 料 → 12 发，6 秒/批），适配手枪小队与日常销弹盈利。',
      costText: '注册默认掌握',
      actionLabel: '✓ 已完成',
      actionType: 'none',
    },
    {
      index: 6,
      branchIndex: 1,
      id: 'arm-rifle',
      name: '一级步枪弹配方',
      state: s.learned.rifle1 ? 'good' : s.money >= RECIPES.rifle1.recipePrice ? 'next' : 'short',
      desc: '解锁一级步枪弹生产图纸（3 料 → 12 发，9 秒/批），为 AK-47 队员提供高杀伤弹药补给。',
      costText: s.learned.rifle1 ? '已解锁配方' : `配方费 ${RECIPES.rifle1.recipePrice} 金（现有 ${s.money} 金）`,
      actionLabel: s.learned.rifle1
        ? '✓ 已完成'
        : s.money >= RECIPES.rifle1.recipePrice
          ? `解锁配方（${RECIPES.rifle1.recipePrice} 金）`
          : '去工坊筹集金币 →',
      actionType: s.learned.rifle1 ? 'none' : s.money >= RECIPES.rifle1.recipePrice ? 'recipe-rifle1' : 'jump',
      jumpTarget: 'production',
    },
    {
      index: 7,
      branchIndex: 1,
      id: 'arm-wb-deploy',
      name: '整备台部署（升Ⅱ级）',
      state: s.workbench.deployed
        ? 'good'
        : !s.workbench.researched
          ? 'lock'
          : s.deviceParts >= WORKBENCH.deployDevicePartsCost
            ? 'next'
            : 'short',
      desc: '消耗设备零件完成回收整备台部署，可拆解损坏件并修复 AK-47，同时晋升机械师至 Ⅱ 级（人力上限 5→8、开放 8×4 扩舱）。',
      costText: s.workbench.deployed
        ? '已部署到方舟'
        : !s.workbench.researched
          ? '需先研发「回收整备台研究」'
          : `设备零件 ${s.deviceParts}/${WORKBENCH.deployDevicePartsCost}（黑市 ${ECONOMY.devicePartBuyPrice} 金/个）`,
      actionLabel: s.workbench.deployed
        ? '✓ 已完成'
        : !s.workbench.researched
          ? '查看前置工艺'
          : s.deviceParts >= WORKBENCH.deployDevicePartsCost
            ? `立即部署（${WORKBENCH.deployDevicePartsCost} 零件）`
            : '去黑市购零件 →',
      actionType: s.workbench.deployed
        ? 'none'
        : !s.workbench.researched
          ? 'none'
          : s.deviceParts >= WORKBENCH.deployDevicePartsCost
            ? 'wb-deploy'
            : 'jump',
      jumpTarget: 'market',
      prereqIndex: 4,
      iconGapNote: '图集第 8 格为瞄准镜图标（样稿称「精密校准」），工程真实能力为「整备台部署与升 Ⅱ 级」，待后续补独立整备台部署图标',
    },

    // 分支 03：方舟航行（与区域图共用 evaluateMapDispatchReadiness 唯一口径，严格区分在途/交战中(busy)与真实缺弹/缺人/缺枪(short)）
    ...(() => {
      const dispatch = evaluateMapDispatchReadiness(s, expeditionPresetCounts);
      const canDispatchAny = dispatch.ready;
      const isBusy = dispatch.reasonKind === 'expedition' || dispatch.reasonKind === 'battle';
      const navBlockedState: ResearchStateKind = isBusy ? 'busy' : 'short';
      const navStatusLabel = (done: boolean, doneText: string): string => {
        if (done) return doneText;
        if (canDispatchAny) return '可派遣';
        if (dispatch.reasonKind === 'expedition') return '出征中';
        if (dispatch.reasonKind === 'battle') return '交战中';
        if (dispatch.reasonKind === 'ammo') return '缺弹药';
        if (dispatch.reasonKind === 'worker') return '缺人力';
        if (dispatch.reasonKind === 'weapon') return '缺武器';
        return '缺配置';
      };
      const blockedActionLabel = isBusy
        ? '查看出征进度 →'
        : dispatch.reasonKind === 'ammo'
          ? '去工坊补弹 →'
          : '去区域图整备 →';
      const blockedJump = (
        regionTarget: 'region-wreck' | 'region-salvage' | 'region-lighthouse' | 'region-tanker',
      ): ResearchNodeView['jumpTarget'] => {
        if (isBusy) return regionTarget;
        if (dispatch.reasonKind === 'ammo') return 'production';
        return regionTarget;
      };

      const navList: ResearchNodeView[] = [
        {
          index: 8,
          branchIndex: 2,
          id: 'nav-wreck',
          name: '近海漂浮残骸首探',
          state: s.world.tutorialWreckClaimed ? 'good' : canDispatchAny ? 'next' : navBlockedState,
          statusLabel: navStatusLabel(s.world.tutorialWreckClaimed, '已完成'),
          desc: '派遣 1 名队员安全探索近海漂浮残骸（无战斗、10 秒必返），带回整备台图纸、设备零件与待修 AK-47。',
          costText: s.world.tutorialWreckClaimed
            ? '已回收残骸物资'
            : canDispatchAny
              ? '小队就绪 · 可立即首探'
              : dispatch.summary,
          actionLabel: s.world.tutorialWreckClaimed
            ? '✓ 已完成'
            : canDispatchAny
              ? '去区域图首探 →'
              : blockedActionLabel,
          actionType: s.world.tutorialWreckClaimed ? 'none' : 'jump',
          jumpTarget: s.world.tutorialWreckClaimed
            ? undefined
            : canDispatchAny
              ? 'region-wreck'
              : blockedJump('region-wreck'),
          iconGapNote: '航行线在工程中对应真实近海据点探索与夺点里程碑，而非消耗型科技研发',
        },
        {
          index: 9,
          branchIndex: 2,
          id: 'nav-salvage',
          name: '沿岸回收场补给线',
          state: yardOwned ? 'good' : canDispatchAny ? 'next' : navBlockedState,
          statusLabel: navStatusLabel(yardOwned, '已占领'),
          desc: '攻占 6 守军据点「沿岸回收场」，开启每分钟 +3 份原料自动入仓，并晋升机械师至 Ⅲ 级（10×5 主舱）。',
          costText: yardOwned
            ? '已建立补给线（+3 料/分）'
            : canDispatchAny
              ? '6 守军据点 · 每分钟 +3 料 · 小队就绪'
              : `暂不可派遣 · ${dispatch.summary}`,
          actionLabel: yardOwned ? '✓ 已占领' : canDispatchAny ? '去区域图攻占 →' : blockedActionLabel,
          actionType: yardOwned ? 'none' : 'jump',
          jumpTarget: yardOwned ? undefined : canDispatchAny ? 'region-salvage' : blockedJump('region-salvage'),
        },
        {
          index: 10,
          branchIndex: 2,
          id: 'nav-lighthouse',
          name: '废弃灯塔哨所航道',
          state: lighthouseOwned ? 'good' : canDispatchAny ? 'next' : navBlockedState,
          statusLabel: navStatusLabel(lighthouseOwned, '已占领'),
          desc: '攻占 8 守军据点「废弃灯塔哨所」，开启每分钟 +2 料 +1 金补给，并解锁高阶机械师晋升。',
          costText: lighthouseOwned
            ? '已建立航道（+2 料 +1 金/分）'
            : canDispatchAny
              ? '8 守军据点 · 每分钟 +2 料 +1 金 · 小队就绪'
              : `暂不可派遣 · ${dispatch.summary}`,
          actionLabel: lighthouseOwned ? '✓ 已占领' : canDispatchAny ? '去区域图攻占 →' : blockedActionLabel,
          actionType: lighthouseOwned ? 'none' : 'jump',
          jumpTarget: lighthouseOwned ? undefined : canDispatchAny ? 'region-lighthouse' : blockedJump('region-lighthouse'),
        },
        {
          index: 11,
          branchIndex: 2,
          id: 'nav-tanker',
          name: '近海油轮残骸航路',
          state: tankerOwned ? 'good' : canDispatchAny ? 'next' : navBlockedState,
          statusLabel: navStatusLabel(tankerOwned, '已占领'),
          desc: '攻占 10 守军据点「近海油轮残骸」，开启每分钟 +4 料 +2 金最高阶补给线，并解锁高阶机械师晋升。',
          costText: tankerOwned
            ? '已开通航路（+4 料 +2 金/分）'
            : canDispatchAny
              ? '10 守军据点 · 每分钟 +4 料 +2 金 · 小队就绪'
              : `暂不可派遣 · ${dispatch.summary}`,
          actionLabel: tankerOwned ? '✓ 已占领' : canDispatchAny ? '去区域图攻占 →' : blockedActionLabel,
          actionType: tankerOwned ? 'none' : 'jump',
          jumpTarget: tankerOwned ? undefined : canDispatchAny ? 'region-tanker' : blockedJump('region-tanker'),
        },
      ];
      return navList;
    })(),
  ];

  const branches: ResearchBranchView[] = [
    { index: 0, code: '01', name: '产线工艺', icon: 'wrench', nodes: nodes.slice(0, 4) },
    { index: 1, code: '02', name: '武装整备', icon: 'shell', nodes: nodes.slice(4, 8) },
    { index: 2, code: '03', name: '方舟航行', icon: 'compass', nodes: nodes.slice(8, 12) },
  ];

  const doneCount = nodes.filter((n) => n.state === 'good').length;
  const readyCount = nodes.filter((n) => n.state === 'next').length;
  return { branches, nodes, doneCount, readyCount };
}

// ---------- 主线目标单调推进（持久化到 state.flags.mainlineStepReached） ----------

export interface MainlineGoalView {
  stepIdx: number;
  doneAll: boolean;
  text: string;
  ctaAct: string | null;
  ctaLabel: string | null;
  ctaPrimary: boolean;
}

/** 单调更新并返回已达成的主线最高里程碑（兼容旧存档自动推断，绝不倒退） */
export function syncMainlineProgress(s: GameState): number {
  const anyAutoBuy = Object.values(s.workshop.layout).some(
    (c) => c.type === 'press' && Boolean(c.autoBuyMaterials),
  );
  const yardOwned = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint?.owner === 'player';
  const lighthouseOwned = findTile(s.world, MAP_TILE_IDS.lighthouseOutpost)?.resourcePoint?.owner === 'player';
  const tankerOwned = findTile(s.world, MAP_TILE_IDS.oilTankerWreck)?.resourcePoint?.owner === 'player';

  let inferred = 1;
  if (yardOwned || lighthouseOwned || tankerOwned) {
    inferred = 5;
  } else if (s.world.tutorialWreckClaimed || s.workbench.firstRifleRepaired) {
    inferred = 4;
  } else if (
    (s.flags.firstAmmoTaskPaid && s.workers > 0 && anyAutoBuy) ||
    s.expedition?.targetTileId === MAP_TILE_IDS.tutorialWreck
  ) {
    inferred = 3;
  } else if (s.flags.firstAmmoTaskPaid) {
    inferred = 2;
  }

  const prev = typeof s.flags.mainlineStepReached === 'number' ? s.flags.mainlineStepReached : 0;
  const reached = Math.max(prev, inferred);
  if (reached > prev) {
    s.flags.mainlineStepReached = reached;
  }
  return reached;
}

/** 评估主线目标条文案与操作按钮（保证 3/5 不倒退、在途显示实际状态、已占油轮不再推荐） */
export function evaluateMainlineGoal(
  s: GameState,
  opts?: { inProductionBay?: boolean; onRegionTab?: boolean; canRecruitNow?: boolean },
): MainlineGoalView {
  const reached = syncMainlineProgress(s);
  const anyAutoBuy = Object.values(s.workshop.layout).some(
    (c) => c.type === 'press' && Boolean(c.autoBuyMaterials),
  );
  const yardOwned = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint?.owner === 'player';
  const lighthouseOwned = findTile(s.world, MAP_TILE_IDS.lighthouseOutpost)?.resourcePoint?.owner === 'player';
  const tankerOwned = findTile(s.world, MAP_TILE_IDS.oilTankerWreck)?.resourcePoint?.owner === 'player';
  const wsCap = gridCapForLevel(s.mechanicLevel);
  const needsExpand = s.workshop.cols < wsCap.cols || s.workshop.rows < wsCap.rows;
  const inProd = Boolean(opts?.inProductionBay);
  const onRegion = Boolean(opts?.onRegionTab);

  // 任一近海资源据点已占领 -> 进入第 5 阶段/收口，严格仅推荐未占据点（owner !== 'player'）
  if (yardOwned || lighthouseOwned || tankerOwned) {
    if (yardOwned && lighthouseOwned && tankerOwned) {
      return {
        stepIdx: 5,
        doneAll: true,
        text: needsExpand
          ? '主线已全部达成：近海三大补给据点均已占领，可继续扩建工坊至满舱'
          : '主线已全部达成：近海三大补给据点均已稳固占领，可自由优化产线与产能',
        ctaAct: needsExpand && !inProd ? 'go-production' : null,
        ctaLabel: needsExpand && !inProd ? '去生产间扩舱' : null,
        ctaPrimary: false,
      };
    }
    if (tankerOwned) {
      // 油轮已占，绝不再推荐油轮；若有其余未占据点则指引未占据点，否则收口
      if (!lighthouseOwned) {
        return {
          stepIdx: 5,
          doneAll: true,
          text: needsExpand
            ? '主线已全部达成：可扩建工坊舱段，并顺路夺取 8 守军据点「废弃灯塔哨所」'
            : '主线已全部达成：可顺路夺取 8 守军据点「废弃灯塔哨所」',
          ctaAct: needsExpand && !inProd ? 'go-production' : 'go-lighthouse',
          ctaLabel: needsExpand && !inProd ? '去生产间扩舱' : '查看灯塔哨所',
          ctaPrimary: false,
        };
      }
      return {
        stepIdx: 5,
        doneAll: true,
        text: needsExpand
          ? '主线已全部达成：可扩建工坊舱段，并顺路夺取 6 守军据点「沿岸回收场」'
          : '主线已全部达成：可顺路夺取 6 守军据点「沿岸回收场」',
        ctaAct: needsExpand && !inProd ? 'go-production' : 'go-salvage',
        ctaLabel: needsExpand && !inProd ? '去生产间扩舱' : '查看回收场',
        ctaPrimary: false,
      };
    }
    if (lighthouseOwned) {
      return {
        stepIdx: 5,
        doneAll: true,
        text: needsExpand
          ? '主线已全部达成：可继续扩建至更高舱段，并挑战 10 守军据点「近海油轮残骸」'
          : '主线已全部达成：可继续挑战 10 守军据点「近海油轮残骸」',
        ctaAct: needsExpand && !inProd ? 'go-production' : 'go-tanker',
        ctaLabel: needsExpand && !inProd ? '去生产间扩舱' : '查看油轮残骸',
        ctaPrimary: false,
      };
    }
    // 仅回收场已占
    return {
      stepIdx: 5,
      doneAll: false,
      text: needsExpand
        ? '可扩建工坊舱段，并挑战 8 守军据点「废弃灯塔哨所」'
        : '备齐弹夹并挑战 8 守军据点「废弃灯塔哨所」',
      ctaAct: 'go-lighthouse',
      ctaLabel: '查看灯塔哨所',
      ctaPrimary: true,
    };
  }

  if (s.workbench.firstRifleRepaired) {
    if (s.activeBattle) {
      return {
        stepIdx: 4,
        doneAll: false,
        text: `小队正在「${s.activeBattle.targetName}」交战中，完成占领即可开启周期补给`,
        ctaAct: null,
        ctaLabel: null,
        ctaPrimary: false,
      };
    }
    return {
      stepIdx: 4,
      doneAll: false,
      text: '备齐弹夹并攻占「沿岸回收场」，解锁每分钟 +3 份原料自动补给',
      ctaAct: 'go-salvage',
      ctaLabel: '去攻占回收场',
      ctaPrimary: true,
    };
  }

  if (s.world.tutorialWreckClaimed) {
    return {
      stepIdx: 4,
      doneAll: false,
      text: '前往回收整备台完成研究、部署并修复首把 AK-47',
      ctaAct: 'go-workbench',
      ctaLabel: '去整备台',
      ctaPrimary: true,
    };
  }

  if (reached >= 3) {
    if (s.expedition) {
      const remSec = Math.max(1, Math.ceil(s.expedition.remainingMs / 1000));
      return {
        stepIdx: 3,
        doneAll: false,
        text: `探索小队正前往「${s.expedition.targetName}」（在途，剩余 ${remSec} 秒），返航后自动推进主线`,
        ctaAct: onRegion ? null : 'go-wreck',
        ctaLabel: onRegion ? null : '查看在途进度',
        ctaPrimary: false,
      };
    }
    return {
      stepIdx: 3,
      doneAll: false,
      text: '派遣 1 名队员探索「近海漂浮残骸」（无战斗，必得整备台图纸）',
      ctaAct: 'go-wreck',
      ctaLabel: '前往残骸',
      ctaPrimary: true,
    };
  }

  if (s.flags.firstAmmoTaskPaid || reached >= 2) {
    const text =
      !anyAutoBuy && s.workers === 0
        ? '点选一台加工台逐项勾选自动买料与自动卖弹，并招募 1 名雇佣工'
        : !anyAutoBuy
          ? '点选一台加工台勾选「缺料自动买料」（另一台不受影响），避免缺料停产'
          : `招募 1 名雇佣工（${ECONOMY.recruitFee} 金），准备外出探索`;
    if (s.workers === 0 && opts?.canRecruitNow) {
      return {
        stepIdx: 2,
        doneAll: false,
        text,
        ctaAct: 'recruit',
        ctaLabel: `就地招募（${ECONOMY.recruitFee} 金）`,
        ctaPrimary: true,
      };
    }
    return {
      stepIdx: 2,
      doneAll: false,
      text,
      ctaAct: inProd ? null : 'go-production',
      ctaLabel: inProd ? null : '去生产间配置',
      ctaPrimary: true,
    };
  }

  if (s.flags.firstAmmoTaskCompleted && !s.flags.firstAmmoTaskPaid) {
    return {
      stepIdx: 1,
      doneAll: false,
      text: `首批弹药已完工，请前往「任务」手动领取 +${ECONOMY.firstAmmoTaskReward} 金启动资金`,
      ctaAct: 'open-tasks',
      ctaLabel: `领取 ${ECONOMY.firstAmmoTaskReward} 金`,
      ctaPrimary: true,
    };
  }

  return {
    stepIdx: 1,
    doneAll: false,
    text: `生产首批弹药，完工后可在「任务」手动领取 +${ECONOMY.firstAmmoTaskReward} 金启动资金`,
    ctaAct: inProd ? null : 'go-production',
    ctaLabel: inProd ? null : '去生产间查看',
    ctaPrimary: true,
  };
}
