import { BATTLE, ECONOMY, MINUTE_MS, OFFLINE_CAP_MS, RECIPES, type RecipeId } from './config.ts';
import { evaluateOfflineProfitability } from './preview.ts';
import { stepExpedition } from './expedition.ts';
import { emptyReport, type PressReturnStatus, type Report } from './report.ts';
import { idleWorkers, type GameState } from './state.ts';
import { accrueLine, lineStartBlock, nextLineEventMs, resolveLine, settleLine, speedSnapshot } from './production.ts';
import { cellCode, clearWorkshopRawTransits, getWorkshopStaffSnapshot, nextWorkshopEventMs, parseRawQueuePathKey, settleWorkshopGrid, stepWorkshopGrid, syncWorkshopStaffToBaseLine, withSuppressedWorkshopFlowEvents } from './workshopGrid.ts';

function settle(s: GameState, report: Report): void {
  if (s.workshop.active) {
    settleWorkshopGrid(s, report);
  } else {
    for (const line of s.lines) settleLine(s, line, report);
  }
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

/** 损失的守军按每小时恢复 1 只（优先补增援巢穴，再补巡逻守军，上限各节点 garrisonMax） */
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
      if (rp.nestAlive < rp.nestMax) {
        rp.nestAlive += 1;
      } else if (rp.patrolAlive < rp.patrolMax) {
        rp.patrolAlive += 1;
      }
      rp.garrisonAlive = rp.patrolAlive + rp.nestAlive;
      report.garrisonRecovered += 1;
      report.events.push(`${tile.name}守军增补 +1 只（当前 ${rp.garrisonAlive}/${rp.garrisonMax}）`);
    }
    if (rp.garrisonAlive >= rp.garrisonMax) rp.garrisonRegenMs = 0;
  }
}

/** 已占领资源点每满 1 分钟自动向仓库入库原料及金币（PRD 第 02、06、10 节、A10 + RC4） */
function stepResourcePoints(s: GameState, report: Report): void {
  for (const tile of s.world.tiles) {
    const rp = tile.resourcePoint;
    if (!rp || rp.owner !== 'player' || rp.lastYieldClockMs === null) continue;
    while (s.clockMs - rp.lastYieldClockMs >= MINUTE_MS) {
      rp.lastYieldClockMs += MINUTE_MS;
      if (rp.yieldMaterialsPerMin > 0) {
        s.materials += rp.yieldMaterialsPerMin;
        report.materialsGained += rp.yieldMaterialsPerMin;
        report.resourceMaterialsGained += rp.yieldMaterialsPerMin;
      }
      if (rp.yieldMoneyPerMin > 0) {
        s.money += rp.yieldMoneyPerMin;
        report.income += rp.yieldMoneyPerMin;
        report.resourceMoneyGained += rp.yieldMoneyPerMin;
      }
      const parts: string[] = [];
      if (rp.yieldMaterialsPerMin > 0) parts.push(`+${rp.yieldMaterialsPerMin} 份子弹原料`);
      if (rp.yieldMoneyPerMin > 0) parts.push(`+${rp.yieldMoneyPerMin} 金`);
      report.events.push(`${tile.name}周期产出：${parts.join('、')}`);
    }
  }
}

/**
 * 推进游戏时钟。在线与离线共用。
 * 按事件逐段推进：每段终点是下一个整分钟工资时点、代加工完成、出征到达、资源点周期产出或工段/加工台完成中最早者。
 */
function recordCashLedgerDelta(
  s: GameState,
  deltaIncome: number,
  deltaAutoBuy: number,
  deltaWages: number,
): void {
  if (!Array.isArray(s.recentCashLedger)) s.recentCashLedger = [];
  if (deltaIncome > 0 || deltaAutoBuy > 0 || deltaWages > 0) {
    const last = s.recentCashLedger[s.recentCashLedger.length - 1];
    if (last && last.clockMs === s.clockMs) {
      last.income += deltaIncome;
      last.autoBuy += deltaAutoBuy;
      last.wages += deltaWages;
    } else {
      s.recentCashLedger.push({
        clockMs: s.clockMs,
        income: deltaIncome,
        autoBuy: deltaAutoBuy,
        wages: deltaWages,
      });
    }
  }
  const cutoff = s.clockMs - MINUTE_MS;
  while (s.recentCashLedger.length > 0 && (s.recentCashLedger[0]!.clockMs < cutoff || (cutoff > 0 && s.recentCashLedger[0]!.clockMs === cutoff))) {
    s.recentCashLedger.shift();
  }
}

