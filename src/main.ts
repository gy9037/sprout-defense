import './ui/style.css';
import { packedSquad, rosterView, type Seat } from './ui/roster.ts';
import { cargoKeys, cargoView, cargoModal, resultSlip, type Slip } from './ui/firstVoyage.ts';
import type { Salvage } from './core/report.ts';
import { evaluateDebtRecovery } from './core/debtGuide.ts';
import { lootRevealDelayMs } from './core/lootReveal.ts';
import { evaluateTaskBoard, formatClaimedRewardSummary, isTaskRowActionGuarded, markTaskBoardSeen, partitionTaskItems, TASK_ACTION_GUARD_MS } from './core/tasks.ts';
import { formatWarehouseSummary, resolveWarehouseView } from './core/warehouse.ts';
import { seaBed } from './ui/seaBed.ts';
import { guideCue, guideHtml, placeGuide } from './ui/guidedTour.ts';
let cue: ReturnType<typeof guideCue> = null;
import { ICON_ASSETS, renderIcon, type IconSlot } from './assets/icons.ts';
import { SCENE_BGS, WORKSHOP_ART } from './assets/scenes.ts';
import { WorkshopCanvasController } from './ui/workshopCanvas.ts';
import {
  clampWorkshopPopover,
  subCrumb,
  syncDeckHotspots,
  v17DeckView,
  v17HeaderView,
  v17MachineSpriteHtml,
  v17OpsFooterView,
  v17ProductionView,
  bayPreview,
  v17ResearchView,
  v17WorkbenchView,
  type DeckHotspotId,
} from './ui/v17Views.ts';
import { evaluateMainlineGoal, evaluateResearchTree, syncMainlineProgress } from './core/workshopVisual.ts';
import {
  evaluateOnboarding,
  isTipSeen,
  markTipSeen,
  resumeOnboardingGuide,
  skipOnboardingGuide,
  type OnboardingEvaluation,
  type OnboardingTipId,
} from './core/onboarding.ts';
import {
  DIR_ARROWS,
  DIR_NAMES,
  PRESS_MAX_STAFF,
  WORKSHOP_TILE_META,
  diagnoseSplitterCell,
  evaluateWorkshopBalance,
  getBeltCellQueueStatus,
  evaluateWorkshopForecast,
  getPressAutomationSummary,
  getWorkshopStaffSnapshot,
  gridCapForLevel,
  loaderTargetMs,
  parseCellId,
  pressSpeedMultiplier,
  pressTargetMs,
  remainingQuota,
  subscribeWorkshopFlowEvents,
  syncWorkshopStaffToBaseLine,
  type Dir,
  type WorkshopTileType,
} from './core/workshopGrid.ts';
import { MAG_ROUNDS, MAX_MAGS } from './core/loadout.ts';
import { BattleView } from './battle/BattleView.ts';
import type { BattleSettlement } from './core/battle.ts';
import {
  AUTO_SELL_KEEP_OPTIONS,
  BATTLE,
  ECONOMY,
  MAP_TILE_IDS,
  MINUTE_MS,
  NON_COMBAT_OUTING_CONFIG,
  RECIPES,
  STAGE_NAMES,
  WEAPONS,
  WORKBENCH,
  type RecipeId,
  type WeaponId,
} from './core/config.ts';
import * as act from './core/actions.ts';
import { quoteAmmoSale } from './core/market.ts';
import { evaluateOfflineProfitability, forecast } from './core/preview.ts';
import {
  apprenticeLinesAllowed,
  apprenticeLinesOpen,
  lineStartBlock,
  stationStatuses,
  tierOf,
  type LineBlock,
} from './core/production.ts';
import { PRESETS, findPreset } from './core/presets.ts';
import { emptyReport, type Report } from './core/report.ts';
import { loadAndSync, register, save, SAVE_KEY, TEST_SAVE_KEY } from './core/save.ts';
import { advance, evaluateOfflineLampHint, summarizeRecentCashflow, syncToReal } from './core/sim.ts';
import {
  idleWorkers,
  productionWorkers,
  recipeIds,
  type GameState,
  type Line,
} from './core/state.ts';
import {
  findTile,
  isExploreSpotClosed,
  LOOT_GRADE_NAMES,
  totalQuotaInitial,
  totalQuotaRemaining,
} from './core/world.ts';

type Tab = 'workshop' | 'research' | 'market' | 'region';
type WorkshopSub = 'deck' | 'line' | 'workbench' | 'warehouse';
type Mode = 'play' | 'test';

const BUILD = __BUILD_ID__;
const MODE_KEY = 'sprout-defense/mode';
const PRESET_KEY = 'sprout-defense/test-preset';
const DECK_LABELS_KEY = 'sprout-defense/deck-labels';
const LEVEL_ROMAN = ['', 'Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ'] as const;

const app = document.getElementById('app')!;
const battleHost = document.getElementById('battle-host')!;
const battleHud = document.getElementById('battle-hud')!;
const battleCanvas = document.getElementById('battle-canvas')!;
const kv = window.localStorage;

let mode: Mode = kv.getItem(MODE_KEY) === 'test' ? 'test' : 'play';
let state: GameState | null = null;
let tab: Tab = 'workshop';
let workshopSub: WorkshopSub = 'deck';
let deckLabelsOn = kv.getItem(DECK_LABELS_KEY) !== 'off';
let opsDrawerOpen = false;
let wsBuildMode = false;
let selectedTechIdx = 0;
let toast = '';
let toastKind: 'ok' | 'warn' | 'info' = 'info';
let toastTimer = 0;
let goalBarCollapsed = false;
let taskPanelOpen = false;
let taskDoneFoldOpen = false;
let taskClaimFeedback: { kind: 'ok' | 'err'; text: string } | null = null;
let taskRowActionGuardUntil = 0;
let wagePopText = '';
let wagePopTimer = 0;
let buyPopText = '';
let buyBumpKey = '';
let buyPopTimer = 0;
let selectedWhSlot = 'materials';
let wsTool: WorkshopTileType | null = null;
let wsMoving: string | null = null;
let wsSelected: string | null = null;
let wsQuickBuildCell: string | null = null;
let wsDragFrom: string | null = null;
let wsDragOver: string | null = null;
let wsDragMoved = false;
let wsSuppressNextClick = false;
let wsDir: Dir = 0;
let wsNotice = '';
let wsFloatPops: Record<string, { text: string; until: number }> = {};
let marketSubTab: 'goods' | 'workbench' = 'goods';
let marketFilter: 'all' | 'ammo_mat' | 'weapon_part' | 'bp' = 'all';
let offlineReport: Report | null = null;
let battleSettlement: BattleSettlement | null = null;
let confirmingReset = false;
let repayInput: number | null = null;
let selectedTileId: string = MAP_TILE_IDS.tutorialWreck;
let seats: Seat[] = [];
let selectedSeat = 0;
let manualRoster = false;
let receipt: Slip | null = null;
let expansionText = '';
let lastFind = '';
let found: Report['salvage'];
let revealed = -1;
let scanTimer = 0;
const scanAnimStart = new Map<string, number>();
function resetCase() {
  clearTimeout(scanTimer);
  clearInterval(scanTimer);
  revealed = -1;
  found = undefined;
  scanAnimStart.clear();
}
function collectCargo(r:Report) {
  if (mode!=='play' || !r.salvage) return;
  const combined = found ??= {};
  for (const k of Object.keys(r.salvage) as (keyof NonNullable<Report['salvage']>)[]) {
    combined[k]=(combined[k]??0)+(r.salvage[k]??0);
  }
}
let previewBay = false;
let dispatchModalTileId: string | null = null;
let ammoBreakdownOpen = false;
let activeOnboarding: OnboardingEvaluation = { activeTip: null, pulseTargets: new Set() };
let milestoneCard: { badge: string; title: string; body: string } | null = null;
let milestoneTimer = 0;

function pulseCls(target: string): string {
  return mode === 'test' && activeOnboarding.pulseTargets.has(target) ? ' guide-pulse' : '';
}

function showMilestoneCard(badge: string, title: string, body: string): void {
  milestoneCard = { badge, title, body };
  clearTimeout(milestoneTimer);
  milestoneTimer = window.setTimeout(() => {
    milestoneCard = null;
    render();
  }, 4600);
}
/** 探索出征选择的各套装备配套数量（key: presetId） */
let expeditionPresetCounts: Record<string, number> = {};
let nonCombatHeadcount = 1;
/** 备战页「新增配套」表单暂存 */
let newPresetName = '';
let newPresetWeapon: WeaponId = 'pistol';
let newPresetAmmo = 24;
/** RC7 #25：备战页按需展开的方案 ID 集合与新建表单折叠态 */
const expandedPresetIds = new Set<string>();
let showNewPresetForm = false;
let pointerHeld = false;
let lastHtml = '';
let battleView: BattleView | null = null;
const ledger: string[] = [];

const isInProductionBay = (): boolean => tab === 'workshop' && workshopSub === 'line';
const wsCanvas = new WorkshopCanvasController({
  getState: () => state,
  isVisible: () => Boolean(state && !state.activeBattle && isInProductionBay()),
});
subscribeWorkshopFlowEvents((ev) => wsCanvas.onFlowEvent(ev));

const saveKey = (): string => (mode === 'test' ? TEST_SAVE_KEY : SAVE_KEY);
const persist = (): void => {
  if (state) { syncMainlineProgress(state); save(kv, state, saveKey()); }
};

// 只读战场状态查询接口，便于无头 Chrome 冒烟测试定位真实画布坐标（不修改任何状态）
(window as unknown as { __battleInspect?: () => unknown }).__battleInspect = () => {
  const b = state?.activeBattle;
  if (!b) return null;
  return {
    phase: b.phase,
    reinforcementsRemaining: b.reinforcementsRemaining,
    units: b.units.map((u) => ({ id: u.id, x: u.x, y: u.y, hp: u.hp, ammo: u.ammo, alive: u.alive, activeWeapon: u.activeWeapon })),
    enemies: b.enemies.map((e) => ({ id: e.id, x: e.x, y: e.y, hp: e.hp, alive: e.alive, alerted: e.alerted })),
    selectedIds: [...b.selectedIds],
    groups: { 1: [...b.groups[1]], 2: [...b.groups[2]], 3: [...b.groups[3]] },
    captureMs: b.captureMs,
    captureStatus: b.captureStatus,
    wave1Spawned: b.wave1Spawned,
    wave2Spawned: b.wave2Spawned,
    retreatRemainingMs: b.retreatRemainingMs,
    outcome: b.outcome,
  };
};

// ---------- Phaser 2.5D 战场挂载管理 ----------

function syncBattleMount(): void {
  const hasBattle = Boolean(state?.activeBattle);
  if (hasBattle && !battleView) {
    battleHost.style.display = 'block';
    battleCanvas.innerHTML = '';
    battleHost.scrollIntoView({ behavior: 'instant', block: 'start' });
    battleView = new BattleView(battleCanvas, {
      getBattle: () => state?.activeBattle ?? null,
      onUpdateHud: renderBattleHud,
      onBattleEnded: handleBattleEnded,
    });
    renderBattleHud();
  } else if (!hasBattle && battleView) {
    battleView.destroy();
    battleView = null;
    battleHost.style.display = 'none';
    battleHud.innerHTML = '';
    battleCanvas.innerHTML = '';
  } else if (hasBattle) {
    renderBattleHud();
  }
}

function handleBattleEnded(): void {
  if (!state?.activeBattle || !state.activeBattle.outcome) return;
  record(syncToReal(state, Date.now(), { isOffline: false }));
  const r = emptyReport();
  const res = act.settleActiveBattle(state, r);
  record(r);
  if (res) {
    battleSettlement = res;
    if (res.outcome === 'victory') {
      showMilestoneCard('据点光复', `已攻占「${res.targetName}」`, '新补给线已接入潜航方舟仓库，可持续提供战备补给。');
    }
  }
  persist();
  syncBattleMount();
  render();
}

const CAPTURE_STATUS_TEXT = {
  capturing: '占领推进中（仅我方在圈）',
  contested: '争夺中：进度暂停并保留',
  'enemy-only': '敌方占圈：进度暂停并保留',
  empty: '空圈：进度暂停并保留',
} as const;


function garrisonBarHtml(
  patrolAlive: number,
  nestAlive: number,
  patrolMax: number = BATTLE.patrolMax,
  nestMax: number = BATTLE.nestMax,
): string {
  const slots: string[] = [];
  for (let i = 0; i < patrolMax; i++) {
    slots.push(`<span class="g-slot patrol ${i < patrolAlive ? 'alive' : 'dead'}" title="巡逻守军"></span>`);
  }
  for (let i = 0; i < nestMax; i++) {
    slots.push(`<span class="g-slot nest ${i < nestAlive ? 'alive' : 'dead'}" title="巢穴增援"></span>`);
  }
  return `<span class="garrison-bar" data-k="garrison-bar">${slots.join('')}</span>`;
}

function triggerWagePop(amount: number): void {
  if (amount <= 0) return;
  wagePopText = `−${amount} 金（发薪）`;
  clearTimeout(wagePopTimer);
  wagePopTimer = window.setTimeout(() => {
    wagePopText = '';
    render();
  }, 2400);
}

function triggerBuyPop(msg: string, bumpKey: string): void {
  buyPopText = msg;
  buyBumpKey = bumpKey;
  clearTimeout(buyPopTimer);
  buyPopTimer = window.setTimeout(() => {
    buyPopText = '';
    buyBumpKey = '';
    render();
  }, 2400);
}

function renderBattleHud(): void {
  const b = state?.activeBattle;
  if (!b) return;
  const pct = Math.min(100, (b.captureMs / BATTLE.captureTargetMs) * 100);
  const isDeploy = b.phase === 'deploy';
  const statusCls = isDeploy
    ? 'warn'
    : b.captureStatus === 'capturing'
      ? 'ok'
      : b.captureStatus === 'contested'
        ? 'warn'
        : 'muted';
  const unitTags = b.units
    .map((u) => {
      const sel = b.selectedIds.includes(u.id);
      const wName = u.activeWeapon === 'ak47' ? 'AK-47' : '手枪';
      const ammoNow = u.activeWeapon === u.primaryWeapon ? u.ammo : u.backupPistolAmmo;
      return `<span class="badge ${!u.alive ? 'warn' : sel ? 'ok' : ''}" data-battle-unit="${u.id}">
        #${u.squadIndex + 1} ${wName}${!u.alive ? '（阵亡）' : ` HP ${u.hp} · 弹 ${ammoNow}`}${sel ? ' ✓' : ''}
      </span>`;
    })
    .join(' ');
  const groupInfo = ([1, 2, 3] as const).map((g) => `组${g}:${b.groups[g].length}`).join(' · ');
  const alivePatrol = b.enemies.filter((e) => e.alive && e.origin === 'patrol').length;
  const aliveNest = b.enemies.filter((e) => e.alive && e.origin === 'nest').length + b.reinforcementsRemaining;
  const reinfText =
    b.reinforcementsRemaining > 0
      ? `剩余增援：${b.reinforcementsRemaining} 只（占领达 50% 时从右侧巢穴增援口出现）`
      : '剩余增援：0 只（无更多增援）';

  // RC5 Bug#4 修复：战斗操作按钮区与高频状态数字区彻底分离，绝不在帧循环中销毁重建按钮节点
  let statusBox = battleHud.querySelector<HTMLElement>('#battle-hud-status');
  let actionsBox = battleHud.querySelector<HTMLElement>('#battle-hud-actions');
  if (!statusBox || !actionsBox) {
    battleHud.innerHTML = `
      <div id="battle-hud-status"></div>
      <div id="battle-hud-tactic"></div>
      <div id="battle-hud-actions" class="row">
        <button data-battle-act="start-battle" class="btn-primary">开始行动</button>
        <button data-battle-act="retreat">请求撤退（8 秒）</button>
        <button data-battle-act="abort" class="protected">中途退出（恢复战前快照）</button>
        <button data-battle-act="step-10s">测试：战斗推进 10 秒</button>
        <span id="battle-hud-hint" class="muted"></span>
      </div>`;
    statusBox = battleHud.querySelector<HTMLElement>('#battle-hud-status')!;
    actionsBox = battleHud.querySelector<HTMLElement>('#battle-hud-actions')!;
  }

  const rp = findTile(state!.world, b.targetTileId)?.resourcePoint;
  const gBar = garrisonBarHtml(alivePatrol, aliveNest, rp?.patrolMax ?? BATTLE.patrolMax, rp?.nestMax ?? BATTLE.nestMax);
  const compactReinf =
    b.reinforcementsRemaining > 0
      ? `增援 ${b.reinforcementsRemaining} 只(50%出)`
      : '无增援';
  statusBox.innerHTML = `
    <div class="battle-hud-bar">
      <b>${esc(b.targetName)}</b>
      <span class="badge ${isDeploy ? 'warn' : 'ok'}" data-k="battle-phase">${isDeploy ? '部署中' : '行动中'}</span>
      <div class="capture-bar"><div class="capture-fill" style="width:${pct.toFixed(1)}%"></div></div>
      <span>占领 <b data-k="battle-capture">${pct.toFixed(0)}%</b>（${(b.captureMs / 1000).toFixed(1)}/20s）</span>
      <span class="${statusCls}" data-k="battle-status">${isDeploy ? `明牌 ${b.enemies.length} 只巡逻怪 · 右键调位` : CAPTURE_STATUS_TEXT[b.captureStatus]}</span>
      ${
        b.retreatRemainingMs !== null
          ? `<span class="warn" data-k="battle-retreat">撤离倒计时 ${(b.retreatRemainingMs / 1000).toFixed(1)} 秒</span>`
          : ''
      }
    </div>
    <div class="row battle-hud-sub">
      ${unitTags}
      <span>守军 ${gBar} <b>${alivePatrol + aliveNest}/${b.garrisonMax}</b></span>
      <span class="badge ${b.reinforcementsRemaining > 0 ? 'warn' : 'info'}" data-k="battle-reinf" title="${esc(reinfText)}">${compactReinf}</span>
      <span class="muted" data-k="battle-groups" title="Ctrl+1/2/3 保存编组，按 1/2/3 选中">${groupInfo}</span>
      <span class="muted">战利品 料+${b.lootCollected.materials} 零件+${b.lootCollected.gunParts}</span>
    </div>`;

  const tacticBox = battleHud.querySelector<HTMLElement>('#battle-hud-tactic');
  const showTacticCard = Boolean(
    isDeploy && state && !state.flags.guideSkipped && !isTipSeen(state, 'step5_battle_deploy'),
  );
  if (tacticBox) {
    tacticBox.innerHTML = showTacticCard
      ? `<div class="battle-tactic-legend" data-k="battle-tactic-legend">
          <div class="btl-items">
            <span class="btl-item"><b>🖱 左键</b> 点选 / 拖框多选队员</span>
            <span class="btl-item"><b>🎯 右键</b> 调整部署站位 / 集火目标</span>
            <span class="btl-item"><b>🛡 站定</b> 静止射击命中率显著高于移动</span>
          </div>
          <button data-battle-act="dismiss-tactic" class="btn-subtle" style="font-size:11.5px">知道了</button>
        </div>`
      : '';
  }

  const startBtn = actionsBox.querySelector<HTMLButtonElement>('[data-battle-act="start-battle"]')!;
  const retreatBtn = actionsBox.querySelector<HTMLButtonElement>('[data-battle-act="retreat"]')!;
  const stepBtn = actionsBox.querySelector<HTMLButtonElement>('[data-battle-act="step-10s"]')!;
  const hintSpan = actionsBox.querySelector<HTMLElement>('#battle-hud-hint')!;
  startBtn.hidden = !isDeploy;
  startBtn.classList.toggle('guide-pulse', showTacticCard);
  retreatBtn.disabled = b.retreatRemainingMs !== null || isDeploy;
  stepBtn.hidden = !(mode === 'test' && !isDeploy);
  hintSpan.textContent = isDeploy
    ? '部署提示：左键选人 · 右键左侧部署区调整站位 · 点击「开始行动」开战'
    : '操作：左键单选 / 拖框多选 · 右键地面移动 / 右键敌人集火 · 1/2/3 编组';
}

battleHost.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button');
  if (!btn || btn.disabled || !state?.activeBattle) return;
  const a = btn.dataset.battleAct;
  if (a === 'start-battle') {
    if (!isTipSeen(state, 'step5_battle_deploy')) {
      markTipSeen(state, 'step5_battle_deploy');
      persist();
    }
    act.startBattlePhase(state.activeBattle);
    renderBattleHud();
  } else if (a === 'dismiss-tactic') {
    markTipSeen(state, 'step5_battle_deploy');
    persist();
    renderBattleHud();
  } else if (a === 'retreat') {
    act.requestRetreat(state.activeBattle);
    renderBattleHud();
  } else if (a === 'abort') {
    record(syncToReal(state, Date.now(), { isOffline: false }));
    act.abortActiveBattle(state);
    ledger.unshift('中途退出战场：已恢复开战前人力、装备与余弹快照，未结算战果');
    showToast('已中途退出并恢复战前快照');
    persist();
    syncBattleMount();
    render();
  } else if (a === 'step-10s') {
    act.stepBattle(state.activeBattle, 10_000);
    if (state.activeBattle.outcome) {
      handleBattleEnded();
    } else {
      renderBattleHud();
    }
  }
});

// ---------- 时钟 ----------

function tick(): void {
  if (!state) return;
  const r = syncToReal(state, Date.now(), { isOffline: false });
  record(r);
  if (r.batchesCompleted > 0 || r.wagesDue > 0 || r.events.length > 0) {
    persist();
  }
  if (document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'SELECT' && !pointerHeld) {
    render();
  }
}

function triggerPressFloatPops(s: GameState, r: Report): void {
  if (!s.workshop.active) return;
  const byPress = r.producedByPress;
  if (!byPress) return;
  const until = Date.now() + 1600;
  for (const [pid, rounds] of Object.entries(byPress)) {
    if (rounds > 0 && s.workshop.layout[pid]?.type === 'press') {
      wsFloatPops[pid] = { text: `${s.workshop.layout[pid]?.autoSellAmmo ? '直售' : '入库'} ${rounds} 发`, until };
    }
  }
}

function record(r: Report, opts?: { silentToast?: boolean }): void {
  if (!state) return;
  if (!opts?.silentToast) {
    triggerPressFloatPops(state, r);
    if (r.wagesPaid > 0) triggerWagePop(r.wagesPaid);
  }
  if (r.wagesDue > 0) {
    const minute = Math.floor(state.clockMs / MINUTE_MS);
    let line = `第 ${minute} 分钟工资：应付 ${r.wagesDue}，实付 ${r.wagesPaid}`;
    if (r.debtAdded) line += `，新增欠薪 ${r.debtAdded}（累计 ${state.wageDebt}）`;
    if (r.dismissedIdle + r.dismissedProduction)
      line += `；遣散待命 ${r.dismissedIdle}、制造 ${r.dismissedProduction}`;
    ledger.unshift(line);
  }
  collectCargo(r);
  const find = r.events.filter(e => e.includes('探索完成') || e.includes('残骸再次探索')).at(-1);
  if (find) lastFind = find.replace('测试用道具配额','搜寻次数').replace('·测试用','');
  const nonDebtEvents = r.events.filter((e) => !e.startsWith('欠付'));
  if (nonDebtEvents.length > 6) {
    const summaryParts: string[] = [];
    if (r.resourceMaterialsGained > 0) summaryParts.push(`资源点累计入仓 +${fmtNum(r.resourceMaterialsGained)} 份原料`);
    if (r.resourceMoneyGained > 0) summaryParts.push(`资源点金币 +${fmtNum(r.resourceMoneyGained)}`);
    if (r.autoSoldIncome > 0) summaryParts.push(`自动卖弹 +${fmtNum(r.autoSoldIncome)} 金`);
    ledger.unshift(summaryParts.length ? `离线汇总：${summaryParts.join('，')}` : `离线共记录 ${nonDebtEvents.length} 条动态`);
  } else {
    for (const e of nonDebtEvents) ledger.unshift(e);
  }
  if (!opts?.silentToast && !r.salvage && (r.events.length || r.debtAdded)) {
    const toastText =
      r.events.length > 2
        ? `${r.events.slice(0, 2).join('；')} 等 ${r.events.length} 条动态`
        : [...r.events].join('；') || `欠薪 +${r.debtAdded}`;
    showToast(toastText, r.debtAdded > 0 ? 'warn' : undefined);
  }
  ledger.length = Math.min(ledger.length, 16);
}

// ---------- 动作 ----------

function run(fn: (s: GameState) => act.Result, onOkMsg?: string): void {
  if (!state) return;
  record(syncToReal(state, Date.now(), { isOffline: false }));
  const r = fn(state);
  if (!r.ok) {
    showToast(r.reason, 'warn');
  } else if (onOkMsg) {
    ledger.unshift(onOkMsg);
    ledger.length = Math.min(ledger.length, 16);
    showToast(onOkMsg, 'ok');
  }
  persist();
  syncBattleMount();
  render();
}

function inferToastKind(msg: string): 'ok' | 'warn' | 'info' {
  if (/(不足|欠薪|欠付|禁止|无法|失败|已锁定|请先|保护|未连通|未找到|不可)/.test(msg)) return 'warn';
  if (/(获得|完成|解锁|修复|占领|扩建|招募|出售|购入|清零|已开启|已保存|\+\d)/.test(msg)) return 'ok';
  return 'info';
}

function showToast(msg: string, kind?: 'ok' | 'warn' | 'info'): void {
  toast = msg;
  toastKind = kind ?? inferToastKind(msg);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast = '';
    render();
  }, 3500);
}

function switchMode(next: Mode): void {
  persist();
  resetCase();
  previewBay=false;
  manualRoster=false;
  mode = next;
  kv.setItem(MODE_KEY, next);
  ledger.length = 0;
  toast = '';
  offlineReport = null;
  battleSettlement = null;
  boot();
  syncBattleMount();
  render();
}

