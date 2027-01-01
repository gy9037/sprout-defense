import { ECONOMY, PROFICIENCY_TIERS, RECIPES, type ProficiencyTier, type RecipeId } from './config.ts';
import type { GameState, Line } from './state.ts';
import { sellDirectAmmoBatch } from './market.ts';
import type { Report } from './report.ts';

export function tierOf(batches: number): ProficiencyTier {
  let t = PROFICIENCY_TIERS[0]!;
  for (const tier of PROFICIENCY_TIERS) if (batches >= tier.minBatches) t = tier;
  return t;
}

export function speedFactor(s: GameState, recipe: RecipeId): number {
  return 100 + tierOf(s.proficiency[recipe]).speedBonusPct;
}

/** 该线可用人手：普通制造人力 + 队长（仅当队长在此线） */
export function linePersons(s: GameState, line: Line): number {
  const captainHere = s.captain.kind === 'line' && s.captain.lineId === line.id ? 1 : 0;
  return line.staff + captainHere;
}

export type StationStatus = 'empty' | 'working' | 'no-staff' | 'waiting-handoff';

/** 计算某一时刻各工位的显示状态（与 accrueLine 的派工规则一致：下游优先） */
export function stationStatuses(s: GameState, line: Line): StationStatus[] {
  let persons = linePersons(s, line);
  const out: StationStatus[] = new Array(5).fill('empty');
  for (let i = 4; i >= 0; i--) {
    const b = line.stations[i];
    if (!b) continue;
    if (b.waitingHandoff) out[i] = 'waiting-handoff';
    else if (persons > 0) {
      persons--;
      out[i] = 'working';
    } else out[i] = 'no-staff';
  }
  return out;
}

export type LineBlock = null | 'inactive' | 'no-recipe' | 'not-learned' | 'no-material' | 'no-staff' | 'station-occupied';

/** 新批次为何没开始（只针对领料工位） */
export function lineStartBlock(s: GameState, line: Line): LineBlock {
  if (!line.active) return 'inactive';
  if (!line.recipe) return 'no-recipe';
  if (!s.learned[line.recipe]) return 'not-learned';
  if (line.stations[0]) return 'station-occupied';
  if (linePersons(s, line) <= workingBatches(line)) return 'no-staff';
  if (s.materials < RECIPES[line.recipe].materialsPerBatch) return 'no-material';
  return null;
}

function workingBatches(line: Line): number {
  return line.stations.filter((b) => b && !b.waitingHandoff).length;
}

/**
 * 同一时刻的状态整理（不消耗时间）：等待移交的批次在下游腾空时移交（下游优先，每批只移交一次），
 * 然后在领料工位空、有空闲人手、原料足够时开新批（启动即扣料）。重复调用无副作用。
 */
export function settleLine(s: GameState, line: Line, report: Report): void {
  const st = line.stations;
  for (let i = 3; i >= 0; i--) {
    const b = st[i];
    if (b && b.waitingHandoff && !st[i + 1]) {
      st[i + 1] = { ...b, stage: i + 1, progress: 0, waitingHandoff: false };
      st[i] = null;
    }
  }
  // RC3：缺料自动买料（金币充足时按黑市价补购无缝开工，不足时静默等待不报错）
  if (line.autoBuyMaterials && lineStartBlock(s, line) === 'no-material' && line.recipe) {
    const r = RECIPES[line.recipe];
    const need = r.materialsPerBatch - s.materials;
    const cost = need * ECONOMY.materialPrice;
    if (need > 0 && s.money >= cost) {
      s.money -= cost;
      s.materials += need;
      report.autoBoughtMaterials += need;
      report.autoSpentMoney += cost;
      report.materialsGained += need;
    }
  }
  if (lineStartBlock(s, line) === null && line.recipe) {
    const r = RECIPES[line.recipe];
    s.materials -= r.materialsPerBatch;
    report.materialsUsed += r.materialsPerBatch;
    st[0] = { id: s.nextBatchId++, recipe: line.recipe, stage: 0, progress: 0, waitingHandoff: false };
  }
}

/** 本线正在推进的工位（下游优先派人，一人只服务一个工位） */
function workingStations(s: GameState, line: Line): number[] {
  let persons = linePersons(s, line);
  const out: number[] = [];
  for (let i = 4; i >= 0 && persons > 0; i--) {
    const b = line.stations[i];
    if (!b || b.waitingHandoff) continue;
    persons--;
    out.push(i);
  }
  return out;
}

