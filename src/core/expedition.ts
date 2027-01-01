import { syncWorkshopStaffToBaseLine } from './workshopGrid.ts';
import {
  clearControlGroups,
  createSalvageYardBattle,
  type BattleSettlement,
} from './battle.ts';
import {
  computeNonCombatOutingDurationMs,
  EXPEDITION,
  MAP_TILE_IDS,
  NON_COMBAT_OUTING_CONFIG,
  RECIPES,
  TUTORIAL_WRECK_LOOT,
  WEAPONS,
  WORKER_CAP_BY_LEVEL,
  type RecipeId,
  type WeaponId,
} from './config.ts';
import { forecast } from './preview.ts';
import { emptyReport, type Report } from './report.ts';
import { idleWorkers, productionWorkers, type GameState, type SquadMemberLoadout } from './state.ts';
import {
  findTile,
  isExploreSpotClosed,
  LOOT_GRADE_NAMES,
  totalQuotaRemaining,
  type LootGrade,
  type MapTile,
} from './world.ts';

export type ExpeditionResult = { ok: true } | { ok: false; reason: string };

const ok: ExpeditionResult = { ok: true };
const fail = (reason: string): ExpeditionResult => ({ ok: false, reason });

export interface LoadoutSummary {
  workers: number;
  weaponsNeeded: Record<WeaponId, number>;
  ammoNeeded: Record<RecipeId, number>;
}

export interface ExpeditionPreview {
  targetTileId: string;
  targetName: string;
  targetTypeLabel: string;
  loadoutValid: boolean;
  loadoutIssues: string[];
  canDispatch: boolean;
  blockReason: string | null;
  summary: LoadoutSummary;
  rolesBefore: { idle: number; production: number; deployed: number };
  rolesAfter: { idle: number; production: number; deployed: number };
  netPerMinuteBefore: number;
  netPerMinuteAfter: number;
  /** 非战斗探索/打捞标记（免配装，仅选人数与查看预计时长） */
  isNonCombat?: boolean;
  /** 预计单程航程时长（ms；1 人保持 10s / 8s 基线） */
  estimatedDurationMs?: number;
}

export function formatResourcePointYield(rp?: { yieldMaterialsPerMin: number; yieldMoneyPerMin?: number } | null): string {
  if (!rp) return '3 份子弹原料';
  const parts: string[] = [];
  if (rp.yieldMaterialsPerMin > 0) parts.push(`${rp.yieldMaterialsPerMin} 份子弹原料`);
  if ((rp.yieldMoneyPerMin ?? 0) > 0) parts.push(`${rp.yieldMoneyPerMin} 金`);
  return parts.join(' + ') || '0';
}

export function summarizeSquad(squad: readonly SquadMemberLoadout[]): LoadoutSummary {
  const weaponsNeeded: Record<WeaponId, number> = { pistol: 0, ak47: 0 };
  const ammoNeeded: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };
  for (const m of squad) {
    weaponsNeeded[m.weapon] += 1;
    const ammoType = WEAPONS[m.weapon].ammoRecipe;
    const rounds = Number.isFinite(m.ammo) ? Math.max(0, Math.floor(m.ammo)) : 0;
    ammoNeeded[ammoType] += rounds;
    if (m.backupPistol && m.weapon !== 'pistol') {
      weaponsNeeded.pistol += 1;
      const bRounds = Number.isFinite(m.backupPistolAmmo ?? 0)
        ? Math.max(0, Math.floor(m.backupPistolAmmo ?? 0))
        : 0;
      ammoNeeded.pistol1 += bRounds;
    }
  }
  return {
    workers: squad.length,
    weaponsNeeded,
    ammoNeeded,
  };
}

/** 判断目标格是否为非战斗探索/打捞点（免武器/弹药配装，仅按人数决定耗时） */
export function isNonCombatTile(tile?: MapTile | null): boolean {
  return tile?.kind === 'tutorial_wreck' || tile?.kind === 'explore_spot';
}

export function nonCombatBaseDurationMs(tile?: MapTile | null): number {
  return tile?.kind === 'explore_spot' ? EXPEDITION.exploreSpotDurationMs : EXPEDITION.tutorialWreckDurationMs;
}