function loadPreset(id: string): void {
  const p = findPreset(id);
  if (!p) return;
  state = p.make(Date.now());
  wsCanvas.reset();
  kv.setItem(PRESET_KEY, id);
  ledger.length = 0;
  toast = '';
  battleSettlement = null;
  ledger.unshift(`已载入测试存档 ${p.title}`);

  if (id === 'A07' || id === 'A08' || id === 'A09' || id === 'A20') {
    selectedTileId = MAP_TILE_IDS.salvageYard;
    expeditionPresetCounts = { 'preset-pistol': 1, 'preset-rifle': 1 };
    tab = 'region';
  } else if (id === 'A11') {
    selectedTileId = MAP_TILE_IDS.exploreNorth;
    expeditionPresetCounts = { 'preset-pistol': 1 };
    tab = 'region';
  } else if (id === 'A04' || id === 'A05') {
    selectedTileId = MAP_TILE_IDS.tutorialWreck;
    expeditionPresetCounts = { 'preset-pistol': 1 };
    tab = 'region';
  } else if (id === 'A06' || id === 'A18') {
    selectedTileId = MAP_TILE_IDS.tutorialWreck;
    expeditionPresetCounts = { 'preset-pistol': 1 };
    tab = 'workshop';
    workshopSub = 'workbench';
  } else if (id === 'A14') {
    selectedTileId = MAP_TILE_IDS.tutorialWreck;
    expeditionPresetCounts = { 'preset-pistol': 1 };
    tab = 'market';
  } else if (id === 'A13' || id === 'A17') {
    tab = 'workshop';
    workshopSub = 'line';
  } else {
    tab = 'workshop';
    workshopSub = 'deck';
  }

  persist();
  syncBattleMount();
  render();
}

// ---------- 渲染 ----------

const esc = (v: unknown): string =>
  String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const fmtNum = (n: number): string => Math.round(n).toLocaleString('en-US');
const fmtSigned = (n: number): string => (n > 0 ? `+${fmtNum(n)}` : n < 0 ? `−${fmtNum(-n)}` : '0');
const fmtNet = (n: number): string => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

function setHtml(html: string): void {
  if (html === lastHtml) return;
  lastHtml = html;
  const detailsOpen = app.querySelector('.off-more[open]');
  const dialogScroll = new Map<string,number>();
  app.querySelectorAll<HTMLElement>('.modal > [data-k],.task-list-chain,.v17-popover').forEach(el => {
    if (el.scrollTop) dialogScroll.set(el.dataset.k!,el.scrollTop);
  });
  app.innerHTML = html;
  const activeScan = app.querySelector<HTMLElement>('.cargo-grid [data-scanning]');
  if (activeScan) {
    const sKey = activeScan.dataset.scanning ?? '';
    let startAt = scanAnimStart.get(sKey);
    if (startAt === undefined) {
      startAt = performance.now();
      scanAnimStart.set(sKey, startAt);
    }
    const offset = `-${Math.max(0, performance.now() - startAt).toFixed(1)}ms`;
    const orb = activeScan.querySelector<HTMLElement>('.loot-magnifier');
    const svg = activeScan.querySelector<HTMLElement>('.loot-mag-svg');
    if (orb) orb.style.animationDelay = offset;
    if (svg) svg.style.animationDelay = offset;
  } else if (scanAnimStart.size > 0) {
    scanAnimStart.clear();
  }
  if (detailsOpen) app.querySelector('.off-more')?.setAttribute('open','');
  for (const [key,top] of dialogScroll) {
    const panel = app.querySelector<HTMLElement>(`[data-k="${key}"]`);
    if (panel) panel.scrollTop = top;
  }
}

function render(): void {
  const banner = mode === 'test' ? testBanner() : '';
  if (!state) {
    setHtml(banner + (mode === 'test' ? '' : registerView()) + footer());
    return;
  }
  const s = state;
  const isWorkshopJammed = evaluateWorkshopBalance(s).overallStatus === 'jammed';
  const onboardingTab =
    tab === 'workshop' && workshopSub === 'workbench'
      ? 'market'
      : tab === 'workshop' || tab === 'research'
        ? 'production'
        : tab;
  const onboardingMkSub: 'goods' | 'workbench' =
    tab === 'workshop' && workshopSub === 'workbench' ? 'workbench' : 'goods';
  activeOnboarding = evaluateOnboarding(s, {
    activeTab: onboardingTab,
    inProductionBay: isInProductionBay(),
    marketSubTab: onboardingMkSub,
    isWorkshopJammed,
  });
  const claim = isTipSeen(s, 'tour_dispatched') && !isTipSeen(s, 'step3_safe_wreck') && s.world.tutorialWreckClaimed;
  const showFind = found && !s.expedition && !dispatchModalTileId && !previewBay && !receipt;
  const slip = mode === 'play' && !offlineReport && !battleSettlement && !confirmingReset && !s.activeBattle ? (claim ? 'wreck' : showFind ? 'find' : receipt) : null;
  cue = mode === 'play' && !slip && !previewBay && !offlineReport && !battleSettlement && !opsDrawerOpen && !confirmingReset
    ? guideCue(s, { tab, room: workshopSub, picker: wsQuickBuildCell, selected: wsSelected, tile: selectedTileId, dispatch: dispatchModalTileId, crewChosen: seats.length>0, gun:seats[selectedSeat]?.weapon, marketFilter,
        canDispatch: dispatchModalTileId
          ? act.previewExpedition(s, dispatchModalTileId, dispatchSquad(s, dispatchModalTileId)).canDispatch
          : undefined })
    : null;
  const techSummary = evaluateResearchTree(s, expeditionPresetCounts);
  const legacyBlock =
    mode === 'test' && !s.workshop.active
      ? `<div style="margin-top:12px">${s.lines.map((l) => lineCardView(s, l, idleWorkers(s), act.recruitBlock(s))).join('')}</div>`
      : '';

  const sideMission = false;
  let bodyHtml = '';
  if (tab === 'workshop') {
    if (workshopSub === 'deck') {
      bodyHtml = v17DeckView(s, { deckLabelsOn, pulseCls, expeditionPresetCounts });
    } else if (workshopSub === 'line') {
      bodyHtml = v17ProductionView(s, {
        mission: undefined,
        wsBuildMode,
        wsTool,
        wsSelected,
        wsQuickBuildCell,
        wsDragFrom,
        wsDragOver,
        wsDir,
        wsNotice,

        wsFloatPops,
        pulseCls,
        legacyBlock,
      });
    } else if (workshopSub === 'workbench') {
      bodyHtml = v17WorkbenchView(s, { pulseCls, simplified: mode === 'play' });
    } else {
      bodyHtml = `${subCrumb('物资仓', formatWarehouseSummary(s))}${warehouseView(s)}`;
    }
  } else if (tab === 'research') {
    bodyHtml = v17ResearchView(s, selectedTechIdx, expeditionPresetCounts);
  } else if (tab === 'market') {
    bodyHtml = marketView(s);
  } else {
    bodyHtml = regionView(s);
  }

  setHtml(`
    ${banner}
    ${v17HeaderView(s, { wagePopText, repayInput, pulseCls, ammoBreakdownOpen })}
    <nav class="v17-nav" data-k="main-nav">
      ${tabBtn('workshop', '工坊')}
      ${tabBtn('research', '研发', techSummary.readyCount > 0)}
      ${tabBtn('market', '黑市')}
      ${tabBtn('region', '探索')}
      ${(() => {
        const tb = evaluateTaskBoard(s);
        return `<button data-act="open-tasks" class="v17-nav-task${taskPanelOpen ? ' on' : ''}${pulseCls('nav-tasks')}" data-k="nav-tasks">任务${tb.hasUnread ? '<span class="task-red-dot" data-k="task-red-dot" aria-label="任务有新动态"></span>' : ''}${tb.hasClaimable ? `<span class="task-claim-badge" data-k="task-claim-badge">可领 +${ECONOMY.firstAmmoTaskReward}</span>` : ''}</button>`;
      })()}
    </nav>
    ${mode === 'test' ? mainlineGuideBar(s) : ''}
    ${mode === 'test' ? coachmarkBar(s) : cue ? guideHtml(cue) : ''}
    ${bodyHtml}
    ${v17OpsFooterView(s, { opsDrawerOpen, ledger, buildId: BUILD, mode, confirmingReset, pulseCls })}
    ${taskPanelOpen ? taskDrawerView(s) : ''}
    ${dispatchModalTileId && !s.expedition && !s.activeBattle ? dispatchPrepModalView(s, dispatchModalTileId) : ''}
    ${previewBay ? bayPreview(s) : ''}
    ${slip==='wreck'||slip==='find' ? cargoModal(revealed,slip==='find'?found:undefined) : slip ? resultSlip(s,slip,expansionText):''}
    ${offlineReport ? offlineView(offlineReport) : ''}
    ${battleSettlement ? battleSettlementView(battleSettlement) : ''}
    ${
      milestoneCard
        ? `<div class="milestone-card" data-k="milestone-card">
            <div class="mc-head"><span class="badge ok">${esc(milestoneCard.badge)}</span><button data-act="milestone-dismiss" class="mc-close" aria-label="关闭">×</button></div>
            <strong>${esc(milestoneCard.title)}</strong>
            <p>${esc(milestoneCard.body)}</p>
          </div>`
        : ''
    }
    ${toast && !slip ? `<div class="toast ${toastKind}" data-k="toast" data-toast-kind="${toastKind}">${esc(toast)}</div>` : ''}
  `);

  if (tab === 'workshop' && workshopSub === 'deck') {
    syncDeckHotspots(app);
  } else if (isInProductionBay()) {
    if (state) {
      const autoMasterEl = app.querySelector<HTMLInputElement>('[data-ws-auto-master]');
      if (autoMasterEl) {
        autoMasterEl.indeterminate = getPressAutomationSummary(state.workshop).state === 'mixed';
      }
    }
    wsCanvas.renderNow();
    clampWorkshopPopover(app);
  }
  placeGuide(app, cue);
}

function tabBtn(id: Tab, label: string, hasDot = false): string {
  const pulseKey = id === 'workshop' ? 'tab-production' : `tab-${id}`;
  return `<button data-tab="${id}" class="${tab === id ? 'on' : ''}${pulseCls(pulseKey)}">${label}${hasDot ? '<i class="v17-nav-dot" aria-hidden="true"></i>' : ''}</button>`;
}

function coachmarkBar(s: GameState): string {
  if (s.flags.guideSkipped) {
    return `<div class="coachmark-mini" data-k="guide-skipped-bar">
      <span class="muted">轻引导已静音</span>
      <button data-act="guide-resume" class="btn-subtle" style="font-size:11px;padding:2px 8px">恢复引导</button>
    </div>`;
  }
  const tip = activeOnboarding.activeTip;
  if (!tip || tip.id === 'step5_battle_deploy') return '';
  const avatarHtml = WORKSHOP_ART.avatarCaptain
    ? `<img class="cm-avatar" src="${WORKSHOP_ART.avatarCaptain}" alt="副官">`
    : `<span class="cm-avatar cm-avatar-fallback" aria-hidden="true">⚓</span>`;
  return `<section class="coachmark-bar" data-k="coachmark" data-tip-id="${tip.id}">
    ${avatarHtml}
    <div class="cm-body">
      <div class="cm-title"><span class="badge info">${esc(tip.stepTag)}</span><b>${esc(tip.title)}</b></div>
      <div class="cm-text">${esc(tip.body)}</div>
    </div>
    <div class="cm-actions">
      ${tip.ctaLabel && tip.ctaAct ? `<button data-act="${tip.ctaAct}" class="btn-primary">${esc(tip.ctaLabel)}</button>` : ''}
      <button data-act="tip-dismiss" data-tip="${tip.id}" class="btn-subtle">知道了</button>
      <button data-act="guide-skip" class="cm-skip" title="关闭全部轻引导脉冲与气泡，可随时恢复">跳过引导</button>
    </div>
  </section>`;
}

function mainlineGuideBar(s: GameState): string {
  const goal = evaluateMainlineGoal(s, {
    inProductionBay: isInProductionBay(),
    onRegionTab: tab === 'region',
    canRecruitNow: !act.recruitBlock(s),
  });
  const { stepIdx, doneAll, text } = goal;
  const ctaHtml =
    goal.ctaAct && goal.ctaLabel
      ? `<button data-act="${goal.ctaAct}" class="${goal.ctaPrimary ? 'btn-primary' : 'btn-subtle'}">${esc(goal.ctaLabel)}</button>`
      : '';

  if (mode === 'play' && s.workbench.firstRifleRepaired && !goalBarCollapsed) {
    const points = [MAP_TILE_IDS.salvageYard, MAP_TILE_IDS.lighthouseOutpost, MAP_TILE_IDS.oilTankerWreck];
    const names = ['沿岸回收场','废弃灯塔哨所','近海油轮残骸'];
    const actions = ['go-salvage','go-lighthouse','go-tanker'];
    const captured = points.map(id => findTile(s.world,id)?.resourcePoint?.owner === 'player');
    const next = captured.indexOf(false);
    const objective = next < 0 ? '近海三处据点已占领，可继续扩建产线。'
      : s.expedition ? '小队正在航行，返航后可重新编队。'
      : `占领${names[next]} · ${next===0?'每分钟补给 3 份原料，解锁 10×5 舱室':'夺回补给据点'}`;
    return `<div class="mission-strip" data-k="mainline-guide"><div><b>主线任务　近海据点　${captured.filter(Boolean).length}/3</b>
      <strong>${objective}</strong><small>${captured.map((v,i)=>(v?'✓ ':'')+names[i]).join('　›　')}</small></div>
      <div class="mission-tools">${next<0 ? '' : `<span>待命 ${idleWorkers(s)} 人　手枪弹 ${s.ammo.pistol1} 发　步枪弹 ${s.ammo.rifle1} 发</span>
        <button class="btn-primary" data-act="${s.expedition?'go-voyage':actions[next]}">${s.expedition?'查看航程':'查看'+names[next]}</button>`}
      <button data-act="toggle-goal-bar">收起</button></div></div>`;
  }
  if (goalBarCollapsed) {
    return `<div class="mainline-guide collapsed" data-k="mainline-guide">
      <span class="muted">主线目标${mode==='play' && s.workbench.firstRifleRepaired?' · 近海据点':doneAll?' · 已完成':` · 第 ${stepIdx}/5 步`}</span>
      <button data-act="toggle-goal-bar" class="btn-subtle">展开目标</button>
    </div>`;
  }
  return `<div class="mainline-guide ${doneAll ? 'done' : ''}" data-k="mainline-guide">
    <div class="mainline-guide-left">
      <span class="badge ${doneAll ? 'ok' : 'info'}">${doneAll ? '主线完成' : `目标 ${stepIdx}/5`}</span>
      <span data-k="mainline-text">${esc(text)}</span>
    </div>
    <div class="row" style="margin:0">
      ${ctaHtml}
      <button data-act="toggle-goal-bar" class="btn-subtle">收起</button>
    </div>
  </div>`;
}

function taskDrawerView(s: GameState): string {
  const board = evaluateTaskBoard(s);
  const { activeItems, doneItems } = partitionTaskItems(board.items);
  const renderTaskRow = (it: (typeof board.items)[number]) => {
    const isFirst = it.id === 'first_ammo';
    const badgeCls = it.status === 'done' ? 'ok' : it.status === 'claimable' ? 'info' : it.status === 'active' ? 'info' : '';
    const badgeText =
      isFirst && it.status === 'done'
        ? '已领取'
        : it.status === 'done'
          ? '已完成'
          : it.status === 'claimable'
            ? '✓ 可领取'
            : it.status === 'active'
              ? '进行中'
              : '待解锁';
    const rowK = isFirst ? 'task-first-ammo' : `task-${it.id}`;
    const statusK = isFirst ? 'task-first-ammo-status' : `task-${it.id}-status`;
    const btnHtml =
      isFirst && (it.status === 'done' || it.status === 'claimable' || !it.ctaAct)
        ? `<button data-act="claim-first-ammo" class="${it.status === 'claimable' ? 'btn-primary task-claim-btn' : 'btn-subtle'}" ${it.status === 'claimable' ? '' : 'disabled'}>${it.status === 'done' ? '已领取' : it.status === 'claimable' ? '领取' : '待完工'}</button>`
        : it.ctaAct && it.ctaLabel
          ? `<button data-act="${it.ctaAct}" data-from-task="1" class="${it.status === 'active' ? 'btn-primary' : 'btn-subtle'}">${esc(it.ctaLabel)}</button>`
          : '';
    return `<div class="task-row ${it.status === 'claimable' ? 'claimable' : it.status === 'done' ? 'done' : it.status === 'active' ? 'active' : ''}" data-k="${rowK}">
      <div class="task-row-info">
        <div class="row" style="margin:0 0 4px;gap:8px">
          <b>${esc(it.title)}</b>
          <span class="badge ${badgeCls}" data-k="${statusK}">${badgeText}</span>
        </div>
        <div class="muted" style="font-size:12.5px">${esc(it.desc)}</div>
        ${it.claimedRecordText ? `<div class="task-claimed-record" data-k="${rowK}-claimed-record">${esc(it.claimedRecordText)}</div>` : ''}
      </div>
      <div class="task-row-action">
        ${it.rewardLabel ? `<span class="task-reward${it.status === 'done' ? ' is-claimed' : ''}" data-k="${rowK}-reward">${esc(it.rewardLabel)}</span>` : ''}
        ${btnHtml}
      </div>
    </div>`;
  };
  const activeRowsHtml = activeItems.length
    ? activeItems.map(renderTaskRow).join('')
    : '<div class="task-empty muted" data-k="task-active-empty">当前待办任务均已领取 / 完成。</div>';
  const doneClaimedSummary = formatClaimedRewardSummary(doneItems);
  const doneFoldHtml = doneItems.length
    ? `<details class="task-done-fold" data-k="task-done-fold"${taskDoneFoldOpen ? ' open' : ''}>
        <summary class="task-done-summary" data-act="toggle-task-done-fold" data-k="task-done-summary" aria-expanded="${taskDoneFoldOpen}">
          <span class="task-done-summary-left">
            <span>已完成 / 已领取（${doneItems.length} 项）</span>
            ${doneClaimedSummary ? `<span class="task-done-claimed-pill" data-k="task-done-claimed-summary">${esc(doneClaimedSummary)}</span>` : ''}
          </span>
          <span class="task-done-toggle-hint">${taskDoneFoldOpen ? '收起' : '展开'}</span>
        </summary>
        <div class="task-done-list" data-k="task-done-list">${doneItems.map(renderTaskRow).join('')}</div>
      </details>`
    : '';
  const feedbackHtml = taskClaimFeedback
    ? `<div class="task-claim-feedback ${taskClaimFeedback.kind}" data-k="task-claim-feedback" role="status" aria-live="polite">${esc(taskClaimFeedback.text)}</div>`
    : '';
  return `<div class="modal" data-k="task-panel-backdrop">
    <section class="panel card task-panel" data-k="task-panel" role="dialog" aria-label="任务清单">
      <div class="row" style="justify-content:space-between;margin:0 0 10px">
        <h3 style="margin:0">任务清单</h3>
        <button data-act="close-tasks" class="btn-subtle" aria-label="关闭任务">关闭</button>
      </div>
      ${feedbackHtml}
      <div class="task-list-chain" data-k="task-list-chain">${activeRowsHtml}${doneFoldHtml}</div>
    </section>
  </div>`;
}

function registerView(): string {
  const heroBg = SCENE_BGS.heroArkTitle ?? SCENE_BGS.workshop;
  return `<section class="panel register-hero" style="background-image:url('${heroBg}')">
    <div class="register-hero-inner">
      <span class="badge info">潜航方舟 · 弹药工坊 × 近海战术夺点</span>
      <h2>启动方舟弹药舱</h2>
      <p>修复潜航方舟的弹药产线，武装搜救小队，在 2.5D 近海战场上夺回沿岸补给据点。</p>
      <p class="muted">开局配发子弹原料 <b>${ECONOMY.startMaterials}</b> 份、手枪 <b>1</b> 把、免薪核心技师 <b>1</b> 名。进入空舱，亲手放置随船设备并连接输送带。完成 <b>${ECONOMY.firstAmmoTaskTargetBatches}</b> 批手枪弹（每批 2 料产 12 发）后，可在「任务」中手动领取一次性奖励 <b>${ECONOMY.firstAmmoTaskReward}</b> 金。</p>
      <button data-act="register" class="btn-primary register-cta">开始游戏（新建存档）</button>
    </div>
  </section>`;
}

function testBanner(): string {
  const curId = kv.getItem(PRESET_KEY) ?? '';
  const cur = findPreset(curId);
  const buttons = PRESETS.map(
    (p) => `<button data-act="preset" data-id="${p.id}" class="${p.id === curId ? 'on' : ''}">${p.id}</button>`,
  ).join('');
  return `<section class="testbar">
    <div class="row">
      <b>验收测试存档</b>
      <span class="muted">（与正式存档分开，不影响正式进度）</span>
    </div>
    <div class="row">
      <span>载入：</span>${buttons}
      <button data-act="mode-play">返回正式存档</button>
    </div>
    ${cur ? `<p class="guide"><b>${esc(cur.title)}：</b>${esc(cur.guide)}</p>` : ''}
    ${
      state
        ? `<div class="row">
          <span>测试工具：</span>
          <button data-act="ff" data-ms="5000">快进 5 秒</button>
          <button data-act="ff" data-ms="8000">快进 8 秒</button>
          <button data-act="ff" data-ms="10000">快进 10 秒</button>
          <button data-act="ff" data-ms="30000">快进 30 秒</button>
          <button data-act="ff" data-ms="45000">快进 45 秒</button>
          <button data-act="ff" data-ms="60000">快进 1 分钟</button>
          <button data-act="ff" data-ms="420000">快进 7 分钟</button>
          <button data-act="gold">＋1 金</button>
          <button data-act="gunparts">＋2 枪械零件</button>
          <button data-act="prof300">手枪弹设为 300 批</button>
          <button data-act="sim-offline-9h">模拟离线 9 小时</button>
        </div>`
        : ''
    }
  </section>`;
}

