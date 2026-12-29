import { ECONOMY, RECIPES } from '../core/config.ts';
import type { GameState } from '../core/state.ts';
import {
  DIR_DELTAS,
  evaluateWorkshopBalance,
  getWorkshopStaffSnapshot,
  parseCellId,
  type Dir,
  type WorkshopFlowEvent,
  type WorkshopGridState,
} from '../core/workshopGrid.ts';
import {
  TILE_UNIT,
  WorkshopCargoTracker,
  buildBeltVisualGraph,
  buildCellPathSegments,
  dirToAngle,
  extractSplitterPassesOnPath,
  findConnectedCellPath,
  findConnectedPathFromSource,
  sampleBeltChain,
  sampleCellPathPoint,
  type ActiveCargoParcel,
  type BeltChain,
  type BeltSegment,
  type CouplerSpec,
  type SplitterVisualSpec,
  type WorkshopVisualGraph,
} from '../core/workshopVisual.ts';

function box(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string | CanvasGradient,
  r = 0,
): void {
  c.fillStyle = fill;
  c.beginPath();
  if (r > 0 && typeof c.roundRect === 'function') {
    c.roundRect(x, y, w, h, r);
  } else {
    c.rect(x, y, w, h);
  }
  c.fill();
}

function grad(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  ...cols: string[]
): CanvasGradient {
  const g = c.createLinearGradient(x, y, x + w, y + h);
  const denom = Math.max(1, cols.length - 1);
  cols.forEach((col, i) => g.addColorStop(i / denom, col));
  return g;
}

function dot(c: CanvasRenderingContext2D, x: number, y: number, r: number, col: string | CanvasGradient): void {
  c.fillStyle = col;
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fill();
}

function poly(c: CanvasRenderingContext2D, col: string | CanvasGradient, ...pts: number[]): void {
  c.beginPath();
  for (let i = 0; i < pts.length; i += 2) {
    if (i === 0) c.moveTo(pts[i]!, pts[i + 1]!);
    else c.lineTo(pts[i]!, pts[i + 1]!);
  }
  c.closePath();
  c.fillStyle = col;
  c.fill();
}

function bolt(c: CanvasRenderingContext2D, x: number, y: number, r = 3): void {
  dot(c, x, y + 1, r + 1, '#0c1315');
  dot(c, x, y, r, '#738087');
  dot(c, x, y - 1, r * 0.7, '#9d9c8b');
  box(c, x - r * 0.7, y - 1, 1.4 * r, 1.5, '#313638');
}

function drawRawCrate(c: CanvasRenderingContext2D, x: number, y: number): void {
  c.save();
  c.translate(x, y);
  // 投影
  box(c, -21, -13, 44, 29, '#050b0eb8', 4);
  // 敞口原料箱外沿（橄榄木/钢混合框架，与封闭弹药箱显著区分）
  box(c, -22, -14, 44, 28, '#2b332d', 3);
  box(c, -20, -12, 40, 24, grad(c, -20, -12, 40, 24, '#6b7d6e', '#4c5e50', '#314036'), 2);
  // 深凹敞口内腔
  box(c, -16, -9, 32, 18, '#171d1a', 1.5);
  box(c, -15, -8, 30, 16, '#212824', 1);
  // 内腔可见堆叠原料：钢灰废料棒 + 铜琥珀原矿块 + 黄铜碎粒高光
  box(c, -13, -6, 11, 5, '#6d7a80', 1);
  box(c, -12, -5.5, 9, 2, '#9eb0b8', 0.5);
  poly(c, '#c47b3b', -2, -7, 6, -5, 7, 1, -1, 2, -4, -3);
  poly(c, '#f0be6a', 0, -5.5, 4.5, -4, 4, -1, 0, -1);
  poly(c, '#a86431', 5, -6, 13, -4, 12, 3, 5, 2);
  poly(c, '#e6b25e', 6.5, -4.5, 11, -3.5, 10, 0.5, 6.5, 0);
  poly(c, '#8f9994', -13, 0, -4, -1, -2, 6, -12, 6);
  poly(c, '#c9d4ce', -11, 1, -5.5, 0.5, -4.5, 3, -10.5, 3.5);
  poly(c, '#d99142', -2, 1, 7, 1, 8, 6.5, -3, 6);
  poly(c, '#fff1cc', 0, 2, 4.5, 2, 5, 4, -0.5, 4);
  dot(c, 10.5, 4.2, 2.6, '#d99b4e');
  dot(c, 10, 3.6, 1.3, '#fff1cc');
  // 四角黄铜护角（敞口边框）
  for (const [cx, cy] of [[-20, -12], [15, -12], [-20, 7], [15, 7]] as const) {
    box(c, cx, cy, 5, 5, '#c59d54', 1);
  }
  c.restore();
}

