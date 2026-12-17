import { RECIPES, WEAPONS, type RecipeId, type WeaponId } from './config.ts';
import { idleWorkers, type GameState, type SquadMemberLoadout } from './state.ts';

export const MAG_ROUNDS = 12;
export const MAX_MAGS = 10;
export const MAX_LOADOUT_AMMO = MAG_ROUNDS * MAX_MAGS;

export interface LoadoutPreset {
  id: string;
  name: string;
  weapon: WeaponId;
  ammo: number;
  isDefault?: boolean;
}

export interface PresetStockInfo {
  presetId: string;
  weaponStock: number;
  ammoRecipe: RecipeId;
  ammoStock: number;
  /** 当前仓库最多可配齐多少套该方案 */
  maxSets: number;
  /** 若连 1 套都配不齐，给出明确缺口说明 */
  shortageText: string | null;
}

export type LoadoutResult = { ok: true } | { ok: false; reason: string };

const ok: LoadoutResult = { ok: true };
const fail = (reason: string): LoadoutResult => ({ ok: false, reason });

export function createDefaultLoadoutPresets(): LoadoutPreset[] {
  return [
    { id: 'preset-pistol', name: '手枪配套', weapon: 'pistol', ammo: 12, isDefault: true },
    { id: 'preset-rifle', name: '步枪配套', weapon: 'ak47', ammo: 12, isDefault: true },
  ];
}

export function addLoadoutPreset(
  s: GameState,
  name: string,
  weapon: WeaponId,
  ammo: number,
): LoadoutResult {
  const trimmed = name.trim();
  if (!trimmed) return fail('配套名称不能为空');
  if (trimmed.length > 20) return fail('配套名称不能超过 20 个字');
  if (!Number.isFinite(ammo)) return fail('带弹数量无效');
  const rounds = Math.min(MAX_LOADOUT_AMMO, Math.floor(ammo));
  if (rounds <= 0) return fail('带弹数量须大于 0');
  if (s.loadoutPresets.length >= 8) return fail('最多保存 8 套装备配套方案');
  const id = `preset-custom-${Date.now()}-${s.loadoutPresets.length + 1}`;
  s.loadoutPresets.push({ id, name: trimmed, weapon, ammo: rounds });
  return ok;
}

export function updateLoadoutPreset(
  s: GameState,
  id: string,
  patch: { name?: string; weapon?: WeaponId; ammo?: number },
): LoadoutResult {
  const preset = s.loadoutPresets.find((p) => p.id === id);
  if (!preset) return fail('未找到对应装备配套方案');
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim();
    if (!trimmed) return fail('配套名称不能为空');
    if (trimmed.length > 20) return fail('配套名称不能超过 20 个字');
    preset.name = trimmed;
  }
  if (patch.weapon !== undefined) {
    preset.weapon = patch.weapon;
  }
  if (patch.ammo !== undefined) {
    if (!Number.isFinite(patch.ammo)) return fail('带弹数量无效');
    const rounds = Math.min(MAX_LOADOUT_AMMO, Math.floor(patch.ammo));
    if (rounds <= 0) return fail('带弹数量须大于 0');
    preset.ammo = rounds;
  }
  return ok;
}

export function deleteLoadoutPreset(s: GameState, id: string): LoadoutResult {
  const idx = s.loadoutPresets.findIndex((p) => p.id === id);
  if (idx < 0) return fail('未找到对应装备配套方案');
  if (s.loadoutPresets.length <= 1) return fail('至少需保留 1 套装备配套方案');
  s.loadoutPresets.splice(idx, 1);
  return ok;
}

export function evaluatePresetStock(s: GameState, preset: LoadoutPreset): PresetStockInfo {
  const weaponMeta = WEAPONS[preset.weapon];
  const weaponStock = preset.weapon === 'ak47' ? s.rifles : s.pistols;
  const ammoRecipe = weaponMeta.ammoRecipe;
  const ammoStock = s.ammo[ammoRecipe];
  const setsByAmmo = preset.ammo > 0 ? Math.floor(ammoStock / preset.ammo) : 0;
  const maxSets = Math.min(weaponStock, setsByAmmo);

  const shortages: string[] = [];
  if (weaponStock < 1) {
    shortages.push(`缺 ${weaponMeta.name}（现有 0）`);
  }
  if (ammoStock < preset.ammo) {
    shortages.push(`${RECIPES[ammoRecipe].name}不足（现有 ${ammoStock} / 需 ${preset.ammo} 发）`);
  }

  return {
    presetId: preset.id,
    weaponStock,
    ammoRecipe,
    ammoStock,
    maxSets,
    shortageText: shortages.length ? shortages.join('；') : null,
  };
}