export interface RecentCashSummary {
  windowMs: number;
  income: number;
  autoBuy: number;
  wages: number;
  net: number;
}

/** RC7-fix2 #22：统计近 60 秒滚动窗口内的真实经营现金流水（收入 − 采购 − 实付工资，不含未售库存估值） */
export function summarizeRecentCashflow(s: GameState, windowMs = MINUTE_MS): RecentCashSummary {
  const ledger = Array.isArray(s.recentCashLedger) ? s.recentCashLedger : [];
  const cutoff = s.clockMs - windowMs;
  let income = 0;
  let autoBuy = 0;
  let wages = 0;
  for (const e of ledger) {
    if ((e.clockMs > cutoff || (cutoff === 0 && e.clockMs === 0)) && e.clockMs <= s.clockMs) {
      income += e.income;
      autoBuy += e.autoBuy;
      wages += e.wages;
    }
  }
  return {
    windowMs: Math.min(windowMs, s.clockMs),
    income,
    autoBuy,
    wages,
    net: income - autoBuy - wages,
  };
}

export function advance(s: GameState, ms: number, report: Report = emptyReport()): Report {
  if (report.elapsedMs === 0) {
    report.startMoney = s.money;
    report.startAmmo = { pistol1: s.ammo.pistol1, rifle1: s.ammo.rifle1 };
  }
  let remaining = Math.max(0, Math.floor(ms));
  const i0 = report.income;
  const b0 = report.autoSpentMoney;
  const w0 = report.wagesPaid;
  settle(s, report);
  if (report.firstAutoSaleElapsedMs === null && report.autoSoldIncome > 0) {
    report.firstAutoSaleElapsedMs = report.elapsedMs;
  }
  recordCashLedgerDelta(s, report.income - i0, report.autoSpentMoney - b0, report.wagesPaid - w0);

  while (remaining > 0) {
    const speeds = speedSnapshot(s);
    let dt = Math.min(remaining, MINUTE_MS - (s.clockMs % MINUTE_MS));
    if (s.captain.kind === 'contract') dt = Math.min(dt, ECONOMY.contractMs - s.contractProgressMs);
    if (s.expedition) dt = Math.min(dt, Math.max(1, s.expedition.remainingMs));
    dt = Math.min(dt, nextResourceYieldMs(s));
    dt = Math.min(dt, nextGarrisonRegenMs(s));
    if (s.workshop.active) {
      dt = Math.min(dt, nextWorkshopEventMs(s));
    } else {
      for (const line of s.lines) dt = Math.min(dt, nextLineEventMs(s, line, speeds));
    }

    const prevInc = report.income;
    const prevBuy = report.autoSpentMoney;
    const prevWage = report.wagesPaid;

    // RC7-fix1 #21：按实际事件时刻推进 lastRealMs，确保跨自然日自动卖弹按真实成交日结算阶梯价
    s.lastRealMs += dt;
    if (s.workshop.active) {
      stepWorkshopGrid(s, dt, report);
    } else {
      for (const line of s.lines) accrueLine(s, line, dt, speeds);
      for (const line of s.lines) resolveLine(s, line, report);
    }
    stepContract(s, dt, report);
    stepExpedition(s, dt, report);
    stepGarrisonRegen(s, dt, report);
    s.clockMs += dt;
    remaining -= dt;
    report.elapsedMs += dt;
    stepResourcePoints(s, report);
    settle(s, report);
    if (report.firstAutoSaleElapsedMs === null && report.autoSoldIncome > 0) {
      report.firstAutoSaleElapsedMs = report.elapsedMs;
    }
    if (s.clockMs % MINUTE_MS === 0) {
      payWages(s, report);
      if (
        report.firstDebtOrDismissElapsedMs === null &&
        (report.debtAdded > 0 || report.dismissedIdle + report.dismissedProduction > 0)
      ) {
        report.firstDebtOrDismissElapsedMs = report.elapsedMs;
      }
      settle(s, report);
      if (report.firstAutoSaleElapsedMs === null && report.autoSoldIncome > 0) {
        report.firstAutoSaleElapsedMs = report.elapsedMs;
      }
    }
    recordCashLedgerDelta(
      s,
      report.income - prevInc,
      report.autoSpentMoney - prevBuy,
      report.wagesPaid - prevWage,
    );
  }
  report.endMoney = s.money;
  report.endAmmo = { pistol1: s.ammo.pistol1, rifle1: s.ammo.rifle1 };
  return report;
}

