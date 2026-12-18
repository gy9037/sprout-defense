// 沿岸回收场 24×12 占领战纯规则模拟（DR-001：全部规则、刷怪、占领、编组、撤退在纯 TS 中实现）
import { BATTLE, type WeaponId } from './config.ts';
import type { SquadMemberLoadout } from './state.ts';

export type ControlGroupSlot = 1 | 2 | 3;
export type CaptureStatus = 'empty' | 'capturing' | 'contested' | 'enemy-only';
export type BattleOutcome = 'victory' | 'retreat' | 'defeat';

export interface BattleUnit {
  id: string;
  squadIndex: number;
  primaryWeapon: WeaponId;
  activeWeapon: WeaponId;
  ammo: number;
  hasBackupPistol: boolean;
  backupPistolAmmo: number;
  hp: number;
  maxHp: number;
  x: number;
  y: number;
  moveTarget: { x: number; y: number } | null;
  targetEnemyId: string | null;
  cooldownMs: number;
  alive: boolean;
  /** 本帧是否处于移动状态（用于独立判定该单位开火瞬间的站定/移动命中率） */
  isMoving: boolean;
}

export interface BattleEnemy {
  id: string;
  hp: number;
  maxHp: number;
  x: number;
  y: number;
  cooldownMs: number;
  alive: boolean;
  /** 是否已被惊动（方案 B：初期明牌守军待警，进入警戒范围/受击/入圈后追击） */
  alerted: boolean;
  /** 守军来源：patrol（初期可见巡逻怪）或 nest（巢穴增援） */
  origin: 'patrol' | 'nest';
}

export interface BattleShot {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  weapon: WeaponId;
  ttlMs: number;
  hit: boolean;
}

export interface BattleMissPop {
  id: number;
  x: number;
  y: number;
  ttlMs: number;
  maxTtlMs: number;
}

export interface BattleLoot {
  materials: number;
  gunParts: number;
}

export type BattlePhase = 'deploy' | 'active';

export interface BattleState {
  targetTileId: string;
  targetName: string;
  /** 方案 B：战前部署暂停态（deploy）→ 点击「开始行动」后进入实战态（active） */
  phase: BattlePhase;
  startedAtClockMs: number;
  elapsedMs: number;
  /** 开战前快照：中途退出或刷新时据此原样恢复，不按战败/撤退结算 */
  preBattleSnapshot: {
    workers: number;
    squad: SquadMemberLoadout[];
  };
  units: BattleUnit[];
  enemies: BattleEnemy[];
  selectedIds: string[];
  groups: Record<ControlGroupSlot, string[]>;
  captureMs: number;
  captureStatus: CaptureStatus;
  wave1Spawned: boolean;
  wave2Spawned: boolean;
  /** 右侧巢穴增援口剩余增援数（满编 2 只，占领 50% 刷出后归 0） */
  reinforcementsRemaining: number;
  /** 本场开战时节点守军总数（用于 6 格守军图标条展示） */
  garrisonMax: number;
  enemiesKilled: number;
  ammoSpent: { pistol1: number; rifle1: number };
  lootCollected: BattleLoot;
  /** 请求撤退后的剩余倒计时（ms），null 表示未请求撤退 */
  retreatRemainingMs: number | null;
  outcome: BattleOutcome | null;
  settled: boolean;
  /** 仅用于战场画布绘制枪口/弹道反馈 */
  shots: BattleShot[];
  /** 未命中飘字反馈 */
  missPops: BattleMissPop[];
  /** 确定性战斗随机数状态（xorshift32） */
  rngState: number;
  nextEffectId: number;
  /** 开火与命中统计（区分站定与移动射击） */
  shotsFired: { stationary: number; moving: number };
  shotsHit: { stationary: number; moving: number };
  shotsMissed: { stationary: number; moving: number };
  /** 可选：覆盖命中率配置（仅供平衡性测试与基准对比脚本使用） */
  hitChanceOverride?: { stationary: number; moving: number };
}