/** 顶栏：资产速览 + 常驻人力与薪资条 + 欠薪内联还款条（RC2 取消独立招募页） */
function header(s: GameState): string {
  const f = forecast(s);
  const nowMs = Date.now();
  const prof = evaluateOfflineProfitability(s, nowMs);
  const offlineHint = evaluateOfflineLampHint(s, nowMs);
  const wf = evaluateWorkshopForecast(s);
  const wageElapsedMs = s.clockMs % MINUTE_MS;
  const wagePct = Math.min(100, (wageElapsedMs / MINUTE_MS) * 100);
  const nextWageSec = Math.ceil((MINUTE_MS - wageElapsedMs) / 1000);
  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint;
  const yardOwned = yard?.owner === 'player';
  const nextYieldSec =
    yardOwned && yard?.lastYieldClockMs !== null
      ? Math.max(1, Math.ceil((yard.lastYieldClockMs + MINUTE_MS - s.clockMs) / 1000))
      : null;

  const idle = idleWorkers(s);
  const prod = productionWorkers(s);
  const cap = act.workerCap(s);
  const recBlock = act.recruitBlock(s);
  const isContract = s.captain.kind === 'contract';
  const corePostText = isContract
    ? '代加工 (+4金/分 · 暂离工坊)'
    : s.captain.kind === 'line'
      ? '工坊值守'
      : '待命';
  const anyAutoSell = Object.values(s.workshop.layout).some(
    (c) => c.type === 'press' && Boolean(c.autoSellAmmo),
  );
  const wsNetRounded = Math.round(wf.netGoldPerMin * 10) / 10;
  const recentCash = summarizeRecentCashflow(s);
  const recentWinSec = Math.round(recentCash.windowMs / 1000);
  const repayMax = Math.min(s.money, s.wageDebt);
  const repayVal = repayInput ?? repayMax;
  const totalCashLoss = Math.max(0, Math.round(-prof.actualCashNetPerMin * 10) / 10);

  const recentCashTooltip = `近 ${recentWinSec > 0 ? recentWinSec : 60} 秒真实经营流水：收入 +${fmtNum(recentCash.income)} / 自动买料 −${fmtNum(recentCash.autoBuy)} / 实付工资 −${fmtNum(recentCash.wages)}（未售弹药库存不计入现金）`;
  const payrollTooltip = `固定现金流 = 代加工 + 资源点金币 − 雇佣工资（每满 60 秒按雇佣工实扣 1 金/人/分；核心技师永久免薪）`;

  return `<header class="hud-topbar">
    <div class="hud-row">
      <span class="hud-pill">金币 <b data-k="money">${fmtNum(s.money)}</b>${wagePopText ? `<span class="float-pop wage" data-k="wage-pop">${esc(wagePopText)}</span>` : ''}</span>
      <span class="hud-pill">${renderIcon('materials', '子弹原料', 16)} 原料 <b data-k="materials">${s.materials}</b></span>
      <span class="hud-pill">${renderIcon('pistol_ammo', '手枪弹', 16)} 手枪弹 <b data-k="pistol1">${s.ammo.pistol1}</b></span>
      ${s.learned.rifle1 || s.ammo.rifle1 > 0 ? `<span class="hud-pill">${renderIcon('rifle_ammo', '步枪弹', 16)} 步枪弹 <b data-k="rifle1">${s.ammo.rifle1}</b></span>` : ''}
      <span class="hud-pill">手枪 <b data-k="pistols">${s.pistols}</b></span>
      ${s.rifles > 0 || s.workbench.deployed ? `<span class="hud-pill">${renderIcon('ak47', 'AK-47', 16)} AK-47 <b data-k="rifles">${s.rifles}</b></span>` : ''}
      <span class="hud-pill"><b>机械师 ${LEVEL_ROMAN[s.mechanicLevel]}</b></span>
      <span class="offline-lamp ${offlineHint.status}" data-k="offline-lamp" title="${esc(offlineHint.tooltip)}">
        <span class="dot"></span>${esc(offlineHint.label)}
      </span>
      ${yardOwned ? `<span class="ok" data-k="yard-yield">回收场 +3料/分（${nextYieldSec}s）</span>` : ''}
      ${s.activeBattle ? `<span class="ok">交战中：${esc(s.activeBattle.targetName)}</span>` : s.expedition ? `<span class="ok">出征中：${esc(s.expedition.targetName)}</span>` : ''}
    </div>

    <div class="workforce-bar" data-k="workforce-bar">
      <span title="核心技师永久免薪，兼岗不重复计薪"><b>核心技师 ×1 · 免薪</b>（<span data-k="core-post">${corePostText}</span>）· <b>雇佣 <span data-k="workers">${s.workers}</span>/<span data-k="worker-cap">${cap}</span> · 待命 <span data-k="idle">${idle}</span></b></span>
      <span class="muted" title="雇佣工分布（不含免薪核心技师，待命+制造+出征=雇佣总数）">制造 <b data-k="prod">${prod}</b> · 出征 <b data-k="deployed">${s.deployed}</b></span>
      <label class="top-contract-toggle ${isContract ? 'on' : ''}" data-k="top-contract-wrap" title="开启后核心技师暂离工坊执行代加工，稳定赚取 +4 金/分">
        <input type="checkbox" data-top-contract="1" ${isContract ? 'checked' : ''}>
        <span>代加工 +4金/分</span>
      </label>
      <div class="payroll-meter" data-k="payroll-meter" title="${esc(payrollTooltip)}">
        <span style="font-size:12px">固流 <b data-k="net">${fmtNet(f.netPerMinute)}</b>/分${s.workers > 0 ? ` · ${nextWageSec}s发薪` : ''}</span>
        <div class="payroll-bar"><div class="payroll-bar-fill" style="width:${s.workers > 0 ? wagePct.toFixed(1) : '0'}%"></div></div>
      </div>
      <span class="hud-ws-est" data-k="ws-actual-cash" title="${esc(recentCashTooltip)}">
        实收 <b class="${recentCash.net > 0 ? 'ok' : recentCash.net < 0 ? 'warn' : ''}">${fmtNet(recentCash.net)} 金/分</b>
      </span>
      <span class="hud-ws-est" data-k="ws-est-gold" title="按当前连通工坊稳态满载推算的预计收益（悬停查看明细）">
        ${
          offlineHint.workshopStopReason
            ? `<b class="warn" data-k="ws-stop-status">${esc(offlineHint.workshopStopReason.replace(/^工坊：/, ''))}</b>`
            : `稳态 <b class="${wsNetRounded > 0 ? 'ok' : wsNetRounded < 0 ? 'warn' : 'muted'}">${fmtNet(wsNetRounded)}/分</b>${anyAutoSell ? '' : '<small class="muted">（未卖）</small>'}`
        }
      </span>
      ${offlineHint.workshopIsLoss && totalCashLoss > 0 ? `<span class="loss-warn" data-k="loss-warn">总净耗 -${totalCashLoss}/分${prof.wagesPerMin > 0 ? `（含工资 -${prof.wagesPerMin}）` : ''}</span>` : ''}
      <span class="workforce-actions">
        <button data-act="recruit" class="${recBlock ? '' : `btn-primary${pulseCls('recruit')}`}" ${recBlock ? 'disabled' : ''} title="${esc(recBlock ?? '招募 1 名雇佣工，费用 6 金，工资 1 金/分')}">＋ 招募（${ECONOMY.recruitFee} 金 / 每分钟工资 ${ECONOMY.wagePerWorkerPerMinute} 金）</button>
        <button data-act="dismiss-idle" ${idle <= 0 ? 'disabled' : ''} title="免费解雇 1 名闲置雇佣工">遣散闲置</button>
      </span>
    </div>

    ${(() => {
      if (s.wageDebt <= 0) return '';
      const dg = evaluateDebtRecovery(s);
      const actionBtns = dg.actions
        .filter((a) => a.id !== 'repay-all')
        .map((a) => `<button data-act="${a.id}"${a.targetCellId ? ` data-target-cell="${esc(a.targetCellId)}"` : ''} class="${a.primary ? 'btn-primary' : 'btn-subtle'}" title="${esc(a.hint)}">${esc(a.label)}</button>`)
        .join('');
      return `<div class="debt-bar" data-k="debt-bar">
        <div class="debt-summary">
          <span class="warn"><b>欠薪 <span data-k="debt">${dg.debt}</span> 金</b> · 现有 <b>${dg.money}</b> 金 · 差 <b data-k="debt-shortfall">${dg.shortfall}</b> 金（清零前禁止招募，新收入须手动还款）</span>
          <input id="repay" type="number" min="1" max="${Math.max(1, repayMax)}" value="${Math.max(0, repayVal)}" style="width:72px">
          <button data-act="repay" ${repayMax <= 0 ? 'disabled' : ''}>偿还</button>
          <button data-act="repay-all" class="${dg.canFullRepay ? 'btn-primary' : ''}" ${repayMax <= 0 ? 'disabled' : ''}>${esc(dg.repayButtonLabel)}</button>
        </div>
        ${actionBtns
          ? `<div class="debt-guide-actions" data-k="debt-guide-actions">${actionBtns}<small class="muted">${esc(dg.actions.find((a) => a.id !== 'repay-all')?.hint ?? '')}</small>${dg.passiveIncomeHint ? `<small class="warn">${esc(dg.passiveIncomeHint)}</small>` : ''}</div>`
          : !dg.canFullRepay && (dg.passiveIncomeHint || dg.status === 'no_path')
            ? `<div class="debt-guide-actions" data-k="debt-guide-actions"><small class="warn">${esc(dg.passiveIncomeHint ?? '当前无待领任务奖励、整批可售物资或可续产条件，请留意据点周期补给或手动检查库存。')}</small></div>`
            : ''}
      </div>`;
    })()}
  </header>`;
}

// ---------- 页签 ①：生产线（制造） ----------

const BLOCK_TEXT: Partial<Record<Exclude<LineBlock, null>, string>> = {
  'no-recipe': '请选择弹药配方以自动投产',
  'no-material': '缺料待机（补料或勾选自动买料后自动续产）',
};

function wsMachineVisual(type: WorkshopTileType, dir: Dir = 0, ghost = false): string {
  const gCls = ghost ? ' ghost' : '';
  if (type === 'belt') {
    if (WORKSHOP_ART.machineBelt) {
      return `<span class="ws-machine belt${gCls}" aria-hidden="true"><img src="${WORKSHOP_ART.machineBelt}" alt="" style="transform:rotate(${dir * 90}deg)"></span>`;
    }
    return `<span class="ws-machine belt${gCls}" aria-hidden="true"><i class="ws-beltface" style="--turn:${dir * 90}deg"><em>››</em></i></span>`;
  }
  if (type === 'splitter') {
    if (WORKSHOP_ART.machineSplitter) {
      return `<span class="ws-machine splitter${gCls}" aria-hidden="true"><img src="${WORKSHOP_ART.machineSplitter}" alt="" style="transform:rotate(${dir * 90}deg)"></span>`;
    }
    return `<span class="ws-machine splitter${gCls}" aria-hidden="true"><i class="ws-splitface" style="--turn:${dir * 90}deg"><em>1:3</em></i></span>`;
  }
  if (type === 'loader') {
    if (WORKSHOP_ART.machineLoader) {
      return `<span class="ws-machine loader${gCls}" aria-hidden="true"><img src="${WORKSHOP_ART.machineLoader}" alt=""></span>`;
    }
    return `<span class="ws-machine loader${gCls}" aria-hidden="true"><i class="ws-loaderface"><svg viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M7 8H33L27 21H13L7 8Z" fill="#d98c3a" stroke="#ffe1a8" stroke-width="2" stroke-linejoin="round"/><rect x="13" y="21" width="14" height="7" rx="1.5" fill="#9c5a22" stroke="#f5c678" stroke-width="1.8"/><path d="M16 28V33H24V28" fill="#5e3819" stroke="#f5c678" stroke-width="1.6"/><circle cx="12" cy="12" r="1.5" fill="#fff2cc"/><circle cx="28" cy="12" r="1.5" fill="#fff2cc"/><path d="M15 14H25" stroke="#5c3111" stroke-width="2" stroke-linecap="round"/></svg></i></span>`;
  }
  const art =
    type === 'source'
      ? WORKSHOP_ART.machineSource
      : type === 'press'
        ? WORKSHOP_ART.machinePress
        : WORKSHOP_ART.machineBin;
  return `<span class="ws-machine ${type}${gCls}" aria-hidden="true"><img src="${art}" alt=""></span>`;
}

function splitterGuideHtml(dir: Dir, diagInfo: ReturnType<typeof diagnoseSplitterCell>): string {
  const inlet = ((dir + 2) % 4) as Dir;
  const straight = dir;
  const right = ((dir + 1) % 4) as Dir;
  const left = ((dir + 3) % 4) as Dir;
  const connSet = new Set(diagInfo?.connectedOutlets.map((o) => o.dir) ?? []);
  const revSet = new Set(diagInfo?.reversedOutlets.map((o) => o.dir) ?? []);
  const feederDirSet = new Set<Dir>(diagInfo?.incomingFeederDirs ?? []);
  const cellTag = (d: Dir): { cls: string; txt: string } => {
    if (feederDirSet.has(d)) {
      const arrow = DIR_ARROWS[((d + 2) % 4) as Dir];
      if (diagInfo?.hasMergeWarning) return { cls: 'rev', txt: `汇入 ${arrow}` };
      return { cls: 'in', txt: `来料✓ ${arrow}` };
    }
    if (d === inlet) return { cls: 'in', txt: `来料 ${DIR_ARROWS[dir]}` };
    if (revSet.has(d)) return { cls: 'rev', txt: `顶回!` };
    if (connSet.has(d)) return { cls: 'out on', txt: `已接 ${DIR_ARROWS[d]}` };
    if (d === straight || d === right || d === left) return { cls: 'out', txt: `出口 ${DIR_ARROWS[d]}` };
    return { cls: '', txt: '' };
  };
  const top = cellTag(3);
  const bottom = cellTag(1);
  const leftC = cellTag(2);
  const rightC = cellTag(0);
  const liveLine = diagInfo
    ? `<div class="ws-split-live ${!diagInfo.hasUsableBranch || diagInfo.hasBranchWarning || !diagInfo.inletConnected ? 'warn' : diagInfo.acceptingCount >= 2 ? 'ok' : 'muted'}" data-k="splitter-live-diag">${esc(diagInfo.summary)}</div>`
    : '<div class="muted" style="font-size:11.5px">示例：装料台 → 分流器 → 上/右各接 1 台加工台即可 1:2 均衡分流</div>';
  return `<div class="ws-split-guide" data-k="splitter-guide">
    <div style="font-size:12px"><b>分流器接法</b>：把 1 路来料分给最多 3 条下游线路（1:3） · <span data-k="splitter-accepting">可接 ${diagInfo?.acceptingCount ?? 0}/3</span></div>
    <div class="ws-split-diagram" aria-label="分流器方向示意图">
      <span></span><span class="sd-cell ${top.cls}">${top.txt}</span><span></span>
      <span class="sd-cell ${leftC.cls}">${leftC.txt}</span>
      <span class="sd-cell core">1:3<br>${DIR_ARROWS[dir]}</span>
      <span class="sd-cell ${rightC.cls}">${rightC.txt}</span>
      <span></span><span class="sd-cell ${bottom.cls}">${bottom.txt}</span><span></span>
    </div>
    ${liveLine}
    <div class="muted" style="font-size:11px">按 <b>R</b> 或右键顺时针旋转；1 进 2 出示例：来料侧接装料台，直行与侧向各铺输送带接加工台。</div>
  </div>`;
}

function productionView(s: GameState): string {
  const ws = s.workshop;
  const snap = getWorkshopStaffSnapshot(s);
  const diag = snap.diagnosis;
  const bal = evaluateWorkshopBalance(s, snap);
  const wf = evaluateWorkshopForecast(s);
  const capNow = gridCapForLevel(s.mechanicLevel);
  const canExpand = ws.cols < capNow.cols || ws.rows < capNow.rows;
  const nextLv = Math.min(4, s.mechanicLevel + 1);
  const nextCap = gridCapForLevel(nextLv);
  const recBlock = act.recruitBlock(s);
  const runningLoaderSet = new Set(snap.runningLoaderIds);
  const runningPressSet = new Set(snap.runningPressIds);
  const understaffedLoaderSet = new Set(snap.understaffedLoaderIds);
  const understaffedPressSet = new Set(snap.understaffedPressIds);
  const nowMs = Date.now();

  // 清理过期飘字
  for (const [k, v] of Object.entries(wsFloatPops)) {
    if (nowMs >= v.until) delete wsFloatPops[k];
  }

  // 动态包裹流：速度与密度严格绑定实际有效吞吐；堵料段显示琥珀滞留光晕
  const parcelAtCell = new Map<string, 'normal' | 'jammed' | 'fast'>();
  const hasMaterialFlow =
    s.materials > 0 ||
    snap.runningPressIds.some((id) => Boolean(ws.layout[id]?.autoBuyMaterials) || ws.layout[id]?.inProgress);
  if (ws.active && snap.runningPressIds.length > 0 && bal.effectiveBatchesPerMin > 0 && hasMaterialFlow) {
    const stepMs = Math.max(180, Math.min(680, Math.round(7200 / Math.max(6, bal.effectiveBatchesPerMin))));
    const tickStep = Math.floor(s.clockMs / stepMs);
    const dense = bal.effectiveBatchesPerMin >= 18;
    for (let idx = 0; idx < snap.runningPressIds.length; idx++) {
      const pid = snap.runningPressIds[idx]!;
      const path = diag.pressPaths[pid];
      const pBal = bal.pressBalance[pid];
      if (!path || path.length === 0) continue;
      const style: 'normal' | 'jammed' | 'fast' =
        pBal?.status === 'jammed' ? 'jammed' : dense ? 'fast' : 'normal';
      const at1 = path[(tickStep + idx * 2) % path.length]!;
      parcelAtCell.set(at1, style);
      if (dense && path.length >= 4) {
        const at2 = path[(tickStep + idx * 2 + Math.floor(path.length / 2)) % path.length]!;
        parcelAtCell.set(at2, style);
      }
    }
  }

  const cellsHtml: string[] = [];
  for (let y = 0; y < ws.rows; y++) {
    for (let x = 0; x < ws.cols; x++) {
      const id = `${x},${y}`;
      const m = ws.layout[id];
      const sel = wsSelected === id;
      const may = Boolean(wsTool) && !m;
      const suggest = diag.gap === id && (!wsTool || wsTool === diag.expected);
      const isLoader = m?.type === 'loader';
      const isPress = m?.type === 'press';
      const isMachine = isLoader || isPress;
      const isWorking =
        ws.active &&
        ((isLoader && runningLoaderSet.has(id)) || (isPress && runningPressSet.has(id)));
      const isUnder =
        (isLoader && understaffedLoaderSet.has(id)) || (isPress && understaffedPressSet.has(id));
      const hasJoint = Boolean(m && m.type !== 'bin' && diag.connectedCells.has(id));
      const effStaff = isLoader
        ? (snap.loaderStaff[id] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(m.staff ?? 1))))
        : isPress
          ? (snap.pressStaff[id] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(m.staff ?? 1))))
          : 0;
      const subBal = isLoader ? bal.loaderBalance[id] : isPress ? bal.pressBalance[id] : undefined;
      const balCls = isWorking && subBal ? subBal.status : '';

      let statusPillHtml = '';
      if (isMachine && isWorking && subBal) {
        if (subBal.status === 'jammed' && isLoader) {
          statusPillHtml = `<span class="ws-status-pill jammed" data-k="ws-status-${id}">堵料</span>`;
        } else if (subBal.status === 'starved' && isPress) {
          statusPillHtml = `<span class="ws-status-pill starved" data-k="ws-status-${id}">缺半成品</span>`;
        } else if (subBal.status === 'balanced') {
          statusPillHtml = `<span class="ws-status-pill" data-k="ws-status-${id}">满载</span>`;
        }
      }

      let progHtml = '';
      if (isLoader && isWorking) {
        const target = loaderTargetMs(effStaff);
        const reachable = diag.loaderToPresses[id] ?? [];
        const downstreamFull = reachable.length > 0 && reachable.every((pid) => (ws.layout[pid]?.inputBuffer ?? 0) >= 2);
        const waitingFull = Boolean(m.pendingDeliveryRecipe) || (!m.inProgress && downstreamFull);
        const pct = waitingFull ? 100 : Math.min(100, Math.max(0, Math.round(((m.progressMs ?? 0) / target) * 100)));
        const jammedCls = subBal?.status === 'jammed' ? ' jammed' : '';
        progHtml = `<span class="ws-prog loader${jammedCls}" data-k="ws-prog-${id}"><i style="width:${pct}%"></i></span>`;
      } else if (isPress && (isWorking || m.inProgress)) {
        const rec = m.recipe ?? 'pistol1';
        const target = pressTargetMs(s, rec, Math.max(1, effStaff));
        const pct = Math.min(100, Math.max(0, Math.round(((m.progressMs ?? 0) / target) * 100)));
        progHtml = `<span class="ws-prog" data-k="ws-prog-${id}"><i style="width:${pct}%"></i></span>`;
      }

      const labelText = m
        ? isPress
          ? `${(m.recipe ?? 'pistol1') === 'rifle1' ? '步枪弹' : '手枪弹'}${isUnder ? '·缺人' : effStaff === 0 ? '·停机' : ''}`
          : isLoader
            ? `装料台${isUnder ? '·缺人' : effStaff === 0 ? '·停机' : ''}`
            : m.type === 'splitter' && (diag.splitterBranches[id] ?? 0) >= 2
              ? `分流 1:${diag.splitterBranches[id]}`
              : WORKSHOP_TILE_META[m.type].name
        : '';
      const cls = [
        'ws-cell',
        m ? 'filled' : 'empty',
        may ? 'valid' : '',
        wsTool && m && !(wsTool === 'belt' && m.type === 'belt' && !wsMoving) ? 'invalid' : '',
        suggest ? 'suggest' : '',
        isWorking ? 'working' : '',
        isUnder ? 'understaffed' : '',
        balCls,
        wsDragFrom === id ? 'drag-src' : '',
        wsDragOver === id ? 'drag-over' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const parcelStyle = parcelAtCell.get(id);
      const floatPop = wsFloatPops[id];
      cellsHtml.push(`<button class="${cls}" data-ws-cell="${id}" aria-pressed="${sel}" title="${m ? `${WORKSHOP_TILE_META[m.type].name}（左键拖动换位 / 右键顺时针转向 / 单击配置）` : '空仓位（单击弹出快捷建造）'}">
        ${isMachine ? `<span class="ws-staff-badge ${effStaff === 0 ? 'zero' : ''}" data-k="ws-staff-${id}">👤${effStaff}/${PRESS_MAX_STAFF}</span>` : ''}
        ${statusPillHtml}
        ${m ? wsMachineVisual(m.type, m.dir, false) : '<span class="ws-preview"></span>'}
        ${hasJoint ? `<i class="ws-joint d${m!.dir}" aria-hidden="true"></i>` : ''}
        ${m ? `<span class="ws-tile-label">${esc(labelText)}</span>` : ''}
        ${m && m.type !== 'bin' ? `<span class="ws-dir">${DIR_ARROWS[m.dir]}</span>` : ''}
        ${progHtml}
        ${parcelStyle ? `<i class="ws-parcel ${parcelStyle}" style="left:50%;top:50%" aria-hidden="true"></i>` : ''}
        ${floatPop ? `<span class="ws-float-pop" data-k="ws-pop-${id}">${esc(floatPop.text)}</span>` : ''}
      </button>`);
    }
  }

  const paletteTypes: WorkshopTileType[] = ['belt', 'splitter', 'source', 'loader', 'press', 'bin'];
  const paletteHtml = paletteTypes
    .map((key) => {
      const meta = WORKSHOP_TILE_META[key];
      const rem = remainingQuota(ws, key);
      const nextCls = diag.expected === key ? ' nextpick' : '';
      const guideCls = key === 'splitter' ? pulseCls('ws-pick-splitter') : '';
      return `<button class="ws-pick${nextCls}${guideCls}" data-ws-pick="${key}" aria-pressed="${wsTool === key && !wsMoving}" ${rem <= 0 ? 'disabled' : ''}>
        ${wsMachineVisual(key, key === 'belt' || key === 'splitter' ? wsDir : 0, false)}
        <span><b>${meta.name}</b><small>待装 ×${rem}</small></span>
      </button>`;
    })
    .join('');

  const modeHint =
    wsTool === 'belt' && !wsMoving
      ? '连续铺带 · 左键铺设 · 右键取消 · R 转向'
      : wsTool
        ? `放置${WORKSHOP_TILE_META[wsTool].name} · 左键落位 · 右键/Esc 取消 · R 转向`
        : '左键空位快捷建造 · 左键拖动换位 · 右键顺时针转向 · 右侧列表可直接调配人力';

  const existing = wsSelected ? ws.layout[wsSelected] : undefined;
  let popoverHtml = '';
  const popAnchorId = wsQuickBuildCell && !ws.layout[wsQuickBuildCell] ? wsQuickBuildCell : !wsTool && existing && wsSelected ? wsSelected : null;
  if (popAnchorId) {
    const [px, py] = parseCellId(popAnchorId);
    const leftPct = Math.min(62, Math.max(2, ((px + 0.5) / ws.cols) * 100));
    const topPct = py >= ws.rows - 1 ? Math.max(4, ((py - 0.8) / ws.rows) * 100) : Math.min(70, ((py + 0.92) / ws.rows) * 100);
    if (wsQuickBuildCell && !ws.layout[wsQuickBuildCell]) {
      const quickBtns = paletteTypes
        .map((key) => {
          const rem = remainingQuota(ws, key);
          return `<button class="ws-quick-btn" data-ws-quick-place="${key}" ${rem <= 0 ? 'disabled' : ''}>
            ${wsMachineVisual(key, key === 'belt' || key === 'splitter' ? wsDir : 0, false)}
            <span><b>${WORKSHOP_TILE_META[key].name}</b><small>余 ${rem}</small></span>
          </button>`;
        })
        .join('');
      popoverHtml = `<div class="ws-popover" data-k="ws-quick-popover" style="left:${leftPct.toFixed(1)}%;top:${topPct.toFixed(1)}%">
        <div class="ws-popover-head">
          <b>快捷建造</b>
          <button class="ws-popover-close" data-ws-pop-close="1">✕</button>
        </div>
        <div class="ws-quick-grid">${quickBtns}</div>
      </div>`;
    } else if (existing && wsSelected) {
      let body = '';
      if (existing.type === 'press') {
        const curRec = existing.recipe ?? 'pistol1';
        const effStaff = snap.pressStaff[wsSelected] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(existing.staff ?? 1)));
        const mult = pressSpeedMultiplier(effStaff);
        body += `<div class="ws-pop-sec">
          <div class="muted">本台配方（6s 手枪弹 / 9s 步枪弹）</div>
          <div class="row" style="margin:4px 0 0">
            <button data-ws-recipe="pistol1" class="${curRec === 'pistol1' ? 'on' : ''}">手枪弹</button>
            <button data-ws-recipe="rifle1" class="${curRec === 'rifle1' ? 'on' : ''}" ${s.learned.rifle1 ? '' : 'disabled'} title="${s.learned.rifle1 ? '' : '需先在黑市购买步枪弹配方'}">步枪弹</button>
          </div>
        </div>`;
        const pKeep = Math.max(0, Math.floor(existing.autoSellKeepRounds ?? 24));
        const pKeepOpts = AUTO_SELL_KEEP_OPTIONS.map(
          (v) => `<option value="${v}" ${pKeep === v ? 'selected' : ''}>保留 ${v} 发</option>`,
        ).join('');
        body += `<div class="ws-pop-sec">
          <div class="muted">在岗人力（1人1.0× / 2人1.6× / 3人2.2×）</div>
          <div class="ws-staff-ctrl">
            <button data-ws-staff-delta="-1" ${effStaff <= 0 ? 'disabled' : ''}>−</button>
            <b data-k="pop-press-staff">👤 ${effStaff}/${PRESS_MAX_STAFF}${effStaff > 0 ? ` · ${mult.toFixed(1)}×` : ' · 停机'}</b>
            <button data-ws-staff-delta="1" ${effStaff >= PRESS_MAX_STAFF || snap.idlePersons <= 0 ? 'disabled' : ''}>＋</button>
          </div>
        </div>
        <div class="ws-pop-sec ws-press-auto" data-k="pop-press-auto">
          <label><input type="checkbox" data-press-auto-buy="${wsSelected}" ${existing.autoBuyMaterials ? 'checked' : ''}> 本台缺料自动买料（${ECONOMY.materialPrice} 金/份）</label>
          <div class="row" style="margin:4px 0 0">
            <label><input type="checkbox" data-press-auto-sell="${wsSelected}" ${existing.autoSellAmmo ? 'checked' : ''}> 本台自动卖弹（仅直售本台新产）</label>
          </div>
        </div>`;
      } else if (existing.type === 'loader') {
        const effStaff = snap.loaderStaff[wsSelected] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(existing.staff ?? 1)));
        const mult = pressSpeedMultiplier(effStaff);
        body += `<div class="ws-pop-sec">
          <div class="muted">装料工序（1人 3s · 20批/分，可分流供 2 台加工台）</div>
          <div class="ws-staff-ctrl">
            <button data-ws-staff-delta="-1" ${effStaff <= 0 ? 'disabled' : ''}>−</button>
            <b data-k="pop-loader-staff">👤 ${effStaff}/${PRESS_MAX_STAFF}${effStaff > 0 ? ` · ${mult.toFixed(1)}×` : ' · 停机'}</b>
            <button data-ws-staff-delta="1" ${effStaff >= PRESS_MAX_STAFF || snap.idlePersons <= 0 ? 'disabled' : ''}>＋</button>
          </div>
        </div>`;
      } else if (existing.type === 'belt') {
        const bq = getBeltCellQueueStatus(s, wsSelected);
        body += `<div class="ws-pop-sec" data-k="pop-belt-status">
          ${bq.isRawFeedPath
            ? `<div>原料排队：<b data-k="pop-belt-queue">${bq.count}/${bq.cap}</b></div>
               <div class="muted" data-k="pop-belt-reason">${esc(bq.reason)}</div>`
            : `<div class="muted" data-k="pop-belt-reason">${esc(bq.reason)}</div>`}
        </div>`;
      } else if (existing.type === 'splitter') {
        body += `<div class="ws-pop-sec">${splitterGuideHtml(existing.dir, diagnoseSplitterCell(ws, wsSelected, s))}</div>`;
      }
      body += `<div class="ws-pop-sec">
        <div class="row" style="margin:0">
          ${existing.type !== 'bin' ? '<button data-ws-act="rotate">转向 R</button>' : ''}
          <button data-ws-act="return" class="protected">收回</button>
        </div>
      </div>`;
      popoverHtml = `<div class="ws-popover" data-k="ws-cell-popover" style="left:${leftPct.toFixed(1)}%;top:${topPct.toFixed(1)}%">
        <div class="ws-popover-head">
          <b>${WORKSHOP_TILE_META[existing.type].name}${existing.type === 'bin' ? '' : ` · 向${DIR_NAMES[existing.dir]}`}</b>
          <button class="ws-popover-close" data-ws-pop-close="1">✕</button>
        </div>
        ${body}
      </div>`;
    }
  }

  let inspectHtml = '';
  if (wsTool === 'splitter') {
    inspectHtml = `${splitterGuideHtml(wsDir, null)}
      <div class="row" style="margin:6px 0 0"><button data-ws-act="rotate">顺时针转向 R</button></div>`;
  } else if (wsTool) {
    inspectHtml = `<b>${WORKSHOP_TILE_META[wsTool].name} · 放置预览</b>
      <p class="muted" style="margin:4px 0 8px">${WORKSHOP_TILE_META[wsTool].detail}${wsTool === 'bin' ? '' : `（当前向${DIR_NAMES[wsDir]}，右键取消）`}</p>
      ${wsTool !== 'bin' ? '<button data-ws-act="rotate">顺时针转向 R</button>' : ''}`;
  } else if (existing?.type === 'splitter' && wsSelected) {
    inspectHtml = splitterGuideHtml(existing.dir, diagnoseSplitterCell(ws, wsSelected, s));
  }
  if (wsNotice) {
    inspectHtml += `<p class="muted" style="margin:4px 0 0">${esc(wsNotice)}</p>`;
  }

  // 右侧常驻「工坊人力快捷调度」列表（全部已部署装料台 + 加工台）
  const deployedLoaders = Object.entries(ws.layout)
    .filter(([, c]) => c.type === 'loader')
    .sort(([a], [b]) => a.localeCompare(b));
  const deployedPresses = Object.entries(ws.layout)
    .filter(([, c]) => c.type === 'press')
    .sort(([a], [b]) => a.localeCompare(b));
  const quickStaffRows: string[] = [];
  deployedLoaders.forEach(([cid, cell], idx) => {
    const connected = diag.connectedLoaderIds.includes(cid);
    const effStaff = connected ? (snap.loaderStaff[cid] ?? 0) : Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell.staff ?? 1)));
    const mult = pressSpeedMultiplier(effStaff);
    const sBal = bal.loaderBalance[cid];
    const lampCls = !connected || effStaff === 0 ? 'gray' : sBal?.status === 'jammed' ? 'amber' : 'green';
    const statusTag = !connected ? '未连通' : effStaff === 0 ? '停机' : sBal?.status === 'jammed' ? '堵料' : `${mult.toFixed(1)}×`;
    quickStaffRows.push(`<div class="ws-qs-row" data-k="ws-qs-${cid}">
      <div class="ws-qs-info">
        <span class="ws-qs-lamp ${lampCls}"></span>
        <span class="ws-qs-name"><b>装料台 #${idx + 1}</b><small>${statusTag}</small></span>
      </div>
      <div class="ws-qs-ctrl">
        <button data-ws-quick-staff="${cid}" data-delta="-1" ${effStaff <= 0 ? 'disabled' : ''}>−</button>
        <b data-k="ws-qs-val-${cid}">${effStaff}/${PRESS_MAX_STAFF}</b>
        <button data-ws-quick-staff="${cid}" data-delta="1" ${effStaff >= PRESS_MAX_STAFF || snap.idlePersons <= 0 ? 'disabled' : ''}>＋</button>
      </div>
    </div>`);
  });
  deployedPresses.forEach(([cid, cell], idx) => {
    const connected = diag.connectedPressIds.includes(cid);
    const effStaff = connected ? (snap.pressStaff[cid] ?? 0) : Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(cell.staff ?? 1)));
    const mult = pressSpeedMultiplier(effStaff);
    const sBal = bal.pressBalance[cid];
    const recName = (cell.recipe ?? 'pistol1') === 'rifle1' ? '步枪弹' : '手枪弹';
    const lampCls = !connected || effStaff === 0 ? 'gray' : sBal?.status === 'starved' || sBal?.status === 'jammed' ? 'amber' : 'green';
    const statusTag = !connected ? '未连通' : effStaff === 0 ? '停机' : sBal?.status === 'starved' ? '缺半成品' : `${mult.toFixed(1)}×`;
    const pKeep = Math.max(0, Math.floor(cell.autoSellKeepRounds ?? 24));
    const pKeepOpts = AUTO_SELL_KEEP_OPTIONS.map(
      (v) => `<option value="${v}" ${pKeep === v ? 'selected' : ''}>留${v}发</option>`,
    ).join('');
    quickStaffRows.push(`<div class="ws-qs-card" data-k="ws-qs-${cid}">
      <div class="ws-qs-row">
        <div class="ws-qs-info">
          <span class="ws-qs-lamp ${lampCls}"></span>
          <span class="ws-qs-name"><b>加工台 #${idx + 1}</b><small>${recName}·${statusTag}</small></span>
        </div>
        <div class="ws-qs-ctrl">
          <button data-ws-quick-staff="${cid}" data-delta="-1" ${effStaff <= 0 ? 'disabled' : ''}>−</button>
          <b data-k="ws-qs-val-${cid}">${effStaff}/${PRESS_MAX_STAFF}</b>
          <button data-ws-quick-staff="${cid}" data-delta="1" ${effStaff >= PRESS_MAX_STAFF || snap.idlePersons <= 0 ? 'disabled' : ''}>＋</button>
        </div>
      </div>
      <div class="ws-qs-auto" data-k="ws-qs-auto-${cid}">
        <label><input type="checkbox" data-press-auto-buy="${cid}" ${cell.autoBuyMaterials ? 'checked' : ''}> 自动买料</label>
        <label><input type="checkbox" data-press-auto-sell="${cid}" ${cell.autoSellAmmo ? 'checked' : ''}> 自动卖弹（直售新产）</label>
      </div>
    </div>`);
  });

  const pTier = act.getAmmoSellTierInfo(s, 'pistol1');
  const rTier = act.getAmmoSellTierInfo(s, 'rifle1');


  const roomColsCls = ws.cols >= 12 ? 'cols-12' : ws.cols >= 10 ? 'cols-10' : ws.cols >= 8 ? 'cols-8' : '';
  const doorLabel = canExpand ? `扩至<br><b>${capNow.cols}×${capNow.rows}</b>` : `下级舱 ${LEVEL_ROMAN[nextLv]}<br><small>需${LEVEL_ROMAN[nextLv]}级</small>`;

  const legacyBlock =
    mode === 'test' && !ws.active
      ? `<div style="margin-top:12px">${s.lines.map((l) => lineCardView(s, l, idleWorkers(s), recBlock)).join('')}</div>`
      : '';

  const totalUnderstaffed = snap.understaffedLoaderIds.length + snap.understaffedPressIds.length;

  return `<div class="scene-shell" data-scene="workshop" style="background-image:url('${SCENE_BGS.workshop}')">
    <div class="ws-layout">
      <div>
        <section class="ws-bay">
          <div class="ws-baybar">
            <strong>潜航方舟 · 两工序输送带工坊（${capNow.label}）</strong>
            <span data-k="ws-dims">${ws.cols} × ${ws.rows} 仓位 · 装料 ${snap.runningLoaderIds.length}/${diag.connectedLoaderIds.length} · 加工 ${snap.runningPressIds.length}/${diag.connectedPressIds.length}</span>
          </div>
          <div class="ws-floor">
            <div class="ws-room ${roomColsCls}">
              <div class="ws-frame" style="border-image-source:url('${WORKSHOP_ART.frameBulkhead}')">
                <div class="ws-board${pulseCls('ws-board-default')}" data-k="ws-board" style="--cols:${ws.cols};--rows:${ws.rows}">${cellsHtml.join('')}${popoverHtml}</div>
              </div>
              ${
                ws.cols < 12 || ws.rows < 5
                  ? `<button class="ws-door ${canExpand ? 'can-expand' : 'locked'}${pulseCls('ws-expand-door')}" data-ws-act="expand" title="${canExpand ? `开启扩展舱至 ${capNow.cols}×${capNow.rows}` : `${s.mechanicLevel === 1 ? '部署回收整备台' : s.mechanicLevel === 2 ? '攻占沿岸回收场' : '攻占灯塔哨所或油轮残骸'}晋升至 ${LEVEL_ROMAN[nextLv]} 级后可扩至 ${nextCap.cols}×${nextCap.rows}`}">${canExpand ? '<i class="ws-door-dot" aria-hidden="true"></i>' : ''}${doorLabel}</button>`
                  : ''
              }
            </div>
          </div>
          <div class="ws-tools">
            <span data-k="ws-hint">${esc(modeHint)}</span>
            <div class="row" style="margin:0">
              <button data-ws-act="cancel" ${!wsTool && !wsSelected ? 'disabled' : ''}>取消</button>
              <button data-ws-act="undo" ${ws.history.length === 0 ? 'disabled' : ''}>撤销布局</button>
            </div>
          </div>
        </section>
        <div class="ws-palette" data-k="ws-palette">${paletteHtml}</div>
      </div>

      <aside class="ws-console">
        <h3>流水线控制台</h3>
        <div class="ws-route">
          <b class="${diag.ok ? 'on' : ''}">原料架</b> →
          <b class="${snap.runningLoaderIds.length > 0 ? 'on' : ''}">装料台×${diag.connectedLoaderIds.length}</b> →
          <b class="${snap.runningPressIds.length > 0 ? 'on' : ''}">加工台×${diag.connectedPressIds.length}</b> →
          <b class="${diag.ok ? 'on' : ''}">收货箱</b>
        </div>
        ${
          diag.ok
            ? `<div class="ws-balance-banner ${bal.overallStatus}" data-k="ws-balance">
                <div>${esc(bal.overallHint)}</div>
                <div class="ws-balance-metrics">装料产能 <b>${bal.totalLoaderRatePerMin.toFixed(0)}</b> 批/分 vs 加工需求 <b>${bal.totalPressDemandPerMin.toFixed(0)}</b> 批/分 · 实效 <b>${bal.effectiveBatchesPerMin.toFixed(0)}</b> 批/分</div>
              </div>`
            : `<p class="warn" data-k="ws-diag" style="font-size:13px;margin:6px 0">${esc(diag.hint)}</p>`
        }
        <div class="ws-quick-staff" data-k="ws-quick-staff">
          <div class="ws-qs-head">
            <b>工坊人力快捷调度</b>
            <span class="muted">待命 <b data-k="ws-idle-persons">${snap.idlePersons}</b> · 在岗 <b data-k="ws-active-persons">${snap.totalStaffAssigned}</b></span>
          </div>
          <div class="ws-qs-list">${quickStaffRows.length > 0 ? quickStaffRows.join('') : '<span class="muted">尚未布置装料台或加工台</span>'}</div>
          ${
            totalUnderstaffed > 0
              ? `<div class="warn" style="margin-top:6px;font-size:12px">有 <b>${totalUnderstaffed}</b> 台机台缺人待机 <button data-act="recruit" class="${recBlock ? '' : 'btn-primary'}" style="margin-left:4px;font-size:12px" ${recBlock ? 'disabled' : ''}>+ 招募（${ECONOMY.recruitFee} 金 / 每分钟工资 ${ECONOMY.wagePerWorkerPerMinute} 金）</button></div>`
              : ''
          }
        </div>
        ${inspectHtml ? `<div class="ws-ins" data-k="ws-ins">${inspectHtml}</div>` : ''}
        <div class="ws-auto-box" data-k="ws-summary-box">
          <div class="row" style="margin:0;justify-content:space-between">
            <span class="muted" style="font-size:12px">今日收购档位</span>
            <span class="tier-badge">手枪 ${pTier.unitPrice}金/批 · 步枪 ${rTier.unitPrice}金/批</span>
          </div>
          <div class="muted" style="margin-top:4px;border-top:1px solid #495751;padding-top:6px">
            稳态产量：手枪弹 <b>${Math.round(wf.roundsPerMin.pistol1)}</b> 发/分${wf.roundsPerMin.rifle1 > 0 ? ` · 步枪弹 <b>${Math.round(wf.roundsPerMin.rifle1)}</b> 发/分` : ''}<br>
            预计现金流：<b class="${wf.netGoldPerMin > 0 ? 'ok' : wf.netGoldPerMin < 0 ? 'warn' : 'muted'}">${fmtNet(Math.round(wf.netGoldPerMin * 10) / 10)} 金/分</b> · 入库货值：<b class="${wf.stockedValuePerMin > 0 ? 'info' : 'muted'}">${wf.stockedValuePerMin > 0 ? `+${Math.round(wf.stockedValuePerMin * 10) / 10}` : '0'} 金/分</b> · 耗料 ${Math.round(wf.materialsPerMin * 10) / 10} 份/分
          </div>
          <div class="row" style="margin:6px 0 0;justify-content:space-between">
            <span class="muted" style="font-size:11.5px">点棋盘机台可切配方 / 转向 / 收回</span>
            <button data-ws-act="enable-all-auto" class="btn-subtle${pulseCls('enable-all-auto')}" style="font-size:11.5px" ${deployedPresses.length === 0 ? 'disabled' : ''}>一键全开自动买卖</button>
          </div>
        </div>
      </aside>
    </div>
    ${legacyBlock}
    <div class="ws-warehouse-embed">${warehouseView(s)}</div>
  </div>`;
}