function drawIngot(c: CanvasRenderingContext2D, x: number, y: number): void {
  c.save();
  c.translate(x, y);
  box(c, -23, -12, 47, 28, '#060d12ab', 4);
  for (let j = 0; j < 3; j++) {
    const a = -21 + 14 * j;
    const b = -10 - (j % 2) * 3;
    box(c, a, b + 4, 13, 22, '#582d19', 2);
    box(c, a, b, 13, 21, grad(c, a, b, 13, 0, '#e29859', '#965537', '#73371e'), 2);
    poly(c, '#fada9c', a, b + 4, a + 4, b, a + 13, b, a + 9, b + 4);
    box(c, a + 1, b + 4, 1, 15, '#ffc47a');
    box(c, a + 3, b + 12, 7, 2, '#592e20');
  }
  box(c, -23, -5, 46, 4, '#262e33');
  box(c, -23, -5, 46, 1, '#90918a');
  c.restore();
}

function drawRounds(c: CanvasRenderingContext2D, x: number, y: number): void {
  c.save();
  c.translate(x, y);
  box(c, -24, -13, 49, 32, '#0b1217ab', 4);
  box(c, -23, -13, 46, 29, '#403724', 3);
  box(c, -22, -14, 44, 26, '#838057', 3);
  box(c, -20, -12, 40, 21, '#25291e', 2);
  for (let k = 0; k < 5; k++) {
    const a = -18 + k * 7.5;
    box(c, a, -7, 6.5, 15, grad(c, a, 0, 6.5, 0, '#96612b', '#ffe59c', '#be832c', '#67441c'), 1);
    box(c, a, -11, 6.5, 7, grad(c, a, 0, 6.5, 0, '#b06538', '#fac68b', '#753c1c'), 3);
    box(c, a, 5, 6.5, 1, '#50472a');
  }
  box(c, -21, 10, 42, 2, '#c2b277');
  c.restore();
}

function drawCoupler(c: CanvasRenderingContext2D, spec: CouplerSpec): void {
  c.save();
  c.translate(spec.x, spec.y);
  c.rotate(spec.angle);
  // 转动同一个跨格套口，盖住设备透明边缘和传送带接缝。
  const offset = spec.machineType === 'splitter' ? 59 : 63;
  box(c, 40, -39, 48, 78, '#0b151a', 4);
  for (const y of [-36, 31]) box(c, 42, y, 46, 5, '#967243', 1);
  c.translate(offset, 0);
  const metal = grad(c, 0, -45, 0, 90, '#263439', '#85948c', '#43565a', '#15262b', '#465960', '#0b1519');
  const trim = grad(c, 0, -45, 0, 90, '#f1cc87', '#c48a46', '#835126', '#cf914f', '#5b3d20');
  box(c, -14, -46, 41, 92, '#0a1315', 6);
  box(c, -12, -43, 36, 86, metal, 4);
  box(c, -14, -32, 41, 64, '#0d1619', 4);
  box(c, -14, -28, 40, 56, grad(c, -12, 0, 38, 0, '#070c0c', '#131e22', '#344145', '#11181c'), 2);
  for (let a = 0; a < 3; a++) {
    box(c, 4 + a * 7, -28, 6, 56, grad(c, 4 + a * 7, 0, 6, 0, '#10181a', '#829395', '#43565b', '#19262b'), 2);
    box(c, 4 + a * 7, -27, 6, 54, grad(c, 0, -27, 0, 54, '#030a0ad0', '#0c111400', '#0c111400', '#050e10c0'), 2);
  }
  box(c, -12, -32, 18, 64, grad(c, -12, 0, 18, 0, '#0b171a', '#2d4646', '#0b171a'), 2);
  box(c, 0, -31, 5, 62, '#0b1517', 1);
  box(c, -5, -32, 6, 64, metal, 1);
  for (const v of [-1, 1]) {
    c.save();
    c.scale(1, v);
    poly(c, '#111d20', -13, 29, 26, 29, 31, 33, 31, 43, 19, 50, -13, 50);
    poly(c, metal, -12, 30, 25, 30, 30, 34, 30, 42, 19, 48, -12, 48);
    box(c, -9, 30, 27, 3, '#a8bcb3', 1);
    box(c, 8, 33, 5, 14, '#513a20', 1);
    box(c, 8, 33, 4, 13, trim, 1);
    bolt(c, 21, 38, 3.8);
    c.restore();
  }
  box(c, 0, -33, 6, 66, grad(c, 0, 0, 6, 0, '#112226', '#668480', '#1c3034'), 1);
  box(c, 6, -29, 2, 58, '#131c20');
  c.restore();
}

interface BeltDrawHelpers {
  lo: number;
  hi: number;
  pt: (s: number, h: number) => [number, number];
  at: (s: number, h: number, fn: () => void) => void;
  traceStrip: (l: number, r: number, h0: number, h1: number, dx?: number) => boolean;
  strip: (l: number, r: number, h0: number, h1: number, col: string | CanvasGradient, dx?: number) => void;
  ribbon: (h0: number, h1: number, col: string | CanvasGradient, dx?: number) => void;
}