/** 校验非战斗探索/打捞人数（不校验武器或弹药） */
export function validateNonCombatOuting(s: GameState, headcount: number): string[] {
  const issues: string[] = [];
  const n = Math.floor(Number.isFinite(headcount) ? headcount : 0);
  if (n < 1) {
    issues.push('至少需要 1 名待命普通队员出发（核心技师不可出征）');
    return issues;
  }
  const maxCap = NON_COMBAT_OUTING_CONFIG.maxHeadcount;
  if (n > maxCap) {
    issues.push(`单次非战斗探索人数上限暂定为 ${maxCap} 人`);
  }
  const idle = idleWorkers(s);
  if (n > idle) {
    issues.push(`待命普通队员不足：需 ${n} 人，当前待命 ${idle} 人（核心技师不可出征；在岗队员须先调回待命）`);
  }
  return issues;
}

export function previewNonCombatOuting(
  s: GameState,
  targetTileId: string,
  headcount: number,
): ExpeditionPreview {
  const tile = findTile(s.world, targetTileId);
  const n = Math.max(0, Math.floor(Number.isFinite(headcount) ? headcount : 0));
  const issues = validateNonCombatOuting(s, n);
  const idle = idleWorkers(s);
  const prod = productionWorkers(s);
  const f = forecast(s);
  const baseMs = nonCombatBaseDurationMs(tile);
  const estMs = computeNonCombatOutingDurationMs(baseMs, Math.max(1, n));

  let targetTypeLabel = '未知地点';
  if (tile?.kind === 'tutorial_wreck') {
    targetTypeLabel = s.world.tutorialWreckClaimed
      ? '近海漂浮残骸（首探物资已领取，重访无新增奖励 · 无战斗免配装）'
      : '近海漂浮残骸（首探安全点 · 必得整备台图纸，无战斗免配装）';
  } else if (tile?.kind === 'explore_spot') {
    targetTypeLabel = isExploreSpotClosed(tile)
      ? '普通探索点（测试用分品级配额已全部归零，已关闭）'
      : '普通探索点（非战斗免配装，仅按人数缩短耗时，不影响掉落/数量/成功率）';
  }

  let blockReason: string | null = null;
  if (s.expedition || s.activeBattle) {
    blockReason = '已有队伍出征或交战中，出发后快照已锁定，不可增援或中途调回';
  } else if (!tile || !isNonCombatTile(tile)) {
    blockReason = '目标地点不是非战斗探索点';
  } else if (tile.kind === 'explore_spot' && isExploreSpotClosed(tile)) {
    blockReason = '该普通探索点测试配额已全部归零，已关闭';
  } else if (issues.length > 0) {
    blockReason = issues[0]!;
  }

  return {
    targetTileId,
    targetName: tile?.name ?? '未知地点',
    targetTypeLabel,
    loadoutValid: issues.length === 0,
    loadoutIssues: issues,
    canDispatch: blockReason === null,
    blockReason,
    summary: {
      workers: n,
      weaponsNeeded: { pistol: 0, ak47: 0 },
      ammoNeeded: { pistol1: 0, rifle1: 0 },
    },
    rolesBefore: { idle, production: prod, deployed: s.deployed },
    rolesAfter: {
      idle: Math.max(0, idle - n),
      production: prod,
      deployed: s.deployed + n,
    },
    netPerMinuteBefore: f.netPerMinute,
    netPerMinuteAfter: f.netPerMinute,
    isNonCombat: true,
    estimatedDurationMs: estMs,
  };
}

