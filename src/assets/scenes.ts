// RC3 场景背景美术资源静态导入（兼容 vite build 与 build:standalone 单文件内联，零外部请求）
import bgWorkshopBay from './art/bg-workshop-bay.webp';
import bgWarehouseRack from './art/bg-warehouse-rack.webp';
import bgCoastalChart from './art/bg-coastal-chart.webp';

export const SCENE_BGS = {
  workshop: bgWorkshopBay,
  warehouse: bgWarehouseRack,
  coastalChart: bgCoastalChart,
} as const;
