// Phaser 3 2.5D 战场定制美术素材静态导入（自动内联，兼容 vite build 与 build:standalone）

import bgSalvageYard from './bg-salvage-yard.jpg';
import unitPistol from './unit-pistol.png';
import unitRifle from './unit-rifle.png';
import enemyMutant from './enemy-mutant.png';
import propCargoShed from './prop-cargo-shed.png';
import propCaptureBeacon from './prop-capture-beacon.png';

export const BATTLE_ASSETS = {
  bgSalvageYard,
  unitPistol,
  unitRifle,
  enemyMutant,
  propCargoShed,
  propCaptureBeacon,
} as const;