/** 正式派遣非战斗探索/打捞（免武器、免弹药，仅锁定出发人数与航程时长） */
export function dispatchNonCombatOuting(
  s: GameState,
  targetTileId: string,
  headcount: number,
): ExpeditionResult {
  const pv = previewNonCombatOuting(s, targetTileId, headcount);
  if (!pv.canDispatch) return fail(pv.blockReason ?? '无法出发');
  const tile = findTile(s.world, targetTileId)!;
  const n = Math.floor(headcount);
  const durationMs = computeNonCombatOutingDurationMs(nonCombatBaseDurationMs(tile), n);

  s.deployed += n;
  if (s.workshop.reservedIdleWorkers) {
    s.workshop.reservedIdleWorkers = Math.max(0, Math.floor(s.workshop.reservedIdleWorkers) - n);
  }
  if (s.workshop.active) syncWorkshopStaffToBaseLine(s);

  s.expedition = {
    targetTileId,
    targetName: pv.targetName,
    startedAtClockMs: s.clockMs,
    durationMs,
    remainingMs: durationMs,
    snapshot: {
      workers: n,
      squad: [],
    },
  };
  return ok;
}

/** 校验人员、武器与适配余弹（不含目标格开放状态） */
export function validateLoadout(s: GameState, squad: readonly SquadMemberLoadout[]): string[] {
  const issues: string[] = [];
  if (squad.length < 1) {
    issues.push('至少需要 1 名普通队员出征（队长免费且不可出征）');
    return issues;
  }
  const idle = idleWorkers(s);
  if (squad.length > idle) {
    issues.push(
      `待命普通队员不足：需 ${squad.length} 人，当前待命 ${idle} 人（队长不可出征；制造中队员须先调回待命）`,
    );
  }
  for (let i = 0; i < squad.length; i++) {
    const m = squad[i]!;
    const ammoType = WEAPONS[m.weapon].ammoRecipe;
    if (!Number.isFinite(m.ammo) || Math.floor(m.ammo) <= 0) {
      issues.push(`队员 #${i + 1} 须携带大于 0 发的适配${RECIPES[ammoType].name}（不能凭空补给）`);
    }
  }
  const sum = summarizeSquad(squad);
  if (sum.weaponsNeeded.pistol > s.pistols) {
    issues.push(`手枪库存不足：需 ${sum.weaponsNeeded.pistol} 把，现有 ${s.pistols} 把`);
  }
  if (sum.weaponsNeeded.ak47 > s.rifles) {
    issues.push(`AK-47 库存不足：需 ${sum.weaponsNeeded.ak47} 把，现有 ${s.rifles} 把`);
  }
  if (sum.ammoNeeded.pistol1 > s.ammo.pistol1) {
    issues.push(
      `一级手枪弹库存不足：需 ${sum.ammoNeeded.pistol1} 发，现有 ${s.ammo.pistol1} 发（不能凭空补给）`,
    );
  }
  if (sum.ammoNeeded.rifle1 > s.ammo.rifle1) {
    issues.push(
      `一级步枪弹库存不足：需 ${sum.ammoNeeded.rifle1} 发，现有 ${s.ammo.rifle1} 发（不能凭空补给）`,
    );
  }
  return issues;
}

