// 24 小时自然日（本地 00:00 重置）分弹种独立阶梯收购计价（RC3 经济防通胀）
import { AMMO_SELL_TIERS, RECIPES, type RecipeId } from './config.ts';
import type { GameState } from './state.ts';

/** 将真实毫秒时间戳转换为本地自然日键 YYYY-MM-DD（00:00 重置） */
export function localDayKey(realMs: number): string {
  const d = new Date(realMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 确保当日累计售出计数处于当前本地自然日；跨 00:00 自动归零 */
export function ensureDailySalesDay(s: GameState, nowRealMs?: number): void {
  const key = localDayKey(nowRealMs ?? s.lastRealMs);
  if (!s.dailySales || s.dailySales.dayKey !== key) {
    s.dailySales = {
      dayKey: key,
      batchesSold: { pistol1: 0, rifle1: 0 },
    };
  }
}

export interface AmmoTierInfo {
  dayKey: string;
  soldToday: number;
  /** 1-based 档位序号（1 / 2 / 3） */
  tierIndex: number;
  unitPrice: number;
  /** 本档剩余可售批次数；兜底档为 Infinity */
  remainingInTier: number;
  nextTierPrice: number | null;
}

export function getAmmoSellTierInfo(s: GameState, recipe: RecipeId, nowRealMs?: number): AmmoTierInfo {
  const key = localDayKey(nowRealMs ?? s.lastRealMs);
  const soldToday = s.dailySales?.dayKey === key ? (s.dailySales.batchesSold[recipe] ?? 0) : 0;
  const tiers = AMMO_SELL_TIERS[recipe];
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i]!;
    if (soldToday < t.upto) {
      return {
        dayKey: key,
        soldToday,
        tierIndex: i + 1,
        unitPrice: t.price,
        remainingInTier: Number.isFinite(t.upto) ? t.upto - soldToday : Infinity,
        nextTierPrice: tiers[i + 1]?.price ?? null,
      };
    }
  }
  const last = tiers[tiers.length - 1]!;
  return {
    dayKey: key,
    soldToday,
    tierIndex: tiers.length,
    unitPrice: last.price,
    remainingInTier: Infinity,
    nextTierPrice: null,
  };
}

export interface AmmoSaleQuote {
  batches: number;
  totalRevenue: number;
  breakdown: Array<{ tierIndex: number; batches: number; unitPrice: number; subtotal: number }>;
}

/** 按分段累进精确计算跨档批量售出的总收入（不修改状态） */
export function quoteAmmoSale(
  s: GameState,
  recipe: RecipeId,
  batches: number,
  nowRealMs?: number,
): AmmoSaleQuote {
  const n = Number.isFinite(batches) ? Math.max(0, Math.floor(batches)) : 0;
  if (n <= 0) return { batches: 0, totalRevenue: 0, breakdown: [] };

  const key = localDayKey(nowRealMs ?? s.lastRealMs);
  let cursor = s.dailySales?.dayKey === key ? (s.dailySales.batchesSold[recipe] ?? 0) : 0;
  let rem = n;
  let totalRevenue = 0;
  const breakdown: AmmoSaleQuote['breakdown'] = [];
  const tiers = AMMO_SELL_TIERS[recipe];

  for (let i = 0; i < tiers.length && rem > 0; i++) {
    const t = tiers[i]!;
    if (cursor >= t.upto) continue;
    const cap = Number.isFinite(t.upto) ? t.upto - cursor : rem;
    const take = Math.min(rem, cap);
    if (take > 0) {
      const subtotal = take * t.price;
      totalRevenue += subtotal;
      breakdown.push({ tierIndex: i + 1, batches: take, unitPrice: t.price, subtotal });
      cursor += take;
      rem -= take;
    }
  }
  return { batches: n, totalRevenue, breakdown };
}

/** 按当前自然日分段累进价售出指定批次弹药 */
export function sellAmmoBatches(
  s: GameState,
  recipe: RecipeId,
  batches: number,
  nowRealMs?: number,
): { ok: true; revenue: number; batchesSold: number } | { ok: false; reason: string } {
  if (!Number.isFinite(batches)) return { ok: false, reason: '售出批次数无效' };
  const n = Math.floor(batches);
  if (n <= 0) return { ok: false, reason: '售出批次数须大于 0' };
  const r = RECIPES[recipe];
  const needRounds = n * r.roundsPerBatch;
  if (s.ammo[recipe] < needRounds) return { ok: false, reason: `库存不足 ${needRounds} 发` };

  ensureDailySalesDay(s, nowRealMs);
  const q = quoteAmmoSale(s, recipe, n, nowRealMs);
  s.ammo[recipe] -= needRounds;
  s.money += q.totalRevenue;
  s.dailySales.batchesSold[recipe] += n;
  return { ok: true, revenue: q.totalRevenue, batchesSold: n };
}

/** #22：直售新完工批次（严格不入仓、不触碰仓库既有弹药库存，按当前自然日阶梯价入账） */
export function sellDirectAmmoBatch(
  s: GameState,
  recipe: RecipeId,
  batches = 1,
  nowRealMs?: number,
): { ok: true; revenue: number; batchesSold: number } | { ok: false; reason: string } {
  if (!Number.isFinite(batches)) return { ok: false, reason: '售出批次数无效' };
  const n = Math.floor(batches);
  if (n <= 0) return { ok: false, reason: '售出批次数须大于 0' };
  ensureDailySalesDay(s, nowRealMs);
  const q = quoteAmmoSale(s, recipe, n, nowRealMs);
  s.money += q.totalRevenue;
  s.dailySales.batchesSold[recipe] += n;
  return { ok: true, revenue: q.totalRevenue, batchesSold: n };
}