export interface BattleSettlement {
  outcome: BattleOutcome;
  targetName: string;
  survivors: number;
  casualties: number;
  recoveredPistols: number;
  recoveredRifles: number;
  recoveredPistolAmmo: number;
  recoveredRifleAmmo: number;
  lostPistols: number;
  lostRifles: number;
  lostPistolAmmo: number;
  lostRifleAmmo: number;
  lootGranted: BattleLoot;
  capturedControl: boolean;
  mechanicLeveledUp: boolean;
  yieldMaterialsPerMin?: number;
  yieldMoneyPerMin?: number;
  mechanicLevelFrom?: number;
  mechanicLevelTo?: number;
  workerCapFrom?: number;
  workerCapTo?: number;
  enemiesKilled: number;
  remainingGarrison: number;
  garrisonMax: number;
  ammoSpent: { pistol1: number; rifle1: number };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(ax - bx, ay - by);
}

export function isInsideShed(x: number, y: number, pad = 0.45): boolean {
  const s = BATTLE.shed;
  return x >= s.x1 - pad && x <= s.x2 + pad && y >= s.y1 - pad && y <= s.y2 + pad;
}

export function isInsideCaptureCircle(x: number, y: number): boolean {
  const c = BATTLE.captureCircle;
  return dist(x, y, c.x, c.y) <= c.radius;
}

function clampToArena(x: number, y: number): { x: number; y: number } {
  let nx = clamp(x, 0.7, BATTLE.gridW - 0.7);
  let ny = clamp(y, 0.7, BATTLE.gridH - 0.7);
  if (isInsideShed(nx, ny, 0.5)) {
    const s = BATTLE.shed;
    const dTop = Math.abs(ny - (s.y1 - 0.55));
    const dBot = Math.abs(ny - (s.y2 + 0.55));
    const dLeft = Math.abs(nx - (s.x1 - 0.55));
    const dRight = Math.abs(nx - (s.x2 + 0.55));
    const m = Math.min(dTop, dBot, dLeft, dRight);
    if (m === dTop) ny = s.y1 - 0.55;
    else if (m === dBot) ny = s.y2 + 0.55;
    else if (m === dLeft) nx = s.x1 - 0.55;
    else nx = s.x2 + 0.55;
  }
  return { x: nx, y: ny };
}

/** 避开中央货棚障碍，向目标点前进一帧（优先绕行上下两条可行路径） */
function moveTowards(
  x: number,
  y: number,
  tx: number,
  ty: number,
  maxStep: number,
): { x: number; y: number; arrived: boolean } {
  const d = dist(x, y, tx, ty);
  if (d <= maxStep) {
    const p = clampToArena(tx, ty);
    return { x: p.x, y: p.y, arrived: true };
  }

  let steerX = tx;
  let steerY = ty;
  const s = BATTLE.shed;
  // 若直线横穿货棚区域，引导绕行上路径或下路径（避开 0.45 碰撞边距）
  const crossesX = (x < s.x1 && tx > s.x1 - 0.45) || (x > s.x2 && tx < s.x2 + 0.45);
  const inShedBand = y > s.y1 - 0.55 && y < s.y2 + 0.55;
  if (crossesX && inShedBand) {
    const goTop = y + ty <= s.y1 + s.y2;
    steerY = goTop ? s.y1 - 1.1 : s.y2 + 1.1;
    steerX = x < s.x1 ? Math.min(x, s.x1 - 0.75) : Math.max(x, s.x2 + 0.75);
  }

  const sd = dist(x, y, steerX, steerY) || 1;
  const nx = x + ((steerX - x) / sd) * maxStep;
  const ny = y + ((steerY - y) / sd) * maxStep;
  if (!isInsideShed(nx, ny, 0.45)) {
    return { x: clamp(nx, 0.7, BATTLE.gridW - 0.7), y: clamp(ny, 0.7, BATTLE.gridH - 0.7), arrived: false };
  }
  // 贴边滑动（优先沿绕行方向 steerY 脱离货棚投影区）
  const slideY = y + (steerY >= y ? 1 : -1) * maxStep;
  if (!isInsideShed(x, slideY, 0.45)) {
    return { x, y: clamp(slideY, 0.7, BATTLE.gridH - 0.7), arrived: false };
  }
  const slideX = x + (tx >= x ? 1 : -1) * maxStep;
  if (!isInsideShed(slideX, y, 0.45)) {
    return { x: clamp(slideX, 0.7, BATTLE.gridW - 0.7), y, arrived: false };
  }
  return { x, y, arrived: false };
}

