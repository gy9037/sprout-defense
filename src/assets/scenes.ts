// RC3/RC4 场景背景与工坊美术资源静态导入（兼容 vite build 与 build:standalone 单文件内联，零外部请求）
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
} as const;

export const WORKSHOP_ART = {
  frameBulkhead,
  machineSource,
  machinePress,
  machineBin,
} as const;