/**
 * 与真实时间对账（打开游戏、刷新、离线返回时调用）。
 * 超过 8 小时的部分不产出也不扣工资。lastRealMs 只前进不回退，重复调用不会重复记账。
 */
export function collectPressReturnStatuses(s: GameState): PressReturnStatus[] {
  if (!s.workshop.active) return [];
  const snap = getWorkshopStaffSnapshot(s);
  const connectedSet = new Set(snap.diagnosis.connectedPressIds);
  const runningSet = new Set(snap.runningPressIds);
  const pressIds = Object.keys(s.workshop.layout)
    .filter((id) => s.workshop.layout[id]?.type === 'press')
    .sort((a, b) => {
      const [ax = 0, ay = 0] = a.split(',').map(Number);
      const [bx = 0, by = 0] = b.split(',').map(Number);
      return ay !== by ? ay - by : ax - bx;
    });
  // 按支路统计各运行中装料台自身 rawQueues 中尚可领用的原料（严禁跨支路挪用）
  const loaderQueueRaw = new Map<string, number>();
  for (const [pk, arr] of Object.entries(s.workshop.rawQueues ?? {})) {
    const parsed = parseRawQueuePathKey(pk);
    if (!parsed || !Array.isArray(arr)) continue;
    const lid = parsed[1];
    let qSum = 0;
    for (const it of arr) qSum += it?.qty ?? 1;
    loaderQueueRaw.set(lid, (loaderQueueRaw.get(lid) ?? 0) + qSum);
  }
  const runningLoaderSet = new Set(snap.runningLoaderIds);
  const pressToLoaders = new Map<string, string[]>();
  for (const lid of snap.runningLoaderIds) {
    for (const pid of snap.diagnosis.loaderToPresses[lid] ?? []) {
      const list = pressToLoaders.get(pid) ?? [];
      list.push(lid);
      pressToLoaders.set(pid, list);
    }
  }
  // 若装料台已为某个目标台预留在途批次，标记该台为正常等料（不挪用给其他台）
  const reservedInTransitPresses = new Set<string>();
  for (const lid of snap.runningLoaderIds) {
    const lc = s.workshop.layout[lid];
    if (!lc || lc.type !== 'loader') continue;
    if ((lc.inProgress || lc.pendingDeliveryRecipe) && lc.targetPressId) {
      reservedInTransitPresses.add(lc.targetPressId);
    }
  }
  let sharedWarehouseRaw = s.materials;

  const statuses: PressReturnStatus[] = [];
  for (const pid of pressIds) {
    const pc = s.workshop.layout[pid];
    if (!pc || pc.type !== 'press') continue;
    const rec: RecipeId = pc.recipe ?? 'pistol1';
    const allowBuy = pc.autoBuyMaterials !== undefined ? Boolean(pc.autoBuyMaterials) : Boolean(s.workshop.autoBuyMaterials);
    const allowSell = pc.autoSellAmmo !== undefined ? Boolean(pc.autoSellAmmo) : Boolean(s.workshop.autoSellAmmo);
    const coord = cellCode(pid);
    if (!connectedSet.has(pid)) {
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: false, shortOfMoney: false, waitingForMaterial: false, state: 'unconnected' });
      continue;
    }
    if (!runningSet.has(pid)) {
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: false, shortOfMoney: false, waitingForMaterial: false, state: 'unstaffed' });
      continue;
    }
    if (!s.learned[rec]) {
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: false, shortOfMoney: false, waitingForMaterial: false, state: 'no_recipe' });
      continue;
    }
    const need = RECIPES[rec].materialsPerBatch;
    const hasWork = Boolean(pc.inProgress) || (pc.inputBuffer ?? 0) > 0;
    const hasReservedInTransit = reservedInTransitPresses.has(pid);
    if (hasWork) {
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: false, shortOfMoney: false, waitingForMaterial: false, state: 'running' });
      continue;
    }
    if (hasReservedInTransit) {
      // 装料台已为该目标预留在途料：正常等料，不报停
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: false, shortOfMoney: false, waitingForMaterial: true, state: 'waiting' });
      continue;
    }
    // 仅统计本支路装料台队列中的可用料（不挪用其他支路）
    const ownLoaders = (pressToLoaders.get(pid) ?? []).filter((lid) => runningLoaderSet.has(lid));
    let ownQueueAvail = 0;
    for (const lid of ownLoaders) {
      ownQueueAvail += loaderQueueRaw.get(lid) ?? 0;
    }
    const totalAvail = ownQueueAvail + sharedWarehouseRaw;
    const canSupplyFromStock = totalAvail >= need;
    if (canSupplyFromStock) {
      // 按本路队列优先扣减预估占用，避免一装两台重复把同一批料算给两台
      let rem = need;
      for (const lid of ownLoaders) {
        if (rem <= 0) break;
        const avail = loaderQueueRaw.get(lid) ?? 0;
        if (avail > 0) {
          const take = Math.min(rem, avail);
          loaderQueueRaw.set(lid, avail - take);
          rem -= take;
        }
      }
      if (rem > 0) sharedWarehouseRaw = Math.max(0, sharedWarehouseRaw - rem);
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: false, shortOfMoney: false, waitingForMaterial: true, state: 'waiting' });
      continue;
    }
    const shortMat = true;
    const shortMoney = allowBuy && s.money < (need - totalAvail) * ECONOMY.materialPrice;
    if (shortMat && !allowBuy) {
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: true, shortOfMoney: false, waitingForMaterial: false, state: 'short_no_autobuy' });
    } else if (shortMoney) {
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: true, shortOfMoney: true, waitingForMaterial: false, state: 'short_no_money' });
    } else {
      // 正常等料（可自动买料且余额充足），不报停
      statuses.push({ cellId: pid, coord, recipe: rec, autoBuyMaterials: allowBuy, autoSellAmmo: allowSell, shortOfMaterials: false, shortOfMoney: false, waitingForMaterial: true, state: 'waiting' });
    }
  }
  return statuses;
}

