import { ECONOMY, RECIPES, WORKER_CAP_BY_LEVEL, type RecipeId } from './config.ts';
import { apprenticeLinesAllowed, apprenticeLinesOpen, settleLine } from './production.ts';
import { sellAmmoBatches } from './market.ts';
import { emptyReport } from './report.ts';
import { idleWorkers, makeLine, type GameState, type Line } from './state.ts';
import { syncWorkshopStaffToBaseLine } from './workshopGrid.ts';
import { findTile } from './world.ts';

export * from './workbench.ts';
export * from './expedition.ts';
export * from './battle.ts';
export * from './loadout.ts';
export * from './market.ts';
export * from './workshopGrid.ts';

/** 动作结果：失败时不修改状态，并说明缺什么 */
export type Result = { ok: true } | { ok: false; reason: string };

const ok: Result = { ok: true };
const fail = (reason: string): Result => ({ ok: false, reason });

export function workerCap(s: GameState): number {
  return WORKER_CAP_BY_LEVEL[s.mechanicLevel] ?? 0;
}

function findLine(s: GameState, lineId: string): Line | undefined {
  return s.lines.find((l) => l.id === lineId);
}

// ---------- 招募与欠薪 ----------

/** 招募锁定原因；三种门槛分开说明 */
export function recruitBlock(s: GameState): string | null {
  if (s.wageDebt > 0) return `欠薪未清（${s.wageDebt} 金），请先偿还`;
  if (s.workers >= workerCap(s)) return `人力已达上限 ${workerCap(s)}`;
  if (s.money < ECONOMY.recruitFee) return `余额不足：招募需 ${ECONOMY.recruitFee} 金`;
  return null;
}

export function recruit(s: GameState): Result {
  const b = recruitBlock(s);
  if (b) return fail(b);
  s.money -= ECONOMY.recruitFee;
  s.workers += 1;
  if (s.workshop.active) syncWorkshopStaffToBaseLine(s);
  return ok;
}

export function repayDebt(s: GameState, amount: number): Result {
  if (!Number.isFinite(amount)) return fail('还款金额无效');
  const a = Math.floor(amount);
  if (a <= 0) return fail('还款金额须大于 0');
  if (s.wageDebt <= 0) return fail('没有欠薪');
  if (a > s.wageDebt) return fail(`还款超过欠薪（${s.wageDebt} 金）`);
  if (a > s.money) return fail(`余额不足：还款需 ${a} 金`);
  s.money -= a;
  s.wageDebt -= a;
  return ok;
}

// ---------- 岗位 ----------

export function setLineStaff(s: GameState, lineId: string, staff: number): Result {
  const line = findLine(s, lineId);
  if (!line) return fail('产线不存在');
  if (!Number.isFinite(staff)) return fail('人数无效');
  const n = Math.floor(staff);
  if (n < 0) return fail('人数不能为负');
  if (n > 5) return fail('每条线最多 5 个工位');
  const available = idleWorkers(s) + line.staff;
  if (n > available) return fail(`待命人力不足：可用 ${available} 人`);
  const increased = n > line.staff;
  line.staff = n;
  // RC3 Bug#1 修复：给已配置配方的产线安排人手时自动开工（仅用户主动点暂停时停工）
  if (increased && line.recipe && !line.active) {
    line.active = true;
    settleLine(s, line, emptyReport());
  }
  return ok;
}

export function assignCaptain(s: GameState, post: GameState['captain']): Result {
  if (post.kind === 'line' && !findLine(s, post.lineId)) return fail('产线不存在');
  if (post.kind !== 'contract') s.contractProgressMs = 0;
  s.captain = post;
  if (s.workshop.active) syncWorkshopStaffToBaseLine(s);
  return ok;
}

export function setLineRecipe(s: GameState, lineId: string, recipe: RecipeId | null): Result {
  const line = findLine(s, lineId);
  if (!line) return fail('产线不存在');
  if (line.kind === 'apprentice') return fail('专用线只能生产对应配方');
  if (recipe && !s.learned[recipe]) return fail(`尚未学会配方：${RECIPES[recipe].name}`);
  line.recipe = recipe;
  return ok;
}