const PATROL_SPAWNS: readonly { x: number; y: number }[] = [
  { x: 17.6, y: 2.5 },
  { x: 17.6, y: 9.5 },
  { x: 21.2, y: 2.8 },
  { x: 21.2, y: 9.2 },
  { x: 15.8, y: 2.2 },
  { x: 15.8, y: 9.8 },
];

export function createSalvageYardBattle(
  targetTileId: string,
  targetName: string,
  squad: readonly SquadMemberLoadout[],
  startedAtClockMs: number,
  patrolCount: number = BATTLE.patrolMax,
  nestCount: number = BATTLE.nestMax,
  garrisonMax: number = Math.max(BATTLE.garrisonMax, patrolCount + nestCount),
  rngSeed?: number,
): BattleState {
  const snapshotSquad: SquadMemberLoadout[] = squad.map((m) => ({
    weapon: m.weapon,
    ammo: Math.max(0, Math.floor(Number.isFinite(m.ammo) ? m.ammo : 0)),
    ...(m.backupPistol
      ? {
          backupPistol: true,
          backupPistolAmmo: Math.max(0, Math.floor(Number.isFinite(m.backupPistolAmmo ?? 0) ? (m.backupPistolAmmo ?? 0) : 0)),
        }
      : {}),
  }));

  const units: BattleUnit[] = snapshotSquad.map((m, i) => {
    const spacing = snapshotSquad.length > 1 ? 2.6 / (snapshotSquad.length - 1) : 0;
    const y = snapshotSquad.length > 1 ? 4.7 + i * spacing : 6.0;
    return {
      id: `u${i + 1}`,
      squadIndex: i,
      primaryWeapon: m.weapon,
      activeWeapon: m.weapon,
      ammo: m.ammo,
      hasBackupPistol: Boolean(m.backupPistol),
      backupPistolAmmo: m.backupPistolAmmo ?? 0,
      hp: BATTLE.unitMaxHp,
      maxHp: BATTLE.unitMaxHp,
      x: 2.6,
      y,
      moveTarget: null,
      targetEnemyId: null,
      cooldownMs: 0,
      alive: true,
      isMoving: false,
    };
  });

  // RC3 持久战场：按节点当前剩余守军部署（满编 4 只可见巡逻怪 + 2 只巢穴增援）
  const pCount = Math.max(0, Math.min(PATROL_SPAWNS.length, Math.floor(patrolCount)));
  const nCount = Math.max(0, Math.min(garrisonMax, Math.floor(nestCount)));
  const initialEnemies: BattleEnemy[] = PATROL_SPAWNS.slice(0, pCount).map((pos, idx) => ({
    id: `m${idx + 1}`,
    hp: BATTLE.mutant.maxHp,
    maxHp: BATTLE.mutant.maxHp,
    x: pos.x,
    y: pos.y,
    cooldownMs: 300,
    alive: true,
    alerted: false,
    origin: 'patrol',
  }));

  return {
    targetTileId,
    targetName,
    phase: 'deploy',
    startedAtClockMs,
    elapsedMs: 0,
    preBattleSnapshot: {
      workers: snapshotSquad.length,
      squad: snapshotSquad,
    },
    units,
    enemies: initialEnemies,
    selectedIds: units.map((u) => u.id),
    groups: { 1: [], 2: [], 3: [] },
    captureMs: 0,
    captureStatus: 'empty',
    wave1Spawned: true,
    wave2Spawned: nCount <= 0,
    reinforcementsRemaining: nCount,
    garrisonMax,
    enemiesKilled: 0,
    ammoSpent: { pistol1: 0, rifle1: 0 },
    lootCollected: { materials: 0, gunParts: 0 },
    retreatRemainingMs: null,
    outcome: null,
    settled: false,
    shots: [],
    missPops: [],
    rngState: ((rngSeed ?? (startedAtClockMs ^ (squad.length * 2654435761))) >>> 0) || 2463534242,
    nextEffectId: 0,
    shotsFired: { stationary: 0, moving: 0 },
    shotsHit: { stationary: 0, moving: 0 },
    shotsMissed: { stationary: 0, moving: 0 },
  };
}