function makeBeltHelpers(c: CanvasRenderingContext2D, chain: BeltChain): BeltDrawHelpers | null {
  const lo = 0;
  const hi = chain.totalLength;
  if (hi <= 2) return null;

  const pt = (s: number, h: number): [number, number] => {
    const p = sampleBeltChain(chain, s);
    return [p.x - h * Math.sin(p.angle), p.y + h * Math.cos(p.angle)];
  };

  const at = (s: number, h: number, fn: () => void): void => {
    const p = sampleBeltChain(chain, s);
    c.save();
    c.translate(p.x - h * Math.sin(p.angle), p.y + h * Math.cos(p.angle));
    c.rotate(p.angle);
    fn();
    c.restore();
  };

  const traceStrip = (l: number, r: number, h0: number, h1: number, dx = 8): boolean => {
    const sl = Math.max(lo, l);
    const sr = Math.min(hi, r);
    if (sr <= sl + 0.1) return false;
    c.beginPath();
    const n = Math.max(1, Math.ceil((sr - sl) / dx));
    for (let i = 0; i <= n; i++) {
      const [px, py] = pt(sl + ((sr - sl) * i) / n, h0);
      if (i === 0) c.moveTo(px, py);
      else c.lineTo(px, py);
    }
    for (let i = n; i >= 0; i--) {
      const [px, py] = pt(sl + ((sr - sl) * i) / n, h1);
      c.lineTo(px, py);
    }
    c.closePath();
    return true;
  };

  const strip = (l: number, r: number, h0: number, h1: number, col: string | CanvasGradient, dx = 8): void => {
    if (!traceStrip(l, r, h0, h1, dx)) return;
    c.fillStyle = col;
    c.fill();
  };

  const ribbon = (h0: number, h1: number, col: string | CanvasGradient, dx = 10): void =>
    strip(lo, hi, h0, h1, col, dx);

  return { lo, hi, pt, at, traceStrip, strip, ribbon };
}

/** Pass 1：绘制单条履带的底层阴影、钢壳外框、侧边滚轮、双侧铜护轨卡箍与状态指示灯 */
function drawBeltOuterHardware(c: CanvasRenderingContext2D, chain: BeltChain, travel: number): void {
  const h = makeBeltHelpers(c, chain);
  if (!h) return;
  const { lo, hi, pt, at, ribbon } = h;
  const move = chain.halted ? 0 : travel * chain.speedScale;

  // 1. 底部投影与履带钢壳
  c.save();
  c.translate(0, 7);
  ribbon(-44, 48, '#050b11a0', 14);
  c.restore();
  ribbon(-45, 48, '#0b151b', 12);
  ribbon(-42, 45, '#27343c', 12);
  ribbon(32, 46, '#202b30', 12);

  // 2. 侧边滚轮
  for (let z = lo + 14; z < hi - 8; z += 27) {
    at(z, 38, () => {
      dot(c, 0, 0, 9, '#091317');
      dot(c, 0, 0, 7, '#526064');
      dot(c, 0, 0, 5, '#18262b');
      c.rotate(move / 8);
      box(c, -4, -1, 8, 2, '#b48a4d');
    });
  }

  // 3. 双侧铜护轨（#b87b32 / #f7d28b）与内外独立累计卡箍间距（全部在 Pass 1 底层绘制，汇流交汇处由 Pass 2 履面自然打通）
  for (const sy of [-40, 26]) {
    ribbon(sy - 2, sy + 12, '#101b20', 10);
    ribbon(sy, sy + 9, '#805025', 10);
    ribbon(sy, sy + 6, '#b87b32', 10);
    ribbon(sy, sy + 3, '#daa957', 10);
    ribbon(sy + 1, sy + 2.2, '#f7d28b', 10);
    ribbon(sy + 8, sy + 9, '#5b391a', 10);

    let pitch = 43;
    const ch = sy + 5;
    for (let z = lo + 4; z < hi - 12; z += 4) {
      const p0 = pt(z - 4, ch);
      const p1 = pt(z, ch);
      pitch += Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      if (pitch < 96) continue;
      pitch -= 96;
      at(z, ch, () => {
        box(c, -10, -7, 21, 14, '#101b22', 2);
        box(c, -9, -6, 19, 11, grad(c, 0, -6, 0, 11, '#91a09e', '#435561', '#1b292f'), 2);
        bolt(c, 0, -1, 3.3);
      });
    }
  }

  // 4. 侧边状态指示灯（绿运行 / 琥珀停滞）
  for (let z = lo + 56; z < hi - 28; z += 112) {
    at(z, 42, () => {
      box(c, -12, -5, 24, 10, '#162328', 3);
      box(c, -7, -2, 14, 4, chain.halted ? '#ebb058' : '#7dd6ad', 2);
    });
  }
}

/** Pass 2：绘制单条履带的连续内部履面（[-31, 26] 与双侧铜护轨内沿精确贴合，汇流交汇处无缝融通） */
function drawBeltBedSurface(c: CanvasRenderingContext2D, chain: BeltChain): void {
  const h = makeBeltHelpers(c, chain);
  if (!h) return;
  h.ribbon(-31, 26, '#0e1a21', 10);
}