export function setLineActive(s: GameState, lineId: string, active: boolean): Result {
  const line = findLine(s, lineId);
  if (!line) return fail('产线不存在');
  line.active = active;
  return ok;
}

export function openApprenticeLine(s: GameState, recipe: RecipeId): Result {
  const allowed = apprenticeLinesAllowed(s, recipe);
  const open = apprenticeLinesOpen(s, recipe);
  if (open >= allowed) return fail(`${RECIPES[recipe].name} 熟练度不足，专用线名额 ${allowed}`);
  s.lines.push(makeLine(`apprentice-${recipe}-${open + 1}`, 'apprentice', recipe));
  return ok;
}

// ---------- 黑市 ----------

export function buyMaterials(s: GameState, qty: number): Result {
  if (!Number.isFinite(qty)) return fail('数量无效');
  const n = Math.floor(qty);
  if (n <= 0) return fail('数量须大于 0');
  const cost = n * ECONOMY.materialPrice;
  if (s.money < cost) return fail(`余额不足：需 ${cost} 金`);
  s.money -= cost;
  s.materials += n;
  return ok;
}

export function buyAmmoBatch(s: GameState, recipe: RecipeId): Result {
  const r = RECIPES[recipe];
  if (s.money < r.buyBatchPrice) return fail(`余额不足：需 ${r.buyBatchPrice} 金`);
  s.money -= r.buyBatchPrice;
  s.ammo[recipe] += r.roundsPerBatch;
  return ok;
}

export function sellAmmoBatch(s: GameState, recipe: RecipeId, batches = 1): Result {
  const res = sellAmmoBatches(s, recipe, batches);
  return res.ok ? ok : fail(res.reason);
}

/** RC8-fix1：按执行瞬间最新库存计算可清仓批数，避免与同刻自动卖弹并发导致多卖一批 */
export function sellAmmoKeepRounds(s: GameState, recipe: RecipeId, keepRounds = 24): Result {
  const keep = Math.max(0, Math.floor(Number.isFinite(keepRounds) ? keepRounds : 0));
  const perBatch = RECIPES[recipe].roundsPerBatch;
  const batches = Math.floor(Math.max(0, s.ammo[recipe] - keep) / perBatch);
  if (batches <= 0) return fail(`当前库存已不超过 ${keep} 发，无需清仓`);
  return sellAmmoBatch(s, recipe, batches);
}

export function buyRecipe(s: GameState, recipe: RecipeId): Result {
  const r = RECIPES[recipe];
  if (s.learned[recipe]) return fail('已学会该配方');
  if (s.money < r.recipePrice) return fail(`余额不足：需 ${r.recipePrice} 金`);
  s.money -= r.recipePrice;
  s.learned[recipe] = true;
  return ok;
}

export function buyPistol(s: GameState): Result {
  if (s.money < ECONOMY.sparePistolPrice) return fail(`余额不足：需 ${ECONOMY.sparePistolPrice} 金`);
  s.money -= ECONOMY.sparePistolPrice;
  s.pistols += 1;
  return ok;
}

// ---------- RC2 统一人力调度与自动开工 ----------

/** 某条产线当前总在岗人数（含免费核心人力与普通队员） */
export function lineTotalWorkforce(s: GameState, lineId: string): number {
  const line = findLine(s, lineId);
  if (!line) return 0;
  return line.staff + (s.captain.kind === 'line' && s.captain.lineId === lineId ? 1 : 0);
}