/** 确定性 [0, 1) 随机数（xorshift32），保证战斗模拟与单测完全可复现 */
export function nextBattleRandom(b: BattleState): number {
  let x = (b.rngState >>> 0) || 2463534242;
  x ^= (x << 13) >>> 0;
  x ^= x >>> 17;
  x ^= (x << 5) >>> 0;
  b.rngState = x >>> 0;
  return b.rngState / 4294967296;
}

// ---------- A07 选择、编组与指令 ----------

export function selectUnit(b: BattleState, unitId: string): void {
  const u = b.units.find((x) => x.id === unitId && x.alive);
  b.selectedIds = u ? [u.id] : [];
}

export function selectUnitsInBox(b: BattleState, x1: number, y1: number, x2: number, y2: number): void {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  b.selectedIds = b.units
    .filter((u) => u.alive && u.x >= minX && u.x <= maxX && u.y >= minY && u.y <= maxY)
    .map((u) => u.id);
}

export function saveControlGroup(b: BattleState, slot: ControlGroupSlot): void {
  const aliveSelected = b.selectedIds.filter((id) => b.units.some((u) => u.id === id && u.alive));
  b.groups[slot] = [...aliveSelected];
}

export function recallControlGroup(b: BattleState, slot: ControlGroupSlot): void {
  const saved = b.groups[slot] ?? [];
  b.selectedIds = saved.filter((id) => b.units.some((u) => u.id === id && u.alive));
}

export function clearControlGroups(b: BattleState): void {
  b.groups = { 1: [], 2: [], 3: [] };
  b.selectedIds = [];
}

/** 结束战前部署暂停态，正式开始行动（方案 B） */
export function startBattlePhase(b: BattleState): void {
  if (b.outcome) return;
  b.phase = 'active';
}

export function commandMove(b: BattleState, x: number, y: number): void {
  if (b.outcome) return;
  const selected = b.units.filter((u) => u.alive && b.selectedIds.includes(u.id));
  if (b.phase === 'deploy') {
    // 战前部署阶段：右键直接在左侧部署区内即时调整队员站位
    const dz = BATTLE.deployZone;
    const tx = clamp(x, dz.x1, dz.x2);
    const ty = clamp(y, dz.y1, dz.y2);
    selected.forEach((u, idx) => {
      const ox = selected.length > 1 ? (idx === 0 ? -0.45 : 0.45) : 0;
      const oy = selected.length > 1 ? (idx - (selected.length - 1) / 2) * 1.2 : 0;
      u.x = clamp(tx + ox, dz.x1, dz.x2);
      u.y = clamp(ty + oy, dz.y1, dz.y2);
      u.moveTarget = null;
      u.targetEnemyId = null;
    });
    return;
  }

  const target = clampToArena(x, y);
  selected.forEach((u, idx) => {
    let ox = 0;
    let oy = 0;
    if (selected.length === 2) {
      // 双人斜向错位，既避免叠在信标正上方，又稳落在 2.6 格占领圈内
      ox = idx === 0 ? -0.95 : 0.95;
      oy = idx === 0 ? -0.65 : 0.65;
    } else if (selected.length > 2) {
      const angle = (Math.PI * 2 * idx) / selected.length - Math.PI / 4;
      ox = Math.cos(angle) * 1.15;
      oy = Math.sin(angle) * 1.0;
    }
    const p = clampToArena(target.x + ox, target.y + oy);
    u.moveTarget = p;
    u.targetEnemyId = null;
  });
}