function lineCardView(s: GameState, line: Line, idleTotal: number, recBlock: string | null): string {
  const hasCaptain = s.captain.kind === 'line' && s.captain.lineId === line.id;
  const totalCrew = line.staff + (hasCaptain ? 1 : 0);
  const statuses = stationStatuses(s, line);
  const block = lineStartBlock(s, line);
  const hasWorkingStation = statuses.some((st) => st === 'working');
  const isRunning = (line.active && !block) || hasWorkingStation;
  const lineTitle = line.kind === 'base' ? '基础弹药流水线' : `专用流水线 · ${RECIPES[line.recipe!].name}`;

  const slotBadges: string[] = [];
  if (hasCaptain) slotBadges.push('<span class="crew-slot core">核心技师（免薪）</span>');
  for (let i = 0; i < line.staff; i++) slotBadges.push(`<span class="crew-slot worker">队员 #${i + 1}</span>`);
  for (let i = totalCrew; i < 5; i++) slotBadges.push('<span class="crew-slot empty">空工位</span>');

  const recipeChips =
    line.kind === 'base'
      ? recipeIds()
          .filter((r) => s.learned[r])
          .map(
            (r) =>
              `<button data-act="recipe-auto" data-line="${line.id}" data-recipe="${r}" class="${line.recipe === r ? 'on' : ''}">${renderIcon(r === 'pistol1' ? 'pistol_ammo' : 'rifle_ammo', RECIPES[r].name, 16)} ${RECIPES[r].name}（${RECIPES[r].materialsPerBatch}料→${RECIPES[r].roundsPerBatch}发）</button>`,
          )
          .join('')
      : `<span class="badge ok">${RECIPES[line.recipe!].name}（${RECIPES[line.recipe!].materialsPerBatch}料→${RECIPES[line.recipe!].roundsPerBatch}发）</span>`;

  const stationsHtml = statuses
    .map((st, i) => {
      const b = line.stations[i];
      const dur = b ? RECIPES[b.recipe].stageMs[i]! : 1;
      const pct = b ? Math.min(100, Math.round((b.progress / (dur * 100)) * 100)) : 0;
      const stateText =
        st === 'empty'
          ? '空闲'
          : st === 'working'
            ? `推进中 ${pct}%`
            : st === 'waiting-handoff'
              ? '等待移交'
              : '暂停保留';
      return `<div class="station ${st}" data-state="${st}">
        <div class="st-name">${STAGE_NAMES[i]}</div>
        <div class="st-state">${stateText}</div>
        <div class="st-bar"><i style="width:${pct}%"></i></div>
      </div>`;
    })
    .join('');

  const statusBadge = !line.active
    ? '<span class="badge">已暂停</span>'
    : block === 'no-material'
      ? '<span class="badge warn">缺料待机</span>'
      : totalCrew === 0
        ? ''
        : '<span class="badge ok">自动流转中</span>';

  const tierInfo = line.recipe ? act.getAmmoSellTierInfo(s, line.recipe, Date.now()) : null;
  const keepOpts = AUTO_SELL_KEEP_OPTIONS.map(
    (v) => `<option value="${v}" ${(line.autoSellKeepRounds ?? 24) === v ? 'selected' : ''}>保留 ${v} 发</option>`,
  ).join('');

  return `<section class="line-card" data-line-panel="${line.id}">
    <div class="line-visual-head">
      <div class="row" style="margin:0">
        <b>${esc(lineTitle)}</b>
        ${statusBadge}
        ${line.recipe ? `<span class="muted">${RECIPES[line.recipe].name}</span>` : '<span class="muted">未选配方</span>'}
      </div>
      <div class="row" style="margin:0">
        ${totalCrew === 0 ? `<span class="idle-corner-badge" data-k="idle-badge-${line.id}">空闲 0/5</span>` : ''}
        <button data-act="toggle" data-line="${line.id}" ${!line.recipe ? 'disabled' : ''}>${line.active ? '暂停开新批' : '继续生产'}</button>
      </div>
    </div>

    <div class="conveyor-track ${isRunning ? 'running' : ''}" aria-hidden="true"></div>

    <div class="row">
      <span>选择配方：</span>
      ${recipeChips}
    </div>

    <div class="crew-slots" data-k="crew-slots-${line.id}">
      <span>工位人手（<b>${totalCrew}</b>/5）：</span>
      ${slotBadges.join('')}
      <button data-act="wf-add" data-line="${line.id}" ${totalCrew >= 5 || idleTotal <= 0 ? 'disabled' : ''}>＋ 派人</button>
      <button data-act="wf-sub" data-line="${line.id}" ${totalCrew <= 0 ? 'disabled' : ''}>− 撤人</button>
      ${
        idleTotal <= 0 && totalCrew < 5
          ? `<button data-act="recruit-and-assign" data-line="${line.id}" class="${recBlock ? '' : 'btn-primary'}" ${recBlock ? 'disabled' : ''}>就地招募并派岗（${ECONOMY.recruitFee} 金）</button>`
          : ''
      }
    </div>

    <div class="stations">${stationsHtml}</div>

    <div class="line-auto-bar">
      <label><input type="checkbox" data-auto-buy="${line.id}" ${line.autoBuyMaterials ? 'checked' : ''}> 缺料自动买料（2 金/份）</label>
      <label><input type="checkbox" data-auto-sell="${line.id}" ${line.autoSellAmmo ? 'checked' : ''}> 自动卖弹</label>
      <select data-auto-keep="${line.id}" ${line.autoSellAmmo ? '' : 'disabled'}>${keepOpts}</select>
      ${
        tierInfo
          ? `<span class="tier-badge" data-k="line-tier-${line.id}">当前第 ${tierInfo.tierIndex} 档 · ${tierInfo.unitPrice} 金/批 · ${Number.isFinite(tierInfo.remainingInTier) ? `余 ${tierInfo.remainingInTier} 批` : '兜底档'}</span>`
          : ''
      }
    </div>

    ${
      line.active && block && block !== 'no-staff'
        ? `<div class="muted" style="margin-top:6px">${BLOCK_TEXT[block] ?? ''} ${block === 'no-material' ? '<button data-tab="market" style="margin-left:6px">去黑市买料</button>' : ''}</div>`
        : ''
    }
  </section>`;
}

// ---------- 页签 ②：仓库（纯库存、产出总览与结算记录） ----------

function warehouseView(s: GameState): string {
  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint;
  const yardOwned = yard?.owner === 'player';

  const vm = resolveWarehouseView(s, selectedWhSlot);
  const { visibleItems, positiveCount, activeItem, isEmptyFiltered } = vm;
  if (activeItem && selectedWhSlot !== activeItem.id) {
    selectedWhSlot = activeItem.id;
  }

  const gridHtml = isEmptyFiltered
    ? `<div class="wh-empty" data-k="warehouse-empty">
        <div class="muted">当前暂无持有物资，获取原料或成品后将自动显示。</div>
      </div>`
    : `<div class="wh-grid" data-k="warehouse-grid">${visibleItems
        .map(
          (it) => `<button class="wh-slot ${activeItem && it.id === activeItem.id ? 'selected' : ''} ${it.qty <= 0 ? 'empty' : ''}" data-act="wh-select" data-slot="${it.id}" title="${esc(it.name)}：${it.qty} ${it.unit}">
        <span class="wh-slot-icon" data-icon-slot-wrap="${it.id}" data-icon-state="${ICON_ASSETS[it.slot] ? 'asset' : 'placeholder'}">${renderIcon(it.slot, it.name, 30)}</span>
        <span class="wh-slot-meta">
          <span class="wh-slot-name">${esc(it.name)}</span>
          <span class="wh-slot-qty" ${it.dataK ? `data-k="${it.dataK}"` : ''}>${it.qty}</span>
        </span>
      </button>`,
        )
        .join('')}</div>`;

  const detailHtml = activeItem
    ? `<div class="wh-detail" data-k="warehouse-detail">
        <div class="row" style="margin:0 0 4px">
          <span class="wh-detail-icon" data-icon-slot-wrap="${activeItem.id}-detail" data-icon-state="${ICON_ASSETS[activeItem.slot] ? 'asset' : 'placeholder'}">${renderIcon(activeItem.slot, activeItem.name, 22)}</span>
          <b>${esc(activeItem.name)}</b>
          <span class="badge ${activeItem.qty > 0 ? 'ok' : ''}">库存 ${activeItem.qty} ${activeItem.unit}</span>
        </div>
        <div class="muted">${esc(activeItem.desc)}</div>
      </div>`
    : `<div class="wh-detail empty" data-k="warehouse-detail">
        <div class="muted">暂无可展示物资详情；新入库后将自动恢复展示。</div>
      </div>`;

  return `<div class="scene-shell" data-scene="warehouse" style="background-image:url('${SCENE_BGS.warehouse}')">
    <section class="panel card">
      <div class="wh-head">
        <h3>方舟仓库 · 钢铁货架物资格</h3>
        <div class="wh-filter-bar" data-k="warehouse-filter-bar" aria-label="物资仓持有统计">
          <span class="wh-filter-count" data-k="warehouse-filter-count">已持有 ${positiveCount} 项</span>
        </div>
      </div>
      ${gridHtml}
      ${detailHtml}
      <div class="row" style="margin-top:8px">
        ${
          yardOwned
            ? `<span class="ok"><b>沿岸回收场</b>（已占领）：每满 1 分钟自动入仓 <b>3 份子弹原料</b></span>`
            : `<span class="muted">沿岸回收场尚未占领：前往「探索」发起占领战即可开启每分钟 +3 份原料周期供给。</span>`
        }
      </div>
    </section>

    <details class="ledger-fold">
      <summary>结算日志（本次打开 · ${ledger.length} 条）</summary>
      <div class="muted" data-k="ledger" style="margin-top:8px">${ledger.length ? ledger.map(esc).join('<br>') : '暂无记录'}</div>
    </details>
  </div>`;
}

// ---------- 页签 ③：黑市／整备台 ----------