/** Pass 3：绘制单条履带的流动金属链板与方向箭头（严格裁剪在内部履面内，不重绘任何护轨边框） */
function drawBeltSlatsAndChevrons(
  c: CanvasRenderingContext2D,
  chain: BeltChain,
  travel: number,
  phaseShift = 0,
): void {
  const h = makeBeltHelpers(c, chain);
  if (!h) return;
  const { lo, hi, pt, at, traceStrip, strip } = h;
  const move = (chain.halted ? 0 : travel * chain.speedScale) - phaseShift;

  c.save();
  if (!traceStrip(lo, hi, -31, 26, 10)) {
    c.restore();
    return;
  }
  c.clip();

  const slatOffset = ((move % 17) + 17) % 17;
  for (let u = slatOffset - 17; u < hi + 4; u += 17) {
    const mid = sampleBeltChain(chain, Math.max(lo, Math.min(hi, u + 7.85)));
    const nx = -Math.sin(mid.angle);
    const ny = Math.cos(mid.angle);
    const bar = grad(
      c,
      mid.x - 31 * nx,
      mid.y - 31 * ny,
      57 * nx,
      57 * ny,
      '#141e23',
      '#3f515b',
      '#65737a',
      '#414e57',
      '#27333d',
      '#1c272d',
    );
    strip(u, u + 15.7, -31, 26, bar, 6);
    strip(u + 1, u + 2.5, -28, 23, '#b1c3c34d', 6);
    strip(u + 13, u + 15, -28, 23, '#10151c85', 6);
    if (u + 7.85 >= lo && u + 7.85 <= hi) {
      at(u + 7.85, 0, () => {
        for (let j = 0; j < 3; j++) box(c, -2.8, -16 + j * 13, 5.6, 2, '#111b2070', 1);
        dot(c, 0, -22, 1.65, '#101920');
        dot(c, 0, 19, 1.65, '#101920');
      });
    }
  }

  const chevOffset = ((move % 136) + 136) % 136;
  for (let u = chevOffset - 136; u < hi + 20; u += 136) {
    for (const off of [0, 10]) {
      const z = u + off;
      if (z + 10 < lo || z - 6 > hi) continue;
      poly(
        c,
        '#e6b564ad',
        ...pt(z - 6, -13),
        ...pt(z, -13),
        ...pt(z + 10, -2),
        ...pt(z, 9),
        ...pt(z - 6, 9),
        ...pt(z + 4, -2),
      );
    }
  }

  c.restore();
}

function stepDirBetweenCells(fromId: string, toId: string): Dir | null {
  const [x0, y0] = parseCellId(fromId);
  const [x1, y1] = parseCellId(toId);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const idx = DIR_DELTAS.findIndex(([ox, oy]) => ox === dx && oy === dy);
  return idx >= 0 ? (idx as Dir) : null;
}

function segmentMatchesTravel(seg: BeltSegment, inTravel: Dir, outDir: Dir): boolean {
  const normAngle = (a: number): number => {
    let r = a % (Math.PI * 2);
    if (r <= -Math.PI) r += Math.PI * 2;
    if (r > Math.PI) r -= Math.PI * 2;
    return r;
  };
  const angClose = (a: number, b: number): boolean => {
    let d = Math.abs(normAngle(a) - normAngle(b));
    if (d > Math.PI) d = Math.PI * 2 - d;
    return d < 0.05;
  };
  if (inTravel === outDir) {
    return seg.kind === 'straight' && angClose(seg.angle, dirToAngle(outDir));
  }
  if (seg.kind !== 'curve') return false;
  const expectedSign: 1 | -1 = ((inTravel + 1) % 4) === outDir ? 1 : -1;
  return seg.turnSign === expectedSign && angClose(seg.entryAngle, dirToAngle(inTravel));
}

export interface ActiveMergeOverlay {
  cellId: string;
  chain: BeltChain;
  segment: BeltSegment;
  inTravel: Dir;
  outDir: Dir;
  /** 该货箱当前在 166 格世界空间中的真实中心坐标（多箱并发时用于 Voronoi 半平面裁剪） */
  parcelX: number;
  parcelY: number;
  /** 2 = 货箱当前位于该汇流格内；1 = 货箱紧邻入格或刚出格 */
  priority: 1 | 2;
}