/** 统一向产线增派 1 人：优先调配待命的免费核心人力，否则调配待命普通队员 */
export function addLineWorkforce(s: GameState, lineId: string): Result {
  const line = findLine(s, lineId);
  if (!line) return fail('产线不存在');
  if (lineTotalWorkforce(s, lineId) >= 5) return fail('每条线最多 5 个工位');
  if (s.captain.kind === 'idle') {
    s.captain = { kind: 'line', lineId };
    if (line.recipe && !line.active) line.active = true;
    settleLine(s, line, emptyReport());
    return ok;
  }
  if (idleWorkers(s) > 0) {
    line.staff += 1;
    if (line.recipe && !line.active) line.active = true;
    settleLine(s, line, emptyReport());
    return ok;
  }
  return fail('待命人力不足：可就地招募（6 金）或从其他产线抽调');
}

/** 统一从产线撤回 1 人：优先撤回普通队员（可用于出征），最后撤回免费核心人力 */
export function removeLineWorkforce(s: GameState, lineId: string): Result {
  const line = findLine(s, lineId);
  if (!line) return fail('产线不存在');
  if (line.staff > 0) {
    line.staff -= 1;
    return ok;
  }
  if (s.captain.kind === 'line' && s.captain.lineId === lineId) {
    s.captain = { kind: 'idle' };
    return ok;
  }
  return fail('该产线当前无人可撤');
}

/** 选定配方并自动开启流水线（有人手且有原料立即流转，断料自动挂缺料待机） */
export function selectLineRecipeAuto(s: GameState, lineId: string, recipe: RecipeId | null): Result {
  const r = setLineRecipe(s, lineId, recipe);
  if (!r.ok) return r;
  const line = findLine(s, lineId)!;
  if (recipe) {
    line.active = true;
    settleLine(s, line, emptyReport());
  }
  return ok;
}

/** 一键开关核心技师代加工：开启时占用免费核心人力，关闭后自动归回基础线 */
export function toggleCaptainContract(s: GameState, enable: boolean): Result {
  if (enable) {
    return assignCaptain(s, { kind: 'contract' });
  }
  return assignCaptain(s, { kind: 'line', lineId: 'base' });
}

/** 从产线上快速抽调 1 名普通队员转为待命（便于区域图出征时就地补人） */
export function pullWorkerFromProduction(s: GameState): Result {
  if (s.workshop.active) {
    syncWorkshopStaffToBaseLine(s);
    const beforeIdle = idleWorkers(s);
    const base = s.lines.find((l) => l.id === 'base');
    if (!base || base.staff <= 0) {
      return fail('工坊内没有可抽调的雇佣工（免费核心技师不可出征）');
    }
    // RC7-fix3 #23：通过工坊预留待命配额（reservedIdleWorkers）抽调 1 名雇佣工至待命，
    // 严格保证净增 1 名待命且不改动任何机台（含断线机台与暂时缺员机台）的编制；
    // 队员出征或玩家手动在工坊增员时自动释放预留，返航/结束代工后原排班自动恢复生产。
    const prevReserved = s.workshop.reservedIdleWorkers;
    const nonDeployed = Math.max(0, s.workers - s.deployed);
    const nextReserved = Math.max(
      Math.floor(s.workshop.reservedIdleWorkers ?? 0),
      Math.min(nonDeployed, beforeIdle + 1),
    );
    s.workshop.reservedIdleWorkers = nextReserved;
    syncWorkshopStaffToBaseLine(s);
    if (idleWorkers(s) <= beforeIdle) {
      if (prevReserved === undefined) {
        delete s.workshop.reservedIdleWorkers;
      } else {
        s.workshop.reservedIdleWorkers = prevReserved;
      }
      syncWorkshopStaffToBaseLine(s);
      return fail('工坊内没有可净抽调的雇佣工（免费核心技师不可出征）');
    }
    return ok;
  }
  for (let i = s.lines.length - 1; i >= 0; i--) {
    const line = s.lines[i]!;
    if (line.staff > 0) {
      line.staff -= 1;
      return ok;
    }
  }
  return fail('产线上没有可抽调的普通队员（免费核心人力不可出征）');
}