function marketView(s: GameState): string {
  const wb = s.workbench;
  const pTier = act.getAmmoSellTierInfo(s, 'pistol1');
  const rTier = act.getAmmoSellTierInfo(s, 'rifle1');
  const pRem = Number.isFinite(pTier.remainingInTier) ? `本档余 ${pTier.remainingInTier} 批` : '兜底保底档';
  const rRem = Number.isFinite(rTier.remainingInTier) ? `本档余 ${rTier.remainingInTier} 批` : '兜底保底档';
  const gunProtect = !wb.firstRifleRepaired && s.gunParts <= WORKBENCH.repairGunPartsCost;
  const devProtect = !wb.deployed && s.deviceParts <= 3 && s.world.tutorialWreckClaimed;

  type MkItem = {
    cat: 'ammo_mat' | 'weapon_part' | 'bp';
    badge: string;
    badgeCls: string;
    icon: string;
    name: string;
    stockText: string;
    priceText: string;
    opsHtml: string;
  };

  const items: MkItem[] = [
    {
      cat: 'ammo_mat',
      badge: '原料',
      badgeCls: 'mat',
      icon: renderIcon('materials', '子弹原料', 22),
      name: '子弹原料',
      stockText: `库存 ${s.materials} 份`,
      priceText: `买入 ${ECONOMY.materialPrice} 金/份（自制手枪弹 2 料/批，步枪弹 3 料/批）`,
      opsHtml: `
        <button data-act="buy-mat" data-n="1" ${s.money < ECONOMY.materialPrice ? 'disabled' : ''}>买 1 份（2 金）</button>
        <button data-act="buy-mat" data-n="5" ${s.money < ECONOMY.materialPrice * 5 ? 'disabled' : ''}>买 5 份（10 金）</button>`,
    },
    {
      cat: 'ammo_mat',
      badge: '弹药',
      badgeCls: 'ammo',
      icon: renderIcon('pistol_ammo', '一级手枪弹', 22),
      name: '一级手枪弹（12 发/批）',
      stockText: `库存 ${s.ammo.pistol1} 发`,
      priceText: `买入 ${RECIPES.pistol1.buyBatchPrice} 金 · 收购 <b>${pTier.unitPrice} 金/批</b> <span class="tier-badge">第 ${pTier.tierIndex} 档·${pRem}</span>`,
      opsHtml: (() => {
        const q5 = quoteAmmoSale(s, 'pistol1', 5);
        const clearB = Math.floor(Math.max(0, s.ammo.pistol1 - 24) / 12);
        const qClear = quoteAmmoSale(s, 'pistol1', clearB);
        return `
          <button data-act="buy-ammo" data-recipe="pistol1" ${s.money < RECIPES.pistol1.buyBatchPrice ? 'disabled' : ''}>买 1 批（10 金）</button>
          <button data-act="sell-ammo" data-recipe="pistol1" ${s.ammo.pistol1 < 12 ? 'disabled' : ''}>卖 1 批（+${pTier.unitPrice} 金）</button>
          <button data-act="sell-ammo" data-recipe="pistol1" data-batches="5" ${s.ammo.pistol1 < 60 ? 'disabled' : ''}>卖 5 批（+${q5.totalRevenue} 金）</button>
          <button data-act="sell-ammo" data-recipe="pistol1" data-keep="24" ${clearB < 1 ? 'disabled' : ''} title="售出超出 24 发保留量的全部整批弹药">清仓留24（+${qClear.totalRevenue} 金）</button>`;
      })(),
    },
    {
      cat: 'ammo_mat',
      badge: '弹药',
      badgeCls: 'ammo',
      icon: renderIcon('rifle_ammo', '一级步枪弹', 22),
      name: '一级步枪弹（12 发/批）',
      stockText: `库存 ${s.ammo.rifle1} 发`,
      priceText: `买入 ${RECIPES.rifle1.buyBatchPrice} 金 · 收购 <b>${rTier.unitPrice} 金/批</b> <span class="tier-badge">第 ${rTier.tierIndex} 档·${rRem}</span>`,
      opsHtml: (() => {
        const q5 = quoteAmmoSale(s, 'rifle1', 5);
        const clearB = Math.floor(Math.max(0, s.ammo.rifle1 - 24) / 12);
        const qClear = quoteAmmoSale(s, 'rifle1', clearB);
        return `
          <button data-act="buy-ammo" data-recipe="rifle1" ${s.money < RECIPES.rifle1.buyBatchPrice ? 'disabled' : ''}>买 1 批（14 金）</button>
          <button data-act="sell-ammo" data-recipe="rifle1" ${s.ammo.rifle1 < 12 ? 'disabled' : ''}>卖 1 批（+${rTier.unitPrice} 金）</button>
          <button data-act="sell-ammo" data-recipe="rifle1" data-batches="5" ${s.ammo.rifle1 < 60 ? 'disabled' : ''}>卖 5 批（+${q5.totalRevenue} 金）</button>
          <button data-act="sell-ammo" data-recipe="rifle1" data-keep="24" ${clearB < 1 ? 'disabled' : ''} title="售出超出 24 发保留量的全部整批弹药">清仓留24（+${qClear.totalRevenue} 金）</button>`;
      })(),
    },
    {
      cat: 'weapon_part',
      badge: '武器',
      badgeCls: 'weapon',
      icon: renderIcon('pistol', '完好手枪', 22),
      name: '完好手枪',
      stockText: `库存 ${s.pistols} 把`,
      priceText: `买入 ${ECONOMY.sparePistolPrice} 金/把（出征与单人手枪配套必备）`,
      opsHtml: `<button data-act="buy-pistol" ${s.money < ECONOMY.sparePistolPrice ? 'disabled' : ''}>买 1 把（${ECONOMY.sparePistolPrice} 金）</button>`,
    },
    {
      cat: 'weapon_part',
      badge: '零件',
      badgeCls: 'part',
      icon: renderIcon('device_part', '设备零件', 22),
      name: '设备零件',
      stockText: `库存 ${s.deviceParts} 个`,
      priceText: `买入 ${ECONOMY.devicePartBuyPrice} 金 · 收购 ${ECONOMY.devicePartSellPrice} 金/个（用于部署整备台）`,
      opsHtml: `
        <button data-act="buy-devpart" ${s.money < ECONOMY.devicePartBuyPrice ? 'disabled' : ''}>买 1 个（${ECONOMY.devicePartBuyPrice} 金）</button>
        <button data-act="sell-devpart" class="${devProtect ? 'protected' : ''}" ${s.deviceParts < 1 ? 'disabled' : ''}>卖 1 个（+${ECONOMY.devicePartSellPrice} 金）</button>`,
    },
    {
      cat: 'weapon_part',
      badge: '零件',
      badgeCls: 'part',
      icon: renderIcon('gun_part', '枪械零件', 22),
      name: '枪械零件',
      stockText: `库存 ${s.gunParts} 个`,
      priceText: `收购 ${WORKBENCH.gunPartSellPrice} 金/个（拆解损坏武器获得，用于维修 AK-47）`,
      opsHtml: `<button data-act="sell-gun-part" class="${gunProtect ? 'protected' : ''}" ${s.gunParts < 1 ? 'disabled' : ''}>卖 1 个（+${WORKBENCH.gunPartSellPrice} 金）</button>`,
    },
    {
      cat: 'bp',
      badge: '图纸',
      badgeCls: 'bp',
      icon: renderIcon('blueprint', '一级步枪弹配方图纸', 22),
      name: '一级步枪弹配方图纸',
      stockText: s.learned.rifle1 ? '已解锁' : '未学会',
      priceText: `买入 ${RECIPES.rifle1.recipePrice} 金（学会后可在工坊任意加工台切换步枪弹）`,
      opsHtml: s.learned.rifle1
        ? '<span class="ok">已学会</span>'
        : `<button data-act="recipe-buy" data-recipe="rifle1" class="btn-primary" ${s.money < RECIPES.rifle1.recipePrice ? 'disabled' : ''}>购买图纸（${RECIPES.rifle1.recipePrice} 金）</button>`,
    },
  ];

  const visibleItems = marketFilter === 'all' ? items : items.filter((it) => it.cat === marketFilter);
  const goodsHtml = `
    <section class="panel" data-panel="market-goods">
      <div class="mk-filters">
        <button class="mk-pill ${marketFilter === 'all' ? 'on' : ''}" data-mk-filter="all">全部（${items.length}）</button>
        <button class="mk-pill ${marketFilter === 'ammo_mat' ? 'on' : ''}" data-mk-filter="ammo_mat">弹药与原料</button>
        <button class="mk-pill ${marketFilter === 'weapon_part' ? 'on' : ''}" data-mk-filter="weapon_part">武器与零件</button>
        <button class="mk-pill ${marketFilter === 'bp' ? 'on' : ''}" data-mk-filter="bp">图纸</button>
      </div>
      <div class="mk-list" data-k="market-list">
        ${visibleItems
          .map(
            (it) => `<div class="mk-row">
              <div class="mk-item">
                <span class="mk-icon-slot">${it.icon}</span>
                <div class="mk-item-info">
                  <div class="mk-item-head"><b>${esc(it.name)}</b> <span class="mk-cat ${it.badgeCls}">${it.badge}</span></div>
                  <div class="muted" style="font-size:12px">${esc(it.stockText)}</div>
                </div>
              </div>
              <div class="mk-price muted">${it.priceText}</div>
              <div class="mk-ops">${it.opsHtml}</div>
            </div>`,
          )
          .join('')}
      </div>
      <p class="muted" style="margin:8px 0 0">弹药收购按本地 00:00 重置分弹种阶梯价（今日手枪弹已售 ${pTier.soldToday} 批、步枪弹已售 ${rTier.soldToday} 批）。</p>
    </section>`;

  const researchBlock = act.researchWorkbenchBlock(s);
  const deployBlock = act.deployWorkbenchBlock(s);
  const dismantleBlock = act.dismantleWeaponBlock(s, 'damaged_weapon');
  const repairBlock = act.repairTutorialRifleBlock(s);
  const tutorialProtected = !wb.firstRifleRepaired && (s.damagedTutorialAk47 > 0 || s.damagedWeapons > 0 || s.gunParts > 0);
  const wbStep1Done = s.world.tutorialWreckClaimed || s.workbenchBlueprint > 0 || wb.researched;
  const wbStep2Done = wb.researched;
  const wbStep3Done = wb.deployed;
  const wbStep4Done = wb.firstRifleRepaired;
  const wbStepperHtml = `<ol class="wb-stepper" data-k="wb-stepper" aria-label="整备台进度">
    <li class="${wbStep1Done ? 'done' : 'active'}"><span>1</span><b>残骸图纸</b></li>
    <li class="${wbStep2Done ? 'done' : wbStep1Done ? 'active' : ''}"><span>2</span><b>研究整备台</b></li>
    <li class="${wbStep3Done ? 'done' : wbStep2Done ? 'active' : ''}"><span>3</span><b>部署升Ⅱ级</b></li>
    <li class="${wbStep4Done ? 'done' : wbStep3Done ? 'active' : ''}"><span>4</span><b>拆修 AK-47</b></li>
  </ol>`;
  const wbHtml = `
    <section class="panel" data-panel="workbench">
      <h3>${renderIcon('workbench', '回收整备台', 22)} 回收整备台 ${wb.deployed ? '<span class="badge ok">已部署</span>' : wb.researched ? '<span class="badge info">已研究待部署</span>' : '<span class="badge">未建成</span>'}</h3>
      ${wbStepperHtml}
      ${tutorialProtected ? '<div class="protect-banner" data-k="a18-banner">教学防误拆／防误卖保护已开启：首把教学 AK-47 修复前，禁止拆解或出售必经材料。</div>' : ''}
      <div class="row">
        <span>整备台图纸 <b>${s.workbenchBlueprint}</b></span>
        <span>设备零件 <b>${s.deviceParts}</b></span>
        <span>枪械零件 <b data-k="gun-parts">${s.gunParts}</b></span>
        <span>待修 AK-47 <b data-k="tut-ak">${s.damagedTutorialAk47}</b></span>
        <span>待拆损坏武器 <b data-k="dmg-wpn">${s.damagedWeapons}</b></span>
        <span>完好 AK-47 <b>${s.rifles}</b></span>
      </div>
      ${
        !wb.researched
          ? `<div class="row" style="gap:10px;flex-wrap:wrap;align-items:center">
              <span class="${s.workbenchBlueprint >= WORKBENCH.researchBlueprintCost ? 'ok' : 'warn'}">整备台图纸 <b>${s.workbenchBlueprint}/${WORKBENCH.researchBlueprintCost}</b>${s.workbenchBlueprint >= WORKBENCH.researchBlueprintCost ? ' ✓' : ''}</span>
              <span class="${s.money >= WORKBENCH.researchMoneyCost ? 'ok' : 'warn'}">金币 <b>${s.money}/${WORKBENCH.researchMoneyCost}</b>${s.money >= WORKBENCH.researchMoneyCost ? ' ✓' : ''}</span>
              ${
                s.workbenchBlueprint < WORKBENCH.researchBlueprintCost
                  ? `<button data-act="go-wreck" class="btn-primary${pulseCls('wb-research')}">去探索找图纸</button>`
                  : `<button data-act="wb-research" class="${researchBlock ? '' : 'btn-primary'}${pulseCls('wb-research')}" ${researchBlock ? 'disabled' : ''}>研究整备台</button>${researchBlock ? `<span class="muted">${esc(researchBlock)}</span>` : ''}`
              }
            </div>`
          : !wb.deployed
            ? `<div class="row"><button data-act="wb-deploy" class="${deployBlock ? '' : 'btn-primary'}${pulseCls('wb-deploy')}" ${deployBlock ? 'disabled' : ''}>部署整备台（设备零件×${WORKBENCH.deployDevicePartsCost}）</button>${deployBlock ? `<span class="muted">${esc(deployBlock)}</span>` : ''}</div>`
            : `<div class="wb-card">
                <div class="row">
                  <button data-act="wb-dismantle-scrap" class="${pulseCls('wb-dismantle-scrap').trim()}" ${dismantleBlock ? 'disabled' : ''}>拆解待拆损坏武器（得枪械零件×${WORKBENCH.dismantleGunPartsYield}）</button>
                  <button data-act="wb-repair-ak47" class="${repairBlock ? '' : 'btn-primary'}${pulseCls('wb-repair-ak47')}" ${repairBlock ? 'disabled' : ''}>修复教学 AK-47（枪械零件×${WORKBENCH.repairGunPartsCost} + ${WORKBENCH.repairMoneyCost} 金）</button>
                </div>
                <div class="row" style="margin-top:6px">
                  <button data-act="wb-dismantle-ak47" class="protected" ${s.damagedTutorialAk47 < 1 ? 'disabled' : ''}>尝试拆解教学 AK-47</button>
                  <button data-act="wb-sell-ak47" class="protected" ${s.damagedTutorialAk47 < 1 ? 'disabled' : ''}>尝试出售教学 AK-47</button>
                  <button data-act="wb-sell-scrap" class="${!wb.firstRifleRepaired ? 'protected' : ''}" ${s.damagedWeapons < 1 ? 'disabled' : ''}>出售待拆损坏武器（+${WORKBENCH.damagedWeaponSellPrice} 金）</button>
                </div>
              </div>`
      }
    </section>`;

  const mkBgStyle = SCENE_BGS.marketDock ? ` style="background-image:url('${SCENE_BGS.marketDock}')"` : '';
  return `<div class="scene-shell" data-scene="market"${mkBgStyle}>
    <div class="mk-subtabs" style="justify-content:space-between">
      <span class="badge info">黑市商品交易 · 00:00 重置分弹种收购阶梯</span>
      <button class="v17-jump-btn${pulseCls('mk-sub-workbench')}" data-act="go-workbench">前往工坊回收整备台 →</button>
    </div>
    ${goodsHtml}
  </div>`;
}

// ---------- 页签 ④：探索（实景海岸海图 + 点选详情 + 目标专属出征整备弹窗） ----------

interface SeaChartAnchor {
  id: string;
  /** 在 1280×720（16:9）实景海图上的百分比锚点坐标（与地标严格绑定） */
  xPct: number;
  yPct: number;
}

const SEA_CHART_ANCHORS: readonly SeaChartAnchor[] = [
  { id: MAP_TILE_IDS.ark, xPct: 16, yPct: 52 },
  { id: MAP_TILE_IDS.tutorialWreck, xPct: 46, yPct: 50 },
  { id: MAP_TILE_IDS.exploreNorth, xPct: 53, yPct: 17 },
  { id: MAP_TILE_IDS.salvageYard, xPct: 25, yPct: 20 },
  { id: MAP_TILE_IDS.exploreSouth, xPct: 39, yPct: 81 },
  { id: MAP_TILE_IDS.lighthouseOutpost, xPct: 83, yPct: 23 },
  { id: MAP_TILE_IDS.oilTankerWreck, xPct: 79, yPct: 70 },
];

const SEA_CHART_ROUTES: ReadonlyArray<readonly [string, string, string]> = [
  [MAP_TILE_IDS.ark, MAP_TILE_IDS.tutorialWreck, '#d9a441'],
  [MAP_TILE_IDS.tutorialWreck, MAP_TILE_IDS.salvageYard, '#7fb069'],
  [MAP_TILE_IDS.tutorialWreck, MAP_TILE_IDS.exploreNorth, '#7ea6d9'],
  [MAP_TILE_IDS.tutorialWreck, MAP_TILE_IDS.exploreSouth, '#86b3d1'],
  [MAP_TILE_IDS.salvageYard, MAP_TILE_IDS.lighthouseOutpost, '#f6c16a'],
  [MAP_TILE_IDS.tutorialWreck, MAP_TILE_IDS.oilTankerWreck, '#e07a5f'],
];

function fmtCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function initModalPresetCounts(s: GameState, targetTileId: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const idle = idleWorkers(s);
  if (idle <= 0) return counts;
  const tile = findTile(s.world, targetTileId);
  // 战斗据点若已有完好步枪与弹药，可预选可用步枪套；否则预选首个可配齐方案（最多 1 人，由玩家确认或调整）
  const ordered = [...s.loadoutPresets];
  if (tile?.kind === 'resource_point') {
    ordered.sort((a, b) => (a.weapon === 'ak47' ? -1 : b.weapon === 'ak47' ? 1 : 0));
  }
  const wantMax = tile?.kind === 'resource_point' ? Math.min(2, idle) : 1;
  let picked = 0;
  let remRifles = s.rifles;
  let remPistolAmmo = s.ammo.pistol1;
  let remRifleAmmo = s.ammo.rifle1;
  for (const p of ordered) {
    if (picked >= wantMax) break;
    while (picked < wantMax) {
      const needRifle = p.weapon === 'ak47' ? 1 : 0;
      const needPAmmo = p.weapon === 'pistol' ? p.ammo : 0;
      const needRAmmo = p.weapon === 'ak47' ? p.ammo : 0;
      if (remRifles < needRifle || remPistolAmmo < needPAmmo || remRifleAmmo < needRAmmo) break;
      counts[p.id] = (counts[p.id] ?? 0) + 1;
      remRifles -= needRifle;
      remPistolAmmo -= needPAmmo;
      remRifleAmmo -= needRAmmo;
      picked += 1;
    }
  }
  return counts;
}

function dispatchSquad(s: GameState, target: string) {
  if (manualRoster && target === dispatchModalTileId) return packedSquad(seats);
  return act.buildSquadFromPresetCounts(s, expeditionPresetCounts);
}

function dispatchPrepModalView(s: GameState, targetTileId: string): string {
  const tile = findTile(s.world, targetTileId);
  if (!tile || tile.kind === 'ark' || tile.kind === 'fog') return '';
  const idle = idleWorkers(s);
  const prod = productionWorkers(s);
  const recBlock = act.recruitBlock(s);

  // V0.1.9 (#25): 非战斗探索/打捞免武器、免弹药，仅显示可用待命人数、人数选择、预计时长与确认出发
  if (act.isNonCombatTile(tile)) {
    const maxCap = Math.max(1, Math.min(NON_COMBAT_OUTING_CONFIG.maxHeadcount, Math.max(1, idle)));
    const headcount = Math.max(1, Math.min(maxCap, nonCombatHeadcount));
    const pvNC = act.previewNonCombatOuting(s, tile.id, headcount);
    const estSec = ((pvNC.estimatedDurationMs ?? 10_000) / 1000).toFixed(1).replace(/\.0$/, '');
    const targetMeta =
      tile.kind === 'tutorial_wreck'
        ? `安全首探 · 无战斗免配装 · 单人基线 10 秒`
        : tile.kind === 'explore_spot' && tile.testQuota
          ? `普通探索点 · 免配装 · 剩余配额 ${totalQuotaRemaining(tile.testQuota)}/${totalQuotaInitial(tile.testQuota)}`
          : '非战斗探索 · 免配装';
    return `<div class="modal" data-k="dispatch-prep-backdrop">
      <div class="dispatch-prep-modal" data-k="dispatch-prep-modal" data-target-tile="${esc(tile.id)}">
        <div class="dispatch-modal-head">
          <div>
            <h3>出发探索 · ${esc(tile.name)}</h3>
            <p class="muted" style="margin:2px 0 0;font-size:12.5px">非战斗行程无需武器或弹药。人数仅影响耗时，不影响掉落、数量或成功率。</p>
            <div class="muted" style="font-size:12px;margin-top:2px">${esc(targetMeta)}</div>
          </div>
          <button data-act="close-dispatch-modal" class="v17-popover-close" aria-label="关闭探索弹窗">✕</button>
        </div>
        <div class="dispatch-modal-stock">
          <span>可用待命 <b data-k="modal-idle">${idle}</b> 人</span>
          <span>预计航程 <b data-k="nc-est-sec">${estSec} 秒</b></span>
        </div>
        <div class="row" style="justify-content:space-between;margin:12px 0">
          <span>派出人数（上限暂定 ${NON_COMBAT_OUTING_CONFIG.maxHeadcount} 人）</span>
          <div class="row" style="margin:0;gap:8px">
            <button data-act="nc-headcount-delta" data-d="-1" ${headcount <= 1 ? 'disabled' : ''}>−</button>
            <b data-k="nc-headcount">${headcount}</b> 人
            <button data-act="nc-headcount-delta" data-d="1" ${headcount >= maxCap ? 'disabled' : ''}>＋</button>
          </div>
        </div>
        ${idle < 1 ? `<div class="row" style="margin:0 0 8px;gap:8px">${prod > 0 ? '<button data-act="pull-worker">从产线抽调 1 人</button>' : ''}<button data-act="recruit" class="${recBlock ? '' : 'btn-primary'}" ${recBlock ? 'disabled' : ''}>招募 1 人（${ECONOMY.recruitFee} 金 / 每分钟工资 ${ECONOMY.wagePerWorkerPerMinute} 金）</button></div>` : ''}
        ${pvNC.blockReason ? `<div class="warn" data-k="dispatch-block" style="margin-top:8px">${esc(pvNC.blockReason)}</div>` : '<div class="ok" data-k="loadout-status" style="margin-top:8px">免配装就绪 · 仅点「确认出发」后锁定航程快照</div>'}
        <div class="dispatch-modal-foot">
          <button data-act="close-dispatch-modal">取消</button>
          <button data-act="confirm-dispatch" class="btn-primary" ${pvNC.canDispatch ? '' : 'disabled'}>确认出发</button>
        </div>
      </div>
    </div>`;
  }

  const squad = dispatchSquad(s, tile.id);
  const pvExp = act.previewExpedition(s, tile.id, squad);

  if (manualRoster) {
    return rosterView(s,seats,selectedSeat,esc(tile.name),tile.kind==='tutorial_wreck' && !s.world.tutorialWreckClaimed,
      pvExp.canDispatch,esc(pvExp.blockReason??''),tile.resourcePoint?.garrisonAlive);
  }
  const presetRows = s.loadoutPresets
    .map((p) => {
      const cnt = expeditionPresetCounts[p.id] ?? 0;
      const info = act.evaluatePresetStock(s, p);
      const addCheck = act.evaluateDispatchAddShortage(s, expeditionPresetCounts, p.id);
      const ammoBuyPrice = RECIPES[info.ammoRecipe].buyBatchPrice;
      const wName = WEAPONS[p.weapon].name;
      const rName = RECIPES[info.ammoRecipe].name;
      const mags = Math.max(1, Math.round(p.ammo / MAG_ROUNDS));
      const expanded = expandedPresetIds.has(p.id);
      const wBump = buyBumpKey === p.weapon ? 'stock-bump' : '';
      const aBump = buyBumpKey === info.ammoRecipe ? 'stock-bump' : '';

      const fixBtns: string[] = [];
      for (const sh of addCheck.shortages) {
        if (sh.kind === 'worker') {
          if (prod > 0) fixBtns.push(`<button data-act="pull-worker" style="font-size:11px">产线抽调 1 人</button>`);
          fixBtns.push(`<button data-act="recruit" style="font-size:11px" ${recBlock ? 'disabled' : ''}>招募 1 人（${ECONOMY.recruitFee}金）</button>`);
        } else if (sh.kind === 'pistol') {
          fixBtns.push(`<button data-act="quick-buy-pistol" style="font-size:11px" ${s.money < ECONOMY.sparePistolPrice ? 'disabled' : ''}>买手枪（${ECONOMY.sparePistolPrice}金）</button>`);
        } else if (sh.kind === 'ak47') {
          fixBtns.push(`<button data-act="go-workbench" style="font-size:11px">去整备台修枪</button>`);
        } else if (sh.kind === 'pistol1' || sh.kind === 'rifle1') {
          fixBtns.push(`<button data-act="quick-buy-ammo" data-recipe="${sh.kind}" style="font-size:11px" ${s.money < ammoBuyPrice ? 'disabled' : ''}>买12发弹（${ammoBuyPrice}金）</button>`);
        }
      }

      const editDrawer = expanded
        ? `<div class="loadout-edit-drawer" data-k="preset-edit-${esc(p.id)}">
            <div class="muted" style="font-size:12px">
              仓库库存：<b>${wName}</b> <b class="${wBump}" data-k="stock-${p.weapon}">${info.weaponStock}</b> 把 ·
              <b>${rName}</b> <b class="${aBump}" data-k="stock-${info.ammoRecipe}">${info.ammoStock}</b> 发
            </div>
            <div class="row" style="margin-top:6px">
              <span>单人带弹：</span>
              <span class="mag-stepper">
                <button data-act="preset-mag-delta" data-pid="${esc(p.id)}" data-d="-1" ${p.ammo <= MAG_ROUNDS ? 'disabled' : ''}>−1 夹</button>
                <b data-k="preset-mags-${esc(p.id)}">${mags} 夹（${p.ammo} 发）</b>
                <button data-act="preset-mag-delta" data-pid="${esc(p.id)}" data-d="1" ${p.ammo >= MAX_MAGS * MAG_ROUNDS ? 'disabled' : ''}>＋1 夹</button>
              </span>
              <span class="mag-presets">
                ${([2, 4, 6, 8] as const)
                  .map(
                    (mg) =>
                      `<button data-act="preset-ammo" data-pid="${esc(p.id)}" data-ammo="${mg * MAG_ROUNDS}" class="${p.ammo === mg * MAG_ROUNDS ? 'on' : ''}">${mg} 夹(${mg * MAG_ROUNDS})</button>`,
                  )
                  .join('')}
              </span>
              ${!p.isDefault ? `<button data-act="preset-delete" data-pid="${esc(p.id)}" class="protected">删除方案</button>` : ''}
            </div>
          </div>`
        : '';

      return `<div class="preset-pick-block" data-pick-block="${esc(p.id)}">
        <div class="preset-pick-row">
          <div>
            <b>${renderIcon(p.weapon === 'ak47' ? 'ak47' : 'pistol', p.name, 16)} ${esc(p.name)}</b>
            <span class="muted">（${wName}+${mags}夹/${p.ammo}发 · 装备够 ${info.maxSets} 人）</span>
          </div>
          <div class="row" style="margin:0">
            <button data-act="preset-toggle-edit" data-pid="${esc(p.id)}" class="btn-subtle" style="font-size:11.5px;padding:3px 8px">${expanded ? '收起方案' : !addCheck.canAdd && !cnt ? '查看缺口' : '改带弹'}</button>
            <button data-act="exp-preset-delta" data-pid="${esc(p.id)}" data-d="-1" ${cnt <= 0 ? 'disabled' : ''}>−</button>
            <b data-k="pick-${esc(p.id)}">${cnt}</b> 人
            <button data-act="exp-preset-delta" data-pid="${esc(p.id)}" data-d="1" ${!addCheck.canAdd ? 'disabled' : ''}>＋</button>
          </div>
        </div>
        ${
          !addCheck.canAdd && (mode === 'test' || expanded)
            ? `<div class="pick-shortage-line" data-k="pick-hint-${esc(p.id)}">
                <span class="warn">${esc(addCheck.reasonText)}</span>
                ${fixBtns.length ? `<span class="row" style="margin:0">${fixBtns.join('')}</span>` : ''}
              </div>`
            : ''
        }
        ${editDrawer}
      </div>`;
    })
    .join('');

  const targetMeta =
    tile.kind === 'tutorial_wreck'
      ? '安全首探 · 无战斗 · 10 秒必返'
      : tile.kind === 'resource_point' && tile.resourcePoint
        ? `2.5D 占领战 · 守军 ${tile.resourcePoint.garrisonAlive}/${tile.resourcePoint.garrisonMax}`
        : tile.kind === 'explore_spot' && tile.testQuota
          ? `普通探索点 · 剩余配额 ${totalQuotaRemaining(tile.testQuota)}/${totalQuotaInitial(tile.testQuota)}`
          : '';

  const ammoAdviceHtml = (() => {
    if (tile.kind !== 'resource_point' || !tile.resourcePoint || tile.resourcePoint.owner !== 'neutral') return '';
    const recMags = Math.max(2, Math.ceil(tile.resourcePoint.garrisonAlive / 2));
    const recRounds = recMags * MAG_ROUNDS;
    const underArmed = squad.some((u) => u.ammo < recRounds);
    if (squad.length > 0 && underArmed) {
      return `<div class="ammo-advice warn" data-k="dispatch-ammo-advice">
        <span>⚠ 建议携弹：当前守军 ${tile.resourcePoint.garrisonAlive} 只，建议单人 ≥ <b>${recMags} 夹（${recRounds} 发）</b>，可点上方「改带弹」直接调整</span>
      </div>`;
    }
    return `<div class="muted" data-k="dispatch-ammo-advice" style="margin-top:6px;font-size:12px">建议携弹：守军 ${tile.resourcePoint.garrisonAlive} 只，单人 ≥ ${recMags} 夹（${recRounds} 发）${squad.length > 0 ? ' · 已满足' : ''}</div>`;
  })();

  const newPresetHtml = showNewPresetForm
    ? `<div class="dispatch-new-preset" data-k="new-preset-form">
        <div class="row" style="margin:0">
          <input id="new-preset-name" type="text" placeholder="方案名称（如：重装步枪）" value="${esc(newPresetName)}" style="width:160px">
          <select id="new-preset-weapon">
            <option value="pistol" ${newPresetWeapon === 'pistol' ? 'selected' : ''}>手枪（一级手枪弹）</option>
            <option value="ak47" ${newPresetWeapon === 'ak47' ? 'selected' : ''}>AK-47（一级步枪弹）</option>
          </select>
          <span class="mag-stepper">
            <button data-act="new-preset-mag-delta" data-d="-1" ${newPresetAmmo <= MAG_ROUNDS ? 'disabled' : ''}>−1 夹</button>
            <b data-k="new-preset-mags">${Math.max(1, Math.round(newPresetAmmo / MAG_ROUNDS))} 夹（${newPresetAmmo} 发）</b>
            <button data-act="new-preset-mag-delta" data-d="1" ${newPresetAmmo >= MAX_MAGS * MAG_ROUNDS ? 'disabled' : ''}>＋1 夹</button>
          </span>
          <button data-act="preset-add" class="btn-primary">保存方案</button>
        </div>
      </div>`
    : '';

  return `<div class="modal" data-k="dispatch-prep-backdrop">
    <div class="dispatch-prep-modal" data-k="dispatch-prep-modal" data-target-tile="${esc(tile.id)}">
      <div class="dispatch-modal-head">
        <div>
          <h3>出征整备 · ${esc(tile.name)}</h3><p>每加一套装备就派出一名船员。点击「＋」选人，展开单套可调整带弹量和查看缺口。</p>
          <div class="muted" style="font-size:12.5px">${esc(targetMeta)}</div>
        </div>
        <button data-act="close-dispatch-modal" class="v17-popover-close" aria-label="关闭整备弹窗">✕</button>
      </div>

      <div class="dispatch-modal-stock">
        <span>待命雇佣工 <b data-k="modal-idle">${idle}</b> 人</span>
        <span>手枪 <b>${s.pistols}</b> 把</span>
        <span>AK-47 <b>${s.rifles}</b> 把</span>
        <span>手枪弹 <b>${s.ammo.pistol1}</b> 发</span>
        <span>步枪弹 <b>${s.ammo.rifle1}</b> 发</span>
        ${buyPopText ? `<span class="float-pop buy" data-k="buy-pop">${esc(buyPopText)}</span>` : ''}
      </div>

      <div class="row" style="justify-content:space-between;margin:8px 0 6px">
        <span class="muted">已选出征小队：<b>${squad.length}</b> 人（取消或切换目标不扣任何资源）</span>
        <div class="row" style="margin:0">
          ${idle < Math.max(1, squad.length) && prod > 0 ? '<button data-act="pull-worker">从产线抽调 1 人</button>' : ''}
          ${idle < Math.max(1, squad.length) ? `<button data-act="recruit" class="${recBlock ? '' : 'btn-primary'}" ${recBlock ? 'disabled' : ''}>就地招募（${ECONOMY.recruitFee} 金 / 每分钟工资 ${ECONOMY.wagePerWorkerPerMinute} 金）</button>` : ''}
          ${mode==='play'?'<button data-act="toggle-roster">逐人编队</button>':''}
          <button data-act="exp-quick-solo">单人手枪</button>
          <button data-act="exp-quick-pair">双人手枪+步枪</button>
          <button data-act="toggle-new-preset" class="${showNewPresetForm ? 'on' : ''}">${showNewPresetForm ? '收起新建' : '＋ 新建方案'}</button>
        </div>
      </div>

      ${newPresetHtml}
      <div class="dispatch-preset-list">${presetRows}</div>
      ${ammoAdviceHtml}
      ${pvExp.blockReason ? `<div class="warn" data-k="dispatch-block" style="margin-top:8px">${esc(pvExp.blockReason)}</div>` : '<div class="ok" data-k="loadout-status" style="margin-top:8px">配装就绪 · 仅点「最终确认出征」后扣减资源并锁定快照</div>'}

      <div class="dispatch-modal-foot">
        <button data-act="close-dispatch-modal">取消</button>
        <button data-act="confirm-dispatch" class="${pvExp.canDispatch ? 'btn-primary' : ''}" ${pvExp.canDispatch ? '' : 'disabled'}>最终确认出征 → ${esc(tile.name)}</button>
      </div>
    </div>
  </div>`;
}