/** 识别当前帧在各汇流格内（或紧邻入/出格）通行的全部活跃载货支路实例（支持多箱并发并存） */
export function resolveActiveMergeOverlays(
  graph: Pick<WorkshopVisualGraph, 'chains'>,
  activeParcels?: readonly ActiveCargoParcel[],
  ws?: WorkshopGridState,
): ActiveMergeOverlay[] {
  if (!activeParcels || activeParcels.length === 0) return [];

  // 仅针对含 >= 2 条可见轨道段的汇流格执行顶层载货支路置顶
  const cellSegCount = new Map<string, number>();
  for (const ch of graph.chains) {
    for (const seg of ch.segments) {
      cellSegCount.set(seg.cellId, (cellSegCount.get(seg.cellId) ?? 0) + 1);
    }
  }

  const findSegment = (
    cid: string,
    inTravel: Dir,
    outDir: Dir,
  ): { chain: BeltChain; segment: BeltSegment } | null => {
    for (const ch of graph.chains) {
      for (const seg of ch.segments) {
        if (seg.cellId === cid && segmentMatchesTravel(seg, inTravel, outDir)) {
          return { chain: ch, segment: seg };
        }
      }
    }
    return null;
  };

  const overlays: ActiveMergeOverlay[] = [];

  for (const parcel of activeParcels) {
    const path = parcel.path;
    if (path.length < 3) continue;
    const geom = buildCellPathSegments(path, ws);
    if (geom.segments.length === 0 || geom.totalLength <= 1e-3) continue;
    const pt = sampleCellPathPoint(path, parcel.progress, ws);
    if (!pt) continue;

    const targetS = Math.max(0, Math.min(1, parcel.progress)) * geom.totalLength;
    let curSegIdx = geom.segments.length - 1;
    for (let i = 0; i < geom.segments.length; i++) {
      const seg = geom.segments[i]!;
      if (targetS <= seg.sStart + seg.length) {
        curSegIdx = i;
        break;
      }
    }
    const curCellId = geom.segments[curSegIdx]?.cellId;
    const prevCellId = geom.segments[curSegIdx - 1]?.cellId;
    const nextCellId = geom.segments[curSegIdx + 1]?.cellId;

    for (let i = 1; i < path.length - 1; i++) {
      const cid = path[i]!;
      if ((cellSegCount.get(cid) ?? 0) < 2) continue;
      let priority: 0 | 1 | 2 = 0;
      if (cid === curCellId) priority = 2;
      else if (cid === nextCellId || cid === prevCellId) priority = 1;
      if (priority === 0) continue;

      const inTravel = stepDirBetweenCells(path[i - 1]!, cid);
      const outDir = stepDirBetweenCells(cid, path[i + 1]!);
      if (inTravel === null || outDir === null) continue;

      const matched = findSegment(cid, inTravel, outDir);
      if (!matched) continue;

      overlays.push({
        cellId: cid,
        chain: matched.chain,
        segment: matched.segment,
        inTravel,
        outDir,
        parcelX: pt.x,
        parcelY: pt.y,
        priority,
      });
    }
  }

  return overlays;
}

/**
 * 全局多 Pass 分层绘制整张工坊的连续履带与汇流支轨（停滞支路先于活动支路）：
 * - Pass 1：所有链的底座阴影、钢壳外框、侧边滚轮、铜护轨卡箍与状态灯；
 * - Pass 2：所有链的连续履面（在汇流格内将各支路履面融通，彻底消除任意护轨横切有效通路）；
 * - Pass 3：所有链的流动链板与方向箭头，随后在 Pass 3 顶层为当前载货通行的汇流支路执行局部干净履面+链板覆绘：
 *   - 单支路通行：整格干净覆绘该支路履面与链板；
 *   - 多支路并发：采用逐箱 Voronoi 半平面裁剪，使每只货箱及其邻域严格归属自身支路，互不覆盖、零突变、绝不重画护轨。
 */