/** RC3 免费遣散闲置的普通雇佣工（不遣散免费核心技师、产线在岗人员或出征人员） */
export function dismissIdleWorker(s: GameState, count = 1): Result {
  if (!Number.isFinite(count)) return fail('遣散人数无效');
  const n = Math.floor(count);
  if (n <= 0) return fail('遣散人数须大于 0');
  const idle = idleWorkers(s);
  if (idle < n) return fail(`当前无闲置雇佣工可遣散（待命 ${idle} 人）`);
  s.workers -= n;
  if (s.workshop.reservedIdleWorkers) {
    s.workshop.reservedIdleWorkers = Math.max(
      0,
      Math.min(Math.max(0, s.workers - s.deployed), Math.floor(s.workshop.reservedIdleWorkers) - n),
    );
  }
  if (s.workshop.active) syncWorkshopStaffToBaseLine(s);
  return ok;
}

/** RC3 切换产线自动买料、自动卖弹与保留发数 */
export function setLineAutomation(
  s: GameState,
  lineId: string,
  patch: { autoBuyMaterials?: boolean; autoSellAmmo?: boolean; autoSellKeepRounds?: number },
): Result {
  const line = findLine(s, lineId);
  if (!line) return fail('产线不存在');
  if (patch.autoBuyMaterials !== undefined) line.autoBuyMaterials = Boolean(patch.autoBuyMaterials);
  if (patch.autoSellAmmo !== undefined) line.autoSellAmmo = Boolean(patch.autoSellAmmo);
  if (patch.autoSellKeepRounds !== undefined) {
    const keep = Number.isFinite(patch.autoSellKeepRounds) ? Math.max(0, Math.floor(patch.autoSellKeepRounds)) : 24;
    line.autoSellKeepRounds = keep;
  }
  if (line.autoBuyMaterials && line.active) {
    settleLine(s, line, emptyReport());
  }
  return ok;
}

/** RC4 黑市购买设备零件（6 金/件） */
export function buyDevicePart(s: GameState, qty = 1): Result {
  const n = Math.max(1, Math.floor(Number.isFinite(qty) ? qty : 1));
  const cost = n * ECONOMY.devicePartBuyPrice;
  if (s.money < cost) return fail(`余额不足：需 ${cost} 金`);
  s.money -= cost;
  s.deviceParts += n;
  return ok;
}

/** RC4 黑市出售设备零件（3 金/件；整备台部署前受保护避免误卖必经件） */
export function sellDevicePart(s: GameState, qty = 1): Result {
  const n = Math.max(1, Math.floor(Number.isFinite(qty) ? qty : 1));
  if (s.deviceParts < n) return fail('设备零件不足');
  if (!s.workbench.deployed && s.deviceParts - n < 3 && s.world.tutorialWreckClaimed) {
    return fail('教学保护：部署整备台需 3 个设备零件，请先完成整备台部署后再出售余料');
  }
  s.deviceParts -= n;
  s.money += n * ECONOMY.devicePartSellPrice;
  return ok;
}

/** RC4 切换普通探索点自动循环探索开关 */
export function setAutoLoopExplore(s: GameState, tileId: string, enabled: boolean): Result {
  const tile = findTile(s.world, tileId);
  if (!tile || tile.kind !== 'explore_spot') return fail('仅普通探索点支持自动循环探索');
  s.autoLoopExplore[tileId] = enabled;
  if (!enabled && s.autoLoopStats?.tileId === tileId) {
    s.autoLoopStats = null;
  }
  return ok;
}

/** 首批弹药完工任务当前是否可手动领取（已完成且未领取） */
export function isFirstAmmoTaskClaimable(s: GameState): boolean {
  return Boolean(s.flags.firstAmmoTaskCompleted) && !s.flags.firstAmmoTaskPaid;
}

/** 手动领取首批弹药完工奖励（+40 金，幂等防重复发放；旧存档已领取绝不二次发放） */
export function claimFirstAmmoTask(s: GameState): Result {
  if (s.flags.firstAmmoTaskPaid) return fail('首批弹药任务奖励已领取');
  if (!s.flags.firstAmmoTaskCompleted) return fail('尚未完成首批弹药生产');
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;
  s.money += ECONOMY.firstAmmoTaskReward;
  return ok;
}