function regionView(s: GameState): string {
  const tile = findTile(s.world, selectedTileId) ?? findTile(s.world, MAP_TILE_IDS.tutorialWreck) ?? s.world.tiles[0]!;
  const anchorById = new Map(SEA_CHART_ANCHORS.map((a) => [a.id, a]));
  const readiness = act.evaluateMapDispatchReadiness(s);

  const routeLinesHtml = SEA_CHART_ROUTES.map(([fromId, toId, color]) => {
    const a = anchorById.get(fromId);
    const b = anchorById.get(toId);
    if (!a || !b) return '';
    return `<line x1="${a.xPct}" y1="${a.yPct}" x2="${b.xPct}" y2="${b.yPct}" stroke="${color}" stroke-width="0.65" stroke-dasharray="1.8 1.4" opacity="0.82"/>`;
  }).join('');

  const markersHtml = SEA_CHART_ANCHORS.map((anchor) => {
    const t = findTile(s.world, anchor.id);
    if (!t) return '';
    const sel = t.id === tile.id ? 'selected' : '';
    let sub = '';
    if (t.kind === 'ark') sub = '方舟大本营';
    else if (t.kind === 'tutorial_wreck') sub = s.world.tutorialWreckClaimed ? '已回收' : '首探安全点';
    else if (t.kind === 'resource_point' && t.resourcePoint) {
      const rp = t.resourcePoint;
      const yTxt = rp.yieldMoneyPerMin > 0 ? `+${rp.yieldMaterialsPerMin}料+${rp.yieldMoneyPerMin}金` : `+${rp.yieldMaterialsPerMin}料/分`;
      sub = rp.owner === 'player' ? `已占领 ${yTxt}` : `守军 ${rp.garrisonAlive}/${rp.garrisonMax}`;
    } else if (t.kind === 'explore_spot' && t.testQuota) {
      if (s.expedition?.targetTileId === t.id) {
        sub = `在途 ${Math.ceil(s.expedition.remainingMs / 1000)}s`;
      } else {
        sub = isExploreSpotClosed(t)
          ? '配额已空'
          : `配额 ${totalQuotaRemaining(t.testQuota)}/${totalQuotaInitial(t.testQuota)}${s.autoLoopExplore[t.id] ? ' ↻' : ''}`;
      }
    }
    const expPct =
      s.expedition?.targetTileId === t.id && s.expedition.durationMs > 0
        ? Math.min(100, Math.round(((s.expedition.durationMs - s.expedition.remainingMs) / s.expedition.durationMs) * 100))
        : null;
    const isTargetInTransit = s.expedition?.targetTileId === t.id || s.activeBattle?.targetTileId === t.id;
    const ownedCls = t.resourcePoint?.owner === 'player' ? 'owned' : '';
    const closedCls = isExploreSpotClosed(t) || (t.kind === 'tutorial_wreck' && s.world.tutorialWreckClaimed) ? 'completed' : '';
    const iconSlot: IconSlot =
      t.id === MAP_TILE_IDS.exploreSouth ? 'tutorial_wreck' :
      t.id === MAP_TILE_IDS.lighthouseOutpost
        ? 'map_lighthouse'
        : t.id === MAP_TILE_IDS.oilTankerWreck
          ? 'map_oil_tanker'
          : t.kind;
    const diffBadge =
      t.kind === 'resource_point' && t.resourcePoint && t.resourcePoint.owner !== 'player'
        ? `<span class="chart-node-tag">${t.resourcePoint.garrisonAlive}/${t.resourcePoint.garrisonMax}守</span>`
        : t.resourcePoint?.owner === 'player'
          ? '<span class="chart-node-tag owned">我方</span>'
          : isTargetInTransit
            ? '<span class="chart-node-tag transit">在途</span>'
            : '';

    return `<button class="chart-node ${t.kind} ${ownedCls} ${closedCls} ${sel}${pulseCls(`tile-${t.id}`)}" data-act="select-tile" data-tile="${t.id}" style="left:${anchor.xPct}%;top:${anchor.yPct}%" aria-pressed="${t.id === tile.id}">
      <span class="chart-node-pin" aria-hidden="true">${renderIcon(iconSlot, t.name, 44)}</span>
      <span class="chart-node-label">
        <b>${esc(t.name)}</b>
        <small>${esc(sub)}</small>
      </span>
      ${diffBadge}
      ${expPct !== null ? `<span class="tile-prog-bar"><i style="width:${expPct}%"></i></span>` : ''}
    </button>`;
  }).join('');

  let intelDetail = '';
  let canOpenDispatch = false;
  let dispatchDisabledReason = '';
  if (tile.kind === 'ark') {
    intelDetail = '<p class="muted">方舟大本营：经营与出航起点，不可被攻占。点击海图上的其他地标查看详情并发起出征。</p>';
  } else if (tile.kind === 'tutorial_wreck') {
    canOpenDispatch = true;
    intelDetail = `
      <p><b>近海漂浮残骸</b>（首探安全点 · 无战斗、不扣配额）· <span data-k="wreck-claimed" class="${s.world.tutorialWreckClaimed ? 'muted' : 'ok'}">${s.world.tutorialWreckClaimed ? '已领取' : '未领取'}</span></p>
      <p class="muted">首次搜救可找到整备台图纸。其他地点收获不同，可能只带回原料。</p>`;
  } else if (tile.kind === 'resource_point' && tile.resourcePoint) {
    const rp = tile.resourcePoint;
    const nextSec =
      rp.owner === 'player' && rp.lastYieldClockMs !== null
        ? Math.max(1, Math.ceil((rp.lastYieldClockMs + MINUTE_MS - s.clockMs) / 1000))
        : null;
    const regenRemMs = rp.garrisonAlive < rp.garrisonMax ? BATTLE.garrisonRegenIntervalMs - rp.garrisonRegenMs : 0;
    const yieldStr = rp.yieldMoneyPerMin > 0 ? `+${rp.yieldMaterialsPerMin} 料 +${rp.yieldMoneyPerMin} 金/分` : `+${rp.yieldMaterialsPerMin} 料/分`;
    canOpenDispatch = rp.owner === 'neutral';
    intelDetail = `
      <p><b>状态：</b><span data-k="yard-owner" class="${rp.owner === 'player' ? 'ok' : ''}">${rp.owner === 'player' ? `我方已占领（${yieldStr}）` : `中立 · 2.5D 占领战（占领产出 ${yieldStr}）`}</span>${nextSec !== null ? ` · 下次入仓 ${nextSec}s` : ''}</p>
      ${
        rp.owner === 'neutral'
          ? `<div class="row" style="margin:6px 0">
              <span>守军兵力：</span>
              ${garrisonBarHtml(rp.patrolAlive, rp.nestAlive, rp.patrolMax, rp.nestMax)}
              <b data-k="node-garrison">${rp.garrisonAlive}/${rp.garrisonMax}</b>
              <span class="muted">（巡逻 ${rp.patrolAlive} + 巢穴 ${rp.nestAlive}）</span>
            </div>
            ${
              rp.garrisonAlive < rp.garrisonMax
                ? `<div class="muted" data-k="garrison-regen">每小时恢复 1 只（先补巢穴再补巡逻）· 距恢复 +1 只：<b>${fmtCountdown(regenRemMs)}</b></div>`
                : '<div class="muted">守军满编（正式撤退/战败持久化保留击杀进度；强退严格回滚）。</div>'
            }`
          : `<p class="ok">该资源点已稳定供给（${yieldStr}），无需重复出征。</p>`
      }`;
  } else if (tile.kind === 'explore_spot' && tile.testQuota) {
    const q = tile.testQuota;
    const rem = totalQuotaRemaining(q);
    const closed = isExploreSpotClosed(tile);
    canOpenDispatch = !closed;
    if (closed) dispatchDisabledReason = '该探索点配额已耗尽并关闭';
    const rows = (Object.keys(q.remaining) as Array<keyof typeof q.remaining>)
      .map((g) => `<tr><td>${LOOT_GRADE_NAMES[g]}</td><td data-k="quota-${g}">${q.remaining[g]} / ${q.initial[g]}</td></tr>`)
      .join('');
    const loopOn = Boolean(s.autoLoopExplore[tile.id]);
    const loopStats = s.autoLoopStats && s.autoLoopStats.tileId === tile.id ? s.autoLoopStats : null;
    intelDetail = `
      <p><b>普通探索点</b> <span class="badge info">剩余搜寻量</span> ${closed ? '<span class="badge warn" data-k="spot-closed">已关闭</span>' : '<span class="badge ok">可探索</span>'}</p>
      <p class="muted">${esc(q.label)} · 总剩余：<b data-k="quota-total">${rem}</b> / ${totalQuotaInitial(q)}</p>
      <div class="row" style="margin:6px 0">
        <label><input type="checkbox" data-auto-loop="${tile.id}" ${loopOn ? 'checked' : ''} ${closed ? 'disabled' : ''}> 自动循环探索（返航后满足条件自动再出发，配额归零自动停）</label>
      </div>
      ${loopStats ? `<div class="ok" style="font-size:12.5px">本轮循环已完成 ${loopStats.runs} 轮 · 原料 +${loopStats.materials}${loopStats.items.length ? ` · 道具：${esc(loopStats.items.join('、'))}` : ''}</div>` : ''}
      <table><tr><th>物资品级</th><th>剩余 / 初始</th></tr>${rows}</table>`;
  } else {
    intelDetail = '<p class="muted">未探索迷雾海域，暂不可派遣。</p>';
  }

  let dispatchCard = '';
  if (s.activeBattle) {
    dispatchCard = `
      <section class="panel" data-k="expedition-active">
        <h3>${esc(s.activeBattle.targetName)} 2.5D 占领战进行中</h3>
        <div class="muted">请在上方 2.5D 战场指挥小队；出发后快照已锁定。</div>
        <div class="row">
          <button data-act="exp-reinforce" class="protected">尝试增援（已锁定）</button>
          <button data-act="exp-recall" class="protected">尝试中途调回（已锁定）</button>
        </div>
      </section>`;
  } else if (s.expedition) {
    const exp = s.expedition;
    const pct = exp.durationMs > 0 ? Math.min(100, Math.round(((exp.durationMs - exp.remainingMs) / exp.durationMs) * 100)) : 100;
    const expTile = findTile(s.world, exp.targetTileId);
    const isSpot = expTile?.kind === 'explore_spot';
    dispatchCard = `
      <section class="panel" data-k="expedition-active">
        <h3>小队搜救中</h3>
        <div class="row">
          <span>目标：<b>${esc(exp.targetName)}</b></span>
          <span>出征人数：<b data-k="exp-workers">${exp.snapshot.workers}</b> 人</span>
          <span>剩余倒计时：<b data-k="exp-rem">${Math.ceil(exp.remainingMs / 1000)}</b> 秒（${pct}%）</span>
        </div>
        <div class="exp-prog-bar"><div class="exp-prog-fill" style="width:${pct}%"></div></div>
        ${isSpot ? `<div class="row"><label><input type="checkbox" data-auto-loop="${exp.targetTileId}" ${s.autoLoopExplore[exp.targetTileId] ? 'checked' : ''}> 自动循环探索</label></div>` : ''}
        <p class="muted">返航后打开物资箱，查看带回的物品。连续搜救在结束后统一清点。</p>
      </section>`;
  } else if (tile.kind !== 'ark' && tile.kind !== 'fog') {
    dispatchCard = `
      <section class="panel" data-panel="dispatch-card">
        <h3>出征行动 · ${esc(tile.name)}</h3>
        <div class="${readiness.ready ? 'ok' : 'warn'}" data-k="region-readiness" style="font-size:13px;margin-bottom:8px">
          ${tile.kind === 'tutorial_wreck' && !s.world.tutorialWreckClaimed ? '首航需 1 名船员、1 把手枪和一份手枪弹。' : esc(readiness.summary)}
        </div>
        ${dispatchDisabledReason ? `<div class="warn" style="font-size:12.5px;margin-bottom:8px">${esc(dispatchDisabledReason)}</div>` : ''}
        <div class="row" style="margin:0;justify-content:space-between">
          <span class="muted" style="font-size:12px">先选人、配武器，确认后才出发。</span>
          <button data-act="open-dispatch-modal" data-tile="${esc(tile.id)}" class="${canOpenDispatch ? 'btn-primary' : ''}" ${canOpenDispatch ? '' : 'disabled'}>出征 → ${esc(tile.name)}</button>
        </div>
      </section>`;
  }

  return `
    ${lastFind && !found ? `<div class="find-summary"><strong>最近一次返航</strong>　${esc(lastFind)} <button data-act="dismiss-find">收起</button></div>` : ''}
    <div class="region-layout">
      <section class="panel region-chart-panel">
        <div class="row" style="justify-content:space-between;margin:0 0 8px">
          <h3 style="margin:0">${renderIcon('ark', '近海实景海图', 22)} 近海航线</h3>
          <span class="muted" style="font-size:12px">点击地标查看情报 → 点「出征」打开专属整备弹窗</span>
        </div>
        <div class="coastal-chart-stage" data-scene="coastal-chart" data-k="sea-chart" >${seaBed(SEA_CHART_ANCHORS)}
          <svg class="route-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            ${routeLinesHtml}
          </svg>
          <div class="chart-markers" data-k="map-grid">${markersHtml}</div>
        </div>
      </section>
      <div>
        <section class="panel" data-panel="tile-intel">
          <h3>${renderIcon(tile.kind, tile.name, 22)} ${esc(tile.name)}</h3>
          ${intelDetail}
        </section>
        ${dispatchCard}
      </div>
    </div>`;
}

// ---------- 弹窗与页脚 ----------

function battleSettlementView(res: BattleSettlement): string {
  const title = res.outcome === 'victory' ? '占领胜利' : res.outcome === 'retreat' ? '战术撤退' : '全员战败';
  return `<div class="modal"><div data-k="battle-settlement">
    <div class="settlement-stamp ${res.outcome}">${title} · ${esc(res.targetName)}</div>
    <div class="settlement-grid">
      <div class="settlement-stat">
        <span class="label">击杀守军</span>
        <span class="val" data-k="settle-kills">${res.enemiesKilled} 只</span>
      </div>
      <div class="settlement-stat">
        <span class="label">小队伤亡</span>
        <span class="val">存活 ${res.survivors} / 阵亡 ${res.casualties}</span>
      </div>
      <div class="settlement-stat">
        <span class="label">节点残余守军</span>
        <span class="val" data-k="settle-rem-garrison">${res.capturedControl ? `0 / ${res.garrisonMax}（已占领）` : `${res.remainingGarrison} / ${res.garrisonMax}`}</span>
      </div>
      <div class="settlement-stat">
        <span class="label">弹药消耗</span>
        <span class="val">手枪弹 ${res.ammoSpent.pistol1} · 步枪弹 ${res.ammoSpent.rifle1}</span>
      </div>
      <div class="settlement-stat" style="grid-column:1 / -1">
        ${cargoView(res.lootGranted,revealed,false,true)}
        <span class="badge">回收枪械　手枪 ${res.recoveredPistols} · AK-47 ${res.recoveredRifles}</span>
      </div>
    </div>
    ${res.capturedControl ? (() => {
      const m = res.yieldMaterialsPerMin ?? 3;
      const g = res.yieldMoneyPerMin ?? 0;
      const yText = g > 0 ? `每满 1 分钟自动产出 ${m} 份子弹原料 + ${g} 金` : `每满 1 分钟自动入仓 ${m} 份子弹原料`;
      return `<div class="ok" data-k="settle-control">已取得${esc(res.targetName)}控制权：${yText}</div>`;
    })() : ''}
    ${res.mechanicLeveledUp ? `<div class="ok" data-k="settle-levelup" style="margin-top:4px">机械师晋升至 ${LEVEL_ROMAN[res.mechanicLevelTo ?? 3]} 级，雇佣人力上限 ${res.workerCapFrom ?? 8} → ${res.workerCapTo ?? 12}！</div>` : ''}
    <div class="row" style="margin-top:12px"><button data-act="close-settlement" class="btn-primary">确认并返回</button></div>
  </div></div>`;
}

function ledgerView(): string {
  if (!ledger.length) return '<section class="panel"><h3>结算记录（本次打开）</h3><p class="muted">暂无记录</p></section>';
  return `<section class="panel"><h3>结算记录（本次打开）</h3><div class="muted" data-k="ledger">${ledger.map(esc).join('<br>')}</div></section>`;
}

function footer(): string {
  return `
    <footer class="row muted" style="margin-top:16px">
      <span>版本 ${esc(BUILD)}</span>
      ${mode === 'play' ? '<button data-act="mode-test">验收测试存档</button>' : ''}
      ${
        state
          ? confirmingReset
            ? `<span class="warn">确定清除${mode === 'test' ? '测试' : '正式'}存档？</span><button data-act="reset-yes">确定清除</button><button data-act="reset-no">取消</button>`
            : `<button data-act="reset">${mode === 'test' ? '清除测试存档' : '重新开始（清除正式存档）'}</button>`
          : ''
      }
    </footer>`;
}

function fmtOfflineDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs >= 3_600_000) {
    return `${(safeMs / 3_600_000).toFixed(1)} 小时`;
  }
  if (safeMs >= 60_000) {
    const mins = safeMs / 60_000;
    return mins >= 10 ? `${Math.round(mins)} 分钟` : `${mins.toFixed(1)} 分钟`;
  }
  return `${Math.max(1, Math.round(safeMs / 1000))} 秒`;
}

