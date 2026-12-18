// Phaser 3 2.5D 战场定制美术素材静态导入（自动内联，兼容 vite build 与 build:standalone）

import bgSalvageYard from './bg-salvage-yard.jpg';
import unitPistol from './unit-pistol.png';
import unitRifle from './unit-rifle.png';
import enemyMutant from './enemy-mutant.png';
import propCargoShed from './prop-cargo-shed.png';
import propCaptureBeacon from './prop-capture-beacon.png';
import { MAP_TILE_IDS } from '../core/config.ts';

export const BATTLE_ASSETS = {
  bgSalvageYard,
  /** RC9 P2：灯塔哨所 / 油轮残骸专属战场底图槽位（未到位时自动回退 bgSalvageYard） */
  bgLighthouseOutpost: null as string | null,
  bgOilTanker: null as string | null,
  unitPistol,
  unitRifle,
  enemyMutant,
  propCargoShed,
  propCaptureBeacon,
} as const;

export function battleBgForTile(tileId: string): string {
  if (tileId === MAP_TILE_IDS.lighthouseOutpost && BATTLE_ASSETS.bgLighthouseOutpost) {
    return BATTLE_ASSETS.bgLighthouseOutpost;
  }
  if (tileId === MAP_TILE_IDS.oilTankerWreck && BATTLE_ASSETS.bgOilTanker) {
    return BATTLE_ASSETS.bgOilTanker;
  }
  return BATTLE_ASSETS.bgSalvageYard;
}
