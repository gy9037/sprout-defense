// 定制美术贴图静态导入槽位（兼容 vite build 与 build:standalone 单文件内联）。
// Vite 已配置 assetsInlineLimit，静态导入图片将自动内联为 data URL；无图槽位回退内置 SVG。

import mapArkImg from './map-ark.png';
import mapWreckImg from './map-wreck.png';
import mapSalvageYardImg from './map-salvage-yard.png';
import mapExploreBuoyImg from './map-explore-buoy.png';
import iconPistolAmmoImg from './icon-pistol-ammo.png';
import iconRifleAmmoImg from './icon-rifle-ammo.png';
import iconWorkbenchImg from './icon-workbench.png';
import iconAk47Img from './icon-ak47.png';
import iconMaterialsImg from './icon-materials.png';

export type IconSlot =
  | 'coin'
  | 'ark'
  | 'tutorial_wreck'
  | 'resource_point'
  | 'map_lighthouse'
  | 'map_oil_tanker'
  | 'explore_spot'
  | 'fog'
  | 'warehouse'
  | 'workbench'
  | 'pistol'
  | 'ak47'
  | 'pistol_ammo'
  | 'rifle_ammo'
  | 'damaged_weapon'
  | 'materials'
  | 'device_part'
  | 'gun_part'
  | 'blueprint';

export type V18AtlasKey = 'plan' | 'part' | 'gun' | 'gold';

const V18_ATLAS_MAP: Partial<Record<IconSlot, V18AtlasKey>> = {
  blueprint: 'plan',
  device_part: 'part',
  gun_part: 'part',
  damaged_weapon: 'gun',
  ak47: 'gun',
  coin: 'gold',
};

export const ICON_ASSETS: Record<IconSlot, string | null> = {
  coin: null,
  ark: mapArkImg,
  tutorial_wreck: mapWreckImg,
  resource_point: mapSalvageYardImg,
  map_lighthouse: null,
  map_oil_tanker: null,
  explore_spot: mapExploreBuoyImg,
  fog: null,
  warehouse: null,
  workbench: iconWorkbenchImg,
  pistol: null,
  ak47: iconAk47Img,
  pistol_ammo: iconPistolAmmoImg,
  rifle_ammo: iconRifleAmmoImg,
  damaged_weapon: null,
  materials: iconMaterialsImg,
  device_part: null,
  gun_part: null,
  blueprint: null,
};

const FALLBACK_SVG: Record<IconSlot, string> = {
  coin: '<circle cx="12" cy="12" r="10" fill="#c08431" stroke="#ffdc83"/><circle cx="12" cy="12" r="7.5" fill="#edb346" stroke="#9b651a"/><path d="m12 6 4 6-4 6-4-6Z" fill="#fff2b0"/>',
  ark: '<path d="M3 16h18l-2 4H5l-2-4zm3-2V8l6-4 6 4v6H6zm4-2h4v-2h-4v2z" fill="#d9a441"/>',
  tutorial_wreck:
    '<path d="M4 17l4-8 4 3 4-5 4 10H4z" fill="none" stroke="#e07a5f" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="14" r="1.8" fill="#d9a441"/>',
  map_lighthouse:
    '<path d="M10 4h4l1 14H9L10 4zM7 20h10" fill="none" stroke="#d9a441" stroke-width="2"/><circle cx="12" cy="8" r="1.5" fill="#f6c16a"/>',
  map_oil_tanker:
    '<path d="M3 15l3 4h12l3-4H3zm3-3h12v3H6v-3z" fill="none" stroke="#e07a5f" stroke-width="2"/>',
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
  pistol_ammo: '<rect x="9" y="5" width="6" height="14" rx="2" fill="none" stroke="#d9a441" stroke-width="1.8"/>',
  rifle_ammo: '<path d="M10 4l2-2 2 2v16h-4V4z" fill="none" stroke="#7fb069" stroke-width="1.8"/>',
  damaged_weapon:
    '<path fill="#d6b896" d="M1 7h11l-3 4 2 1-4 1-2 6H1l2-8H1zm13 1h9v4h-5v2h-6l2-3-2-1z"/><path stroke="#ff815d" stroke-width="2" fill="none" d="m14 3-4 7 4 2-5 8"/>',
  materials:
    '<rect x="3" y="9" width="18" height="12" rx="2" fill="#4f3e26" stroke="#e8a948" stroke-width="1.6"/><path d="M3 13h18" stroke="#e8a948" stroke-width="1.4"/><polygon points="6,9 9,4 15,4 18,9" fill="#c88a36" stroke="#ffd88d" stroke-width="1.2"/><circle cx="9" cy="17" r="1.7" fill="#ffd88d"/><circle cx="15" cy="17" r="1.7" fill="#7bd3a8"/>',
  device_part:
    '<circle cx="12" cy="12" r="4" fill="none" stroke="#90bea4" stroke-width="1.8"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" stroke="#90bea4" stroke-width="1.8" stroke-linecap="round"/>',
  gun_part:
    '<path d="M5 14l6-6 3 3-6 6H5v-3zm9-9l2-2 3 3-2 2-3-3z" fill="none" stroke="#e2a856" stroke-width="1.7" stroke-linejoin="round"/>',
  blueprint:
    '<rect x="4" y="5" width="16" height="14" rx="1.5" fill="none" stroke="#7cb6d8" stroke-width="1.8"/><path d="M7 9h10M7 13h6M15 13h2M7 16h4" stroke="#7cb6d8" stroke-width="1.5" stroke-linecap="round"/>',
};

export function renderIcon(slot: IconSlot, alt = '', size = 24): string {
  const src = ICON_ASSETS[slot];
  if (src) {
    return `<img class="slot-icon" data-icon-slot="${slot}" src="${src}" alt="${alt}" width="${size}" height="${size}">`;
  }
  return `<svg class="slot-icon" data-icon-slot="${slot}" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${FALLBACK_SVG[slot]}</svg>`;
}

/** 返航物资箱与整备台专用：优先使用 V18 透明物品图集（plan/part/gun/gold），未覆盖槽位回退 renderIcon */
export function renderV18LootIcon(slot: IconSlot, alt = '', size = 56): string {
  const atlasKey = V18_ATLAS_MAP[slot];
  if (atlasKey) {
    return `<span class="v18-item v18-item-${atlasKey}" data-icon-slot="${slot}" data-v18-atlas="${atlasKey}" style="width:${size}px;height:${size}px" role="img" aria-label="${alt}"></span>`;
  }
  return renderIcon(slot, alt, size);
}
