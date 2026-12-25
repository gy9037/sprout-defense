import type { Salvage } from './report.ts';

export type LootRarity = 'common' | 'uncommon' | 'rare' | 'epic';

export interface LootRevealRule {
  rarity: LootRarity;
  label: string;
  /** 该物品格揭示前的放大镜扫视时长（ms），仅用于表现，不影响掉落与结算 */
  delayMs: number;
}

/**
 * 独立可配置的搜箱揭示时长映射表（按物品稀有度/品质分层：低稀有快、高稀有慢）。
 * 严禁在此改动掉落概率、数量或经济数值。
 */
export const LOOT_REVEAL_MAP: Record<keyof Salvage, LootRevealRule> = {
  materials: { rarity: 'common', label: '普通', delayMs: 280 },
  deviceParts: { rarity: 'uncommon', label: '精良', delayMs: 460 },
  gunParts: { rarity: 'uncommon', label: '精良', delayMs: 480 },
  damagedWeapons: { rarity: 'rare', label: '稀有', delayMs: 720 },
  damagedTutorialAk47: { rarity: 'epic', label: '关键', delayMs: 1050 },
  workbenchBlueprint: { rarity: 'epic', label: '核心', delayMs: 1150 },
};

export function lootRevealRule(key: keyof Salvage): LootRevealRule {
  return LOOT_REVEAL_MAP[key];
}

export function lootRevealDelayMs(key: keyof Salvage): number {
  return LOOT_REVEAL_MAP[key].delayMs;
}