export function drawBeltGraphMultiPass(
  c: CanvasRenderingContext2D,
  graph: Pick<WorkshopVisualGraph, 'chains'>,
  travel: number,
  activeParcels?: readonly ActiveCargoParcel[],
  ws?: WorkshopGridState,
): void {
  const ordered: BeltChain[] = [];
  for (const chain of graph.chains) {
    if (chain.halted) ordered.push(chain);
  }
  for (const chain of graph.chains) {
    if (!chain.halted) ordered.push(chain);
  }
  for (const chain of ordered) drawBeltOuterHardware(c, chain, travel);
  for (const chain of ordered) drawBeltBedSurface(c, chain);
  for (const chain of ordered) drawBeltSlatsAndChevrons(c, chain, travel);

  // Pass 3 顶层：按汇流格分组；单支路整格覆绘，多支路并发逐箱 Voronoi 半平面裁剪（严禁重画护轨）
  const overlays = resolveActiveMergeOverlays(graph, activeParcels, ws);
  const byCell = new Map<string, ActiveMergeOverlay[]>();
  for (const ov of overlays) {
    const list = byCell.get(ov.cellId);
    if (list) list.push(ov);
    else byCell.set(ov.cellId, [ov]);
  }

  for (const cellOverlays of byCell.values()) {
    const distinctBranches = new Set(cellOverlays.map((o) => `${o.inTravel}->${o.outDir}`));
    if (distinctBranches.size <= 1) {
      const ov = cellOverlays[0]!;
      const localChain: BeltChain = {
        ...ov.chain,
        cellIds: [ov.cellId],
        segments: [{ ...ov.segment, sStart: 0 }],
        totalLength: ov.segment.length,
      };
      drawBeltBedSurface(c, localChain);
      drawBeltSlatsAndChevrons(c, localChain, travel, ov.segment.sStart);
      continue;
    }

    // 多支路并发：prio=1 先绘、prio=2 后绘，每只货箱严格裁剪在距自身更近的 Voronoi 半平面交集内
    const sorted = [...cellOverlays].sort((a, b) => a.priority - b.priority);
    for (const a of sorted) {
      c.save();
      for (const b of sorted) {
        if (b === a) continue;
        if (b.inTravel === a.inTravel && b.outDir === a.outDir) continue;
        const dx = a.parcelX - b.parcelX;
        const dy = a.parcelY - b.parcelY;
        const dist = Math.hypot(dx, dy);
        if (dist <= 1) continue;
        const mx = (a.parcelX + b.parcelX) * 0.5;
        const my = (a.parcelY + b.parcelY) * 0.5;
        const nx = dx / dist;
        const ny = dy / dist;
        const tx = -ny;
        const ty = nx;
        const R = 2000;
        c.beginPath();
        c.moveTo(mx + tx * R, my + ty * R);
        c.lineTo(mx - tx * R, my - ty * R);
        c.lineTo(mx - tx * R + nx * R, my - ty * R + ny * R);
        c.lineTo(mx + tx * R + nx * R, my + ty * R + ny * R);
        c.closePath();
        c.clip();
      }
      const localChain: BeltChain = {
        ...a.chain,
        cellIds: [a.cellId],
        segments: [{ ...a.segment, sStart: 0 }],
        totalLength: a.segment.length,
      };
      drawBeltBedSurface(c, localChain);
      drawBeltSlatsAndChevrons(c, localChain, travel, a.segment.sStart);
      c.restore();
    }
  }
}

function drawSplitter(
  c: CanvasRenderingContext2D,
  spec: SplitterVisualSpec,
  scale: number,
  spinAngle: number,
  activeFlashes: Map<string, number>,
  nowMs: number,
): void {
  const pi = Math.PI;
  c.save();
  c.translate(spec.x, spec.y);

  const rim = (r: number, hue: string | CanvasGradient): void => {
    const q = r - 13;
    poly(c, hue, -q, -r, q, -r, r, -q, r, q, q, r, -q, r, -r, q, -r, -q);
  };

  // 八角主机壳与阴影
  c.save();
  c.shadowBlur = 9 * scale;
  c.shadowColor = '#020707c0';
  c.shadowOffsetY = 7 * scale;
  rim(67, '#0d1719');
  c.restore();

  rim(64, grad(c, -55, -61, 100, 125, '#b4a379', '#567775', '#274645', '#193133', '#5e6052'));
  rim(61, '#142529');
  rim(59, grad(c, 0, -55, 0, 110, '#527573', '#2f5452', '#203837'));

  // 四向接口喉管与角部螺栓
  c.save();
  for (let r = 0; r < 4; r++) {
    c.rotate(pi / 2);
    box(c, -29, -66, 58, 31, '#152528', 5);
    box(c, -26, -64, 52, 28, grad(c, -26, 0, 52, 0, '#996532', '#dbb970', '#6d4626', '#edbf6f', '#835627'), 4);
    box(c, -21, -65, 42, 24, '#101a1d', 3);
    for (let v = 0; v < 3; v++) {
      box(c, -19, -62 + v * 7, 38, 6, grad(c, 0, -62 + v * 7, 0, 6, '#121e22', '#869995', '#354749'), 1.5);
    }
    box(c, 33, 33, 22, 22, '#162729', 5);
    box(c, 34, 34, 19, 18, grad(c, 35, 34, 0, 17, '#678581', '#284a49'), 4);
    bolt(c, 43, 43, 5);
  }
  c.restore();

  // 中央铜环与 8 颗螺栓
  dot(c, 0, 0, 45, '#10191b');
  dot(c, 0, 0, 43, grad(c, -35, -33, 68, 80, '#fff0b0', '#b78545', '#593e23', '#d1a056'));
  dot(c, 0, 0, 39, '#3c2c1e');
  dot(c, 0, 0, 37, grad(c, 0, -42, 0, 88, '#ad7938', '#edbe6d', '#69421b'));
  c.save();
  for (let i = 0; i < 8; i++) {
    c.rotate(pi / 4);
    bolt(c, 0, 34, 2.6);
  }
  c.restore();

  // 三个出口：未连接画盲板，已连接画过料指示灯（由真实分配/到达事件驱动短暂亮起）
  for (const outlet of spec.outlets) {
    const ang = dirToAngle(outlet.dir);
    c.save();
    c.rotate(ang);
    if (!outlet.connected) {
      box(c, 50, -24, 23, 48, '#0b1418', 4);
      box(c, 51, -22, 20, 44, grad(c, 50, 0, 20, 0, '#637773', '#203637', '#526563'), 3);
      bolt(c, 61, -15, 3);
      bolt(c, 61, 15, 3);
      box(c, 57, -6, 8, 12, '#142426', 2);
    } else {
      const flashKey = `${spec.cellId}:${outlet.dir}`;
      const flashUntil = activeFlashes.get(flashKey) ?? 0;
      const isLit = outlet.receivable && nowMs < flashUntil;
      box(c, 72, -16, 9, 32, '#101a1c', 3);
      if (isLit) {
        c.shadowColor = '#79ffcb';
        c.shadowBlur = 12;
      }
      box(c, 74, -12, 5, 24, !outlet.receivable ? '#514940' : isLit ? '#aeffe0' : '#4d7367', 2);
    }
    c.restore();
  }

  // 中心严禁绘制方向指针：使用完全旋转对称的 8 叶片密封叶轮
  dot(c, 0, 0, 31, '#101e20');
  dot(c, 0, 0, 28, grad(c, -19, -15, 39, 35, '#8b9e95', '#314b4a', '#122122'));
  dot(c, 0, 0, 24, '#122527');
  c.save();
  c.rotate(spinAngle);
  for (let j = 0; j < 8; j++) {
    c.rotate(pi / 4);
    box(c, 9, -3, 13, 6, grad(c, 10, -3, 0, 6, '#d1c19b', '#97714a', '#4e402e'), 2);
  }
  c.restore();
  dot(c, 0, 0, 14, '#122225');
  dot(c, 0, 0, 12, grad(c, -6, -9, 12, 18, '#d6c095', '#977445', '#674525'));
  bolt(c, 0, 0, 6);

  c.restore();
}