export function previewExpedition(
  s: GameState,
  targetTileId: string,
  squad: readonly SquadMemberLoadout[],
): ExpeditionPreview {
  const tile = findTile(s.world, targetTileId);
  const sum = summarizeSquad(squad);
  const loadoutIssues = validateLoadout(s, squad);
  const idle = idleWorkers(s);
  const prod = productionWorkers(s);
  const f = forecast(s);

  let targetTypeLabel = '未知地点';
  if (tile) {
    switch (tile.kind) {
      case 'ark':
        targetTypeLabel = '大本营（方舟）';
        break;
      case 'tutorial_wreck':
        targetTypeLabel = s.world.tutorialWreckClaimed
          ? '近海漂浮残骸（首探物资已领取，重访无新增奖励、无战斗）'
          : '近海漂浮残骸（首探安全点 · 必得整备台图纸，无战斗免配装、不扣配额）';
        break;
      case 'resource_point': {
        const yDesc = formatResourcePointYield(tile.resourcePoint);
        targetTypeLabel =
          tile.resourcePoint?.owner === 'player'
            ? `已占领资源点（每满 1 分钟自动产出 ${yDesc}）`
            : `可占领资源点（2.5D 占领战；仅我方在圈累计 20 秒即胜，占领后每分钟自动产出 ${yDesc}）`;
        break;
      }
      case 'explore_spot':
        targetTypeLabel = isExploreSpotClosed(tile)
          ? '普通探索点（测试用分品级配额已全部归零，已关闭）'
          : '普通探索点（测试用分品级配额：可能仅获资源不扣配额，道具按品级扣减，归零关闭）';
        break;
      case 'fog':
        targetTypeLabel = '航道／迷雾';
        break;
    }
  }

  let blockReason: string | null = null;
  if (s.expedition || s.activeBattle) {
    blockReason = '已有队伍出征或交战中，出发后快照已锁定，不可增援或中途调回';
  } else if (!tile) {
    blockReason = '目标地点不存在';
  } else if (tile.kind === 'ark') {
    blockReason = '方舟为大本营，无需派遣';
  } else if (tile.kind === 'fog') {
    blockReason = '迷雾航道暂不可派遣';
  } else if (tile.kind === 'resource_point' && tile.resourcePoint?.owner === 'player') {
    const yDesc = formatResourcePointYield(tile.resourcePoint);
    blockReason = `该资源点已由我方占领，每满 1 分钟自动产出 ${yDesc}，无需再次出征`;
  } else if (tile.kind === 'explore_spot' && isExploreSpotClosed(tile)) {
    blockReason = '该普通探索点测试配额已全部归零，已关闭';
  } else if (loadoutIssues.length > 0) {
    blockReason = loadoutIssues[0]!;
  }

  return {
    targetTileId,
    targetName: tile?.name ?? '未知地点',
    targetTypeLabel,
    loadoutValid: loadoutIssues.length === 0,
    loadoutIssues,
    canDispatch: blockReason === null,
    blockReason,
    summary: sum,
    rolesBefore: { idle, production: prod, deployed: s.deployed },
    rolesAfter: {
      idle: Math.max(0, idle - sum.workers),
      production: prod,
      deployed: s.deployed + sum.workers,
    },
    netPerMinuteBefore: f.netPerMinute,
    netPerMinuteAfter: f.netPerMinute,
  };
}

export function dispatchExpedition(
  s: GameState,
  targetTileId: string,
  squad: readonly SquadMemberLoadout[],
): ExpeditionResult {
  const pv = previewExpedition(s, targetTileId, squad);
  if (!pv.canDispatch) return fail(pv.blockReason ?? '无法出发');
  const tile = findTile(s.world, targetTileId)!;

  const snapshotSquad: SquadMemberLoadout[] = squad.map((m) => ({
    weapon: m.weapon,
    ammo: Math.max(0, Math.floor(Number.isFinite(m.ammo) ? m.ammo : 0)),
    ...(m.backupPistol && m.weapon !== 'pistol'
      ? {
          backupPistol: true,
          backupPistolAmmo: Math.max(
            0,
            Math.floor(Number.isFinite(m.backupPistolAmmo ?? 0) ? (m.backupPistolAmmo ?? 0) : 0),
          ),
        }
      : {}),
  }));
  const sum = summarizeSquad(snapshotSquad);

  // 扣减携带武器与余弹并锁定快照
  s.pistols -= sum.weaponsNeeded.pistol;
  s.rifles -= sum.weaponsNeeded.ak47;
  s.ammo.pistol1 -= sum.ammoNeeded.pistol1;
  s.ammo.rifle1 -= sum.ammoNeeded.rifle1;
  s.deployed += sum.workers;
  if (s.workshop.reservedIdleWorkers) {
    s.workshop.reservedIdleWorkers = Math.max(0, Math.floor(s.workshop.reservedIdleWorkers) - sum.workers);
  }
  if (s.workshop.active) syncWorkshopStaffToBaseLine(s);

  if (tile.kind === 'resource_point') {
    const rp = tile.resourcePoint!;
    s.activeBattle = createSalvageYardBattle(
      tile.id,
      tile.name,
      snapshotSquad,
      s.clockMs,
      rp.patrolAlive,
      rp.nestAlive,
      rp.garrisonMax,
    );
    return ok;
  }

  const durationMs = computeNonCombatOutingDurationMs(nonCombatBaseDurationMs(tile), sum.workers);

  s.expedition = {
    targetTileId,
    targetName: pv.targetName,
    startedAtClockMs: s.clockMs,
    durationMs,
    remainingMs: durationMs,
    snapshot: {
      workers: sum.workers,
      squad: snapshotSquad,
    },
  };
  return ok;
}