/** 各配方在一个时间段内使用的产速（×100）。在时段开始时快照，时段内升档不影响本时段 */
export type SpeedSnapshot = Record<RecipeId, number>;

export function speedSnapshot(s: GameState): SpeedSnapshot {
  const out = {} as SpeedSnapshot;
  for (const r of Object.keys(RECIPES) as RecipeId[]) out[r] = speedFactor(s, r);
  return out;
}

/** 距本线下一次工段完成的毫秒数；没有推进中的工位时为 Infinity */
export function nextLineEventMs(s: GameState, line: Line, speeds: SpeedSnapshot): number {
  let next = Infinity;
  for (const i of workingStations(s, line)) {
    const b = line.stations[i]!;
    const need = RECIPES[b.recipe].stageMs[i]! * 100;
    next = Math.min(next, Math.max(1, Math.ceil((need - b.progress) / speeds[b.recipe])));
  }
  return next;
}

/**
 * 第一步：按时段开始时的派工与产速，给本线推进中的工位累加 dt 毫秒进度。
 * 不结算完工；全部产线都累加完，再调用 resolveLine。
 * 调用方保证 dt 不越过下一次工段完成（见 nextLineEventMs）。
 */
export function accrueLine(s: GameState, line: Line, dt: number, speeds: SpeedSnapshot): void {
  for (const i of workingStations(s, line)) {
    const b = line.stations[i]!;
    b.progress += dt * speeds[b.recipe];
  }
}

/**
 * 第二步：结算本线已达到本段所需进度的批次（下游优先）。入库会提高熟练度，
 * 但新的产速只在下一时段的快照中生效，不会倒算到本时段其他批次。
 */
export function resolveLine(s: GameState, line: Line, report: Report): void {
  const st = line.stations;
  for (let i = 4; i >= 0; i--) {
    const b = st[i];
    if (!b || b.waitingHandoff) continue;
    const need = RECIPES[b.recipe].stageMs[i]! * 100;
    if (b.progress < need) continue;
    if (i === 4) {
      const directSell = Boolean(line.autoSellAmmo);
      completeBatch(s, b.recipe, report, directSell);
      st[4] = null;
      // #22：自动卖弹仅直售本批新产弹药（不入仓、不动既有库存）
      if (directSell) {
        const sold = sellDirectAmmoBatch(s, b.recipe, 1, s.lastRealMs);
        if (sold.ok) {
          report.income += sold.revenue;
          report.autoSoldBatches[b.recipe] += sold.batchesSold;
          report.autoSoldRounds[b.recipe] += sold.batchesSold * RECIPES[b.recipe].roundsPerBatch;
          report.autoSoldIncome += sold.revenue;
        }
      }
    } else if (!st[i + 1]) {
      // 保留不足 1ms 的溢出，避免加速档位因取整丢时间
      st[i + 1] = { ...b, stage: i + 1, progress: b.progress - need };
      st[i] = null;
    } else {
      b.progress = need;
      b.waitingHandoff = true;
    }
  }
}

function completeBatch(s: GameState, recipe: RecipeId, report: Report, directSell = false): void {
  const r = RECIPES[recipe];
  if (!directSell) s.ammo[recipe] += r.roundsPerBatch;
  s.proficiency[recipe] += 1;
  report.ammoProduced[recipe] += r.roundsPerBatch;
  report.batchesCompleted += 1;
  if (!report.batchesCompletedByRecipe) report.batchesCompletedByRecipe = { pistol1: 0, rifle1: 0 };
  report.batchesCompletedByRecipe[recipe] = (report.batchesCompletedByRecipe[recipe] ?? 0) + 1;
  if (
    !s.flags.firstAmmoTaskPaid &&
    !s.flags.firstAmmoTaskCompleted &&
    s.proficiency.pistol1 >= ECONOMY.firstAmmoTaskTargetBatches
  ) {
    s.flags.firstAmmoTaskCompleted = true;
    report.events.push(
      `首批手枪弹（${ECONOMY.firstAmmoTaskTargetBatches}/${ECONOMY.firstAmmoTaskTargetBatches} 批）完工：可前往「任务」手动领取 +${ECONOMY.firstAmmoTaskReward} 金`,
    );
  }
}

export function apprenticeLinesAllowed(s: GameState, recipe: RecipeId): number {
  return tierOf(s.proficiency[recipe]).extraLines;
}

export function apprenticeLinesOpen(s: GameState, recipe: RecipeId): number {
  return s.lines.filter((l) => l.kind === 'apprentice' && l.recipe === recipe).length;
}