function drawMachineShadow(c: CanvasRenderingContext2D, x: number, y: number): void {
  c.save();
  c.translate(x, y + 36);
  c.scale(86, 36);
  const g = c.createRadialGradient(0, 0, 0.08, 0, 0, 1);
  g.addColorStop(0, 'rgba(3, 9, 14, 0.85)');
  g.addColorStop(1, 'rgba(3, 9, 14, 0)');
  box(c, -1, -1, 2, 2, g);
  c.restore();
}

export class WorkshopCanvasController {
  private rafId = 0;
  private travel = 0;
  private lastTs = 0;
  private flashes = new Map<string, number>();
  private cargo = new WorkshopCargoTracker();
  private lastStateRef: GameState | null = null;
  private getState: () => GameState | null;
  private isVisible: () => boolean;

  constructor(opts: { getState: () => GameState | null; isVisible: () => boolean }) {
    this.getState = opts.getState;
    this.isVisible = opts.isVisible;
  }

  /** 切档/读档/重置时彻底清空在途货物、已入库成品动画与分流灯残留 */
  reset(): void {
    this.cargo.reset(null);
    this.flashes.clear();
    this.lastStateRef = null;
  }

  private ensureStateBound(s: GameState): void {
    if (this.lastStateRef !== null && this.lastStateRef !== s) {
      this.cargo.reset(s);
      this.flashes.clear();
    }
    this.lastStateRef = s;
  }

  /** 读取当前真实在途货物列表（供调试与测试校验） */
  getActiveCargoParcels(): readonly ActiveCargoParcel[] {
    return this.cargo.getParcels();
  }

  /** 由真实工坊分配/改派/到达/完工事件驱动：更新真实在途货物并点亮沿途分流器对应出口过料灯 480ms */
  onFlowEvent(ev: WorkshopFlowEvent): void {
    const s = this.getState();
    if (!s) return;
    this.ensureStateBound(s);
    const now = performance.now();
    this.cargo.onFlowEvent(s.workshop, ev, now);
    if (!ev.toId || (ev.kind !== 'pickup' && ev.kind !== 'raw-enqueue' && ev.kind !== 'assign' && ev.kind !== 'deliver')) return;
    const path =
      ev.kind === 'pickup' || ev.kind === 'raw-enqueue'
        ? findConnectedPathFromSource(s.workshop, ev.toId, ev.fromId !== 'source' ? ev.fromId : undefined)
        : findConnectedCellPath(s.workshop, ev.fromId, ev.toId);
    if (!path) return;
    const passes = extractSplitterPassesOnPath(s.workshop, path);
    if (passes.length === 0) return;
    const until = now + 480;
    for (const p of passes) {
      this.flashes.set(`${p.splitterId}:${p.outDir as Dir}`, until);
    }
  }

