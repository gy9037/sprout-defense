import { WORKBENCH } from './config.ts';
import type { GameState } from './state.ts';

export type WorkbenchResult = { ok: true } | { ok: false; reason: string };

const ok: WorkbenchResult = { ok: true };
const fail = (reason: string): WorkbenchResult => ({ ok: false, reason });

export type DamagedTarget = 'tutorial_ak47' | 'damaged_weapon';

/** 是否处于 A18 教学防误拆/防误卖保护期（首把 AK-47 尚未修好且仍持有待修 AK-47） */
export function isTutorialProtectionActive(s: GameState): boolean {
  return !s.workbench.firstRifleRepaired && s.damagedTutorialAk47 > 0;
}

export function researchWorkbenchBlock(s: GameState): string | null {
  if (s.workbench.researched) return '已研究回收整备台';
  if (s.workbenchBlueprint < WORKBENCH.researchBlueprintCost) {
    return `缺少整备台图纸（需 ${WORKBENCH.researchBlueprintCost} 份，请先探索近海漂浮残骸）`;
  }
  if (s.money < WORKBENCH.researchMoneyCost) {
    return `余额不足：研究整备台需 ${WORKBENCH.researchMoneyCost} 金，现有 ${s.money} 金`;
  }
  return null;
}

export function researchWorkbench(s: GameState): WorkbenchResult {
  const b = researchWorkbenchBlock(s);
  if (b) return fail(b);
  s.workbenchBlueprint -= WORKBENCH.researchBlueprintCost;
  s.money -= WORKBENCH.researchMoneyCost;
  s.workbench.researched = true;
  return ok;
}

export function deployWorkbenchBlock(s: GameState): string | null {
  if (!s.workbench.researched) return '尚未研究整备台，请先完成研究';
  if (s.workbench.deployed) return '回收整备台已部署';
  if (s.deviceParts < WORKBENCH.deployDevicePartsCost) {
    return `设备零件不足：部署需 ${WORKBENCH.deployDevicePartsCost} 个设备零件，现有 ${s.deviceParts} 个`;
  }
  return null;
}

export function deployWorkbench(s: GameState): WorkbenchResult {
  const b = deployWorkbenchBlock(s);
  if (b) return fail(b);
  s.deviceParts -= WORKBENCH.deployDevicePartsCost;
  s.workbench.deployed = true;
  // 首次建成整备台触发机械师等级 Ⅰ→Ⅱ，普通人力上限 3→5（PRD 第 04 节）
  if (s.mechanicLevel < 2) s.mechanicLevel = 2;
  return ok;
}

export function dismantleWeaponBlock(s: GameState, target: DamagedTarget): string | null {
  if (!s.workbench.deployed) return '尚未部署回收整备台';
  if (target === 'tutorial_ak47') {
    if (s.damagedTutorialAk47 < 1) return '没有教学待修 AK-47';
    if (!s.workbench.firstRifleRepaired) {
      return '教学保护：这是唯一待修 AK-47，请保留用于首修（可拆解另一件损坏武器获取枪械零件）';
    }
    return null;
  }
  if (s.damagedWeapons < 1) return '没有可拆解的损坏武器';
  return null;
}

export function dismantleWeapon(s: GameState, target: DamagedTarget): WorkbenchResult {
  const b = dismantleWeaponBlock(s, target);
  if (b) return fail(b);
  if (target === 'tutorial_ak47') {
    s.damagedTutorialAk47 -= 1;
  } else {
    s.damagedWeapons -= 1;
  }
  s.gunParts += WORKBENCH.dismantleGunPartsYield;
  return ok;
}

export function repairTutorialRifleBlock(s: GameState): string | null {
  if (!s.workbench.deployed) return '尚未部署回收整备台';
  if (s.damagedTutorialAk47 < 1) return '没有待修的 AK-47';
  if (s.gunParts < WORKBENCH.repairGunPartsCost) {
    return `枪械零件不足：维修需 ${WORKBENCH.repairGunPartsCost} 个枪械零件，现有 ${s.gunParts} 个（设备零件不可替代枪械零件）`;
  }
  if (s.money < WORKBENCH.repairMoneyCost) {
    return `余额不足：维修 AK-47 需 ${WORKBENCH.repairMoneyCost} 金，现有 ${s.money} 金`;
  }
  return null;
}

export function repairTutorialRifle(s: GameState): WorkbenchResult {
  const b = repairTutorialRifleBlock(s);
  if (b) return fail(b);
  s.damagedTutorialAk47 -= 1;
  s.gunParts -= WORKBENCH.repairGunPartsCost;
  s.money -= WORKBENCH.repairMoneyCost;
  s.rifles += 1;
  s.workbench.firstRifleRepaired = true;
  return ok;
}

export function sellDamagedWeaponBlock(s: GameState, target: DamagedTarget): string | null {
  if (target === 'tutorial_ak47') {
    if (s.damagedTutorialAk47 < 1) return '没有教学待修 AK-47';
    if (!s.workbench.firstRifleRepaired) {
      return '教学保护：这是唯一待修 AK-47，首修完成前禁止出售';
    }
    return null;
  }
  if (s.damagedWeapons < 1) return '没有可出售的损坏武器';
  if (isTutorialProtectionActive(s)) {
    const remainingPotentialParts =
      s.gunParts + (s.damagedWeapons - 1) * WORKBENCH.dismantleGunPartsYield;
    if (remainingPotentialParts < WORKBENCH.repairGunPartsCost) {
      return `教学保护：出售该损坏武器将导致无法凑齐首修 AK-47 所需的 ${WORKBENCH.repairGunPartsCost} 个枪械零件`;
    }
  }
  return null;
}

export function sellDamagedWeapon(s: GameState, target: DamagedTarget): WorkbenchResult {
  const b = sellDamagedWeaponBlock(s, target);
  if (b) return fail(b);
  if (target === 'tutorial_ak47') {
    s.damagedTutorialAk47 -= 1;
  } else {
    s.damagedWeapons -= 1;
  }
  s.money += WORKBENCH.damagedWeaponSellPrice;
  return ok;
}

export function sellGunPartsBlock(s: GameState, qty: number): string | null {
  if (!Number.isFinite(qty)) return '出售数量无效';
  const n = Math.floor(qty);
  if (n <= 0) return '出售数量须大于 0';
  if (s.gunParts < n) return `枪械零件不足：现有 ${s.gunParts} 个`;
  if (isTutorialProtectionActive(s)) {
    const remainingPotentialParts =
      s.gunParts - n + s.damagedWeapons * WORKBENCH.dismantleGunPartsYield;
    if (remainingPotentialParts < WORKBENCH.repairGunPartsCost) {
      return `教学保护：首把 AK-47 维修需保留 ${WORKBENCH.repairGunPartsCost} 个枪械零件，出售将导致零件不足（首修完成后解除保护）`;
    }
  }
  return null;
}

export function sellGunParts(s: GameState, qty: number = 1): WorkbenchResult {
  const b = sellGunPartsBlock(s, qty);
  if (b) return fail(b);
  const n = Math.floor(qty);
  s.gunParts -= n;
  s.money += n * WORKBENCH.gunPartSellPrice;
  return ok;
}
