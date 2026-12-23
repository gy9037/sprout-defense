// RC3/RC4/RC9 v17/v18 场景背景、研发图集与工坊机台美术资源静态导入（兼容 vite build 与 build:standalone 单文件内联，零外部请求）
import deckA2 from './art/deck-a2.webp';
import floorA from './art/floor-a.webp';
import bayV18 from './art/bay-v18.webp';
import benchV18 from './art/bench-v18.webp';
import itemsV18 from './art/items-v18.webp';
import researchAtlas from './art/research-atlas.webp';
import bgWarehouseRack from './art/bg-warehouse-rack.webp';
import bgCoastalChart from './art/bg-coastal-chart.webp';
import frameBulkhead from './art/frame-bulkhead.webp';
import machineSource from './art/machine-source.webp';
import machinePress from './art/machine-press.webp';
import machineBin from './art/machine-bin.webp';
import machineLoader from './art/machine-loader.webp';

export const SCENE_BGS = {
  /** RC9 v17：工坊甲板 A2 全宽俯视大舱（1672×941，cover 偏上 44%） */
  workshop: deckA2,
  /** RC9 v17：生产间 A 青灰水密舱板（1807×870，回退保留） */
  workshopFloor: floorA,
  /** RC9 v18：生产间九宫格舱壁与中央金属甲板（1536×1024，sliceTRBL [128,128,144,128]） */
  bayV18,
  /** RC9 v18：拆解整备台 2:1 无字背景场景（1774×887） */
  benchV18,
  /** RC9 v18：返航物资与整备图标透明图集（1254×1254，2×2） */
  itemsV18,
  /** RC9 v17：研发器械 4×3 图集（1448×1086，每格 362×362） */
  researchAtlas,
  warehouse: bgWarehouseRack,
  coastalChart: bgCoastalChart,
  /** RC9 P1：标题页专属 Hero（未到位时自动回退 A2 甲板） */
  heroArkTitle: null as string | null,
  /** RC9 P1：黑市/整备台专属背景（未到位时自动回退深色面板） */
  marketDock: null as string | null,
} as const;

export const WORKSHOP_ART = {
  frameBulkhead,
  machineSource,
  machinePress,
  machineBin,
  machineLoader,
  /** 输送带与分流器由 Canvas 实时绘制（金属链板、双侧铜护轨、套口与对称叶轮） */
  machineBelt: null as string | null,
  machineSplitter: null as string | null,
  /** RC9 P0：副官半身像槽位（未到位时回退工业徽章头像） */
  avatarCaptain: null as string | null,
  /** RC9 P2：铆钉边框装饰纹理槽位 */
  uiDividerRivet: null as string | null,
} as const;

export interface MachineSpriteGeometry {
  /** 可见轮廓中心在原图中的归一化锚点（alpha > 55，严格对照 manifest.json） */
  anchorX: number;
  anchorY: number;
  /** 相对格宽（100%）的绘制宽高与左上角偏移百分比，使可见长边严格占格宽 86% 并居中 */
  widthPct: number;
  heightPct: number;
  leftPct: number;
  topPct: number;
}

/** 4 份机台图按 manifest.json 可见边界（alpha > 55）预计算的 86% 格宽居中缩放参数 */
export const MACHINE_SPRITE_GEOMETRY: Record<'source' | 'press' | 'bin' | 'loader', MachineSpriteGeometry> = {
  source: {
    anchorX: 0.4875,
    anchorY: 0.5875,
    widthPct: 100.438,
    heightPct: 100.438,
    leftPct: 1.0365,
    topPct: -9.0073,
  },
  press: {
    anchorX: 0.4984375,
    anchorY: 0.49375,
    widthPct: 91.7333,
    heightPct: 91.7333,
    leftPct: 4.2767,
    topPct: 4.7067,
  },
  bin: {
    anchorX: 0.50625,
    anchorY: 0.5421875,
    widthPct: 101.9259,
    heightPct: 101.9259,
    leftPct: -1.6,
    topPct: -5.263,
  },
  loader: {
    anchorX: 0.501953125,
    anchorY: 0.50390625,
    widthPct: 102.8785,
    heightPct: 102.8785,
    leftPct: -1.6402,
    topPct: -1.8411,
  },
};

export function machineSpriteStyle(kind: 'source' | 'press' | 'bin' | 'loader'): string {
  const g = MACHINE_SPRITE_GEOMETRY[kind];
  return `width:${g.widthPct.toFixed(3)}%;height:${g.heightPct.toFixed(3)}%;left:${g.leftPct.toFixed(3)}%;top:${g.topPct.toFixed(3)}%`;
}
