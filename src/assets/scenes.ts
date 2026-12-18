// RC3/RC4/RC9 场景背景与工坊美术资源静态导入（兼容 vite build 与 build:standalone 单文件内联，零外部请求）
// RC9 预留槽位设为 null，待视觉资产交付后直接静态 import 替换即可零逻辑改动接入。
import bgWorkshopBay from './art/bg-workshop-bay.webp';
import bgWarehouseRack from './art/bg-warehouse-rack.webp';
import bgCoastalChart from './art/bg-coastal-chart.webp';
import frameBulkhead from './art/frame-bulkhead.webp';
import machineSource from './art/machine-source.webp';
import machinePress from './art/machine-press.webp';
import machineBin from './art/machine-bin.webp';

export const SCENE_BGS = {
  workshop: bgWorkshopBay,
  warehouse: bgWarehouseRack,
  coastalChart: bgCoastalChart,
  /** RC9 P1：标题页专属 Hero（未到位时自动回退 workshop） */
  heroArkTitle: null as string | null,
  /** RC9 P1：黑市/整备台专属背景（未到位时自动回退深色面板） */
  marketDock: null as string | null,
} as const;

export const WORKSHOP_ART = {
  frameBulkhead,
  machineSource,
  machinePress,
  machineBin,
  /** RC9 P0：装料台、输送带、分流器贴图槽位（未到位时回退既有矢量图形） */
  machineLoader: null as string | null,
  machineBelt: null as string | null,
  machineSplitter: null as string | null,
  /** RC9 P0：副官半身像槽位（未到位时回退工业徽章头像） */
  avatarCaptain: null as string | null,
  /** RC9 P2：铆钉边框装饰纹理槽位 */
  uiDividerRivet: null as string | null,
} as const;
