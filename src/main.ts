import './ui/style.css';
import { renderIcon, type IconSlot } from './assets/icons.ts';
import { SCENE_BGS } from './assets/scenes.ts';
import { BattleView } from './battle/BattleView.ts';
import type { BattleSettlement } from './core/battle.ts';
import {
  AUTO_SELL_KEEP_OPTIONS,
  BATTLE,
  ECONOMY,
  MAP_TILE_IDS,
  MINUTE_MS,
  RECIPES,
  STAGE_NAMES,
  WEAPONS,
  WORKBENCH,
  type RecipeId,
  type WeaponId,
} from './core/config.ts';
import * as act from './core/actions.ts';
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
import { advance, syncToReal } from './core/sim.ts';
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

type Tab = 'production' | 'warehouse' | 'market' | 'loadout' | 'region';
type Mode = 'play' | 'test';

const BUILD = __BUILD_ID__;
const MODE_KEY = 'sprout-defense/mode';
const PRESET_KEY = 'sprout-defense/test-preset';
const LEVEL_ROMAN = ['', 'Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ'] as const;

const app = document.getElementById('app')!;
const battleHost = document.getElementById('battle-host')!;
const battleHud = document.getElementById('battle-hud')!;
const battleCanvas = document.getElementById('battle-canvas')!;
const kv = window.localStorage;

let mode: Mode = kv.getItem(MODE_KEY) === 'test' ? 'test' : 'play';
let state: GameState | null = null;
let tab: Tab = 'production';
let toast = '';
let toastTimer = 0;
let wagePopText = '';
let wagePopTimer = 0;
let buyPopText = '';
let buyBumpKey = '';
let buyPopTimer = 0;
let selectedWhSlot = 'materials';
let offlineReport: Report | null = null;
let battleSettlement: BattleSettlement | null = null;
let confirmingReset = false;
let repayInput: number | null = null;
let selectedTileId: string = MAP_TILE_IDS.tutorialWreck;
/** 区域图出征选择的各套装备配套数量（key: presetId） */
let expeditionPresetCounts: Record<string, number> = { 'preset-pistol': 1 };
/** 备战页「新增配套」表单暂存 */
let newPresetName = '';
let newPresetWeapon: WeaponId = 'pistol';
let newPresetAmmo = 12;
let pointerHeld = false;
let lastHtml = '';
let battleView: BattleView | null = null;
const ledger: string[] = [];

const saveKey = (): string => (mode === 'test' ? TEST_SAVE_KEY : SAVE_KEY);
const persist = (): void => {
  if (state) save(kv, state, saveKey());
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
  if (res) battleSettlement = res;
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


function garrisonBarHtml(patrolAlive: number, nestAlive: number): string {
  const slots: string[] = [];
  for (let i = 0; i < BATTLE.patrolMax; i++) {
    slots.push(`<span class="g-slot patrol ${i < patrolAlive ? 'alive' : 'dead'}" title="巡逻守军"></span>`);
  }
  for (let i = 0; i < BATTLE.nestMax; i++) {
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

  battleHud.innerHTML = `
    <div class="battle-hud-bar">
      <b>2.5D 战场 · ${esc(b.targetName)}</b>
      <span class="badge ${isDeploy ? 'warn' : 'ok'}" data-k="battle-phase">${isDeploy ? '战前部署暂停中' : '行动中'}</span>
      <div class="capture-bar"><div class="capture-fill" style="width:${pct.toFixed(1)}%"></div></div>
      <span>占领 <b data-k="battle-capture">${pct.toFixed(0)}%</b>（${(b.captureMs / 1000).toFixed(1)}/20.0 秒）</span>
      <span class="${statusCls}" data-k="battle-status">${isDeploy ? `场上已明牌 ${b.enemies.length} 只初期巡逻守军，右键部署区调位` : CAPTURE_STATUS_TEXT[b.captureStatus]}</span>
      ${
        b.retreatRemainingMs !== null
          ? `<span class="warn" data-k="battle-retreat">撤离倒计时 ${(b.retreatRemainingMs / 1000).toFixed(1)} 秒（期间仍可移动部署）</span>`
          : ''
      }
    </div>
    <div class="row">
      ${unitTags}
      <span>守军 ${garrisonBarHtml(alivePatrol, aliveNest)} <b>${alivePatrol + aliveNest}/${b.garrisonMax}</b></span>
      <span class="badge ${b.reinforcementsRemaining > 0 ? 'warn' : 'info'}" data-k="battle-reinf">${reinfText}</span>
      <span class="muted" data-k="battle-groups">编组（Ctrl+1/2/3 保存，1/2/3 选中）：${groupInfo}</span>
      <span class="muted">战利品：原料 ${b.lootCollected.materials}、枪械零件 ${b.lootCollected.gunParts}</span>
    </div>
    <div class="row">
      ${isDeploy ? '<button data-battle-act="start-battle" class="btn-primary">开始行动</button>' : ''}
      <button data-battle-act="retreat" ${b.retreatRemainingMs !== null || isDeploy ? 'disabled' : ''}>请求撤退（8 秒）</button>
      <button data-battle-act="abort" class="protected">中途退出（恢复战前快照）</button>
      ${mode === 'test' && !isDeploy ? '<button data-battle-act="step-10s">测试：战斗推进 10 秒</button>' : ''}
      <span class="muted">${isDeploy ? '部署提示：左键选人 · 右键左侧部署区调整站位 · 点击「开始行动」开战' : '操作：左键单选 / 拖框多选 · 右键地面移动 / 右键敌人集火 · 1/2/3 编组'}</span>
    </div>`;
}

battleHost.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button');
  if (!btn || btn.disabled || !state?.activeBattle) return;
  const a = btn.dataset.battleAct;
  if (a === 'start-battle') {
    act.startBattlePhase(state.activeBattle);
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
  record(syncToReal(state, Date.now(), { isOffline: false }));
  if (document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'SELECT' && !pointerHeld) {
    render();
  }
}

function record(r: Report): void {
  if (!state) return;
  if (r.wagesPaid > 0) triggerWagePop(r.wagesPaid);
  if (r.wagesDue > 0) {
    const minute = Math.floor(state.clockMs / MINUTE_MS);
    let line = `第 ${minute} 分钟工资：应付 ${r.wagesDue}，实付 ${r.wagesPaid}`;
    if (r.debtAdded) line += `，新增欠薪 ${r.debtAdded}（累计 ${state.wageDebt}）`;
    if (r.dismissedIdle + r.dismissedProduction)
      line += `；遣散待命 ${r.dismissedIdle}、制造 ${r.dismissedProduction}`;
    ledger.unshift(line);
  }
  for (const e of r.events) if (!e.startsWith('欠付')) ledger.unshift(e);
  if (r.events.length || r.debtAdded) showToast([...r.events].join('；') || `欠薪 +${r.debtAdded}`);
  ledger.length = Math.min(ledger.length, 16);
}

// ---------- 动作 ----------

function run(fn: (s: GameState) => act.Result, onOkMsg?: string): void {
  if (!state) return;
  record(syncToReal(state, Date.now(), { isOffline: false }));
  const r = fn(state);
  if (!r.ok) {
    showToast(r.reason);
  } else if (onOkMsg) {
    ledger.unshift(onOkMsg);
    ledger.length = Math.min(ledger.length, 16);
    showToast(onOkMsg);
  }
  persist();
  syncBattleMount();
  render();
}

function showToast(msg: string): void {
  toast = msg;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast = '';
    render();
  }, 3500);
}