/** 出发后不可增援（PRD 第 04 节、A04） */
export function reinforceExpedition(s: GameState): ExpeditionResult {
  if (!s.expedition && !s.activeBattle) return fail('当前没有出征中的队伍');
  return fail('出发后快照已锁定，不可增援');
}

/** 出发后不可中途调回（PRD 第 04 节、A04） */
export function recallExpedition(s: GameState): ExpeditionResult {
  if (!s.expedition && !s.activeBattle) return fail('当前没有出征中的队伍');
  return fail('出发后快照已锁定，不可中途调回');
}

export type ExploreOutcomeChoice = 'resource-only' | LootGrade;

/**
 * 普通探索点测试用配额结算（PRD 第 06 节、A11）：
 * - 资源结果不扣任何品级配额；
 * - 道具结果仅从仍有余量的品级扣减 1，某品级归零后不再产出该级；
 * - 全部品级归零后该探索点关闭。
 */
export function resolveExploreSpot(
  s: GameState,
  tile: MapTile,
  report: Report = emptyReport(),
  forcedChoice?: ExploreOutcomeChoice,
): { kind: 'resource-only'; materials: number } | { kind: 'item'; grade: LootGrade; itemLabel: string } | { kind: 'closed' } {
  const q = tile.testQuota;
  if (!q || totalQuotaRemaining(q) <= 0) {
    report.events.push(`${tile.name}测试配额已全部归零（已关闭）`);
    return { kind: 'closed' };
  }

  const visitIdx = tile.exploreVisits ?? 0;
  tile.exploreVisits = visitIdx + 1;

  let choice: ExploreOutcomeChoice;
  if (forcedChoice) {
    if (forcedChoice !== 'resource-only' && q.remaining[forcedChoice] <= 0) {
      // 已空品级绝不出道具，回退到首个非空品级或资源
      const fallback = (['common', 'uncommon', 'rare'] as LootGrade[]).find((g) => q.remaining[g] > 0);
      choice = fallback ?? 'resource-only';
    } else {
      choice = forcedChoice;
    }
  } else if (visitIdx === 0) {
    // 首次探索固定演示「只获资源不扣配额」（便于玩家与 QA 直接验证 A11）
    choice = 'resource-only';
  } else {
    const nextGrade = (['common', 'uncommon', 'rare'] as LootGrade[]).find((g) => q.remaining[g] > 0);
    choice = nextGrade ?? 'resource-only';
  }

  if (choice === 'resource-only') {
    const mats = EXPEDITION.exploreSpotResourceMaterials;
    s.materials += mats;
    report.materialsGained += mats;
    report.events.push(`${tile.name}探索完成：仅获得子弹原料×${mats}（不扣测试用道具配额）`);
    return { kind: 'resource-only', materials: mats };
  }

  q.remaining[choice] -= 1;
  let itemLabel = '';
  if (choice === 'common') {
    s.deviceParts += 1;
    itemLabel = '设备零件×1';
  } else if (choice === 'uncommon') {
    s.gunParts += 1;
    itemLabel = '枪械零件×1';
  } else {
    s.damagedWeapons += 1;
    itemLabel = '待拆损坏武器×1';
  }

  const rem = totalQuotaRemaining(q);
  report.events.push(
    `${tile.name}探索完成：获得【${LOOT_GRADE_NAMES[choice]}·测试用】${itemLabel}（总剩余配额 ${rem}${rem === 0 ? '，已关闭' : ''}）`,
  );
  return { kind: 'item', grade: choice, itemLabel };
}

