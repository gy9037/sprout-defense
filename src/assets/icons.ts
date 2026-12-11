// 定制美术贴图静态导入槽位（兼容 vite build 与 build:standalone 单文件内联）。
// 后续美术资产落盘至 src/assets/ 后，直接在此通过静态 import 填入对应槽位，
// Vite（已配置 assetsInlineLimit）会自动内联；槽位为 null 时优雅回退为内置 SVG 几何图标。

export type IconSlot =
  | 'ark'
  | 'tutorial_wreck'
  | 'resource_point'
  | 'explore_spot'
  | 'fog'
  | 'warehouse'
  | 'workbench'
  | 'pistol'
  | 'ak47'
  | 'damaged_weapon';

// 示例（后续有贴图时取消注释并替换对应 null）：
// import arkImg from './landmark-ark.png';
// import wreckImg from './landmark-wreck.png';
// import yardImg from './landmark-salvage-yard.png';
// import exploreImg from './landmark-explore.png';
// import warehouseImg from './facility-warehouse.png';
// import workbenchImg from './facility-workbench.png';

export const ICON_ASSETS: Record<IconSlot, string | null> = {
  ark: null,
  tutorial_wreck: null,
  resource_point: null,
  explore_spot: null,
  fog: null,
  warehouse: null,
  workbench: null,
  pistol: null,
  ak47: null,
  damaged_weapon: null,
};

const FALLBACK_SVG: Record<IconSlot, string> = {
  ark: '<path d="M3 16h18l-2 4H5l-2-4zm3-2V8l6-4 6 4v6H6zm4-2h4v-2h-4v2z" fill="#d9a441"/>',
  tutorial_wreck:
    '<path d="M4 17l4-8 4 3 4-5 4 10H4z" fill="none" stroke="#e07a5f" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="14" r="1.8" fill="#d9a441"/>',
  resource_point:
    '<rect x="4" y="9" width="16" height="10" rx="1.5" fill="none" stroke="#7fb069" stroke-width="2"/><path d="M8 9V5h8v4M9 14h6" stroke="#7fb069" stroke-width="2"/>',
  explore_spot:
    '<circle cx="12" cy="12" r="7" fill="none" stroke="#7ea6d9" stroke-width="2" stroke-dasharray="3 2"/><circle cx="12" cy="12" r="2.2" fill="#7ea6d9"/>',
  fog: '<path d="M4 10c2-1.5 4 1.5 6 0s4 1.5 6 0 3 1 4 0M4 15c2-1.5 4 1.5 6 0s4 1.5 6 0 3 1 4 0" fill="none" stroke="#666a60" stroke-width="1.6" stroke-linecap="round"/>',
  warehouse:
    '<path d="M3 10l9-6 9 6v10H3V10z" fill="none" stroke="#d9a441" stroke-width="1.8"/><path d="M8 20v-6h8v6" fill="none" stroke="#e6e4dc" stroke-width="1.6"/>',
  workbench:
    '<path d="M4 11h16v3H4v-3zm2 3v6M18 14v6M7 8l3-3 2 2 3-3" fill="none" stroke="#d9a441" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  pistol:
    '<path d="M5 9h12v4h-6l-2 6H6l1.5-6H5V9z" fill="none" stroke="#e6e4dc" stroke-width="1.8" stroke-linejoin="round"/>',
  ak47: '<path d="M3 12h15l3-1v3l-3-1h-4l-1 5h-2.5l1-5H7l-3 2v-3z" fill="none" stroke="#7fb069" stroke-width="1.7" stroke-linejoin="round"/>',
  damaged_weapon:
    '<path d="M4 12h16M7 9l4 6M15 8l-3 8" fill="none" stroke="#e07a5f" stroke-width="1.8" stroke-linecap="round"/>',
};

export function renderIcon(slot: IconSlot, alt = '', size = 22): string {
  const src = ICON_ASSETS[slot];
  if (src) {
    return `<img class="slot-icon" data-icon-slot="${slot}" src="${src}" alt="${alt}" width="${size}" height="${size}">`;
  }
  return `<svg class="slot-icon" data-icon-slot="${slot}" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${FALLBACK_SVG[slot]}</svg>`;
}
