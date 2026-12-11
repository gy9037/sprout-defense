import {
  EXPEDITION,
  MAP_TILE_IDS,
  RECIPES,
  TUTORIAL_WRECK_LOOT,
  WEAPONS,
  type RecipeId,
  type WeaponId,
} from './config.ts';
import { forecast } from './preview.ts';
import type { Report } from './report.ts';
import { idleWorkers, productionWorkers, type GameState, type SquadMemberLoadout } from './state.ts';
import { findTile } from './world.ts';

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
  /** 配装与人力本身是否满足出征要求（可用于 M2 为沿岸回收场做双人备战校验） */
  loadoutValid: boolean;
  loadoutIssues: string[];
  /** 当前是否允许正式出发（包含目标格在 M2 是否开放派遣） */
  canDispatch: boolean;
  blockReason: string | null;
  summary: LoadoutSummary;
  rolesBefore: { idle: number; production: number; deployed: number };
  rolesAfter: { idle: number; production: number; deployed: number };
  netPerMinuteBefore: number;
  netPerMinuteAfter: number;
}

export function summarizeSquad(squad: readonly SquadMemberLoadout[]): LoadoutSummary {
  const weaponsNeeded: Record<WeaponId, number> = { pistol: 0, ak47: 0 };
  const ammoNeeded: Record<RecipeId, number> = { pistol1: 0, rifle1: 0 };
  for (const m of squad) {
    weaponsNeeded[m.weapon] += 1;
    const ammoType = WEAPONS[m.weapon].ammoRecipe;
    ammoNeeded[ammoType] += Math.max(0, Math.floor(m.ammo));
  }
  return {
    workers: squad.length,
    weaponsNeeded,
    ammoNeeded,
  };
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
          ? '一次性教学残骸（已领取，重访无新增奖励、无战斗、不授予控制权）'
          : '一次性教学残骸（固定物资、无战斗、不授予控制权、不扣普通点配额）';
        break;
      case 'resource_point':
        targetTypeLabel = '可占领资源点（占领后每分钟自动入仓 3 份子弹原料；M3 接入占领战）';
        break;
      case 'explore_spot':
        targetTypeLabel = '普通探索点（测试用分品级配额；M3 接入探索）';
        break;
      case 'fog':
        targetTypeLabel = '航道／迷雾';
        break;
    }
  }

  let blockReason: string | null = null;
  if (s.expedition) {
    blockReason = '已有队伍出征中，出发后快照已锁定，不可增援或中途调回';
  } else if (!tile) {
    blockReason = '目标地点不存在';
  } else if (tile.kind === 'ark') {
    blockReason = '方舟为大本营，无需派遣';
  } else if (tile.kind === 'resource_point') {
    blockReason = '沿岸回收场占领战将在 M3 接入，当前可先完成首探、整备与两人备战校验';
  } else if (tile.kind === 'explore_spot') {
    blockReason = '普通探索点将在 M3 接入探索结算（当前可查看测试用分品级配额）';
  } else if (tile.kind === 'fog') {
    blockReason = '迷雾航道暂不可派遣';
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
    // 工资按全部普通在册人数计，出征不增减在册人数或代加工，因此净收支不变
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

  const snapshotSquad: SquadMemberLoadout[] = squad.map((m) => ({
    weapon: m.weapon,
    ammo: Math.floor(m.ammo),
  }));
  const sum = summarizeSquad(snapshotSquad);

  // 扣减携带武器与余弹并锁定快照
  s.pistols -= sum.weaponsNeeded.pistol;
  s.rifles -= sum.weaponsNeeded.ak47;
  s.ammo.pistol1 -= sum.ammoNeeded.pistol1;
  s.ammo.rifle1 -= sum.ammoNeeded.rifle1;
  s.deployed += sum.workers;

  s.expedition = {
    targetTileId,
    targetName: pv.targetName,
    startedAtClockMs: s.clockMs,
    durationMs: EXPEDITION.tutorialWreckDurationMs,
    remainingMs: EXPEDITION.tutorialWreckDurationMs,
    snapshot: {
      workers: sum.workers,
      squad: snapshotSquad,
    },
  };
  return ok;
}

/** 出发后不可增援（PRD 第 04 节、A04） */
export function reinforceExpedition(s: GameState): ExpeditionResult {
  if (!s.expedition) return fail('当前没有出征中的队伍');
  return fail('出发后快照已锁定，不可增援');
}

/** 出发后不可中途调回（PRD 第 04 节、A04） */
export function recallExpedition(s: GameState): ExpeditionResult {
  if (!s.expedition) return fail('当前没有出征中的队伍');
  return fail('出发后快照已锁定，不可中途调回');
}

/** 推进出征计时并在到达终点时结算（在 sim.ts 的事件边界内调用，保证切片一致性） */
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
        '教学残骸首探完成：获得整备台图纸×1、设备零件×3、损坏武器×2（含待修 AK-47）、子弹原料×3',
      );
    } else {
      report.events.push('教学残骸再次探索完成：一次性教学物资已领取，无重复奖励');
    }
  }

  s.expedition = null;
}