function billDetails(r: Report): string {
  const alerts: string[] = [];
  if (r.debtAdded > 0) alerts.push(`新增欠薪 ${fmtNum(r.debtAdded)} 金`);
  if (r.dismissedIdle + r.dismissedProduction > 0) {
    alerts.push(`因欠薪遣散：待命 ${r.dismissedIdle} 人、制造 ${r.dismissedProduction} 人`);
  }
  const uniqueStopReasons = Array.from(new Set(r.stopReasons));
  if (uniqueStopReasons.length > 0) alerts.push(`停工原因：${uniqueStopReasons.join('；')}`);

  const incomeRows: Array<{ label: string; val: number; sub?: string }> = [
    { label: '自动卖弹收入', val: r.autoSoldIncome, sub: r.autoSoldIncome > 0 ? `${fmtNum(r.autoSoldBatches.pistol1 + r.autoSoldBatches.rifle1)} 批` : undefined },
    { label: '核心技师代加工', val: r.contractIncome, sub: r.contractsCompleted > 0 ? `${fmtNum(r.contractsCompleted)} 单` : undefined },
    { label: '资源点金币产出', val: r.resourceMoneyGained },
    { label: '启动任务奖励', val: r.taskRewardIncome },
  ];
  const expenseRows: Array<{ label: string; val: number; sub?: string }> = [
    { label: '自动买料支出', val: r.autoSpentMoney, sub: r.autoBoughtMaterials > 0 ? `${fmtNum(r.autoBoughtMaterials)} 份原料` : undefined },
    { label: '雇佣工资实付', val: r.wagesPaid, sub: r.wagesDue > r.wagesPaid ? `应付 ${fmtNum(r.wagesDue)} 金` : undefined },
  ];
  const activeIncomeRows = incomeRows.filter((x) => x.val > 0);
  const activeExpenseRows = expenseRows.filter((x) => x.val > 0);

  const ammoRows: string[] = [];
  for (const [rec, name] of [['pistol1', '一级手枪弹'], ['rifle1', '一级步枪弹']] as const) {
    const prodN = r.ammoProduced[rec];
    const soldN = r.autoSoldRounds[rec];
    const deltaN = r.endAmmo[rec] - r.startAmmo[rec];
    const batchesN = r.batchesCompletedByRecipe?.[rec] ?? 0;
    if (prodN === 0 && soldN === 0 && deltaN === 0 && batchesN === 0) continue;
    ammoRows.push(`<tr>
      <td>${name}</td>
      <td class="num">${fmtNum(batchesN)} 批</td>
      <td class="num">+${fmtNum(prodN)} 发</td>
      <td class="num">−${fmtNum(soldN)} 发</td>
      <td class="num ${deltaN >= 0 ? 'ok' : 'warn'}">${fmtSigned(deltaN)} 发</td>
    </tr>`);
  }

  const pressStateMeta = {
    running: ['运转中', 'ok'],
    waiting: ['正常等料', 'muted'],
    short_no_autobuy: ['返回时缺料（未开买料）', 'warn'],
    short_no_money: ['返回时缺料（余额不足）', 'warn'],
    unconnected: ['未连通', 'warn'],
    unstaffed: ['无人值守', 'warn'],
    no_recipe: ['未选配方', 'warn'],
  };
  const pressRows = (r.pressReturnStatuses ?? []).map((st) => {
    const [label, cls] = pressStateMeta[st.state] ?? [st.state, 'muted'];
    const rec = st.recipe === 'rifle1' ? '步枪弹' : '手枪弹';
    return `<li data-k="off-press-row" data-cell="${esc(st.cellId)}"><span>(${esc(st.coord)}) ${rec} · 自动买料：${st.autoBuyMaterials ? '开' : '关'}</span><span class="${cls}">${label}</span></li>`;
  });

  const filteredEvents = r.events.filter((e) => !e.includes('周期产出')).slice(-8);

  return `    ${
      ammoRows.length > 0
        ? `<div class="off-ammo-sec" data-k="off-ammo-summary">
            <div class="muted" style="font-size:11.5px;margin-bottom:4px">离线实际产销（按弹种汇总，不按台位拆分；自动直售不入库）</div>
            <table class="off-ammo-table">
              <tr><th>弹种</th><th class="num">完工批数</th><th class="num">生产</th><th class="num">直售</th><th class="num">净入库</th></tr>
              ${ammoRows.join('')}
            </table>
          </div>`
        : ''
    }
    ${
      pressRows.length > 0
        ? `<div class="off-ammo-sec off-press-sec" data-k="off-press-status">
            <div class="muted" style="font-size:11.5px;margin-bottom:4px">返回时各台状态（仅反映此刻状态，不含逐台产量）</div>
            <ul class="off-press-list">${pressRows.join('')}</ul>
          </div>`
        : ''
    }
    ${
      alerts.length > 0
        ? `<div class="off-alerts" data-k="off-alerts">${alerts.map((a) => `<div>⚠ ${esc(a)}</div>`).join('')}</div>`
        : ''
    }

    <details class="off-more">
      <summary>明细（交易、资源与结算记录）</summary>
      ${
        r.resourceMaterialsGained > 0
          ? `<div class="off-sec" data-k="off-rp-summary" style="display:flex;justify-content:space-between;align-items:center;padding:7px 10px;border:1px solid #4a5b56;border-radius:6px;background:rgba(18,27,29,0.72);margin:6px 0;font-size:12.5px">
              <span>资源点原料产出</span>
              <b class="ok">原料 +${fmtNum(r.resourceMaterialsGained)} 份</b>
            </div>`
          : ''
      }
      <div class="off-sec bill-lines" data-k="cash-lines">
        <strong>金币收支明细</strong>
        <table>${[...activeIncomeRows, ...activeExpenseRows].map(x => {
          const gain = activeIncomeRows.includes(x);
          return `<tr><td>${x.label} ${x.sub ? `<small>${x.sub}</small>` : ''}</td><td class="num ${gain ? 'ok':'warn'}">${gain?'+':'−'}${fmtNum(x.val)} 金</td></tr>`;
        }).join('') || '<tr><td>本次没有金币收支</td></tr>'}</table>
      </div>
      <table style="margin-top:6px">
        ${
          r.resourceMaterialsGained > 0
            ? r.materialsUsed > 0 || r.materialsGained !== r.resourceMaterialsGained
              ? `<tr><td>总原料消耗／入库</td><td class="num" data-k="off-rp-mat">−${fmtNum(r.materialsUsed)}／+${fmtNum(r.materialsGained)} 份</td></tr>`
              : ''
            : `<tr><td>总原料消耗／入库</td><td class="num" data-k="off-rp-mat">−${fmtNum(r.materialsUsed)}／+${fmtNum(r.materialsGained)} 份</td></tr>`
        }
        <tr><td>工资应付／实付</td><td class="num" data-k="off-wages">${fmtNum(r.wagesDue)}／${fmtNum(r.wagesPaid)} 金</td></tr>
        <tr><td>新增欠薪</td><td class="num ${r.debtAdded ? 'warn' : ''}" data-k="off-debt">${fmtNum(r.debtAdded)} 金</td></tr>
        <tr><td>遣散人数</td><td class="num">待命 ${r.dismissedIdle} 人 · 制造 ${r.dismissedProduction} 人</td></tr>
        ${uniqueStopReasons.length === 0 ? '<tr><td>停工原因</td><td class="num">无停工</td></tr>' : ''}
      </table>
      <p class="muted" style="font-size:11.5px;margin:6px 0 0">离线最多结算 8 小时，同刻先收后付。自动直售批次不入库，未售弹药入库保存不折现金币。</p>
      ${filteredEvents.length ? `<p class="muted" style="font-size:11.5px;margin:6px 0 0">${filteredEvents.map(esc).join('<br>')}</p>` : ''}
    </details>

`;
}

function offlineView(r: Report): string {
  const durationText = r.cappedByOfflineLimit
    ? `实际离开 ${fmtOfflineDuration(r.rawGapMs)}，已按 8 小时上限结算`
    : `实际离开 ${fmtOfflineDuration(r.rawGapMs)}`;

  const frozen = r.offlineFrozenForLoss;
  const income = frozen ? 0 : r.autoSoldIncome + r.contractIncome + r.resourceMoneyGained + r.taskRewardIncome;
  const expense = frozen ? 0 : r.autoSpentMoney + r.wagesPaid;
  const netGold = frozen ? 0 : income - expense;
  const ammoTotal = frozen ? 0 : (r.ammoProduced.pistol1 ?? 0) + (r.ammoProduced.rifle1 ?? 0);
  return `<div class="modal"><div data-k="offline-bill" class="off-modal" role="dialog" aria-labelledby="bill-title">
    <div class="bill-heading"><h3 id="bill-title">离线账单</h3><span data-k="off-duration">${esc(durationText)}</span></div>
    <div class="off-two-cards" data-k="off-two-cards">
      <div class="off-card ${netGold > 0 ? 'income' : netGold < 0 ? 'expense' : ''}" data-k="off-net-card">
        <div class="off-card-head"><span>金币收支</span><b class="${netGold > 0 ? 'ok' : netGold < 0 ? 'bad' : 'muted'}" data-k="off-net-gold">${fmtSigned(netGold)} 金</b></div>
      </div>
      <div class="off-card ammo" data-k="off-ammo-card">
        <div class="off-card-head"><span>弹药产量</span><b class="${ammoTotal > 0 ? 'ok' : 'muted'}" data-k="off-ammo-total">${fmtNum(ammoTotal)} 发</b></div>
      </div>
    </div>
    ${frozen ? '<p class="warn" data-k="offline-frozen-msg">预计亏损或余额不足，已暂停本次离线结算。没有扣款。</p>' : ''}
    ${frozen ? `<p class="warn">${esc(r.stopReasons.join(' · '))}</p><p>可开启自动卖弹或减少闲置人手，再检查收支。</p>` : billDetails(r)}
    <button data-act="close-offline" class="btn-primary">继续经营</button>
  </div></div>`;
}

// ---------- 事件 ----------

app.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (ammoBreakdownOpen && !target.closest('[data-k="ammo-dropdown-wrap"]')) {
    ammoBreakdownOpen = false;
    render();
  }
  if (dispatchModalTileId && target.dataset.k === 'dispatch-prep-backdrop') {
    dispatchModalTileId = null;
    expeditionPresetCounts = {};
    render();
    return;
  }
  const taskFoldSummary = target.closest('[data-act="toggle-task-done-fold"]');
  if (taskFoldSummary) {
    e.preventDefault();
    taskDoneFoldOpen = !taskDoneFoldOpen;
    render();
    return;
  }
  const b = target.closest('button');
  if (b && !b.disabled) onClick(b);
});
app.addEventListener('input', (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === 'repay') {
    repayInput = Number(t.value) || null;
  } else if (t.id === 'new-preset-name') {
    newPresetName = t.value;
  } else if (t.id === 'new-preset-ammo') {
    newPresetAmmo = Math.max(1, Math.floor(Number(t.value) || 12));
  } else if (t.dataset.presetAmmoInput) {
    const pid = t.dataset.presetAmmoInput;
    const v = Math.floor(Number(t.value) || 0);
    if (state && v > 0) {
      act.updateLoadoutPreset(state, pid, { ammo: v });
      persist();
      render();
    }
  }
});
app.addEventListener('change', (e) => {
  const t = e.target as HTMLInputElement | HTMLSelectElement;
  if (t.id === 'new-preset-weapon') {
    newPresetWeapon = t.value as WeaponId;
  } else if (t.dataset.autoBuy && state) {
    const lid = t.dataset.autoBuy;
    run((s) => act.setLineAutomation(s, lid, { autoBuyMaterials: (t as HTMLInputElement).checked }));
  } else if (t.dataset.autoSell && state) {
    const lid = t.dataset.autoSell;
    run((s) => act.setLineAutomation(s, lid, { autoSellAmmo: (t as HTMLInputElement).checked }));
  } else if (t.dataset.pressAutoBuy && state) {
    const pid = t.dataset.pressAutoBuy;
    run((s) => act.setPressAutomation(s, pid, { autoBuyMaterials: (t as HTMLInputElement).checked }));
  } else if (t.dataset.wsAutoMaster && state) {
    const sum = getPressAutomationSummary(state.workshop);
    const turnOn = sum.state !== 'on';
    run((s) => {
      let count = 0;
      for (const [cid, cell] of Object.entries(s.workshop.layout)) {
        if (cell.type !== 'press') continue;
        act.setPressAutomation(s, cid, { autoBuyMaterials: turnOn, autoSellAmmo: turnOn });
        count++;
      }
      if (count === 0) return { ok: false, reason: '工坊内尚未布置加工台' };
      wsNotice = turnOn
        ? `已为 ${count} 台加工台开启自动买料与自动卖弹`
        : `已关闭全部 ${count} 台加工台的自动买料与自动卖弹（在制批次照常完工）`;
      return { ok: true };
    });
  } else if (t.dataset.pressAutoSell && state) {
    const pid = t.dataset.pressAutoSell;
    run((s) => act.setPressAutomation(s, pid, { autoSellAmmo: (t as HTMLInputElement).checked }));
  } else if ((t.dataset.topContract || t.dataset.wsContract) && state) {
    run((s) => act.toggleCaptainContract(s, (t as HTMLInputElement).checked));
  } else if (t.dataset.autoLoop && state) {
    const tid = t.dataset.autoLoop;
    run((s) => act.setAutoLoopExplore(s, tid, (t as HTMLInputElement).checked));
  }
});

app.addEventListener('pointerover', (e) => {
  const cellBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ws-cell]');
  if (!cellBtn || !wsTool || !state) return;
  const id = cellBtn.dataset.wsCell!;
  if (state.workshop.layout[id]) return;
  const pr = cellBtn.querySelector('.ws-preview');
  if (pr) {
    pr.innerHTML = v17MachineSpriteHtml(wsTool, wsDir, true) + (wsTool === 'bin' ? '' : `<span class="v17-dir-pill" style="opacity:1">${DIR_ARROWS[wsDir]}</span>`);
  }
});
app.addEventListener('pointerout', (e) => {
  const cellBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ws-cell]');
  if (!cellBtn || cellBtn.contains(e.relatedTarget as Node | null)) return;
  const pr = cellBtn.querySelector('.ws-preview');
  if (pr) pr.innerHTML = '';
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (dispatchModalTileId) {
      dispatchModalTileId = null;
      expeditionPresetCounts = {};
      render();
      return;
    }
    if (ammoBreakdownOpen) {
      ammoBreakdownOpen = false;
      render();
      return;
    }
  }
  if (!state || !isInProductionBay() || state.activeBattle) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.key === 'Escape') {
    wsTool = null;
    wsMoving = null;
    wsSelected = null;
    wsQuickBuildCell = null;
    wsDragFrom = null;
    wsDragOver = null;
    wsNotice = '已取消当前操作';
    render();
  } else if (e.key.toLowerCase() === 'r') {
    if (wsTool && wsTool !== 'bin') {
      wsDir = ((wsDir + 1) % 4) as Dir;
      wsNotice = `候选设备已转向${DIR_NAMES[wsDir]}`;
      render();
    } else if (wsSelected && state.workshop.layout[wsSelected]) {
      const id = wsSelected;
      run((s) => {
        const res = act.rotateWorkshopCell(s, id);
        if (res.ok) wsNotice = res.message;
        return res;
      });
    }
  }
});
app.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !state || !isInProductionBay() || state.activeBattle) return;
  if (wsTool || cue?.slot) return;
  const cellBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ws-cell]');
  if (!cellBtn) return;
  const cid = cellBtn.dataset.wsCell!;
  if (!state.workshop.layout[cid]) return;
  wsDragFrom = cid;
  wsDragOver = null;
  wsDragMoved = false;
  cellBtn.classList.add('drag-src');
  app.querySelector('[data-k="ws-board"]')?.classList.add('build');
});
window.addEventListener('pointermove', (e) => {
  if (!wsDragFrom || !state) return;
  const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
  const targetBtn = el?.closest<HTMLButtonElement>('[data-ws-cell]') ?? null;
  const targetId = targetBtn?.dataset.wsCell ?? null;
  if (targetId === wsDragOver) return;
  if (wsDragOver) {
    const prevEl = app.querySelector<HTMLButtonElement>(`[data-ws-cell="${wsDragOver}"]`);
    prevEl?.classList.remove('drag-over');
    const pr = prevEl?.querySelector('.ws-preview');
    if (pr) pr.innerHTML = '';
  }
  wsDragOver = null;
  if (targetId && targetId !== wsDragFrom && !state.workshop.layout[targetId]) {
    wsDragOver = targetId;
    wsDragMoved = true;
    targetBtn!.classList.add('drag-over');
    const srcCell = state.workshop.layout[wsDragFrom];
    const pr = targetBtn!.querySelector('.ws-preview');
    if (srcCell && pr) {
      pr.innerHTML =
        v17MachineSpriteHtml(srcCell.type, srcCell.dir, true) +
        (srcCell.type === 'bin' ? '' : `<span class="v17-dir-pill" style="opacity:1">${DIR_ARROWS[srcCell.dir]}</span>`);
    }
  }
});
app.addEventListener('contextmenu', (e) => {
  if (!state || !isInProductionBay() || state.activeBattle) return;
  const inWorkshop = Boolean((e.target as HTMLElement).closest('[data-scene="workshop"]'));
  if (!inWorkshop && !wsDragFrom && !wsTool && !wsQuickBuildCell) return;
  e.preventDefault();
  if (cue?.slot) return;
  if (wsDragFrom || wsTool || wsMoving || wsQuickBuildCell) {
    wsDragFrom = null;
    wsDragOver = null;
    wsDragMoved = false;
    wsTool = null;
    wsMoving = null;
    wsQuickBuildCell = null;
    wsNotice = '已取消当前操作';
    render();
    return;
  }
  const cellBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-ws-cell]');
  if (cellBtn) {
    const cid = cellBtn.dataset.wsCell!;
    if (state.workshop.layout[cid]) {
      run((s) => {
        const res = act.rotateWorkshopCell(s, cid);
        if (res.ok) wsNotice = res.message;
        return res;
      });
    }
  }
});
window.addEventListener('pointerdown', () => (pointerHeld = true));
window.addEventListener('pointerup', () => {
  if (wsDragFrom && state) {
    const fromId = wsDragFrom;
    const toId = wsDragOver;
    const moved = wsDragMoved;
    wsDragFrom = null;
    wsDragOver = null;
    wsDragMoved = false;
    if (moved && toId && toId !== fromId && !state.workshop.layout[toId]) {
      const src = state.workshop.layout[fromId];
      if (src) {
        wsSuppressNextClick = true;
        wsSelected = null;
        wsQuickBuildCell = null;
        run((s) => {
          const res = act.placeWorkshopCell(s, toId, src.type, src.dir, fromId);
          if (res.ok) wsNotice = `已将${WORKSHOP_TILE_META[src.type].name}拖动至新仓位`;
          return res;
        });
      }
    } else {
      app.querySelectorAll('.v17-slot.drag-src,.v17-slot.drag-over').forEach((el) => {
        el.classList.remove('drag-src', 'drag-over');
      });
      if (!wsBuildMode && !wsTool) app.querySelector('[data-k="ws-board"]')?.classList.remove('build');
    }
  }
  setTimeout(() => {
    pointerHeld = false;
    wsSuppressNextClick = false;
  }, 0);
});
window.addEventListener('pointercancel', () => {
  wsDragFrom = null;
  wsDragOver = null;
  wsDragMoved = false;
  pointerHeld = false;
});