function collectStopReasons(s: GameState, report: Report): void {
  if (!s.workshop.active) {
    report.pressReturnStatuses = [];
    for (const line of s.lines) {
      if (!line.active) continue;
      const block = lineStartBlock(s, line);
      const label = line.id === 'base' ? '基础线' : `专用线 #${line.id.replace('apprentice-', '')}`;
      if (block === 'no-material') report.stopReasons.push(`${label}：缺料停开新批`);
      else if (block === 'no-staff') report.stopReasons.push(`${label}：无人停工`);
      else if (block === 'no-recipe') report.stopReasons.push(`${label}：未选配方`);
    }
  } else {
    const snap = getWorkshopStaffSnapshot(s);
    const statuses = collectPressReturnStatuses(s);
    report.pressReturnStatuses = statuses;
    if (snap.diagnosis.connectedPressIds.length === 0) {
      report.stopReasons.push('工坊：未连通完整流水线，停产');
    } else if (snap.runningLoaderIds.length === 0) {
      report.stopReasons.push('工坊：装料台无人值守，停产');
    } else if (snap.runningPressIds.length === 0) {
      report.stopReasons.push('工坊：加工台无人值守，停产');
    } else {
      // 非冻结同因缺料只显示一次（合并受影响台位坐标），保留其他独立原因
      const noAutoCoords = statuses.filter((st) => st.state === 'short_no_autobuy').map((st) => st.coord);
      const noMoneyCoords = statuses.filter((st) => st.state === 'short_no_money').map((st) => st.coord);
      if (noAutoCoords.length > 0) {
        report.stopReasons.push(`加工台 (${noAutoCoords.join('、')})：返回时缺料（自动买料：关），停开新批`);
      }
      if (noMoneyCoords.length > 0) {
        report.stopReasons.push(`加工台 (${noMoneyCoords.join('、')})：返回时缺原料（自动买料：开，余额不足），停开新批`);
      }
    }
  }
}

