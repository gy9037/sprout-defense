import { BATTLE, ECONOMY, MINUTE_MS, OFFLINE_CAP_MS } from './config.ts';
import { evaluateOfflineProfitability } from './preview.ts';
import { stepExpedition } from './expedition.ts';
import { emptyReport, type Report } from './report.ts';
import { idleWorkers, type GameState } from './state.ts';
import { accrueLine, lineStartBlock, nextLineEventMs, resolveLine, settleLine, speedSnapshot } from './production.ts';

function settle(s: GameState, report: Report): void {
  for (const line of s.lines) settleLine(s, line, report);
}

/** 距下一次已占领资源点周期产出的毫秒数 */
function nextResourceYieldMs(s: GameState): number {
  let next = Infinity;
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (!rp || rp.owner !== 'player' || rp.lastYieldClockMs === null) continue;
    const dueAt = rp.lastYieldClockMs + MINUTE_MS;
    next = Math.min(next, Math.max(1, dueAt - s.clockMs));
  }
  return next;
}


/** 距下一次中立资源点守军每小时恢复 1 只的毫秒数（交战中的节点暂停恢复） */
function nextGarrisonRegenMs(s: GameState): number {
  let next = Infinity;
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (!rp || rp.owner !== 'neutral' || rp.garrisonAlive >= rp.garrisonMax) continue;
    if (s.activeBattle && s.activeBattle.targetTileId === tile.id) continue;
    next = Math.min(next, Math.max(1, BATTLE.garrisonRegenIntervalMs - rp.garrisonRegenMs));
  }
  return next;
}

/** 损失的守军按每小时恢复 1 只（优先补增援巢穴，再补巡逻守军，上限 6 只） */
function stepGarrisonRegen(s: GameState, dt: number, report: Report): void {
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (!rp || rp.owner !== 'neutral') continue;
    if (rp.garrisonAlive >= rp.garrisonMax) {
      rp.garrisonRegenMs = 0;
      continue;
    }
    if (s.activeBattle && s.activeBattle.targetTileId === tile.id) continue;
    rp.garrisonRegenMs += dt;
    while (rp.garrisonRegenMs >= BATTLE.garrisonRegenIntervalMs && rp.garrisonAlive < rp.garrisonMax) {
      rp.garrisonRegenMs -= BATTLE.garrisonRegenIntervalMs;
      if (rp.nestAlive < BATTLE.nestMax) {
        rp.nestAlive += 1;
      } else if (rp.patrolAlive < BATTLE.patrolMax) {
        rp.patrolAlive += 1;
      }
      rp.garrisonAlive = rp.patrolAlive + rp.nestAlive;
      report.garrisonRecovered += 1;
      report.events.push(`${tile.name}守军增补 +1 只（当前 ${rp.garrisonAlive}/${rp.garrisonMax}）`);
    }
    if (rp.garrisonAlive >= rp.garrisonMax) rp.garrisonRegenMs = 0;
  }
}

/** 已占领资源点每满 1 分钟自动向仓库入库 3 份子弹原料（PRD 第 02、06、10 节、A10） */
function stepResourcePoints(s: GameState, report: Report): void {
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (!rp || rp.owner !== 'player' || rp.lastYieldClockMs === null) continue;
    while (s.clockMs - rp.lastYieldClockMs >= MINUTE_MS) {
      rp.lastYieldClockMs += MINUTE_MS;
      s.materials += rp.yieldMaterialsPerMin;
      report.materialsGained += rp.yieldMaterialsPerMin;
      report.resourceMaterialsGained += rp.yieldMaterialsPerMin;
      report.events.push(`${tile.name}周期产出：+${rp.yieldMaterialsPerMin} 份子弹原料`);
    }
  }
}

/**
 * 推进游戏时钟。在线与离线共用。
 * 按事件逐段推进：每段终点是下一个整分钟工资时点、代加工完成、出征到达、资源点周期产出或工段完成中最早者，
 * 因此结果只取决于总时长，与调用如何切分（每帧、每次刷新、离线一次补算）无关。
 * 同一时刻先结产出与收入，后付工资；每个整分钟结算一次工资，区间归属唯一。
 * 每段内产速按段首快照：全部产线先累加进度，再统一结算完工，
 * 因此某批入库带来的升档只从下一段起生效，与产线顺序、切分方式无关。
 */