function onClick(b: HTMLButtonElement): void {
  const d = b.dataset;
  // V0.1.9 (#49-8275655323): 已解除固定格位锁定，玩家可自由选格与建造。
  if (d.tab) {
    const nextTab = d.tab as Tab;
    if (nextTab === 'workshop' && tab === 'workshop') {
      workshopSub = 'deck';
    }
    tab = nextTab;
    render();
    return;
  }
  if (d.deckHot) {
    const hot = d.deckHot as DeckHotspotId;
    if (hot === 'research') {
      tab = 'research';
    } else {
      tab = 'workshop';
      workshopSub = hot;
    }
    render();
    return;
  }
  if (d.techIdx !== undefined) {
    selectedTechIdx = Number(d.techIdx) || 0;
    render();
    return;
  }
  if (d.mkSub) {
    marketSubTab = d.mkSub as 'goods' | 'workbench';
    render();
    return;
  }
  if (d.mkFilter) {
    marketFilter = d.mkFilter as 'all' | 'ammo_mat' | 'weapon_part' | 'bp';
    render();
    return;
  }
  if (d.wsPopClose) {
    wsSelected = null;
    wsQuickBuildCell = null;
    render();
    return;
  }
  if (d.wsQuickPlace && wsQuickBuildCell && state) {
    const cid = wsQuickBuildCell;
    const kind = d.wsQuickPlace as WorkshopTileType;
    wsQuickBuildCell = null;
    run((s) => {
      const res = act.placeWorkshopCell(s, cid, kind, wsDir, null);
      if (res.ok) {
        wsNotice = res.message;
        wsSelected = kind === 'press' || kind === 'loader' ? cid : null;
      }
      return res;
    });
    return;
  }
  if (d.wsQuickStaff && state) {
    const id = d.wsQuickStaff;
    const delta = Number(d.delta);
    run((s) => {
      const res = act.adjustMachineStaff(s, id, delta);
      if (res.ok) wsNotice = res.message;
      return res;
    });
    return;
  }
  if (d.wsStaffDelta && wsSelected && state) {
    const id = wsSelected;
    const delta = Number(d.wsStaffDelta);
    run((s) => {
      const res = act.adjustMachineStaff(s, id, delta);
      if (res.ok) wsNotice = res.message;
      return res;
    });
    return;
  }
  if (d.wsPick && state) {
    const pick = d.wsPick as WorkshopTileType;
    wsTool = wsTool === pick && !wsMoving ? null : pick;
    if (wsTool) wsBuildMode = true;
    wsMoving = null;
    wsSelected = null;
    wsQuickBuildCell = null;
    wsNotice = wsTool ? `准备放置${WORKSHOP_TILE_META[wsTool].name}（左键放置 · R 转向 · 右键/Esc 取消）` : '已收起放置工具';
    render();
    return;
  }
  if (d.wsCell && state) {
    if (wsSuppressNextClick) return;
    const cid = d.wsCell;
    if (!wsTool) {
      if (state.workshop.layout[cid]) {
        wsQuickBuildCell = null;
        wsSelected = wsSelected === cid ? null : cid;
        if (wsSelected && state.workshop.layout[cid]?.type === 'press' && mode === 'play' && !isTipSeen(state, 'tour_inspected')) {
          markTipSeen(state, 'tour_inspected');
          persist();
        }
        wsNotice = wsSelected ? `已选中${WORKSHOP_TILE_META[state.workshop.layout[cid]!.type].name}` : '';
      } else {
        wsSelected = null;
        wsQuickBuildCell = wsQuickBuildCell === cid ? null : cid;
        wsNotice = wsQuickBuildCell ? '请选择要建造的设备（右键/Esc 取消）' : '';
      }
      render();
      return;
    }
    const kind = wsTool;
    const fromId = wsMoving;
    const continuous = kind === 'belt' && !fromId;
    run((s) => {
      const res = act.placeWorkshopCell(s, cid, kind, wsDir, fromId);
      if (res.ok) {
        wsNotice = res.message;
        if (!continuous || remainingQuota(s.workshop, kind) <= 0) {
          wsTool = null;
          wsMoving = null;
          wsSelected = cid;
        }
      }
      return res;
    });
    return;
  }
  if (d.wsDir !== undefined && state) {
    const nextDir = Number(d.wsDir) as Dir;
    if (wsTool && wsTool !== 'bin') {
      wsDir = nextDir;
      wsNotice = `方向已设为${DIR_NAMES[nextDir]}`;
      render();
    } else if (wsSelected && state.workshop.layout[wsSelected]) {
      const id = wsSelected;
      run((s) => {
        const res = act.rotateWorkshopCell(s, id, nextDir);
        if (res.ok) wsNotice = res.message;
        return res;
      });
    }
    return;
  }
  if (d.wsRecipe && wsSelected && state) {
    const id = wsSelected;
    const rec = d.wsRecipe as RecipeId;
    run((s) => {
      const res = act.setPressRecipe(s, id, rec);
      if (res.ok) wsNotice = res.message;
      return res;
    });
    return;
  }
  if (d.wsAct && state) {
    const a = d.wsAct;
    if (a === 'toggle-build') {
      wsBuildMode = !wsBuildMode;
      if (!wsBuildMode) {
        wsTool = null;
        wsMoving = null;
        wsQuickBuildCell = null;
      }
      wsSelected = null;
      wsNotice = wsBuildMode ? '已进入建造/布线模式：选择底部设备或点击空位放置' : '已退出建造模式';
      render();
      return;
    }
    if (a === 'cancel') {
      wsBuildMode = false;
      wsTool = null;
      wsMoving = null;
      wsSelected = null;
      wsQuickBuildCell = null;
      wsNotice = '已退出建造模式';
      render();
      return;
    }
    if (a === 'undo') {
      run((s) => {
        const res = act.undoWorkshopLayout(s);
        if (res.ok) {
          wsTool = null;
          wsMoving = null;
          wsSelected = null;
          wsNotice = res.message;
        }
        return res;
      });
      return;
    }
    if (a === 'rotate') {
      if (wsTool && wsTool !== 'bin') {
        wsDir = ((wsDir + 1) % 4) as Dir;
        wsNotice = `候选设备已转向${DIR_NAMES[wsDir]}`;
        render();
      } else if (wsSelected && state.workshop.layout[wsSelected]) {
        const id = wsSelected;
        run((s) => {
          const res = act.rotateWorkshopCell(s, id);
          if (res.ok) wsNotice = res.message;
          return res;
        });
      }
      return;
    }
    if (a === 'move' && wsSelected && state.workshop.layout[wsSelected]) {
      const m = state.workshop.layout[wsSelected]!;
      wsMoving = wsSelected;
      wsTool = m.type;
      wsDir = m.dir;
      wsNotice = `请选择${WORKSHOP_TILE_META[m.type].name}的搬入空位`;
      render();
      return;
    }
    if (a === 'return' && wsSelected) {
      const id = wsSelected;
      run((s) => {
        const res = act.removeWorkshopCell(s, id);
        if (res.ok) {
          wsSelected = null;
          wsTool = null;
          wsMoving = null;
          wsNotice = res.message;
        }
        return res;
      });
      return;
    }
    if (a === 'expand' && mode === 'play') {
      wsSelected = wsQuickBuildCell = null;
      previewBay = true;
      render();
      return;
    }
    if (a === 'expand' || (a === 'expand-confirm' && previewBay)) {
      previewBay = false;
      run((s) => {
        const { cols, rows } = s.workshop;
        const res = act.expandWorkshopGrid(s);
        if (res.ok) {
          goalBarCollapsed = false;
          expansionText = `${cols}×${rows} → ${s.workshop.cols}×${s.workshop.rows}　·　新增 ${s.workshop.cols * s.workshop.rows - cols * rows} 格　·　免费`;
          if (mode === 'play') receipt = 'expand';
          wsSelected = wsQuickBuildCell = wsMoving = wsTool = null;
          wsBuildMode = false;
          wsCanvas.reset();
          wsNotice = res.message;
        } else {
          const nextLv = Math.min(4, s.mechanicLevel + 1);
          const nextCap = gridCapForLevel(nextLv);
          const how = s.mechanicLevel === 1 ? '部署回收整备台' : s.mechanicLevel === 2 ? '攻占沿岸回收场' : '攻占灯塔哨所或油轮残骸';
          wsNotice = `当前机械师 ${LEVEL_ROMAN[s.mechanicLevel]} 级：${how}晋升至 ${LEVEL_ROMAN[nextLv]} 级后可扩舱至 ${nextCap.cols}×${nextCap.rows}`;
          return { ok: false, reason: wsNotice };
        }
        return res;
      });
      return;
    }
    if (a === 'enable-all-auto' || a === 'disable-all-auto') {
      const turnOn = a === 'enable-all-auto';
      run((s) => {
        let count = 0;
        for (const [cid, cell] of Object.entries(s.workshop.layout)) {
          if (cell.type !== 'press') continue;
          act.setPressAutomation(s, cid, { autoBuyMaterials: turnOn, autoSellAmmo: turnOn });
          count++;
        }
        if (count === 0) return { ok: false, reason: '工坊内尚未布置加工台' };
        wsNotice = turnOn
          ? `已为 ${count} 台加工台开启自动买料与自动卖弹`
          : `已关闭全部 ${count} 台加工台的自动买料与自动卖弹（在制批次照常完工）`;
        return { ok: true };
      }, turnOn ? '已开启全部加工台的自动买料与自动卖弹' : '已关闭全部加工台的自动买料与自动卖弹');
      return;
    }
  }
  const recipe = d.recipe as RecipeId;
  const line = d.line ?? '';
  if (d.fromTask && isTaskRowActionGuarded(taskRowActionGuardUntil, Date.now())) return;
  if (d.fromTask) taskPanelOpen = false;
  switch (d.act) {
    case 'register':
      state = register(kv, Date.now(), saveKey());
      markTipSeen(state, 'tour_started');
      if (mode === 'play') {
        state.workshop.layout = {};
        markTipSeen(state, 'tour_build');
      }
      resetCase();
      receipt = null; previewBay = false;
      lastFind = '';
      wsCanvas.reset();
      state.workshop.active = true;
      syncWorkshopStaffToBaseLine(state);
      persist();
      tab = 'workshop';
      workshopSub = 'deck';
      syncBattleMount();
      render();
      return;
    case 'close-offline':
      offlineReport = null;
      render();
      return;
    case 'close-settlement':
      clearInterval(scanTimer);
      revealed=-1;
      battleSettlement = null;
      render();
      return;
    case 'mode-test':
      return switchMode('test');
    case 'mode-play':
      return switchMode('play');
    case 'preset':
      return loadPreset(d.id ?? '');
    case 'reset':
      confirmingReset = true;
      render();
      return;
    case 'reset-no':
      confirmingReset = false;
      render();
      return;
    case 'reset-yes':
      confirmingReset = false;
      kv.removeItem(saveKey());
      if (mode === 'test') kv.removeItem(PRESET_KEY);
      state = null;
  wsCanvas.reset();
      wsCanvas.reset();
      battleSettlement = null;
      ledger.length = 0;
      tab = 'workshop';
      workshopSub = 'deck';
      syncBattleMount();
      render();
      return;
    case 'ff':
      return run((s) => {
        record(advance(s, Number(d.ms)));
        return { ok: true };
      });
    case 'gold':
      return run((s) => {
        s.money += 1;
        return { ok: true };
      });
    case 'gunparts':
      return run((s) => {
        s.gunParts += 2;
        return { ok: true };
      });
    case 'prof300':
      return run((s) => {
        s.proficiency.pistol1 = 300;
        return { ok: true };
      });
    case 'sim-offline-9h': {
      if (!state) return;
      state.lastRealMs -= 9 * 3_600_000;
      persist();
      const loaded = loadAndSync(kv, Date.now(), saveKey());
      if (loaded) {
        state = loaded.state;
      wsCanvas.reset();
        wsCanvas.reset();
        offlineReport = loaded.report;
        record(loaded.report, { silentToast: true });
      }
      syncBattleMount();
      render();
      return;
    }
    case 'recipe-auto':
      return run((s) => act.selectLineRecipeAuto(s, line, recipe));
    case 'toggle':
      return run((s) => act.setLineActive(s, line, !s.lines.find((l) => l.id === line)?.active));
    case 'wf-add':
      return run((s) => act.addLineWorkforce(s, line));
    case 'wf-sub':
      return run((s) => act.removeLineWorkforce(s, line));
    case 'recruit-and-assign':
      return run((s) => {
        const r1 = act.recruit(s);
        if (!r1.ok) return r1;
        return act.addLineWorkforce(s, line);
      }, '已就地招募 1 名队员并派上该流水线');
    case 'contract-on':
      return run((s) => act.toggleCaptainContract(s, true), '已开启核心技师代加工（+4 金/分）');
    case 'contract-off':
      return run((s) => act.toggleCaptainContract(s, false), '已停止代加工，核心技师归回基础线');
    case 'pull-worker':
      return run(act.pullWorkerFromProduction, '已从产线抽调 1 名队员至待命');
    case 'apprentice':
      return run((s) => act.openApprenticeLine(s, recipe));
    case 'recruit':
      return run(act.recruit, '已招募 1 名普通队员（−6 金，工资 1 金/分）');
    case 'repay': {
      const v = Number((document.getElementById('repay') as HTMLInputElement | null)?.value ?? 0);
      repayInput = null;
      return run((s) => act.repayDebt(s, v));
    }
    case 'repay-all': {
      repayInput = null;
      const amt = state ? Math.min(state.money, state.wageDebt) : 0;
      const remain = state ? Math.max(0, state.wageDebt - amt) : 0;
      return run(
        (s) => act.repayDebt(s, Math.min(s.money, s.wageDebt)),
        remain <= 0 ? '已清零全部欠薪' : `已偿还 ${amt} 金，仍欠 ${remain} 金`,
      );
    }
    case 'buy-mat':
      return run((s) => act.buyMaterials(s, Number(d.n)));
    case 'buy-devpart':
      return run((s) => act.buyDevicePart(s, 1), '已购入设备零件 ×1');
    case 'sell-devpart':
      return run((s) => act.sellDevicePart(s, 1), '已出售设备零件 ×1（+3 金）');
    case 'buy-pistol':
      return run(act.buyPistol);
    case 'buy-ammo':
      return run((s) => act.buyAmmoBatch(s, recipe));
    case 'sell-ammo': {
      if (d.keep !== undefined) {
        const keep = Math.max(0, Number(d.keep));
        return run((s) => {
          const r = act.sellAmmoKeepRounds(s, recipe, keep);
          if (r.ok) s.flags.taskFirstSaleDone = true;
          return r;
        });
      }
      const batches = Math.max(1, Number(d.batches) || 1);
      return run((s) => {
        const r = act.sellAmmoBatch(s, recipe, batches);
        if (r.ok) s.flags.taskFirstSaleDone = true;
        return r;
      });
    }
    case 'dismiss-idle':
      return run((s) => act.dismissIdleWorker(s, 1), '已免费遣散 1 名闲置雇佣工');
    case 'wh-select':
      selectedWhSlot = d.slot ?? 'materials';
      render();
      return;
    case 'quick-buy-pistol':
      return run((s) => {
        const r = act.buyPistol(s);
        if (r.ok) triggerBuyPop(`+1 手枪（−${ECONOMY.sparePistolPrice} 金）`, 'pistol');
        return r;
      });
    case 'quick-buy-ammo':
      return run((s) => {
        const r = act.buyAmmoBatch(s, recipe);
        if (r.ok) triggerBuyPop(`+12 ${RECIPES[recipe].name}（−${RECIPES[recipe].buyBatchPrice} 金）`, recipe);
        return r;
      });
    case 'recipe-buy':
      return run((s) => act.buyRecipe(s, recipe), `已购买配方：${RECIPES[recipe].name}`);
    case 'sell-gun-part':
      return run((s) => act.sellGunParts(s, 1), `卖出 1 个枪械零件，获得 ${WORKBENCH.gunPartSellPrice} 金`);
    case 'wb-research':
      return run(s => {
        const result = act.researchWorkbench(s);
        if (result.ok && mode === 'play') receipt = 'research';
        return result;
      }, '已完成回收整备台研究（消耗图纸×1、4 金）');
    case 'wb-deploy':
      return run((s) => {
        const r = act.deployWorkbench(s);
        if (r.ok) {
          if (mode === 'play') receipt = 'deploy';
          else showMilestoneCard('机械师晋升 Ⅱ 级', '回收整备台已部署', '普通人力上限 5 → 8，工坊已解锁 8×4 扩展舱门！');
        }
        return r;
      }, '已部署回收整备台：机械师等级升至 Ⅱ，普通人力上限 5→8');
    case 'wb-dismantle-scrap':
      return run(
        (s) => {
          const result = act.dismantleWeapon(s, 'damaged_weapon');
          if (result.ok && mode === 'play') receipt = 'scrap';
          return result;
        },
        `已拆解 1 件损坏武器，获得 ${WORKBENCH.dismantleGunPartsYield} 个枪械零件`,
      );
    case 'wb-sell-scrap':
      return run(
        (s) => act.sellDamagedWeapon(s, 'damaged_weapon'),
        `已出售 1 件损坏武器，获得 ${WORKBENCH.damagedWeaponSellPrice} 金`,
      );
    case 'wb-dismantle-ak47':
      return run((s) => act.dismantleWeapon(s, 'tutorial_ak47'));
    case 'wb-sell-ak47':
      return run((s) => act.sellDamagedWeapon(s, 'tutorial_ak47'));
    case 'wb-repair-ak47':
      return run((s) => {
        const r = act.repairTutorialRifle(s);
        if (r.ok) {
          if (mode === 'play') receipt = 'rifle';
          else showMilestoneCard('首把步枪完工', '教学 AK-47 已修复', '防误拆保护已解除，前往「探索」点选沿岸回收场并配装出征！');
        }
        return r;
      }, '已修好教学 AK-47！教学保护解除，余料可正常交易');
    case 'preset-ammo':
      return run((s) => act.updateLoadoutPreset(s, d.pid ?? '', { ammo: Number(d.ammo) }));
    case 'preset-mag-delta':
      return run((s) => {
        const p = s.loadoutPresets.find((x) => x.id === d.pid);
        if (!p) return { ok: false, reason: '未找到配套方案' };
        const curMags = Math.max(1, Math.round(p.ammo / MAG_ROUNDS));
        const nextMags = Math.max(1, Math.min(MAX_MAGS, curMags + Number(d.d)));
        return act.updateLoadoutPreset(s, p.id, { ammo: nextMags * MAG_ROUNDS });
      });
    case 'new-preset-mag-delta': {
      const curMags = Math.max(1, Math.round(newPresetAmmo / MAG_ROUNDS));
      const nextMags = Math.max(1, Math.min(MAX_MAGS, curMags + Number(d.d)));
      newPresetAmmo = nextMags * MAG_ROUNDS;
      render();
      return;
    }
    case 'new-preset-mag-set':
      newPresetAmmo = Math.max(MAG_ROUNDS, Math.min(MAX_MAGS * MAG_ROUNDS, Number(d.ammo) || 24));
      render();
      return;
    case 'preset-delete':
      return run((s) => {
        const pid = d.pid ?? '';
        const r = act.deleteLoadoutPreset(s, pid);
        if (r.ok) delete expeditionPresetCounts[pid];
        return r;
      }, '已删除自定义装备配套');
    case 'preset-toggle-edit': {
      const pid = d.pid ?? '';
      if (expandedPresetIds.has(pid)) expandedPresetIds.delete(pid);
      else expandedPresetIds.add(pid);
      render();
      return;
    }
    case 'toggle-new-preset':
      showNewPresetForm = !showNewPresetForm;
      render();
      return;
    case 'toggle-goal-bar':
      goalBarCollapsed = !goalBarCollapsed;
      render();
      return;
    case 'tip-dismiss': {
      const tipId = d.tip as OnboardingTipId | undefined;
      if (state && tipId) {
        markTipSeen(state, tipId);
        persist();
        render();
      }
      return;
    }
    case 'dismiss-find':
      lastFind = '';
      render();
      return;
    case 'cancel-bay':
      previewBay = false;
      render();
      return;
    case 'receipt-close':
      if (receipt === 'rifle') { tab = 'workshop'; workshopSub = 'line'; }
      if (receipt === 'expand') {
        receipt = null;
        taskPanelOpen = true;
        if (state) {
          markTaskBoardSeen(state);
          persist();
        }
        render();
        app.querySelector<HTMLElement>('[data-k="task-list-chain"] .task-row.claimable, [data-k="task-list-chain"] .task-row.active')
          ?.scrollIntoView({ block: 'center', behavior: 'instant' });
        return;
      }
      receipt = null;
      render();
      return;
    case 'guide-first':
      if (state && cue?.action !== 'first') { opsDrawerOpen = true; render(); return; }
      if (state?.flags.firstAmmoTaskPaid && isTipSeen(state, 'tour_inspected')) {
        receipt = 'gold';
        markTipSeen(state, 'step1_first_batch');
        wsSelected = null;
        wsNotice = '';
        persist();
        render();
      }
      return;
    case 'open-case': {
      const cargoEl = b.closest<HTMLElement>('.cargo');
      const keys = (cargoEl?.dataset.keys?.split(',').filter(Boolean) ?? []) as (keyof Salvage)[];
      const fallbackKeys = found ? cargoKeys(found) : [];
      const orderKeys = keys.length ? keys : fallbackKeys;
      clearTimeout(scanTimer);
      clearInterval(scanTimer);
      revealed = 0;
      const stepNext = () => {
        if (revealed >= orderKeys.length) return;
        const delay = lootRevealDelayMs(orderKeys[revealed]!);
        scanTimer = window.setTimeout(() => {
          revealed++;
          render();
          if (revealed < orderKeys.length) stepNext();
        }, delay);
      };
      render();
      stepNext();
      return;
    }
    case 'fast-case':
      clearTimeout(scanTimer);
      clearInterval(scanTimer);
      revealed = 99;
      render();
      return;
    case 'close-cargo':
      resetCase();
      render();
      return;
    case 'guide-return':
      resetCase();
      if (state?.world.tutorialWreckClaimed) {
        markTipSeen(state, 'step3_safe_wreck');
        lastFind = '';
        tab = 'workshop';
        workshopSub = 'deck';
        persist();
        render();
      }
      return;
    case 'open-tasks':
      taskPanelOpen = !taskPanelOpen;
      taskDoneFoldOpen = false;
      taskRowActionGuardUntil = 0;
      if (!taskPanelOpen) taskClaimFeedback = null;
      if (taskPanelOpen && state) {
        markTaskBoardSeen(state);
        persist();
      }
      render();
      if (taskPanelOpen) {
        app.querySelector<HTMLElement>('[data-k="task-list-chain"] .task-row.claimable, [data-k="task-list-chain"] .task-row.active')
          ?.scrollIntoView({ block: 'center', behavior: 'instant' });
      }
      return;
    case 'close-tasks':
      taskPanelOpen = false;
      taskDoneFoldOpen = false;
      taskClaimFeedback = null;
      taskRowActionGuardUntil = 0;
      render();
      return;
    case 'claim-first-ammo':
      if (!state) return;
      {
        let claimErr: string | null = null;
        run((s) => {
          const res = act.claimFirstAmmoTask(s);
          if (res.ok) {
            wsNotice = `已领取首批弹药任务奖励 +${ECONOMY.firstAmmoTaskReward} 金`;
            taskClaimFeedback = {
              kind: 'ok',
              text: `已领取：金币 +${ECONOMY.firstAmmoTaskReward}`,
            };
            taskRowActionGuardUntil = Date.now() + TASK_ACTION_GUARD_MS;
            markTipSeen(s, 'step1_first_batch');
          } else {
            claimErr = res.reason;
            taskClaimFeedback = {
              kind: 'err',
              text: `${res.reason}（未发放奖励）`,
            };
          }
          return res;
        }, `已领取首批弹药任务奖励 +${ECONOMY.firstAmmoTaskReward} 金`);
        if (claimErr) render();
      }
      return;
    case 'guide-skip':
      if (state) {
        if (cue?.slot) { wsTool = null; wsBuildMode = false; }
        skipOnboardingGuide(state);
        persist();
        showToast('已跳过引导，可在底栏恢复');
        render();
      }
      return;
    case 'guide-resume':
      if (state) {
        resumeOnboardingGuide(state);
        persist();
        showToast('已恢复引导');
        render();
      }
      return;
    case 'milestone-dismiss':
      milestoneCard = null;
      render();
      return;
    case 'go-deck':
      tab = 'workshop';
      workshopSub = 'deck';
      wsBuildMode = false;
      wsTool = null;
      wsSelected = null;
      wsQuickBuildCell = null;
      render();
      return;
    case 'go-production':
      taskPanelOpen = false;
      dispatchModalTileId = null;
      expeditionPresetCounts = {};
      previewBay = false;
      receipt = null;
      tab = 'workshop';
      workshopSub = 'line';
      if (d.targetCell && state?.workshop.layout[d.targetCell]) {
        wsBuildMode = false;
        wsTool = null;
        wsQuickBuildCell = null;
        wsSelected = d.targetCell;
      }
      render();
      return;
    case 'go-market':
      taskPanelOpen = false;
      dispatchModalTileId = null;
      expeditionPresetCounts = {};
      previewBay = false;
      receipt = null;
      wsSelected = null;
      wsQuickBuildCell = null;
      tab = 'market';
      marketSubTab = 'goods';
      marketFilter = 'all';
      render();
      return;
    case 'go-workbench':
      taskPanelOpen = false;
      dispatchModalTileId = null;
      expeditionPresetCounts = {};
      tab = 'workshop';
      workshopSub = 'workbench';
      render();
      return;
    case 'go-warehouse':
      taskPanelOpen = false;
      tab = 'workshop';
      workshopSub = 'warehouse';
      render();
      return;
    case 'toggle-deck-labels':
      deckLabelsOn = !deckLabelsOn;
      kv.setItem(DECK_LABELS_KEY, deckLabelsOn ? 'on' : 'off');
      render();
      return;
    case 'toggle-ops-drawer':
      opsDrawerOpen = !opsDrawerOpen;
      render();
      return;
    case 'jump-target': {
      const tgt = d.target ?? '';
      if (tgt === 'production') {
        tab = 'workshop';
        workshopSub = 'line';
      } else if (tgt === 'workbench') {
        tab = 'workshop';
        workshopSub = 'workbench';
      } else if (tgt === 'market') {
        tab = 'market';
      } else if (tgt === 'loadout') {
        tab = 'region';
      } else if (tgt === 'region-wreck') {
        tab = 'region';
        selectedTileId = MAP_TILE_IDS.tutorialWreck;
      } else if (tgt === 'region-salvage') {
        tab = 'region';
        selectedTileId = MAP_TILE_IDS.salvageYard;
      } else if (tgt === 'region-lighthouse') {
        tab = 'region';
        selectedTileId = MAP_TILE_IDS.lighthouseOutpost;
      } else if (tgt === 'region-tanker') {
        tab = 'region';
        selectedTileId = MAP_TILE_IDS.oilTankerWreck;
      }
      render();
      return;
    }
    case 'go-wreck':
      if (state) {
        markTipSeen(state, 'tour_bench_gap_seen');
        persist();
      }
      tab = 'region';
      selectedTileId = MAP_TILE_IDS.tutorialWreck;
      render();
      return;
    case 'rifle-tech':
      tab = 'research';
      selectedTechIdx = 6;
      render();
      return;
    case 'go-voyage':
      tab = 'region';
      if (state?.expedition) selectedTileId = state.expedition.targetTileId;
      render();
      return;
    case 'go-salvage':
      tab = 'region';
      selectedTileId = MAP_TILE_IDS.salvageYard;
      render();
      return;
    case 'go-lighthouse':
      tab = 'region';
      selectedTileId = MAP_TILE_IDS.lighthouseOutpost;
      render();
      return;
    case 'go-tanker':
      tab = 'region';
      selectedTileId = MAP_TILE_IDS.oilTankerWreck;
      render();
      return;
    case 'preset-add':
      return run((s) => {
        const r = act.addLoadoutPreset(s, newPresetName, newPresetWeapon, newPresetAmmo);
        if (r.ok) {
          newPresetName = '';
          newPresetAmmo = 24;
          showNewPresetForm = false;
        }
        return r;
      }, '已保存新的装备配套方案');
    case 'toggle-ammo-breakdown':
      ammoBreakdownOpen = !ammoBreakdownOpen;
      render();
      return;
    case 'close-ammo-breakdown':
      ammoBreakdownOpen = false;
      render();
      return;
    case 'select-tile':
      selectedTileId = d.tile ?? MAP_TILE_IDS.tutorialWreck;
      if (state && selectedTileId === MAP_TILE_IDS.tutorialWreck && mode === 'play') {
        markTipSeen(state, 'tour_wreck_selected');
        persist();
      }
      if (dispatchModalTileId && dispatchModalTileId !== selectedTileId) {
        dispatchModalTileId = null;
        expeditionPresetCounts = {};
      }
      render();
      return;
    case 'open-dispatch-modal': {
      const targetId = d.tile ?? selectedTileId;
      selectedTileId = targetId;
      dispatchModalTileId = targetId;
      showNewPresetForm = false;
      if (state) {
        seats = [];
        selectedSeat = 0;
        nonCombatHeadcount = 1;
        manualRoster = mode === 'play';
        expeditionPresetCounts = mode === 'play' && targetId === MAP_TILE_IDS.tutorialWreck && !state.world.tutorialWreckClaimed
          ? {} : initModalPresetCounts(state, targetId);
      }
      render();
      return;
    }
    case 'close-dispatch-modal':
      dispatchModalTileId = null;
      expeditionPresetCounts = {};
      showNewPresetForm = false;
      render();
      return;
    case 'nc-headcount-delta': {
      const delta = Number(d.d);
      const maxCap = state ? Math.max(1, Math.min(NON_COMBAT_OUTING_CONFIG.maxHeadcount, Math.max(1, idleWorkers(state)))) : 1;
      nonCombatHeadcount = Math.max(1, Math.min(maxCap, nonCombatHeadcount + delta));
      render();
      return;
    }
    case 'exp-preset-delta': {
      const pid = d.pid ?? '';
      const delta = Number(d.d);
      const cur = expeditionPresetCounts[pid] ?? 0;
      const next = Math.max(0, cur + delta);
      expeditionPresetCounts[pid] = next;
      render();
      return;
    }
    case 'toggle-roster':
      manualRoster = !manualRoster;
      render();
      return;
    case 'choose-crew':
      if (state && idleWorkers(state)>seats.length) {
        selectedSeat = seats.push({ammo:0})-1;
        render();
      }
      return;
    case 'seat':
      selectedSeat = Number(d.index);
      render();
      return;
    case 'release-crew':
      seats.splice(selectedSeat,1);
      selectedSeat = Math.max(0,selectedSeat-1);
      render();
      return;
    case 'equip': {
      const m = seats[selectedSeat];
      if (m && (d.gun==='pistol'||d.gun==='ak47') && m.weapon!==d.gun) {
        m.weapon = d.gun;
        m.ammo = 0;
        render();
      }
      return;
    }
    case 'unload':
    case 'load-mag': {
      const m = seats[selectedSeat];
      if (m?.weapon) m.ammo = Math.min(MAX_MAGS*MAG_ROUNDS, Math.max(0,m.ammo + (d.act==='load-mag'?MAG_ROUNDS:-MAG_ROUNDS)));
      render();
      return;
    }
    case 'exp-quick-solo':
      expeditionPresetCounts = { 'preset-pistol': 1 };
      render();
      return;
    case 'exp-quick-pair':
      expeditionPresetCounts = { 'preset-pistol': 1, 'preset-rifle': 1 };
      render();
      return;
    case 'confirm-dispatch':
    case 'dispatch':
      return run((s) => {
        const targetId = dispatchModalTileId ?? selectedTileId;
        const tile = findTile(s.world, targetId);
        const r = act.isNonCombatTile(tile)
          ? act.dispatchNonCombatOuting(s, targetId, nonCombatHeadcount)
          : act.dispatchExpedition(s, targetId, dispatchSquad(s, targetId));
        if (r.ok) {
          if (targetId === MAP_TILE_IDS.tutorialWreck && mode === 'play' && !s.world.tutorialWreckClaimed) markTipSeen(s, 'tour_dispatched');
          dispatchModalTileId = null;
          expeditionPresetCounts = {};
          showNewPresetForm = false;
        }
        return r;
      }, '已确认出征，快照已锁定');
    case 'exp-reinforce':
      return run(act.reinforceExpedition);
    case 'exp-recall':
      return run(act.recallExpedition);
  }
}

// ---------- 启动 ----------

function boot(): void {
  state = null;
  try {
    const loaded = loadAndSync(kv, Date.now(), saveKey());
    if (loaded) {
      state = loaded.state;
      if (mode === 'play' && !state.workshop.active) {
        state.workshop.active = true;
        syncWorkshopStaffToBaseLine(state);
        persist();
      }
      if (loaded.battleAbortedOnReload) {
        ledger.unshift('上次离开时尚未结算战斗：已按战前快照恢复人力、装备与余弹，未回滚经营进度');
        showToast('已恢复开战前快照');
      }
      collectCargo(loaded.report);
      if (loaded.report.elapsedMs >= 5_000 || loaded.report.offlineFrozenForLoss) offlineReport = loaded.report;
    }
  } catch (e) {
    showToast(`存档无法读取（${(e as Error).message}），请重新开始`);
  }
}

boot();
syncBattleMount();
wsCanvas.start();
setInterval(tick, 200);
setInterval(persist, 5_000);
window.addEventListener('beforeunload', persist);
window.addEventListener('pagehide', persist);
window.addEventListener('resize', () => {
  if (tab === 'workshop' && workshopSub === 'deck') syncDeckHotspots(app);
  else if (isInProductionBay()) { wsCanvas.renderNow(); clampWorkshopPopover(app); }
  placeGuide(app, cue);
});
window.addEventListener('scroll', () => { if (cue) placeGuide(app, cue); }, { passive: true, capture: true });
render();