export interface OfflineLampHint {
  status: 'ok' | 'flat' | 'locked' | 'conditional';
  label: string;
  tooltip: string;
  /** 结合真实 10 分钟试跑校正后的工坊风险/停工提示（杜绝发薪前欠薪漏报与可首卖误报） */
  workshopStopReason: string | null;
  workshopIsLoss: boolean;
}

/**
 * 离线真实试跑亏损判据（与 syncToReal 及顶栏离线提示共用单一真源）：
 * 仅以真实现金余额与欠薪/遣散为准，严禁将未售出库存按固定价折算抵扣工资，也不因阶梯降价误判真实盈利。
 */
export function isOfflineProbeLoss(startMoney: number, probe: GameState, probeRep: Report): boolean {
  return (
    probeRep.debtAdded > 0 ||
    probeRep.dismissedIdle + probeRep.dismissedProduction > 0 ||
    probe.money < startMoney
  );
}

/**
 * RC7-fix5 #22：顶栏离线状态灯提示（使用与离线结算同源的 1 分钟与 10 分钟真实试跑，避免时长未知时承诺确定结果）
 */
export function evaluateOfflineLampHint(s: GameState, nowRealMs = s.lastRealMs): OfflineLampHint {
  const prof = evaluateOfflineProfitability(s, nowRealMs);
  if (!s.workshop.active) {
    if (prof.isLoss) {
      return {
        status: 'locked',
        label: '离线试算：已锁定防亏',
        tooltip: '当前预计收益低于工资，返回时若仍亏损将触发防亏保护（0 收益 0 扣薪）；实际结果以返回时离开时长为准',
        workshopStopReason: prof.stopReason,
        workshopIsLoss: true,
      };
    }
    return {
      status: 'ok',
      label: '离线试算：预计可收益',
      tooltip: '当前稳态预计可正收益；实际按返回时离开时长结算（上限 8 小时），若期间亏损将自动冻结为 0 收益 0 扣薪',
      workshopStopReason: prof.stopReason,
      workshopIsLoss: false,
    };
  }

  const probe = structuredClone(s);
  probe.lastRealMs = nowRealMs;
  const probeRep = emptyReport();
  probeRep.startMoney = probe.money;
  probeRep.endMoney = probe.money;
  probeRep.startAmmo = { pistol1: probe.ammo.pistol1, rifle1: probe.ammo.rifle1 };
  probeRep.endAmmo = { pistol1: probe.ammo.pistol1, rifle1: probe.ammo.rifle1 };

  const checkpointsMin = [1, 2, 5, 10] as const;
  let elapsedMin = 0;
  const outcomes: Array<'profit' | 'flat' | 'loss'> = [];
  withSuppressedWorkshopFlowEvents(() => {
    for (const targetMin of checkpointsMin) {
      advance(probe, (targetMin - elapsedMin) * MINUTE_MS, probeRep);
      elapsedMin = targetMin;
      if (isOfflineProbeLoss(s.money, probe, probeRep)) {
        outcomes.push('loss');
      } else if (probe.money > s.money) {
        outcomes.push('profit');
      } else {
        outcomes.push('flat');
      }
    }
  });

  // RC7-fix11 #22：按真实 10 分钟试跑中「首笔成交」与「首次欠薪/遣散」的先后顺序校正工坊预警：
  // 只要首笔自动卖弹早于（或同刻于）首次欠薪发生，严禁断言无法首卖；若首卖后仍欠薪，改为提示后续工资风险。
  const probeHasDebtOrDismissal =
    probeRep.debtAdded > 0 || probeRep.dismissedIdle + probeRep.dismissedProduction > 0;
  const probeFirstSaleBeforeDebt =
    probeRep.firstAutoSaleElapsedMs !== null &&
    (probeRep.firstDebtOrDismissElapsedMs === null ||
      probeRep.firstAutoSaleElapsedMs <= probeRep.firstDebtOrDismissElapsedMs);

  let workshopStopReason = prof.stopReason;
  let workshopIsLoss = prof.isLoss;

  if (workshopStopReason && workshopStopReason.includes('完成首笔自动卖弹') && probeFirstSaleBeforeDebt) {
    if (probeHasDebtOrDismissal) {
      workshopStopReason = '工坊：当前现金流预计无法支付工资';
      workshopIsLoss = true;
    } else {
      workshopStopReason = null;
      workshopIsLoss = false;
    }
  } else if (!workshopStopReason && probeHasDebtOrDismissal) {
    const hasAnyAutoSell = s.workshop.active
      ? Object.values(s.workshop.layout).some((c) => c?.type === 'press' && Boolean(c.autoSellAmmo))
      : s.lines.some((l) => l.active && Boolean(l.autoSellAmmo));
    const nextPaydayRemMs = MINUTE_MS - (s.clockMs % MINUTE_MS);
    const debtAtNextPayday =
      probeRep.firstDebtOrDismissElapsedMs !== null &&
      probeRep.firstDebtOrDismissElapsedMs <= nextPaydayRemMs + 1000;
    workshopStopReason =
      hasAnyAutoSell && !probeFirstSaleBeforeDebt && debtAtNextPayday && probeRep.autoSpentMoney > 0
        ? '工坊：首卖前资金不足，发薪时预计欠薪'
        : !hasAnyAutoSell && probeRep.autoSpentMoney > 0
          ? '工坊：已开自动买料但未开自动卖弹，持续采购后预计欠薪遣散'
          : '工坊：当前现金流预计后续发薪时欠薪遣散';
    workshopIsLoss = true;
  }

  if (outcomes.every((o) => o === 'loss')) {
    return {
      status: 'locked',
      label: '离线试算：已锁定防亏',
      tooltip: '按当前状态试算（1/2/5/10 分钟）均无法覆盖支出，返回时若仍亏损将触发防亏保护（0 收益 0 扣薪）；实际结果以返回时离开时长为准',
      workshopStopReason,
      workshopIsLoss,
    };
  }
  if (outcomes.every((o) => o === 'profit')) {
    return {
      status: 'ok',
      label: '离线试算：预计可收益',
      tooltip: '按当前状态试算（1/2/5/10 分钟）均可正收益结算；实际按返回时离开时长结算（上限 8 小时），若期间出现净亏损、欠薪或遣散将自动冻结为 0 收益 0 扣薪',
      workshopStopReason,
      workshopIsLoss,
    };
  }
  if (outcomes.every((o) => o === 'flat')) {
    return {
      status: 'flat',
      label: '离线试算：零收支平账',
      tooltip: '按当前状态试算（1/2/5/10 分钟）无净现金增减（0 收入或收支相抵），返回时按实际离开时长结算（上限 8 小时），余额预计保持不变',
      workshopStopReason,
      workshopIsLoss,
    };
  }
  return {
    status: 'conditional',
    label: '离线试算：按时长判定',
    tooltip: '不同离线时长（1/2/5/10 分钟）试算结果不同；返回时按实际离开时长判定（上限 8 小时），盈利则结算，亏损则自动冻结为 0 收益 0 扣薪',
    workshopStopReason,
    workshopIsLoss,
  };
}