/** 推进非战斗出征计时并在到达终点时结算（在 sim.ts 的事件边界内调用，保证切片一致性） */
export function stepExpedition(s: GameState, dt: number, report: Report): void {
  const exp = s.expedition;
  if (!exp) return;
  exp.remainingMs -= dt;
  if (exp.remainingMs > 0) return;

  // 归还人力（归来默认待命）与无战斗损耗的携带装备/余弹
  const sum = summarizeSquad(exp.snapshot.squad);
  s.deployed = Math.max(0, s.deployed - exp.snapshot.workers);
  s.pistols += sum.weaponsNeeded.pistol;
  s.rifles += sum.weaponsNeeded.ak47;
  s.ammo.pistol1 += sum.ammoNeeded.pistol1;
  s.ammo.rifle1 += sum.ammoNeeded.rifle1;

  if (exp.targetTileId === MAP_TILE_IDS.tutorialWreck) {
    if (!s.world.tutorialWreckClaimed) {
      s.world.tutorialWreckClaimed = true;
      s.workbenchBlueprint += TUTORIAL_WRECK_LOOT.workbenchBlueprint;
      s.deviceParts += TUTORIAL_WRECK_LOOT.deviceParts;
      s.damagedTutorialAk47 += TUTORIAL_WRECK_LOOT.damagedTutorialAk47;
      s.damagedWeapons += TUTORIAL_WRECK_LOOT.damagedWeapons;
      s.materials += TUTORIAL_WRECK_LOOT.materials;
      report.materialsGained += TUTORIAL_WRECK_LOOT.materials;
      report.events.push(
        '近海漂浮残骸首探完成：获得整备台图纸×1、设备零件×3、损坏武器×2（含待修 AK-47）、子弹原料×3',
      );
    } else {
      report.events.push('近海漂浮残骸再次探索完成：首探物资已领取，无重复奖励');
    }
  } else {
    const tile = findTile(s.world, exp.targetTileId);
    if (tile && tile.kind === 'explore_spot') {
      const outcome = resolveExploreSpot(s, tile, report);
      if (outcome.kind !== 'closed') {
        const cargo = report.salvage ??= {};
        const key = outcome.kind==='resource-only' ? 'materials' :
          outcome.grade==='common' ? 'deviceParts' : outcome.grade==='uncommon' ? 'gunParts' : 'damagedWeapons';
        cargo[key]=(cargo[key]??0)+(outcome.kind==='resource-only'?outcome.materials:1);
      }
      s.expedition = null;
      if (s.autoLoopExplore[tile.id]) {
        const stats =
          s.autoLoopStats && s.autoLoopStats.tileId === tile.id
            ? s.autoLoopStats
            : { tileId: tile.id, tileName: tile.name, runs: 0, materials: 0, items: [] };
        stats.runs += 1;
        if (outcome.kind === 'resource-only') stats.materials += outcome.materials;
        else if (outcome.kind === 'item') stats.items.push(outcome.itemLabel);
        s.autoLoopStats = stats;

        const isNonCombatEmpty = exp.snapshot.squad.length === 0;
        const nextPv = isNonCombatEmpty
          ? previewNonCombatOuting(s, tile.id, exp.snapshot.workers)
          : previewExpedition(s, tile.id, exp.snapshot.squad);
        if (nextPv.canDispatch) {
          if (isNonCombatEmpty) {
            dispatchNonCombatOuting(s, tile.id, exp.snapshot.workers);
          } else {
            dispatchExpedition(s, tile.id, exp.snapshot.squad);
          }
        } else {
          s.autoLoopExplore[tile.id] = false;
          const lootParts: string[] = [];
          if (stats.materials > 0) lootParts.push(`子弹原料×${stats.materials}`);
          if (stats.items.length > 0) lootParts.push(stats.items.join('、'));
          const reason = nextPv.blockReason ? `（${nextPv.blockReason}）` : '';
          report.events.push(
            `${tile.name}自动循环探索已停止${reason}：共完成 ${stats.runs} 轮，累计获得 ${lootParts.join('、') || '无'}`,
          );
          s.autoLoopStats = null;
        }
      }
      return;
    }
  }

  s.expedition = null;
}

// ---------- A09 四种战斗出口结算 ----------