export function commandAttackEnemy(b: BattleState, enemyId: string): void {
  if (b.outcome) return;
  const enemy = b.enemies.find((e) => e.id === enemyId && e.alive);
  if (!enemy) return;
  for (const u of b.units) {
    if (!u.alive || !b.selectedIds.includes(u.id)) continue;
    u.targetEnemyId = enemy.id;
    u.moveTarget = null;
  }
}

export function requestRetreat(b: BattleState): void {
  if (b.outcome || b.retreatRemainingMs !== null) return;
  if (b.phase === 'deploy') b.phase = 'active';
  b.retreatRemainingMs = BATTLE.retreatDurationMs;
}

// ---------- 战斗步进模拟 ----------

function trySwitchToBackupPistol(u: BattleUnit): void {
  if (u.activeWeapon === 'ak47' && u.ammo <= 0 && u.hasBackupPistol && u.backupPistolAmmo > 0) {
    u.activeWeapon = 'pistol';
  }
}

function currentAmmo(u: BattleUnit): number {
  if (u.activeWeapon === u.primaryWeapon) return u.ammo;
  return u.backupPistolAmmo;
}

function consumeAmmo(b: BattleState, u: BattleUnit): boolean {
  if (u.activeWeapon === u.primaryWeapon) {
    if (u.ammo <= 0) return false;
    u.ammo -= 1;
    if (u.activeWeapon === 'pistol') b.ammoSpent.pistol1 += 1;
    else b.ammoSpent.rifle1 += 1;
    trySwitchToBackupPistol(u);
    return true;
  }
  if (u.backupPistolAmmo <= 0) return false;
  u.backupPistolAmmo -= 1;
  b.ammoSpent.pistol1 += 1;
  return true;
}

function spawnEnemy(b: BattleState, id: string, x: number, y: number, alerted = true, origin: 'patrol' | 'nest' = 'nest'): void {
  b.enemies.push({
    id,
    hp: BATTLE.mutant.maxHp,
    maxHp: BATTLE.mutant.maxHp,
    x,
    y,
    cooldownMs: 300,
    alive: true,
    alerted,
    origin,
  });
}

