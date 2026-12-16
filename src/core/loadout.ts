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
  currentSelectedWorkers: number;
  idleCount: number;
  remainingIdle: number;
  shortages: DispatchShortageItem[];
  reasonText: string;
}

/**
 * RC7 #23：综合当前所有已选出征方案，精确计算再给 presetId 加 1 人是否可行及全部同时缺失项。
 * 绝不遗漏多方案共享武器/弹药或待命人力不足的情况。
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

  if (!preset) {
    return {
      canAdd: false,
      currentSelectedWorkers: usedWorkers,
      idleCount,
      remainingIdle: Math.max(0, idleCount - usedWorkers),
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
    parts.push(`待命人力 ${usedWorkers}/${idleCount} 已分配，再加 1 人还缺 ${missing} 名待命雇佣工`);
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
    parts.push(`${wName} ${usedWeapons[wId]}/${weaponStock} 把已分配，再加 1 人还缺 ${missing} 把${wName}`);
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
    parts.push(`${aName} ${usedAmmo[aId]}/${ammoStock} 发已分配，再加 1 人还缺 ${missing} 发`);
  }

  const canAdd = shortages.length === 0;
  const prefix = usedWorkers > 0 ? `当前 ${usedWorkers} 人可出征 · ` : '';
  return {
    canAdd,
    currentSelectedWorkers: usedWorkers,
    idleCount,
    remainingIdle: Math.max(0, idleCount - usedWorkers),
    shortages,
    reasonText: canAdd ? '' : `${prefix}${parts.join('；')}`,
  };
}