/** 按选定的各套装备配套数量生成出征小队配装清单 */
export function buildSquadFromPresetCounts(
  s: GameState,
  counts: Readonly<Record<string, number>>,
): SquadMemberLoadout[] {
  const squad: SquadMemberLoadout[] = [];
  for (const preset of s.loadoutPresets) {
    const raw = counts[preset.id] ?? 0;
    const n = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    for (let i = 0; i < n; i++) {
      squad.push({ weapon: preset.weapon, ammo: preset.ammo });
    }
  }
  return squad;
}

export interface DispatchShortageItem {
  kind: 'worker' | 'pistol' | 'ak47' | 'pistol1' | 'rifle1';
  label: string;
  have: number;
  used: number;
  needNext: number;
  missing: number;
}

export interface DispatchAddCheck {
  canAdd: boolean;
  /** RC7-fix1 #23：当前已选方案本身是否满足人力、武器与弹药条件可立即出征 */
  currentReady: boolean;
  currentSelectedWorkers: number;
  idleCount: number;
  remainingIdle: number;
  /** 当前已选方案本身的缺口（仅在已选人数 > 0 且超配时非空） */
  currentShortages: DispatchShortageItem[];
  shortages: DispatchShortageItem[];
  reasonText: string;
}

/**
 * RC7/RC7-fix1 #23：综合当前所有已选出征方案，严格区分「已选人数」「当前方案缺口」与「再加 1 人缺口」。
 * 仅当当前已选方案真正满足全部条件可出征时才提示「当前 X 人可出征」。
 */