export function syncToReal(
  s: GameState,
  nowRealMs: number,
  options?: { isOffline?: boolean },
): Report {
  const startRealMs = s.lastRealMs;
  const gap = nowRealMs - startRealMs;
  if (gap <= 0) return emptyReport();
  const isOffline = options?.isOffline ?? gap >= MINUTE_MS;
  const report = emptyReport();
  report.rawGapMs = gap;
  report.cappedByOfflineLimit = gap > OFFLINE_CAP_MS;
  report.startMoney = s.money;
  report.endMoney = s.money;
  report.startAmmo = { pistol1: s.ammo.pistol1, rifle1: s.ammo.rifle1 };
  report.endAmmo = { pistol1: s.ammo.pistol1, rifle1: s.ammo.rifle1 };

  // RC7-fix4 #21/#22：离线防亏采用「真实沙盒试跑」一锤定音（不再仅靠启发式猜测）：
  // 1) 真实试跑若发生欠薪、遣散或期末余额低于期初，一律触发防亏保护（0 收益 0 扣薪），并清零过期 60 秒实收账本；
  // 2) 真实试跑不欠薪、不遣散且期末余额 >= 期初（涵盖未领首奖、装料在制品、双台分流、跨午夜等全部组合），
  //    直接采纳试跑状态，保证离线与在线 100% 一致且零二次模拟开销。
  if (isOffline && gap >= MINUTE_MS && s.workshop.active) {
    const prof = evaluateOfflineProfitability(s, startRealMs);
    const probe = structuredClone(s);
    const probeRep = emptyReport();
    probeRep.rawGapMs = gap;
    probeRep.cappedByOfflineLimit = gap > OFFLINE_CAP_MS;
    probeRep.startMoney = probe.money;
    probeRep.endMoney = probe.money;
    probeRep.startAmmo = { pistol1: probe.ammo.pistol1, rifle1: probe.ammo.rifle1 };
    probeRep.endAmmo = { pistol1: probe.ammo.pistol1, rifle1: probe.ammo.rifle1 };
    withSuppressedWorkshopFlowEvents(() => advance(probe, Math.min(gap, OFFLINE_CAP_MS), probeRep));
    probe.lastRealMs = nowRealMs;

    const actualLoss = isOfflineProbeLoss(s.money, probe, probeRep);

    if (actualLoss) {
      s.lastRealMs = nowRealMs;
      s.recentCashLedger = [];
      report.offlineFrozenForLoss = true;
      // RC7-fix10 #22：按离开前原始状态 s 与本次实际试算事件 probeRep 判定冻结原因：
      // 1) 若本次试算已实际成交，按欠薪/预计净亏提示，严禁回退静态「无法完成首笔自动卖弹」或「欠薪/无人」；
      // 2) 若本次试算尚未成交且无欠薪/遣散，而静态原因为「首卖余额不足」，则基于试算终态 probe 续跑 10 分钟核实：
      //    若续跑能无欠薪完成首卖，说明只是尚在加工未到成交时点，提示尚在加工与预计净亏，严禁误报资金不足。
      collectStopReasons(s, report);
      if (report.stopReasons.length === 0) {
        const probeDebtOrDismiss =
          probeRep.debtAdded > 0 || probeRep.dismissedIdle + probeRep.dismissedProduction > 0;
        const estLoss = Math.max(0, s.money - probe.money);
        if (probeRep.autoSoldIncome > 0) {
          if (probeDebtOrDismiss) {
            report.stopReasons.push('工坊：离线期间预计无法支付工资，已触发防亏保护');
          } else {
            report.stopReasons.push(
              estLoss > 0
                ? `工坊：本次离线试算预计净亏 ${estLoss} 金，已触发防亏保护`
                : '工坊：离线期间现金流净亏损，已触发防亏保护',
            );
          }
        } else if (probeDebtOrDismiss) {
          if (prof.stopReason) {
            report.stopReasons.push(prof.stopReason);
          } else {
            report.stopReasons.push(
              probeRep.autoSpentMoney > 0
                ? '工坊：首卖前资金不足，离线期间预计欠薪触发防亏保护'
                : '工坊：离线期间预计无法支付工资，已触发防亏保护',
            );
          }
        } else {
          let staticReason = prof.stopReason;
          let waitingFirstSale = false;
          if (staticReason && staticReason.includes('完成首笔自动卖弹')) {
            const cont = structuredClone(probe);
            const contRep = emptyReport();
            withSuppressedWorkshopFlowEvents(() => advance(cont, 10 * MINUTE_MS, contRep));
            const contFirstSaleBeforeDebt =
              contRep.firstAutoSaleElapsedMs !== null &&
              (contRep.firstDebtOrDismissElapsedMs === null ||
                contRep.firstAutoSaleElapsedMs <= contRep.firstDebtOrDismissElapsedMs);
            if (contFirstSaleBeforeDebt) {
              staticReason = null;
              waitingFirstSale = true;
            }
          }
          if (staticReason) {
            report.stopReasons.push(staticReason);
          } else if (waitingFirstSale) {
            report.stopReasons.push(
              estLoss > 0
                ? `工坊：首卖尚在加工中，本次离线试算预计净亏 ${estLoss} 金，已触发防亏保护`
                : '工坊：首卖尚在加工中，已触发防亏保护',
            );
          } else {
            report.stopReasons.push(
              estLoss > 0
                ? `工坊：本次离线试算预计净亏 ${estLoss} 金，已触发防亏保护`
                : '工坊：离线期间现金流净亏损或无法覆盖工资，已触发防亏保护',
            );
          }
        }
      }
      report.events.push('离线前处于净亏损状态，已自动锁定离线结算（无收益、无亏损）');
      return report;
    }

    Object.assign(s, probe);
    collectStopReasons(s, probeRep);
    return probeRep;
  }

  // 兼容旧版非网格产线模式（M1–RC3 单测）
  if (isOffline && gap >= MINUTE_MS && !s.workshop.active) {
    const prof = evaluateOfflineProfitability(s, startRealMs);
    if (prof.isLoss) {
      s.lastRealMs = nowRealMs;
      s.recentCashLedger = [];
      report.offlineFrozenForLoss = true;
      if (prof.stopReason) report.stopReasons.push(prof.stopReason);
      report.events.push('离线前处于净亏损状态，已自动锁定离线结算（无收益、无亏损）');
      return report;
    }
  }

  // 在线增量推进（advance 内部同步推进 s.lastRealMs 精确处理跨午夜），结束后封顶对齐 nowRealMs 保证幂等
  if (isOffline) {
    withSuppressedWorkshopFlowEvents(() => advance(s, Math.min(gap, OFFLINE_CAP_MS), report));
    clearWorkshopRawTransits(s.workshop);
  } else {
    advance(s, Math.min(gap, OFFLINE_CAP_MS), report);
  }
  s.lastRealMs = nowRealMs;
  collectStopReasons(s, report);
  return report;
}

function stepContract(s: GameState, dt: number, report: Report): void {
  if (s.captain.kind !== 'contract') return;
  s.contractProgressMs += dt;
  while (s.contractProgressMs >= ECONOMY.contractMs) {
    s.contractProgressMs -= ECONOMY.contractMs;
    s.money += ECONOMY.contractPay;
    report.income += ECONOMY.contractPay;
    report.contractIncome += ECONOMY.contractPay;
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
  if (s.workshop.reservedIdleWorkers) {
    s.workshop.reservedIdleWorkers = Math.max(
      0,
      Math.min(Math.max(0, s.workers - s.deployed), Math.floor(s.workshop.reservedIdleWorkers) - idle),
    );
  }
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
  if (s.workshop.active) syncWorkshopStaffToBaseLine(s);
  report.dismissedProduction += prod;
  if (idle + prod > 0) {
    report.events.push(`欠付工资 ${unpaid} 金：遣散待命 ${idle} 人、制造 ${prod} 人`);
  }
}