function switchMode(next: Mode): void {
  persist();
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
  } else if (id === 'A06' || id === 'A18' || id === 'A14') {
    selectedTileId = MAP_TILE_IDS.tutorialWreck;
    expeditionPresetCounts = { 'preset-pistol': 1 };
    tab = 'market';
  } else if (id === 'A13' || id === 'A17') {
    tab = 'production';
  } else {
    tab = 'production';
  }

  persist();
  syncBattleMount();
  render();
}

// ---------- 渲染 ----------

const esc = (v: unknown): string =>
  String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const fmtNet = (n: number): string => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

function setHtml(html: string): void {
  if (html === lastHtml) return;
  lastHtml = html;
  app.innerHTML = html;
}

function render(): void {
  const banner = mode === 'test' ? testBanner() : '';
  if (!state) {
    setHtml(banner + (mode === 'test' ? '' : registerView()) + footer());
    return;
  }
  const s = state;
  setHtml(`
    ${banner}
    ${header(s)}
    <nav class="tabs" data-k="main-nav">
      ${tabBtn('production', '生产线')}
      ${tabBtn('warehouse', '仓库')}
      ${tabBtn('market', '黑市／整备台')}
      ${tabBtn('loadout', '备战')}
      ${tabBtn('region', '区域图')}
    </nav>
    ${
      tab === 'production'
        ? productionView(s)
        : tab === 'warehouse'
          ? warehouseView(s)
          : tab === 'market'
            ? marketView(s)
            : tab === 'loadout'
              ? loadoutView(s)
              : regionView(s)
    }
    ${footer()}
    ${offlineReport ? offlineView(offlineReport) : ''}
    ${battleSettlement ? battleSettlementView(battleSettlement) : ''}
    ${toast ? `<div class="toast">${esc(toast)}</div>` : ''}
  `);
}

function tabBtn(id: Tab, label: string): string {
  return `<button data-tab="${id}" class="${tab === id ? 'on' : ''}">${label}</button>`;
}