export function advance(s: GameState, ms: number, report: Report = emptyReport()): Report {
  let remaining = Math.max(0, Math.floor(ms));
  settle(s, report);
  while (remaining > 0) {
    const speeds = speedSnapshot(s);
    let dt = Math.min(remaining, MINUTE_MS - (s.clockMs % MINUTE_MS));
    if (s.captain.kind === 'contract') dt = Math.min(dt, ECONOMY.contractMs - s.contractProgressMs);
    if (s.expedition) dt = Math.min(dt, Math.max(1, s.expedition.remainingMs));
    dt = Math.min(dt, nextResourceYieldMs(s));
    dt = Math.min(dt, nextGarrisonRegenMs(s));
    for (const line of s.lines) dt = Math.min(dt, nextLineEventMs(s, line, speeds));

    for (const line of s.lines) accrueLine(s, line, dt, speeds);
    for (const line of s.lines) resolveLine(s, line, report);
    stepContract(s, dt, report);
    stepExpedition(s, dt, report);
    stepGarrisonRegen(s, dt, report);
    s.clockMs += dt;
    remaining -= dt;
    report.elapsedMs += dt;
    stepResourcePoints(s, report);
    settle(s, report); // 本时刻的移交与开新批（新入库的周期原料立即可用于开新批）
    if (s.clockMs % MINUTE_MS === 0) {
      payWages(s, report); // 收入已在上面结清，再付工资
      settle(s, report);
    }
  }
  return report;
}

/**
 * 与真实时间对账（打开游戏、刷新、离线返回时调用）。
 * 超过 8 小时的部分不产出也不扣工资。lastRealMs 只前进不回退，重复调用不会重复记账。
 */
export function syncToReal(
  s: GameState,
  nowRealMs: number,
  options?: { isOffline?: boolean },
): Report {
  const gap = nowRealMs - s.lastRealMs;
  if (gap <= 0) return emptyReport();
  const isOffline = options?.isOffline ?? gap >= MINUTE_MS;
  const prof = isOffline && gap >= MINUTE_MS ? evaluateOfflineProfitability(s, nowRealMs) : null;
  s.lastRealMs = nowRealMs;
  const report = emptyReport();
  report.rawGapMs = gap;
  report.cappedByOfflineLimit = gap > OFFLINE_CAP_MS;

  // RC3 离线亏损冻结保护：离线前处于净亏损状态（预计收益 < 总工资）则 0 收益 0 扣薪，保持状态不变
  if (prof?.isLoss) {
    report.offlineFrozenForLoss = true;
    report.events.push('离线前处于净亏损状态，已自动锁定离线结算（无收益、无亏损）');
    return report;
  }

  advance(s, Math.min(gap, OFFLINE_CAP_MS), report);
  for (const line of s.lines) {
    if (!line.active) continue;
    const block = lineStartBlock(s, line);
    const label = line.id === 'base' ? '基础线' : `专用线 #${line.id.replace('apprentice-', '')}`;
    if (block === 'no-material') report.stopReasons.push(`${label}：缺料停开新批`);
    else if (block === 'no-staff') report.stopReasons.push(`${label}：无人停工`);
    else if (block === 'no-recipe') report.stopReasons.push(`${label}：未选配方`);
  }
  return report;
}

function stepContract(s: GameState, dt: number, report: Report): void {
  if (s.captain.kind !== 'contract') return;
  s.contractProgressMs += dt;
  while (s.contractProgressMs >= ECONOMY.contractMs) {
    s.contractProgressMs -= ECONOMY.contractMs;
    s.money += ECONOMY.contractPay;
    report.income += ECONOMY.contractPay;
    report.contractsCompleted += 1;
  }
}

/** 按全部普通在册人数计薪；欠付时遣散负担不起的人：先待命、后制造；参战人力不遣散 */
export function payWages(s: GameState, report: Report): void {
  const wage = ECONOMY.wagePerWorkerPerMinute;
  const due = s.workers * wage;
  if (due <= 0) return;
  const paid = Math.min(s.money, due);
  const unpaid = due - paid;
  s.money -= paid;
  s.wageDebt += unpaid;
  report.wagesDue += due;
  report.wagesPaid += paid;
  report.debtAdded += unpaid;
  if (unpaid <= 0) return;

  let toDismiss = Math.ceil(unpaid / wage);
  const idle = Math.min(toDismiss, idleWorkers(s));
  s.workers -= idle;
  toDismiss -= idle;
  report.dismissedIdle += idle;

  let prod = 0;
  for (let i = s.lines.length - 1; i >= 0 && toDismiss > 0; i--) {
    const line = s.lines[i]!;
    const n = Math.min(line.staff, toDismiss);
    line.staff -= n;
    s.workers -= n;
    toDismiss -= n;
    prod += n;
  }
  report.dismissedProduction += prod;
  if (idle + prod > 0) {
    report.events.push(`欠付工资 ${unpaid} 金：遣散待命 ${idle} 人、制造 ${prod} 人`);
  }
}