export function evaluateDispatchAddShortage(
  s: GameState,
  counts: Record<string, number>,
  presetId: string,
): DispatchAddCheck {
  const preset = s.loadoutPresets.find((p) => p.id === presetId);
  const idleCount = idleWorkers(s);
  let usedWorkers = 0;
  const usedWeapons: Record<WeaponId, number> = { pistol: 0, ak47: 0 };
  const usedAmmo: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };

  for (const p of s.loadoutPresets) {
    const n = Math.max(0, Math.floor(counts[p.id] ?? 0));
    if (n <= 0) continue;
    usedWorkers += n;
    usedWeapons[p.weapon] += n;
    usedAmmo[WEAPONS[p.weapon].ammoRecipe] += n * p.ammo;
  }

  // 先核对当前已选方案自身是否存在缺口
  const currentShortages: DispatchShortageItem[] = [];
  if (usedWorkers > idleCount) {
    currentShortages.push({
      kind: 'worker',
      label: '待命雇佣工',
      have: idleCount,
      used: usedWorkers,
      needNext: usedWorkers,
      missing: usedWorkers - idleCount,
    });
  }
  if (usedWeapons.pistol > s.pistols) {
    currentShortages.push({
      kind: 'pistol',
      label: WEAPONS.pistol.name,
      have: s.pistols,
      used: usedWeapons.pistol,
      needNext: usedWeapons.pistol,
      missing: usedWeapons.pistol - s.pistols,
    });
  }
  if (usedWeapons.ak47 > s.rifles) {
    currentShortages.push({
      kind: 'ak47',
      label: WEAPONS.ak47.name,
      have: s.rifles,
      used: usedWeapons.ak47,
      needNext: usedWeapons.ak47,
      missing: usedWeapons.ak47 - s.rifles,
    });
  }
  if (usedAmmo.pistol1 > s.ammo.pistol1) {
    currentShortages.push({
      kind: 'pistol1',
      label: RECIPES.pistol1.name,
      have: s.ammo.pistol1,
      used: usedAmmo.pistol1,
      needNext: usedAmmo.pistol1,
      missing: usedAmmo.pistol1 - s.ammo.pistol1,
    });
  }
  if (usedAmmo.rifle1 > s.ammo.rifle1) {
    currentShortages.push({
      kind: 'rifle1',
      label: RECIPES.rifle1.name,
      have: s.ammo.rifle1,
      used: usedAmmo.rifle1,
      needNext: usedAmmo.rifle1,
      missing: usedAmmo.rifle1 - s.ammo.rifle1,
    });
  }

  const currentReady = usedWorkers > 0 && currentShortages.length === 0;

  if (!preset) {
    return {
      canAdd: false,
      currentReady,
      currentSelectedWorkers: usedWorkers,
      idleCount,
      remainingIdle: Math.max(0, idleCount - usedWorkers),
      currentShortages,
      shortages: [],
      reasonText: '未找到该装备方案',
    };
  }

  const nextWorkers = usedWorkers + 1;
  const wId = preset.weapon;
  const aId = WEAPONS[wId].ammoRecipe;
  const nextWeapon = usedWeapons[wId] + 1;
  const nextAmmo = usedAmmo[aId] + preset.ammo;

  const weaponStock = wId === 'ak47' ? s.rifles : s.pistols;
  const ammoStock = s.ammo[aId];
  const shortages: DispatchShortageItem[] = [];
  const parts: string[] = [];

  if (nextWorkers > idleCount) {
    const missing = nextWorkers - idleCount;
    shortages.push({
      kind: 'worker',
      label: '待命雇佣工',
      have: idleCount,
      used: usedWorkers,
      needNext: nextWorkers,
      missing,
    });
    if (usedWorkers === 0) {
      parts.push(`待命人力不足（现有 ${idleCount} 人），选 1 人需 ${nextWorkers} 名待命雇佣工`);
    } else if (usedWorkers > idleCount) {
      parts.push(`待命人力不足（已选 ${usedWorkers} 人 / 现有 ${idleCount} 人），再加 1 人共缺 ${missing} 名待命雇佣工`);
    } else {
      parts.push(`待命人力 ${usedWorkers}/${idleCount} 已分配，再加 1 人还缺 ${missing} 名待命雇佣工`);
    }
  }

  if (nextWeapon > weaponStock) {
    const missing = nextWeapon - weaponStock;
    const wName = WEAPONS[wId].name;
    shortages.push({
      kind: wId,
      label: wName,
      have: weaponStock,
      used: usedWeapons[wId],
      needNext: nextWeapon,
      missing,
    });
    if (usedWeapons[wId] === 0) {
      parts.push(`${wName}不足（现有 ${weaponStock} 把），选 1 人还缺 ${missing} 把${wName}`);
    } else if (usedWeapons[wId] > weaponStock) {
      parts.push(`${wName}不足（已选 ${usedWeapons[wId]} 把 / 现有 ${weaponStock} 把），再加 1 人共缺 ${missing} 把${wName}`);
    } else {
      parts.push(`${wName} ${usedWeapons[wId]}/${weaponStock} 把已分配，再加 1 人还缺 ${missing} 把${wName}`);
    }
  }

  if (nextAmmo > ammoStock) {
    const missing = nextAmmo - ammoStock;
    const aName = RECIPES[aId].name;
    shortages.push({
      kind: aId,
      label: aName,
      have: ammoStock,
      used: usedAmmo[aId],
      needNext: nextAmmo,
      missing,
    });
    if (usedAmmo[aId] === 0) {
      parts.push(`${aName}不足（现有 ${ammoStock} 发），选 1 人还缺 ${missing} 发`);
    } else if (usedAmmo[aId] > ammoStock) {
      parts.push(`${aName}不足（已选 ${usedAmmo[aId]} 发 / 现有 ${ammoStock} 发），再加 1 人共缺 ${missing} 发`);
    } else {
      parts.push(`${aName} ${usedAmmo[aId]}/${ammoStock} 发已分配，再加 1 人还缺 ${missing} 发`);
    }
  }

  const canAdd = shortages.length === 0;
  const prefix = currentReady
    ? `当前 ${usedWorkers} 人可出征 · `
    : usedWorkers > 0
      ? `已选 ${usedWorkers} 人（当前方案尚缺配置，暂不可出征）· `
      : '当前未选人 · ';
  return {
    canAdd,
    currentReady,
    currentSelectedWorkers: usedWorkers,
    idleCount,
    remainingIdle: Math.max(0, idleCount - usedWorkers),
    currentShortages,
    shortages,
    reasonText: canAdd ? '' : `${prefix}${parts.join('；')}`,
  };
}