function registerView(): string {
  return `<section class="panel">
    <h2>开始新档</h2>
    <p>注册后获得初始子弹原料 <b>${ECONOMY.startMaterials}</b> 份、手枪 <b>1</b> 把、免费核心技师 <b>1</b> 名（默认已在基础线就位）。</p>
    <p class="muted">在「生产线」选定一级手枪弹即可自动投产，首批完成获得 <b>${ECONOMY.firstAmmoTaskReward}</b> 金任务资金。</p>
    <button data-act="register" class="btn-primary">开始游戏（新建存档）</button>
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
  const prof = evaluateOfflineProfitability(s, Date.now());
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
  const corePostText =
    s.captain.kind === 'line'
      ? '制造中'
      : s.captain.kind === 'contract'
        ? '代加工 (+4金/分)'
        : '待命';
  const repayMax = Math.min(s.money, s.wageDebt);
  const repayVal = repayInput ?? repayMax;
  const netLoss = Math.max(0, Math.round((prof.wagesPerMin - prof.expectedIncomePerMin) * 10) / 10);

  return `<header class="hud-topbar">
    <div class="hud-row">
      <span class="hud-pill">金币 <b data-k="money">${s.money}</b>${wagePopText ? `<span class="float-pop wage" data-k="wage-pop">${esc(wagePopText)}</span>` : ''}</span>
      <span class="hud-pill">原料 <b data-k="materials">${s.materials}</b></span>
      <span class="hud-pill">${renderIcon('pistol_ammo', '手枪弹', 16)} <b data-k="pistol1">${s.ammo.pistol1}</b></span>
      ${s.learned.rifle1 || s.ammo.rifle1 > 0 ? `<span class="hud-pill">${renderIcon('rifle_ammo', '步枪弹', 16)} <b data-k="rifle1">${s.ammo.rifle1}</b></span>` : ''}
      <span class="hud-pill">手枪 <b data-k="pistols">${s.pistols}</b></span>
      ${s.rifles > 0 || s.workbench.deployed ? `<span class="hud-pill">${renderIcon('ak47', 'AK-47', 16)} <b data-k="rifles">${s.rifles}</b></span>` : ''}
      <span class="hud-pill">基地 <b>机械师 ${LEVEL_ROMAN[s.mechanicLevel]}</b></span>
      <span class="offline-lamp ${prof.isLoss ? 'locked' : 'ok'}" data-k="offline-lamp" title="${prof.isLoss ? '当前预计收益低于工资，离线将自动冻结（0 收益 0 扣薪）' : '当前稳态盈利，离线正常结算（上限 8 小时）'}">
        <span class="dot"></span>${prof.isLoss ? '离线挂机：已锁定防亏' : '离线挂机：可收益'}
      </span>
      ${yardOwned ? `<span class="ok" data-k="yard-yield">回收场 +3料/分（${nextYieldSec}s）</span>` : ''}
      ${s.activeBattle ? `<span class="ok">交战中：${esc(s.activeBattle.targetName)}</span>` : s.expedition ? `<span class="ok">出征中：${esc(s.expedition.targetName)}</span>` : ''}
    </div>

    <div class="workforce-bar" data-k="workforce-bar" style="margin-top:8px">
      <span><b>人力</b>：核心技师 <b>1</b>（免薪·${corePostText}）＋ 雇佣工 <b data-k="workers">${s.workers}</b>/<b data-k="worker-cap">${cap}</b></span>
      <span class="muted">待命 <b data-k="idle">${idle}</b> · 制造 <b data-k="prod">${prod}</b> · 出征 <b data-k="deployed">${s.deployed}</b></span>
      <div class="payroll-meter" data-k="payroll-meter" title="每满 60 秒按全部雇佣工实扣 1 金/人/分钟">
        <span style="font-size:12px">净收支 <b data-k="net">${fmtNet(f.netPerMinute)}</b> 金/分${s.workers > 0 ? ` · ${nextWageSec}s 发薪 ${s.workers}金` : ''}</span>
        <div class="payroll-bar"><div class="payroll-bar-fill" style="width:${s.workers > 0 ? wagePct.toFixed(1) : '0'}%"></div></div>
      </div>
      ${prof.isLoss ? `<span class="loss-warn" data-k="loss-warn">净耗 -${netLoss} 金/分</span>` : ''}
      <button data-act="recruit" class="${recBlock ? '' : 'btn-primary'}" ${recBlock ? 'disabled' : ''} title="${esc(recBlock ?? '招募 1 名雇佣工，费用 6 金，工资 1 金/分')}">＋ 招募（${ECONOMY.recruitFee} 金）</button>
      <button data-act="dismiss-idle" ${idle <= 0 ? 'disabled' : ''} title="免费解雇 1 名未分配产线且未出征的闲置雇佣工">遣散闲置</button>
      ${recBlock ? `<span class="muted" data-k="recruit-block">${esc(recBlock)}</span>` : ''}
    </div>

    ${
      s.wageDebt > 0
        ? `<div class="debt-bar" data-k="debt-bar">
            <span class="warn"><b>欠薪 <span data-k="debt">${s.wageDebt}</span> 金</b>（清零前禁止招募，新收入不自动抵扣）</span>
            <input id="repay" type="number" min="1" max="${Math.max(1, repayMax)}" value="${Math.max(0, repayVal)}" style="width:72px">
            <button data-act="repay" ${repayMax <= 0 ? 'disabled' : ''}>偿还</button>
            <button data-act="repay-all" class="btn-primary" ${repayMax <= 0 ? 'disabled' : ''}>一键还清（${repayMax} 金）</button>
          </div>`
        : ''
    }
  </header>`;
}

// ---------- 页签 ①：生产线（制造） ----------

const BLOCK_TEXT: Partial<Record<Exclude<LineBlock, null>, string>> = {
  'no-recipe': '请选择弹药配方以自动投产',
  'no-material': '缺料待机（补料或勾选自动买料后自动续产）',
};

function productionView(s: GameState): string {
  const f = forecast(s);
  const idleTotal = idleWorkers(s) + (s.captain.kind === 'idle' ? 1 : 0);
  const recBlock = act.recruitBlock(s);
  const isContract = s.captain.kind === 'contract';

  const linesHtml = s.lines.map((l) => lineCardView(s, l, idleTotal, recBlock)).join('');

  const apprenticeBtns = recipeIds()
    .filter((r) => s.learned[r])
    .map((r) => {
      const allowed = apprenticeLinesAllowed(s, r);
      const open = apprenticeLinesOpen(s, r);
      const t = tierOf(s.proficiency[r]);
      return `<div class="row">
        <span>${RECIPES[r].name}：熟练度 <b data-k="prof-${r}">${s.proficiency[r]}</b> 批（${t.name}，+${t.speedBonusPct}%）· 专用线 ${open}/${allowed}</span>
        ${open < allowed ? `<button data-act="apprentice" data-recipe="${r}" class="btn-primary">新开专用线</button>` : '<span class="muted">每 25/60/120/200/300 批各增 1 条</span>'}
      </div>`;
    })
    .join('');

  return `<div class="scene-shell" data-scene="workshop" style="background-image:url('${SCENE_BGS.workshop}')">
    ${linesHtml}
    <section class="panel card">
      <div class="row" style="justify-content:space-between">
        <div>
          <h3>核心技师代加工（零资产兜底／赚现金）</h3>
          <div class="muted">每 30 秒完成 1 单 ＋${ECONOMY.contractPay} 金（＋4 金/分，不耗原料）。开启占用核心技师，关闭归回基础线。</div>
        </div>
        <div>
          ${
            isContract
              ? `<button data-act="contract-off" class="warn">停止代加工（归回基础线）</button>`
              : `<button data-act="contract-on" class="btn-primary">开启代加工（＋4 金/分）</button>`
          }
        </div>
      </div>
      ${
        isContract
          ? `<div class="row" style="margin-top:8px"><span class="ok">代加工运行中：本单进度 ${(s.contractProgressMs / 1000).toFixed(1)} / 30.0 秒</span></div>`
          : ''
      }
    </section>
    <section class="panel card">
      <h3>产线熟练度与专用学徒线</h3>
      <div class="muted">预计总产量：手枪弹 <b>${Math.round(f.rounds.pistol1)}</b> 发/分 · 步枪弹 <b>${Math.round(f.rounds.rifle1)}</b> 发/分</div>
      ${apprenticeBtns}
    </section>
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

  const items: Array<{ id: string; slot: IconSlot; name: string; qty: number; unit: string; desc: string; dataK?: string }> = [
    { id: 'materials', slot: 'warehouse', name: '子弹原料', qty: s.materials, unit: '份', desc: '生产手枪弹（2 料/批）与步枪弹（3 料/批）的基础原料；黑市价 2 金/份。' },
    { id: 'pistol1', slot: 'pistol_ammo', name: '一级手枪弹', qty: s.ammo.pistol1, unit: '发', desc: '适配手枪；1 批 = 12 发，当日独立阶梯收购（8 / 6 / 5 金/批）。' },
    { id: 'rifle1', slot: 'rifle_ammo', name: '一级步枪弹', qty: s.ammo.rifle1, unit: '发', desc: '适配 AK-47；1 批 = 12 发，当日独立阶梯收购（11 / 9 / 8 金/批）。' },
    { id: 'pistols', slot: 'pistol', name: '完好手枪', qty: s.pistols, unit: '把', desc: '基础副/主武器，黑市可购（12 金/把）。' },
    { id: 'rifles', slot: 'ak47', name: '完好 AK-47', qty: s.rifles, unit: '把', desc: '主力步枪，于回收整备台修复教学待修 AK-47 获得。' },
    { id: 'damaged-ak47', slot: 'damaged_weapon', name: '待修 AK-47', qty: s.damagedTutorialAk47, unit: '把', desc: '教学残骸固定获得；首修需 2 枪械零件 + 4 金，首修前受 A18 保护。', dataK: 'damaged-ak47' },
    { id: 'damaged-weapons', slot: 'damaged_weapon', name: '待拆损坏件', qty: s.damagedWeapons, unit: '件', desc: '可在回收整备台拆解为 2 个枪械零件。', dataK: 'damaged-weapons' },
    { id: 'blueprint', slot: 'workbench', name: '整备台图纸', qty: s.workbenchBlueprint, unit: '张', desc: '用于研究回收整备台（图纸×1 + 4 金）。', dataK: 'blueprint' },
    { id: 'device-parts', slot: 'workbench', name: '设备零件', qty: s.deviceParts, unit: '个', desc: '用于部署回收整备台（需 3 个，不可替代枪械零件）。', dataK: 'device-parts' },
    { id: 'gun-parts', slot: 'ak47', name: '枪械零件', qty: s.gunParts, unit: '个', desc: '拆解损坏武器获得，用于维修 AK-47 或在黑市出售（2 金/个）。', dataK: 'gun-parts' },
  ];

  const activeItem = items.find((i) => i.id === selectedWhSlot) ?? items[0]!;
  const gridHtml = items
    .map(
      (it) => `<button class="wh-slot ${it.id === activeItem.id ? 'selected' : ''} ${it.qty <= 0 ? 'empty' : ''}" data-act="wh-select" data-slot="${it.id}" title="${esc(it.name)}：${it.qty} ${it.unit}">
        ${renderIcon(it.slot, it.name, 30)}
        <span class="wh-slot-name">${esc(it.name)}</span>
        <span class="wh-slot-qty" ${it.dataK ? `data-k="${it.dataK}"` : ''}>${it.qty}</span>
      </button>`,
    )
    .join('');

  return `<div class="scene-shell" data-scene="warehouse" style="background-image:url('${SCENE_BGS.warehouse}')">
    <section class="panel card">
      <h3>方舟仓库 · 钢铁货架物资格</h3>
      <div class="wh-grid" data-k="warehouse-grid">${gridHtml}</div>
      <div class="wh-detail" data-k="warehouse-detail">
        <div class="row" style="margin:0 0 4px">
          ${renderIcon(activeItem.slot, activeItem.name, 22)}
          <b>${esc(activeItem.name)}</b>
          <span class="badge ok">库存 ${activeItem.qty} ${activeItem.unit}</span>
        </div>
        <div class="muted">${esc(activeItem.desc)}</div>
      </div>
      <div class="row" style="margin-top:8px">
        ${
          yardOwned
            ? `<span class="ok"><b>沿岸回收场</b>（已占领）：每满 1 分钟自动入仓 <b>3 份子弹原料</b></span>`
            : `<span class="muted">沿岸回收场尚未占领：前往「区域图」发起占领战即可开启每分钟 +3 份原料周期供给。</span>`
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
  const wbProt = act.isTutorialProtectionActive(s);
  const resBlock = act.researchWorkbenchBlock(s);
  const depBlock = act.deployWorkbenchBlock(s);
  const disScrapBlock = act.dismantleWeaponBlock(s, 'damaged_weapon');
  const sellScrapBlock = act.sellDamagedWeaponBlock(s, 'damaged_weapon');
  const disAkBlock = act.dismantleWeaponBlock(s, 'tutorial_ak47');
  const sellAkBlock = act.sellDamagedWeaponBlock(s, 'tutorial_ak47');
  const repBlock = act.repairTutorialRifleBlock(s);
  const sellGpBlock = act.sellGunPartsBlock(s, 1);

  const ammoRows = recipeIds()
    .map((r) => {
      const spec = RECIPES[r];
      const learned = s.learned[r];
      const buyCost = spec.buyBatchPrice;
      const maxBatches = Math.floor(s.ammo[r] / spec.roundsPerBatch);
      const canSell = maxBatches >= 1;
      const tier = act.getAmmoSellTierInfo(s, r, Date.now());
      const q10 = maxBatches >= 10 ? act.quoteAmmoSale(s, r, 10, Date.now()).totalRevenue : 0;
      const remLabel = Number.isFinite(tier.remainingInTier) ? `本档余 ${tier.remainingInTier} 批` : '兜底档无限';
      return `<tr>
        <td>${renderIcon(r === 'pistol1' ? 'pistol_ammo' : 'rifle_ammo', spec.name, 18)} ${spec.name}（12 发/批）</td>
        <td>买 ${buyCost} 金 <button data-act="buy-ammo" data-recipe="${r}" ${s.money < buyCost ? 'disabled' : ''}>买入</button></td>
        <td>
          <div><b data-k="tier-price-${r}">${tier.unitPrice} 金/批</b> <span class="tier-badge">第 ${tier.tierIndex} 档 · ${remLabel}</span></div>
          <div class="row" style="margin:4px 0 0">
            <button data-act="sell-ammo" data-recipe="${r}" data-batches="1" ${!canSell ? 'disabled' : ''}>卖 1 批（+${tier.unitPrice}）</button>
            ${maxBatches >= 10 ? `<button data-act="sell-ammo" data-recipe="${r}" data-batches="10">卖 10 批（+${q10}）</button>` : ''}
          </div>
          <div class="muted" style="font-size:11px">今日已售 ${tier.soldToday} 批（00:00 重置）</div>
        </td>
        <td>${
          learned
            ? '<span class="ok">已学会</span>'
            : `<button data-act="recipe-buy" data-recipe="${r}" class="${s.money >= spec.recipePrice ? 'btn-primary' : ''}" ${s.money < spec.recipePrice ? 'disabled' : ''}>购买配方 ${spec.recipePrice} 金</button>`
        }</td>
        <td class="muted">自制 ${spec.materialsPerBatch} 料＝${spec.materialsPerBatch * ECONOMY.materialPrice} 金</td>
      </tr>`;
    })
    .join('');

  return `
    <section class="panel">
      <h3>${renderIcon('workbench', '回收整备台', 22)} 回收整备台 ${
        s.workbench.deployed
          ? `<span class="badge ok">已部署（机械师 ${LEVEL_ROMAN[s.mechanicLevel]} 级 · 人力上限 ${act.workerCap(s)}）</span>`
          : s.workbench.researched
            ? '<span class="badge info">已研究，待部署</span>'
            : '<span class="badge">未建成</span>'
      }</h3>
      <div class="row">
        <span>整备台图纸 <b data-k="blueprint">${s.workbenchBlueprint}</b></span>
        <span>设备零件 <b data-k="device-parts">${s.deviceParts}</b></span>
        <span>枪械零件 <b data-k="gun-parts">${s.gunParts}</b></span>
        <span>待修 AK-47 <b data-k="damaged-ak47">${s.damagedTutorialAk47}</b></span>
        <span>待拆损坏武器 <b data-k="damaged-weapons">${s.damagedWeapons}</b></span>
        <span>完好 AK-47 <b data-k="rifles">${s.rifles}</b></span>
      </div>
      ${
        wbProt
          ? '<div class="hint" data-k="a18-banner"><b>教学保护生效中：</b>「教学待修 AK-47」是首把主武器，维修需保留 2 个枪械零件。首修完成前将阻止拆解/出售该待修 AK-47，以及出售会导致凑不齐 2 个枪械零件的库存；首修完成后自动解除保护。</div>'
          : ''
      }
      ${
        !s.workbench.researched
          ? `<div class="row" style="margin-top:8px">
              <button data-act="wb-research" class="${resBlock ? '' : 'btn-primary'}" ${resBlock ? 'disabled' : ''}>研究整备台（图纸×1 ＋ ${WORKBENCH.researchMoneyCost} 金）</button>
              ${resBlock ? `<span class="muted">${esc(resBlock)}</span>` : '<span class="ok">研究完成后即可用 3 个设备零件部署</span>'}
            </div>`
          : !s.workbench.deployed
            ? `<div class="row" style="margin-top:8px">
                <button data-act="wb-deploy" class="${depBlock ? '' : 'btn-primary'}" ${depBlock ? 'disabled' : ''}>部署整备台（设备零件×${WORKBENCH.deployDevicePartsCost}）</button>
                ${depBlock ? `<span class="muted">${esc(depBlock)}</span>` : '<span class="ok">部署后触发机械师 Ⅰ→Ⅱ，普通人力上限 5→8</span>'}
              </div>`
            : `<div class="wb-grid" style="margin-top:10px">
                <div class="wb-card">
                  <div class="row"><b>教学待修 AK-47</b> <span class="badge">库存 ${s.damagedTutorialAk47}</span> ${wbProt ? '<span class="badge warn">教学必需 · 请保留首修</span>' : ''}</div>
                  <div class="muted">维修：枪械零件 −2、金币 −${WORKBENCH.repairMoneyCost} → 完好 AK-47 ＋1（设备零件不可替代枪械零件）。</div>
                  <div class="row">
                    <button data-act="wb-repair-ak47" class="${repBlock ? '' : 'btn-primary'}" ${repBlock ? 'disabled' : ''}>维修教学 AK-47（2 枪械零件 + ${WORKBENCH.repairMoneyCost} 金）</button>
                    <button data-act="wb-dismantle-ak47" class="${wbProt ? 'protected' : ''}">拆解教学 AK-47${wbProt ? '（受保护）' : ''}</button>
                    <button data-act="wb-sell-ak47" class="${wbProt ? 'protected' : ''}">出售教学 AK-47${wbProt ? '（受保护）' : ''}</button>
                  </div>
                  ${repBlock ? `<div class="muted">${esc(repBlock)}</div>` : ''}
                  ${disAkBlock && !wbProt ? `<div class="muted">${esc(disAkBlock)}</div>` : ''}
                  ${sellAkBlock && !wbProt ? `<div class="muted">${esc(sellAkBlock)}</div>` : ''}
                </div>
                <div class="wb-card">
                  <div class="row"><b>待拆损坏武器</b> <span class="badge">库存 ${s.damagedWeapons}</span></div>
                  <div class="muted">拆卸：损坏武器 −1 → 枪械零件 ＋${WORKBENCH.dismantleGunPartsYield}。</div>
                  <div class="row">
                    <button data-act="wb-dismantle-scrap" class="${disScrapBlock ? '' : 'btn-primary'}" ${disScrapBlock ? 'disabled' : ''}>拆解 1 件（得 ${WORKBENCH.dismantleGunPartsYield} 枪械零件）</button>
                    <button data-act="wb-sell-scrap" class="${sellScrapBlock && wbProt ? 'protected' : ''}" ${sellScrapBlock && !wbProt ? 'disabled' : ''}>出售 1 件（+${WORKBENCH.damagedWeaponSellPrice} 金）</button>
                  </div>
                  ${sellScrapBlock ? `<div class="muted">${esc(sellScrapBlock)}</div>` : ''}
                </div>
              </div>`
      }
    </section>

    <section class="panel">
      <h3>黑市 · 原料、装备与零件</h3>
      <div class="row">
        <span>子弹原料 ${ECONOMY.materialPrice} 金/份：</span>
        <button data-act="buy-mat" data-n="1" ${s.money < 2 ? 'disabled' : ''}>买 1 份（2 金）</button>
        <button data-act="buy-mat" data-n="2" ${s.money < 4 ? 'disabled' : ''}>买 2 份（4 金）</button>
        <button data-act="buy-mat" data-n="3" ${s.money < 6 ? 'disabled' : ''}>买 3 份（6 金）</button>
      </div>
      <div class="row">
        <span>备用手枪 ${ECONOMY.sparePistolPrice} 金：</span>
        <button data-act="buy-pistol" ${s.money < ECONOMY.sparePistolPrice ? 'disabled' : ''}>购买</button>
        <span style="margin-left:14px">枪械零件收购 ${WORKBENCH.gunPartSellPrice} 金/件（库存 ${s.gunParts}）：</span>
        <button data-act="sell-gun-part" class="${sellGpBlock && wbProt ? 'protected' : ''}" ${sellGpBlock && !wbProt ? 'disabled' : ''}>卖出 1 个（+${WORKBENCH.gunPartSellPrice} 金）</button>
      </div>
      ${sellGpBlock ? `<div class="muted">${esc(sellGpBlock)}</div>` : ''}
    </section>

    <section class="panel">
      <h3>黑市 · 弹药与配方</h3>
      <table>
        <tr><th>弹种</th><th>黑市卖给你</th><th>黑市收购</th><th>配方</th><th>自制成本</th></tr>
        ${ammoRows}
      </table>
      <p class="muted">余额不足时按钮置灰，失败不扣钱不吞物。卖出只按整批（12 发）。</p>
    </section>`;
}

// ---------- 页签 ④：备战（装备配套方案管理） ----------

function loadoutView(s: GameState): string {
  const cards = s.loadoutPresets
    .map((p) => {
      const info = act.evaluatePresetStock(s, p);
      const wName = WEAPONS[p.weapon].name;
      const rName = RECIPES[info.ammoRecipe].name;
      const iconSlot = p.weapon === 'ak47' ? 'ak47' : 'pistol';
      const ammoBuyPrice = RECIPES[info.ammoRecipe].buyBatchPrice;
      const needWeapon = info.weaponStock < 1;
      const needAmmo = info.ammoStock < p.ammo;
      const wBump = buyBumpKey === p.weapon ? 'stock-bump' : '';
      const aBump = buyBumpKey === info.ammoRecipe ? 'stock-bump' : '';

      return `<div class="loadout-card" data-preset-card="${esc(p.id)}">
        <div class="row" style="justify-content:space-between">
          <b>${renderIcon(iconSlot, wName, 20)} ${esc(p.name)}</b>
          <span class="badge ${info.maxSets > 0 ? 'ok' : 'warn'}" data-k="preset-sets-${esc(p.id)}">当前可配齐 ${info.maxSets} 套</span>
        </div>
        <div class="muted" style="margin-top:4px">
          主武器：<b>${wName}</b>（库存 <b class="${wBump}" data-k="stock-${p.weapon}">${info.weaponStock}</b> 把） ·
          适配弹药：<b>${rName}</b>（库存 <b class="${aBump}" data-k="stock-${info.ammoRecipe}">${info.ammoStock}</b> 发）
        </div>
        <div class="row" style="margin-top:8px">
          <span>单套带弹：</span>
          <button data-act="preset-ammo" data-pid="${esc(p.id)}" data-ammo="12" class="${p.ammo === 12 ? 'on' : ''}">12 发</button>
          <button data-act="preset-ammo" data-pid="${esc(p.id)}" data-ammo="24" class="${p.ammo === 24 ? 'on' : ''}">24 发</button>
          <input type="number" min="1" max="120" value="${p.ammo}" data-preset-ammo-input="${esc(p.id)}" style="width:66px"> 发
          ${!p.isDefault ? `<button data-act="preset-delete" data-pid="${esc(p.id)}" class="protected">删除</button>` : ''}
        </div>
        ${
          info.shortageText
            ? `<div class="row" style="margin-top:6px">
                <span class="warn">${esc(info.shortageText)}</span>
                ${needWeapon && p.weapon === 'pistol' ? `<button data-act="quick-buy-pistol" class="btn-primary" ${s.money < ECONOMY.sparePistolPrice ? 'disabled' : ''}>＋ 买手枪（${ECONOMY.sparePistolPrice} 金）</button>` : ''}
                ${needAmmo ? `<button data-act="quick-buy-ammo" data-recipe="${info.ammoRecipe}" class="btn-primary" ${s.money < ammoBuyPrice ? 'disabled' : ''}>＋ 买 12 发${rName.replace('一级', '')}（${ammoBuyPrice} 金）</button>` : ''}
                <button data-tab="production">去生产线造弹</button>
                ${needWeapon && p.weapon === 'ak47' ? '<button data-tab="market">去整备台修枪</button>' : ''}
              </div>`
            : `<div class="row" style="margin-top:6px"><span class="ok">库存就绪，可在「区域图」按套一键出征</span><button data-tab="region">前往区域图</button></div>`
        }
      </div>`;
    })
    .join('');

  return `
    <section class="panel">
      <div class="row" style="justify-content:space-between">
        <h3>装备配套方案管理（Loadout Presets）</h3>
        ${buyPopText ? `<span class="float-pop buy" data-k="buy-pop">${esc(buyPopText)}</span>` : ''}
      </div>
      <p class="muted">在此预设并维护出征装备配套方案，缺枪缺弹可直接就地按黑市价补齐。</p>
      <div class="loadout-grid">${cards}</div>
    </section>

    <section class="panel">
      <h3>新增自定义配套方案</h3>
      <div class="row">
        <input id="new-preset-name" type="text" placeholder="方案名称（如：重装步枪）" value="${esc(newPresetName)}" style="width:180px">
        <select id="new-preset-weapon">
          <option value="pistol" ${newPresetWeapon === 'pistol' ? 'selected' : ''}>手枪（一级手枪弹）</option>
          <option value="ak47" ${newPresetWeapon === 'ak47' ? 'selected' : ''}>AK-47（一级步枪弹）</option>
        </select>
        <span>带弹</span>
        <input id="new-preset-ammo" type="number" min="1" max="120" value="${newPresetAmmo}" style="width:68px"> 发
        <button data-act="preset-add" class="btn-primary">保存新方案</button>
      </div>
    </section>`;
}

// ---------- 页签 ⑤：区域图（纯探索 + 选人选套出征） ----------

function fmtCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function regionView(s: GameState): string {
  const tile = findTile(s.world, selectedTileId) ?? s.world.tiles[0]!;
  const squad = act.buildSquadFromPresetCounts(s, expeditionPresetCounts);
  const pvExp = act.previewExpedition(s, tile.id, squad);
  const idle = idleWorkers(s);
  const prod = productionWorkers(s);
  const recBlock = act.recruitBlock(s);

  const tilesHtml = s.world.tiles
    .map((t) => {
      const sel = t.id === tile.id ? 'selected' : '';
      let sub = '';
      if (t.kind === 'ark') sub = '大本营';
      else if (t.kind === 'tutorial_wreck') sub = s.world.tutorialWreckClaimed ? '已领取' : '一次性首探';
      else if (t.kind === 'resource_point' && t.resourcePoint) {
        sub =
          t.resourcePoint.owner === 'player'
            ? '已占领 +3料/分'
            : `守军 ${t.resourcePoint.garrisonAlive}/${t.resourcePoint.garrisonMax}`;
      } else if (t.kind === 'explore_spot' && t.testQuota) {
        sub = isExploreSpotClosed(t)
          ? '已关闭'
          : `配额 ${totalQuotaRemaining(t.testQuota)}/${totalQuotaInitial(t.testQuota)}`;
      } else {
        sub = '战术迷雾';
      }
      const ownedCls = t.resourcePoint?.owner === 'player' ? 'owned' : '';
      return `<button class="map-tile ${t.kind} ${ownedCls} ${sel}" data-act="select-tile" data-tile="${t.id}">
        <span class="tile-icon">${renderIcon(t.kind, t.name, 22)}</span>
        <span class="tile-name">${esc(t.kind === 'fog' ? '迷雾海域' : t.name)}</span>
        <span class="tile-sub">${esc(sub)}</span>
      </button>`;
    })
    .join('');

  let intelDetail = '';
  if (tile.kind === 'ark') {
    intelDetail = '<p class="muted">方舟大本营：经营与出航起点，不可被攻占。</p>';
  } else if (tile.kind === 'tutorial_wreck') {
    intelDetail = `
      <p><b>一次性教学残骸</b>（无战斗、不扣配额）· <span data-k="wreck-claimed" class="${s.world.tutorialWreckClaimed ? 'muted' : 'ok'}">${s.world.tutorialWreckClaimed ? '已领取' : '未领取'}</span></p>
      <p class="muted">首探奖励：整备台图纸×1、设备零件×3、损坏武器×2（含待修 AK-47）、子弹原料×3。</p>`;
  } else if (tile.kind === 'resource_point' && tile.resourcePoint) {
    const rp = tile.resourcePoint;
    const nextSec =
      rp.owner === 'player' && rp.lastYieldClockMs !== null
        ? Math.max(1, Math.ceil((rp.lastYieldClockMs + MINUTE_MS - s.clockMs) / 1000))
        : null;
    const regenRemMs = rp.garrisonAlive < rp.garrisonMax ? BATTLE.garrisonRegenIntervalMs - rp.garrisonRegenMs : 0;
    intelDetail = `
      <p><b>状态：</b><span data-k="yard-owner" class="${rp.owner === 'player' ? 'ok' : ''}">${rp.owner === 'player' ? '我方已占领（+3 料/分）' : '中立 · 2.5D 占领战'}</span>${nextSec !== null ? ` · 下次入仓 ${nextSec}s` : ''}</p>
      ${
        rp.owner === 'neutral'
          ? `<div class="row" style="margin:6px 0">
              <span>守军兵力：</span>
              ${garrisonBarHtml(rp.patrolAlive, rp.nestAlive)}
              <b data-k="node-garrison">${rp.garrisonAlive}/${rp.garrisonMax}</b>
              <span class="muted">（巡逻 ${rp.patrolAlive} + 巢穴 ${rp.nestAlive}）</span>
            </div>
            ${
              rp.garrisonAlive < rp.garrisonMax
                ? `<div class="muted" data-k="garrison-regen">每小时恢复 1 只（先补巢穴再补巡逻）· 距恢复 +1 只：<b>${fmtCountdown(regenRemMs)}</b></div>`
                : '<div class="muted">守军满编（撤退/战败将持久化保留击杀进度；强退回滚）。首次占领机械师 Ⅱ→Ⅲ（上限 8→12）。</div>'
            }`
          : '<p class="ok">该资源点已稳定供料，无需重复出征。</p>'
      }`;
  } else if (tile.kind === 'explore_spot' && tile.testQuota) {
    const q = tile.testQuota;
    const rem = totalQuotaRemaining(q);
    const closed = isExploreSpotClosed(tile);
    const rows = (Object.keys(q.remaining) as Array<keyof typeof q.remaining>)
      .map((g) => `<tr><td>${LOOT_GRADE_NAMES[g]}</td><td data-k="quota-${g}">${q.remaining[g]} / ${q.initial[g]}</td></tr>`)
      .join('');
    intelDetail = `
      <p><b>普通探索点</b> <span class="badge info">测试用配额</span> ${closed ? '<span class="badge warn" data-k="spot-closed">已关闭</span>' : '<span class="badge ok">可探索</span>'}</p>
      <p class="muted">${esc(q.label)} · 总剩余：<b data-k="quota-total">${rem}</b> / ${totalQuotaInitial(q)}</p>
      <table><tr><th>品级（测试用）</th><th>剩余 / 初始</th></tr>${rows}</table>`;
  } else {
    intelDetail = '<p class="muted">未探索迷雾海域，暂不可派遣。</p>';
  }

  let dispatchCard = '';
  if (s.activeBattle) {
    dispatchCard = `
      <section class="panel" data-k="expedition-active">
        <h3>沿岸回收场 2.5D 占领战进行中</h3>
        <div class="muted">请在上方 2.5D 战场指挥小队；出发后快照已锁定。</div>
        <div class="row">
          <button data-act="exp-reinforce" class="protected">尝试增援（已锁定）</button>
          <button data-act="exp-recall" class="protected">尝试中途调回（已锁定）</button>
        </div>
      </section>`;
  } else if (s.expedition) {
    const exp = s.expedition;
    dispatchCard = `
      <section class="panel" data-k="expedition-active">
        <h3>出征进行中（快照已锁定）</h3>
        <div class="row">
          <span>目标：<b>${esc(exp.targetName)}</b></span>
          <span>出征人数：<b data-k="exp-workers">${exp.snapshot.workers}</b> 人</span>
          <span>预计返航：<b>${Math.ceil(exp.remainingMs / 1000)}</b> 秒</span>
        </div>
        <div class="row">
          <button data-act="exp-reinforce" class="protected">尝试增援（已锁定）</button>
          <button data-act="exp-recall" class="protected">尝试中途调回（已锁定）</button>
        </div>
      </section>`;
  } else if (tile.kind !== 'ark' && tile.kind !== 'fog') {
    const presetRows = s.loadoutPresets
      .map((p) => {
        const cnt = expeditionPresetCounts[p.id] ?? 0;
        const info = act.evaluatePresetStock(s, p);
        const canAddMore = squad.length < Math.max(1, idle) && cnt < info.maxSets;
        const ammoBuyPrice = RECIPES[info.ammoRecipe].buyBatchPrice;
        return `<div class="preset-pick-row">
          <div>
            <b>${renderIcon(p.weapon === 'ak47' ? 'ak47' : 'pistol', p.name, 16)} ${esc(p.name)}</b>
            <span class="muted">（${WEAPONS[p.weapon].name}+${p.ammo}发 · 可配 ${info.maxSets} 套）</span>
            ${
              info.maxSets === 0
                ? `<div class="row" style="margin:3px 0 0">
                    ${info.weaponStock < 1 && p.weapon === 'pistol' ? `<button data-act="quick-buy-pistol" style="font-size:11px" ${s.money < ECONOMY.sparePistolPrice ? 'disabled' : ''}>买手枪 ${ECONOMY.sparePistolPrice}金</button>` : ''}
                    ${info.ammoStock < p.ammo ? `<button data-act="quick-buy-ammo" data-recipe="${info.ammoRecipe}" style="font-size:11px" ${s.money < ammoBuyPrice ? 'disabled' : ''}>买12发弹 ${ammoBuyPrice}金</button>` : ''}
                  </div>`
                : ''
            }
          </div>
          <div class="row" style="margin:0">
            <button data-act="exp-preset-delta" data-pid="${esc(p.id)}" data-d="-1" ${cnt <= 0 ? 'disabled' : ''}>−</button>
            <b data-k="pick-${esc(p.id)}">${cnt}</b> 人
            <button data-act="exp-preset-delta" data-pid="${esc(p.id)}" data-d="1" ${!canAddMore ? 'disabled' : ''}>＋</button>
          </div>
        </div>`;
      })
      .join('');

    dispatchCard = `
      <section class="panel" data-panel="dispatch-card">
        <div class="row" style="justify-content:space-between">
          <h3>极简出征 · ${esc(tile.name)}</h3>
          ${buyPopText ? `<span class="float-pop buy" data-k="buy-pop">${esc(buyPopText)}</span>` : ''}
        </div>
        <div class="row" style="justify-content:space-between; margin-bottom:6px">
          <span class="muted">待命雇佣工 <b>${idle}</b> 人 · 已选 <b>${squad.length}</b> 人</span>
          <div class="row" style="margin:0">
            ${idle < Math.max(1, squad.length) && prod > 0 ? '<button data-act="pull-worker">从产线抽调 1 人</button>' : ''}
            ${idle < Math.max(1, squad.length) ? `<button data-act="recruit" class="${recBlock ? '' : 'btn-primary'}" ${recBlock ? 'disabled' : ''}>就地招募（${ECONOMY.recruitFee} 金）</button>` : ''}
            <button data-act="exp-quick-solo">单人手枪</button>
            <button data-act="exp-quick-pair">双人手枪+步枪</button>
          </div>
        </div>
        ${presetRows}
        ${pvExp.blockReason ? `<div class="warn" data-k="dispatch-block" style="margin-top:6px">${esc(pvExp.blockReason)}</div>` : '<div class="ok" data-k="loadout-status" style="margin-top:6px">配装就绪 · 出发后快照锁定</div>'}
        <div class="row" style="margin-top:10px">
          <button data-act="dispatch" class="${pvExp.canDispatch ? 'btn-primary' : ''}" ${pvExp.canDispatch ? '' : 'disabled'}>立即出征 → ${esc(tile.name)}</button>
        </div>
      </section>`;
  }

  return `
    <div class="region-layout">
      <section class="panel">
        <h3>${renderIcon('ark', '海岸战术海图', 22)} 海岸战术海图（5×5）</h3>
        <div class="coastal-map-wrap" data-scene="coastal-chart" style="background-image:url('${SCENE_BGS.coastalChart}')">
          <svg class="route-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <line x1="30" y1="50" x2="50" y2="50" stroke="#d9a441" stroke-width="0.9" stroke-dasharray="2.5 2" opacity="0.85"/>
            <line x1="50" y1="50" x2="70" y2="50" stroke="#7fb069" stroke-width="0.9" stroke-dasharray="2.5 2" opacity="0.85"/>
            <line x1="50" y1="50" x2="50" y2="30" stroke="#7ea6d9" stroke-width="0.8" stroke-dasharray="2 2" opacity="0.75"/>
            <line x1="70" y1="50" x2="70" y2="70" stroke="#7ea6d9" stroke-width="0.8" stroke-dasharray="2 2" opacity="0.75"/>
          </svg>
          <div class="map-grid" data-k="map-grid">${tilesHtml}</div>
        </div>
        <div class="muted" style="margin-top:8px">点击任意节点查看情报与极简出征，绝不误开战。</div>
      </section>
      <div>
        <section class="panel" data-panel="tile-intel">
          <h3>${renderIcon(tile.kind, tile.name, 22)} ${esc(tile.kind === 'fog' ? '迷雾海域' : tile.name)}（${tile.x}, ${tile.y}）</h3>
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
        <span class="val" data-k="settle-rem-garrison">${res.capturedControl ? '0 / 6（已占领）' : `${res.remainingGarrison} / ${res.garrisonMax}`}</span>
      </div>
      <div class="settlement-stat">
        <span class="label">弹药消耗</span>
        <span class="val">手枪弹 ${res.ammoSpent.pistol1} · 步枪弹 ${res.ammoSpent.rifle1}</span>
      </div>
      <div class="settlement-stat" style="grid-column:1 / -1">
        <span class="label">本场战利品与回收</span>
        <div class="row" style="margin:4px 0 0">
          <span class="badge ok">${renderIcon('warehouse', '原料', 16)} 原料 +${res.lootGranted.materials}</span>
          <span class="badge ok">${renderIcon('ak47', '枪械零件', 16)} 枪械零件 +${res.lootGranted.gunParts}</span>
          <span class="badge">回收枪械：手枪 ${res.recoveredPistols} · AK-47 ${res.recoveredRifles}</span>
        </div>
      </div>
    </div>
    ${res.capturedControl ? '<div class="ok">已取得沿岸回收场控制权：每满 1 分钟自动入仓 3 份子弹原料</div>' : ''}
    ${res.mechanicLeveledUp ? '<div class="ok" style="margin-top:4px">机械师晋升至 Ⅲ 级，雇佣人力上限 8 → 12！</div>' : ''}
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

function offlineView(r: Report): string {
  const min = (r.elapsedMs / 60_000).toFixed(1);
  const rawHrs = (r.rawGapMs / 3_600_000).toFixed(1);
  if (r.offlineFrozenForLoss) {
    return `<div class="modal"><div data-k="offline-bill">
      <h3>离线结算已锁定（防亏保护）</h3>
      <div class="hint" data-k="offline-frozen-msg">离线前处于净亏损状态，已自动锁定离线结算（无收益、无亏损）。</div>
      <table>
        <tr><td>实际离开时长</td><td>${rawHrs} 小时</td></tr>
        <tr><td>离线收益 / 扣薪</td><td>+0 金 / 0 金（资产与人力保持离线前状态不变）</td></tr>
      </table>
      <div class="row" style="margin-top:12px"><button data-act="close-offline" class="btn-primary">确认并继续经营</button></div>
    </div></div>`;
  }
  const capNote = r.cappedByOfflineLimit ? `（已按 8 小时上限截断，实际离开 ${rawHrs} 小时）` : '（上限 8 小时）';
  const filteredEvents = r.events.filter((e) => !e.includes('周期产出')).slice(-8);
  return `<div class="modal"><div data-k="offline-bill">
    <h3>离线账单 · 离开期间结算</h3>
    <table>
      <tr><td>有效离线时长</td><td data-k="off-min">${min} 分钟${capNote}</td></tr>
      <tr><td>成品入库</td><td>${r.batchesCompleted} 批（手枪弹 +${r.ammoProduced.pistol1} 发，步枪弹 +${r.ammoProduced.rifle1} 发）</td></tr>
      <tr><td>资源点原料入库</td><td data-k="off-rp-mat">+${r.resourceMaterialsGained} 份（总原料 −${r.materialsUsed}／+${r.materialsGained}）</td></tr>
      <tr><td>售货／代加工收入</td><td data-k="off-income">+${r.income} 金（代加工 ${r.contractsCompleted} 单；未售成品不计入金币）</td></tr>
      <tr><td>工资应付／实付</td><td data-k="off-wages">${r.wagesDue}／${r.wagesPaid} 金（同刻先收后付）</td></tr>
      <tr><td>新增欠薪</td><td data-k="off-debt" class="${r.debtAdded ? 'warn' : ''}">${r.debtAdded} 金</td></tr>
      <tr><td>遣散人数</td><td>待命 ${r.dismissedIdle} 人，制造 ${r.dismissedProduction} 人</td></tr>
      <tr><td>停工原因</td><td>${r.stopReasons.length ? esc(r.stopReasons.join('；')) : '无停工'}</td></tr>
    </table>
    ${filteredEvents.length ? `<p class="muted">${filteredEvents.map(esc).join('<br>')}</p>` : ''}
    <div class="row" style="margin-top:10px"><button data-act="close-offline" class="btn-primary">确认并继续经营</button></div>
  </div></div>`;
}

// ---------- 事件 ----------

app.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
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
  } else if (t.dataset.autoKeep && state) {
    const lid = t.dataset.autoKeep;
    run((s) => act.setLineAutomation(s, lid, { autoSellKeepRounds: Number(t.value) }));
  }
});
window.addEventListener('pointerdown', () => (pointerHeld = true));
window.addEventListener('pointerup', () => setTimeout(() => (pointerHeld = false), 0));
window.addEventListener('pointercancel', () => (pointerHeld = false));

