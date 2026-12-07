import { ECONOMY, MINUTE_MS, OFFLINE_CAP_MS, TICK_MS } from './config.ts';
import { emptyReport, type Report } from './report.ts';
import { idleWorkers, type GameState } from './state.ts';
import { stepLine } from './production.ts';

/**
 * 推进游戏时钟。在线与离线共用：同一时刻先结产出与收入，后付工资。
 * 每个整分钟边界结算一次工资，区间归属唯一（以 clockMs 为准，不会重复）。
 */
export function advance(s: GameState, ms: number, report: Report = emptyReport()): Report {
  let remaining = Math.max(0, Math.floor(ms));
  while (remaining > 0) {
    const dt = Math.min(TICK_MS, remaining);
    const before = s.clockMs;
    for (const line of s.lines) stepLine(s, line, dt, report);
    stepContract(s, dt, report);
    s.clockMs += dt;
    remaining -= dt;
    report.elapsedMs += dt;
    const minutesCrossed = Math.floor(s.clockMs / MINUTE_MS) - Math.floor(before / MINUTE_MS);
    for (let i = 0; i < minutesCrossed; i++) payWages(s, report);
  }
  return report;
}

/**
 * 与真实时间对账（打开游戏、刷新、离线返回时调用）。
 * 超过 8 小时的部分不产出也不扣工资。lastRealMs 只前进不回退，重复调用不会重复记账。
 */
export function syncToReal(s: GameState, nowRealMs: number): Report {
  const gap = nowRealMs - s.lastRealMs;
  if (gap <= 0) return emptyReport();
  s.lastRealMs = nowRealMs;
  return advance(s, Math.min(gap, OFFLINE_CAP_MS));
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