/**
 * 正式结算已结束的占领战（胜利 / 撤退 / 战败），幂等只执行一次。
 * - 胜利：扣除阵亡人数；回收全部成员（含阵亡者）装备与余弹；带回战利品；取得资源点控制权并升级机械师 Ⅱ→Ⅲ（上限 5→7）。
 * - 完成撤退：扣除阵亡人数；仅幸存者带回各自装备与余弹（阵亡者装备与余弹损失）；保留已取得战利品；不占点。
 * - 战败：扣除全部阵亡人数；本次部署装备与弹药全损；丢失本场战利品；不占点。
 */
export function settleActiveBattle(s: GameState, report: Report = emptyReport()): BattleSettlement | null {
  const b = s.activeBattle;
  if (!b || !b.outcome || b.settled) return null;

  const outcome = b.outcome;
  const totalCount = b.preBattleSnapshot.workers;
  const survivors = b.units.filter((u) => u.alive);
  const casualties = totalCount - survivors.length;

  let recoveredPistols = 0;
  let recoveredRifles = 0;
  let recoveredPistolAmmo = 0;
  let recoveredRifleAmmo = 0;
  let lostPistols = 0;
  let lostRifles = 0;
  let lostPistolAmmo = 0;
  let lostRifleAmmo = 0;

  for (const u of b.units) {
    const uPistols = (u.primaryWeapon === 'pistol' ? 1 : 0) + (u.hasBackupPistol ? 1 : 0);
    const uRifles = u.primaryWeapon === 'ak47' ? 1 : 0;
    const uPistolAmmo = (u.primaryWeapon === 'pistol' ? u.ammo : 0) + (u.hasBackupPistol ? u.backupPistolAmmo : 0);
    const uRifleAmmo = u.primaryWeapon === 'ak47' ? u.ammo : 0;

    const keepGear = outcome === 'victory' || (outcome === 'retreat' && u.alive);
    if (keepGear) {
      recoveredPistols += uPistols;
      recoveredRifles += uRifles;
      recoveredPistolAmmo += uPistolAmmo;
      recoveredRifleAmmo += uRifleAmmo;
    } else {
      lostPistols += uPistols;
      lostRifles += uRifles;
      lostPistolAmmo += uPistolAmmo;
      lostRifleAmmo += uRifleAmmo;
    }
  }

  // 人力结算：扣除阵亡人数，幸存者归队默认待命
  s.deployed = Math.max(0, s.deployed - totalCount);
  s.workers = Math.max(0, s.workers - casualties);

  // 装备与余弹回仓
  s.pistols += recoveredPistols;
  s.rifles += recoveredRifles;
  s.ammo.pistol1 += recoveredPistolAmmo;
  s.ammo.rifle1 += recoveredRifleAmmo;

  // 战利品与控制权
  const lootGranted =
    outcome === 'victory' || outcome === 'retreat'
      ? { materials: b.lootCollected.materials, gunParts: b.lootCollected.gunParts }
      : { materials: 0, gunParts: 0 };
  s.materials += lootGranted.materials;
  s.gunParts += lootGranted.gunParts;
  report.materialsGained += lootGranted.materials;

  let capturedControl = false;
  let mechanicLeveledUp = false;
  let remainingGarrison = 0;
  const mechanicLevelFrom = s.mechanicLevel;
  const workerCapFrom = WORKER_CAP_BY_LEVEL[mechanicLevelFrom] ?? 0;
  const targetTile = findTile(s.world, b.targetTileId);
  const yieldMaterialsPerMin = targetTile?.resourcePoint?.yieldMaterialsPerMin ?? 0;
  const yieldMoneyPerMin = targetTile?.resourcePoint?.yieldMoneyPerMin ?? 0;
  if (outcome === 'victory') {
    if (targetTile?.resourcePoint) {
      const rp = targetTile.resourcePoint;
      const wasNeutral = rp.owner !== 'player';
      rp.owner = 'player';
      rp.captureProgress = 100;
      rp.lastYieldClockMs = s.clockMs;
      rp.patrolAlive = 0;
      rp.nestAlive = 0;
      rp.garrisonAlive = 0;
      rp.garrisonRegenMs = 0;
      capturedControl = true;
      if (wasNeutral && s.mechanicLevel < 3) {
        s.mechanicLevel = 3;
        mechanicLeveledUp = true;
      } else if (wasNeutral && s.mechanicLevel === 3 && targetTile.id !== MAP_TILE_IDS.salvageYard) {
        s.mechanicLevel = 4;
        mechanicLeveledUp = true;
      }
    }
  } else if (targetTile?.resourcePoint) {
    // RC3 持久消耗：正式撤退或全员战败结算时，将剩余守军写回地图节点；中途强退/刷新走 abortActiveBattle 不写回
    const rp = targetTile.resourcePoint;
    const alivePatrol = b.enemies.filter((e) => e.alive && e.origin === 'patrol').length;
    const aliveNest = b.enemies.filter((e) => e.alive && e.origin === 'nest').length + b.reinforcementsRemaining;
    rp.patrolAlive = alivePatrol;
    rp.nestAlive = aliveNest;
    rp.garrisonAlive = alivePatrol + aliveNest;
    remainingGarrison = rp.garrisonAlive;
  }
  const mechanicLevelTo = s.mechanicLevel;
  const workerCapTo = WORKER_CAP_BY_LEVEL[mechanicLevelTo] ?? workerCapFrom;

  b.settled = true;
  clearControlGroups(b);
  s.activeBattle = null;

  const outcomeLabel = outcome === 'victory' ? '占领胜利' : outcome === 'retreat' ? '完成撤退' : '战败';
  const yieldDesc = targetTile?.resourcePoint
    ? [
        targetTile.resourcePoint.yieldMaterialsPerMin > 0 ? `${targetTile.resourcePoint.yieldMaterialsPerMin} 份原料` : '',
        (targetTile.resourcePoint.yieldMoneyPerMin ?? 0) > 0 ? `${targetTile.resourcePoint.yieldMoneyPerMin} 金` : '',
      ]
        .filter(Boolean)
        .join(' + ')
    : '3 份原料';
  report.events.push(
    `${b.targetName}战斗结算（${outcomeLabel}）：存活 ${survivors.length}、阵亡 ${casualties}${capturedControl ? `，已取得控制权（每分钟自动产出 ${yieldDesc}）` : ''}`,
  );

  return {
    outcome,
    targetName: b.targetName,
    survivors: survivors.length,
    casualties,
    recoveredPistols,
    recoveredRifles,
    recoveredPistolAmmo,
    recoveredRifleAmmo,
    lostPistols,
    lostRifles,
    lostPistolAmmo,
    lostRifleAmmo,
    lootGranted,
    capturedControl,
    mechanicLeveledUp,
    yieldMaterialsPerMin,
    yieldMoneyPerMin,
    mechanicLevelFrom,
    mechanicLevelTo,
    workerCapFrom,
    workerCapTo,
    enemiesKilled: b.enemiesKilled,
    remainingGarrison,
    garrisonMax: b.garrisonMax,
    ammoSpent: { ...b.ammoSpent },
  };
}

/**
 * 中途退出 / 重开（刷新或主动退出）：
 * 恢复开战前快照记录（装备与余弹原样返还、人力归为待命），不按战败或撤退结算，
 * 不发本场战利品或控制权，且绝不回滚更早的首探、整备或经营账本（PRD 第 07、08 节、A09）。
 */
export function abortActiveBattle(s: GameState): ExpeditionResult {
  const b = s.activeBattle;
  if (!b || b.settled) return fail('当前没有进行中的战斗');

  const sum = summarizeSquad(b.preBattleSnapshot.squad);
  s.deployed = Math.max(0, s.deployed - b.preBattleSnapshot.workers);
  s.pistols += sum.weaponsNeeded.pistol;
  s.rifles += sum.weaponsNeeded.ak47;
  s.ammo.pistol1 += sum.ammoNeeded.pistol1;
  s.ammo.rifle1 += sum.ammoNeeded.rifle1;

  clearControlGroups(b);
  s.activeBattle = null;
  return ok;
}