function onClick(b: HTMLButtonElement): void {
  const d = b.dataset;
  if (d.tab) {
    tab = d.tab as Tab;
    render();
    return;
  }
  const recipe = d.recipe as RecipeId;
  const line = d.line ?? '';
  switch (d.act) {
    case 'register':
      state = register(kv, Date.now(), saveKey());
      tab = 'production';
      syncBattleMount();
      render();
      return;
    case 'close-offline':
      offlineReport = null;
      render();
      return;
    case 'close-settlement':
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
      battleSettlement = null;
      ledger.length = 0;
      tab = 'production';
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
        offlineReport = loaded.report;
        record(loaded.report);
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
    case 'repay-all':
      repayInput = null;
      return run((s) => act.repayDebt(s, s.wageDebt), '已清零全部欠薪');
    case 'buy-mat':
      return run((s) => act.buyMaterials(s, Number(d.n)));
    case 'buy-pistol':
      return run(act.buyPistol);
    case 'buy-ammo':
      return run((s) => act.buyAmmoBatch(s, recipe));
    case 'sell-ammo': {
      const batches = Math.max(1, Number(d.batches) || 1);
      return run((s) => act.sellAmmoBatch(s, recipe, batches));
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
      return run(act.researchWorkbench, '已完成回收整备台研究（消耗图纸×1、4 金）');
    case 'wb-deploy':
      return run(act.deployWorkbench, '已部署回收整备台：机械师等级升至 Ⅱ，普通人力上限 5→8');
    case 'wb-dismantle-scrap':
      return run(
        (s) => act.dismantleWeapon(s, 'damaged_weapon'),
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
      return run(act.repairTutorialRifle, '已修好教学 AK-47！教学保护解除，余料可正常交易');
    case 'preset-ammo':
      return run((s) => act.updateLoadoutPreset(s, d.pid ?? '', { ammo: Number(d.ammo) }));
    case 'preset-delete':
      return run((s) => {
        const pid = d.pid ?? '';
        const r = act.deleteLoadoutPreset(s, pid);
        if (r.ok) delete expeditionPresetCounts[pid];
        return r;
      }, '已删除自定义装备配套');
    case 'preset-add':
      return run((s) => {
        const r = act.addLoadoutPreset(s, newPresetName, newPresetWeapon, newPresetAmmo);
        if (r.ok) {
          newPresetName = '';
          newPresetAmmo = 12;
        }
        return r;
      }, '已保存新的装备配套方案');
    case 'select-tile':
      selectedTileId = d.tile ?? MAP_TILE_IDS.tutorialWreck;
      render();
      return;
    case 'exp-preset-delta': {
      const pid = d.pid ?? '';
      const delta = Number(d.d);
      const cur = expeditionPresetCounts[pid] ?? 0;
      const next = Math.max(0, cur + delta);
      expeditionPresetCounts[pid] = next;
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
    case 'dispatch':
      return run((s) => {
        const squad = act.buildSquadFromPresetCounts(s, expeditionPresetCounts);
        return act.dispatchExpedition(s, selectedTileId, squad);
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
      if (loaded.battleAbortedOnReload) {
        ledger.unshift('上次离开时尚未结算战斗：已按战前快照恢复人力、装备与余弹，未回滚经营进度');
        showToast('已恢复开战前快照');
      }
      if (loaded.report.elapsedMs >= 5_000 || loaded.report.offlineFrozenForLoss) offlineReport = loaded.report;
    }
  } catch (e) {
    showToast(`存档无法读取（${(e as Error).message}），请重新开始`);
  }
}

boot();
syncBattleMount();
setInterval(tick, 200);
setInterval(persist, 5_000);
window.addEventListener('beforeunload', persist);
render();