function stepSlice(b: BattleState, dt: number): void {
  if (b.outcome) return;
  b.elapsedMs += dt;

  // 衰减弹道与未命中飘字视觉提示
  for (const sh of b.shots) sh.ttlMs -= dt;
  b.shots = b.shots.filter((sh) => sh.ttlMs > 0);
  if (!Array.isArray(b.missPops)) b.missPops = [];
  for (const mp of b.missPops) mp.ttlMs -= dt;
  b.missPops = b.missPops.filter((mp) => mp.ttlMs > 0);

  const sec = dt / 1000;

  // 1. 单位移动与开火
  for (const u of b.units) {
    if (!u.alive) continue;
    u.cooldownMs = Math.max(0, u.cooldownMs - dt);
    trySwitchToBackupPistol(u);
    const wSpec = BATTLE.weapons[u.activeWeapon];

    // 检查指定集火目标
    let targetEnemy = u.targetEnemyId
      ? b.enemies.find((e) => e.id === u.targetEnemyId && e.alive) ?? null
      : null;
    if (u.targetEnemyId && !targetEnemy) u.targetEnemyId = null;

    const prevX = u.x;
    const prevY = u.y;
    if (u.moveTarget) {
      const moved = moveTowards(u.x, u.y, u.moveTarget.x, u.moveTarget.y, BATTLE.unitSpeed * sec);
      u.x = moved.x;
      u.y = moved.y;
      if (moved.arrived) u.moveTarget = null;
    } else if (targetEnemy) {
      const d = dist(u.x, u.y, targetEnemy.x, targetEnemy.y);
      if (d > wSpec.range * 0.92) {
        const moved = moveTowards(u.x, u.y, targetEnemy.x, targetEnemy.y, BATTLE.unitSpeed * sec);
        u.x = moved.x;
        u.y = moved.y;
      }
    }
    u.isMoving = Math.hypot(u.x - prevX, u.y - prevY) > 1e-4;

    // 进入射程自动交战（指定目标优先，否则最近存活敌人）
    if (!targetEnemy) {
      let bestDist = Infinity;
      for (const e of b.enemies) {
        if (!e.alive) continue;
        const d = dist(u.x, u.y, e.x, e.y);
        if (d <= wSpec.range && d < bestDist) {
          bestDist = d;
          targetEnemy = e;
        }
      }
    }

    if (targetEnemy && dist(u.x, u.y, targetEnemy.x, targetEnemy.y) <= wSpec.range) {
      if (u.cooldownMs <= 0 && currentAmmo(u) > 0 && consumeAmmo(b, u)) {
        u.cooldownMs = wSpec.intervalMs;
        const moving = u.isMoving;
        const hitChance = moving
          ? (b.hitChanceOverride?.moving ?? BATTLE.hitChanceMoving)
          : (b.hitChanceOverride?.stationary ?? BATTLE.hitChanceStationary);
        const hit = hitChance >= 1 ? true : hitChance <= 0 ? false : nextBattleRandom(b) < hitChance;
        const bucket = moving ? 'moving' : 'stationary';
        if (!b.shotsFired) b.shotsFired = { stationary: 0, moving: 0 };
        if (!b.shotsHit) b.shotsHit = { stationary: 0, moving: 0 };
        if (!b.shotsMissed) b.shotsMissed = { stationary: 0, moving: 0 };
        b.shotsFired[bucket] += 1;
        if (hit) b.shotsHit[bucket] += 1;
        else b.shotsMissed[bucket] += 1;

        b.shots.push({
          fromX: u.x,
          fromY: u.y,
          toX: targetEnemy.x,
          toY: targetEnemy.y,
          weapon: u.activeWeapon,
          ttlMs: 140,
          hit,
        });
        if (hit) {
          targetEnemy.hp = Math.max(0, targetEnemy.hp - wSpec.damage);
          if (targetEnemy.hp <= 0) {
            targetEnemy.alive = false;
            b.enemiesKilled += 1;
            b.lootCollected.materials += 1;
            if (b.enemiesKilled === 2) b.lootCollected.gunParts += 1;
          }
        } else {
          b.nextEffectId = (b.nextEffectId ?? 0) + 1;
          b.missPops.push({
            id: b.nextEffectId,
            x: targetEnemy.x,
            y: targetEnemy.y,
            ttlMs: 650,
            maxTtlMs: 650,
          });
        }
      }
    }
  }

  // 1.5 我方存活单位防重叠分离（提升多选移动与信标附近辨识度）
  const sepUnits = b.units.filter((u) => u.alive);
  for (let i = 0; i < sepUnits.length; i++) {
    for (let j = i + 1; j < sepUnits.length; j++) {
      const a = sepUnits[i]!;
      const c = sepUnits[j]!;
      const dx = c.x - a.x;
      const dy = c.y - a.y;
      const d = Math.hypot(dx, dy);
      const minSep = 1.1;
      if (d < minSep) {
        const nx = d > 0.001 ? dx / d : 0.707;
        const ny = d > 0.001 ? dy / d : 0.707;
        const push = Math.min((minSep - d) * 0.5, 2.0 * (dt / 1000));
        const pa = clampToArena(a.x - nx * push, a.y - ny * push);
        const pc = clampToArena(c.x + nx * push, c.y + ny * push);
        a.x = pa.x;
        a.y = pa.y;
        c.x = pc.x;
        c.y = pc.y;
      }
    }
  }

  // 2. 方案 B：初期 2 只守军开战即明牌在场，反复进出圈绝不刷出新怪；进入警戒/受击/入圈后追击
  const aliveUnits = b.units.filter((u) => u.alive);
  const playersInCircle = aliveUnits.filter((u) => isInsideCaptureCircle(u.x, u.y)).length;

  // 3. 敌人警戒、追击与近战攻击
  for (const e of b.enemies) {
    if (!e.alive) continue;
    e.cooldownMs = Math.max(0, e.cooldownMs - dt);
    let nearest: BattleUnit | null = null;
    let bestD = Infinity;
    for (const u of b.units) {
      if (!u.alive) continue;
      const d = dist(e.x, e.y, u.x, u.y);
      if (d < bestD) {
        bestD = d;
        nearest = u;
      }
    }
    if (!nearest) continue;
    if (!e.alerted) {
      if (bestD <= BATTLE.mutantAggroRadius || e.hp < e.maxHp || playersInCircle > 0) {
        e.alerted = true;
      } else {
        continue;
      }
    }
    if (bestD > BATTLE.mutant.range) {
      const moved = moveTowards(e.x, e.y, nearest.x, nearest.y, BATTLE.mutant.speed * sec);
      e.x = moved.x;
      e.y = moved.y;
    } else if (e.cooldownMs <= 0) {
      e.cooldownMs = BATTLE.mutant.intervalMs;
      nearest.hp = Math.max(0, nearest.hp - BATTLE.mutant.damage);
      if (nearest.hp <= 0) {
        nearest.alive = false;
        b.selectedIds = b.selectedIds.filter((id) => id !== nearest!.id);
      }
    }
  }

  // 4. 占领圈状态与进度（仅我方在圈时累计 20 秒，争夺/敌占/空圈暂停并保留）
  const alivePlayersAfter = b.units.filter((u) => u.alive);
  const pIn = alivePlayersAfter.filter((u) => isInsideCaptureCircle(u.x, u.y)).length;
  const eIn = b.enemies.filter((e) => e.alive && isInsideCaptureCircle(e.x, e.y)).length;

  if (pIn > 0 && eIn === 0) {
    b.captureStatus = 'capturing';
    b.captureMs = Math.min(BATTLE.captureTargetMs, b.captureMs + dt);
  } else if (pIn > 0 && eIn > 0) {
    b.captureStatus = 'contested';
  } else if (eIn > 0) {
    b.captureStatus = 'enemy-only';
  } else {
    b.captureStatus = 'empty';
  }

  // 5. 占领过半（≥50%）从右侧巢穴增援口刷出全部剩余增援（满编 2 只，仅触发一次）
  if (!b.wave2Spawned && b.captureMs >= BATTLE.captureTargetMs / 2) {
    b.wave2Spawned = true;
    const toSpawn = b.reinforcementsRemaining;
    b.reinforcementsRemaining = 0;
    for (let i = 0; i < toSpawn; i++) {
      const oy = toSpawn <= 1 ? 0 : (i - (toSpawn - 1) / 2) * 0.9;
      spawnEnemy(
        b,
        `n${i + 1}`,
        BATTLE.reinforcementPoint.x,
        BATTLE.reinforcementPoint.y + oy,
        true,
        'nest',
      );
    }
  }

  // 6. 胜负与撤退判定
  if (alivePlayersAfter.length === 0) {
    b.outcome = 'defeat';
    clearControlGroups(b);
    return;
  }
  if (b.captureMs >= BATTLE.captureTargetMs) {
    b.outcome = 'victory';
    clearControlGroups(b);
    return;
  }
  if (b.retreatRemainingMs !== null) {
    b.retreatRemainingMs = Math.max(0, b.retreatRemainingMs - dt);
    if (b.retreatRemainingMs <= 0) {
      b.outcome = 'retreat';
      clearControlGroups(b);
    }
  }
}

export function stepBattle(b: BattleState, dtMs: number): void {
  if (b.outcome || b.phase === 'deploy') return;
  let rem = Math.max(0, Math.floor(dtMs));
  while (rem > 0 && !b.outcome) {
    const slice = Math.min(rem, 50);
    stepSlice(b, slice);
    rem -= slice;
  }
}