  start(): void {
    if (this.rafId) return;
    this.lastTs = performance.now();
    const loop = (now: number) => {
      this.rafId = requestAnimationFrame(loop);
      const dt = Math.min(0.06, Math.max(0, (now - this.lastTs) / 1000));
      this.lastTs = now;
      if (!this.isVisible()) return;
      this.renderFrame(now, dt);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  /** 允许在 DOM 重绘后立即同步一帧，避免切换视图或建造时闪烁 */
  renderNow(): void {
    if (!this.isVisible()) return;
    this.renderFrame(performance.now(), 0);
  }

  private renderFrame(now: number, dt: number): void {
    const s = this.getState();
    if (!s) return;
    const canvas = document.querySelector<HTMLCanvasElement>('[data-k="ws-canvas"]');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const c = canvas.getContext('2d');
    if (!c) return;

    const ws = s.workshop;
    const snap = getWorkshopStaffSnapshot(s);
    const bal = evaluateWorkshopBalance(s, snap);
    const diag = snap.diagnosis;

    const anyRunning =
      ws.active &&
      snap.runningPressIds.length > 0 &&
      snap.runningLoaderIds.length > 0 &&
      bal.effectiveBatchesPerMin > 0;
    const hasMaterialFlow =
      s.materials > 0 ||
      snap.runningPressIds.some((id) => {
        const pc = ws.layout[id];
        if (!pc) return false;
        if (pc.inProgress || (pc.inputBuffer ?? 0) > 0) return true;
        const need = RECIPES[pc.recipe ?? 'pistol1'].materialsPerBatch;
        return Boolean(pc.autoBuyMaterials) && s.money >= Math.max(0, need - s.materials) * ECONOMY.materialPrice;
      }) ||
      snap.runningLoaderIds.some((id) => Boolean(ws.layout[id]?.inProgress));
    const flowing = anyRunning && hasMaterialFlow;

    const speedPxPerSec = flowing
      ? Math.max(48, Math.min(110, 36 + bal.effectiveBatchesPerMin * 2.2))
      : 0;
    this.travel += dt * speedPxPerSec;

    // 清理过期过料灯
    for (const [k, until] of this.flashes.entries()) {
      if (now >= until) this.flashes.delete(k);
    }

    const graph = buildBeltVisualGraph(ws, {
      runningLoaderIds: new Set(snap.runningLoaderIds),
      runningPressIds: new Set(snap.runningPressIds),
      connectedCells: diag.connectedCells,
      halted: !flowing,
    });

    const scaleX = rect.width / (ws.cols * TILE_UNIT);
    const scaleY = rect.height / (ws.rows * TILE_UNIT);
    const scale = Math.min(scaleX, scaleY);

    c.save();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, rect.width, rect.height);
    c.scale(scaleX, scaleY);

    // 1. 设备底座阴影（另绘设备阴影，不依赖贴图自带阴影）
    for (const [id, cell] of Object.entries(ws.layout)) {
      if (cell.type === 'belt' || cell.type === 'splitter') continue;
      const [cx, cy] = id.split(',').map(Number);
      drawMachineShadow(c, ((cx ?? 0) + 0.5) * TILE_UNIT, ((cy ?? 0) + 0.5) * TILE_UNIT);
    }

    // 检测切档并同步真实在途货物（每帧重算有效路径 + 按时钟/墙钟即时过期，严禁假货与补播）
    this.ensureStateBound(s);
    this.cargo.sync(s, dt * 1000, now);

    const activeParcels = this.cargo.getParcels();
    const cargoEffects = this.cargo.getCargoEffects();

    // 2. 全局多 Pass 分层绘制连续履带链与汇流支轨（Pass 1 护轨外框 -> Pass 2 融通履面 -> Pass 3 链板箭头 + 载货支路置顶）
    drawBeltGraphMultiPass(c, graph, this.travel, activeParcels, ws);

    for (const cp of graph.couplers) drawCoupler(c, cp);

    // 真实事件驱动货物（沿履带中心线与 90° 缓和弯道连续切线移动，含原料出箱/移动/收箱动画）
    for (const parcel of [...activeParcels, ...cargoEffects]) {
      const pt = sampleCellPathPoint(parcel.path, parcel.progress, ws);
      if (!pt) continue;
      c.save();
      c.translate(pt.x, pt.y);
      c.rotate(pt.angle);
      if (parcel.kind === 'raw') {
        if (parcel.phase === 'spawn') {
          const t = Math.max(0, Math.min(1, parcel.phaseProgress ?? 1));
          const ease = 1 - (1 - t) * (1 - t);
          c.globalAlpha = 0.35 + 0.65 * ease;
          const sc = 0.72 + 0.28 * ease;
          c.scale(sc, sc);
        } else if (parcel.phase === 'receive') {
          const t = Math.max(0, Math.min(1, parcel.phaseProgress ?? 0));
          const ease = t * t;
          c.globalAlpha = Math.max(0, 1 - ease);
          const sc = 1 - 0.32 * ease;
          c.scale(sc, sc);
        }
        drawRawCrate(c, 0, 0);
      } else if (parcel.kind === 'rounds') {
        drawRounds(c, 0, 0);
      } else {
        drawIngot(c, 0, 0);
      }
      c.restore();
    }

    // 4. 自动分流器（无方向指针，中心旋转对称叶轮，出口过料灯由真实事件驱动）
    for (const sp of graph.splitters) {
      const anyReceivable = sp.outlets.some((o) => o.receivable);
      const spin = flowing && anyReceivable ? this.travel * 0.0102 : 0;
      drawSplitter(c, sp, scale, spin, this.flashes, now);
    }

    c.restore();
  }
}
