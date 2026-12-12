import './ui/style.css';
import { renderIcon } from './assets/icons.ts';
import { BattleView } from './battle/BattleView.ts';
import type { BattleSettlement } from './core/battle.ts';
import {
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
import { forecast } from './core/preview.ts';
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
  record(syncToReal(state, Date.now()));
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
      <span class="${statusCls}" data-k="battle-status">${isDeploy ? '场上已明牌 2 只初期守军，右键部署区调位' : CAPTURE_STATUS_TEXT[b.captureStatus]}</span>
      ${
        b.retreatRemainingMs !== null
          ? `<span class="warn" data-k="battle-retreat">撤离倒计时 ${(b.retreatRemainingMs / 1000).toFixed(1)} 秒（期间仍可移动部署）</span>`
          : ''
      }
    </div>
    <div class="row">
      ${unitTags}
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
    record(syncToReal(state, Date.now()));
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
  record(syncToReal(state, Date.now()));
  if (document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'SELECT' && !pointerHeld) {
    render();
  }
}

function record(r: Report): void {
  if (!state) return;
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
  record(syncToReal(state, Date.now()));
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
  const nextWageSec = Math.ceil((MINUTE_MS - (s.clockMs % MINUTE_MS)) / 1000);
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
        ? '代加工中 (+4金/分)'
        : '待命';
  const repayMax = Math.min(s.money, s.wageDebt);
  const repayVal = repayInput ?? repayMax;

  return `<header class="bar">
    <div class="stats">
      <span>金币 <b data-k="money">${s.money}</b></span>
      <span>子弹原料 <b data-k="materials">${s.materials}</b></span>
      <span>${renderIcon('pistol_ammo', '手枪弹', 16)} 手枪弹 <b data-k="pistol1">${s.ammo.pistol1}</b> 发</span>
      ${s.learned.rifle1 || s.ammo.rifle1 > 0 ? `<span>${renderIcon('rifle_ammo', '步枪弹', 16)} 步枪弹 <b data-k="rifle1">${s.ammo.rifle1}</b> 发</span>` : ''}
      <span>手枪 <b data-k="pistols">${s.pistols}</b></span>
      ${s.rifles > 0 || s.workbench.deployed ? `<span>${renderIcon('ak47', 'AK-47', 16)} AK-47 <b data-k="rifles">${s.rifles}</b></span>` : ''}
      ${yardOwned ? `<span class="ok" data-k="yard-yield">沿岸回收场 +3料/分（${nextYieldSec}s）</span>` : ''}
      ${s.activeBattle ? `<span class="ok">交战中：${esc(s.activeBattle.targetName)}</span>` : s.expedition ? `<span class="ok">出征中：${esc(s.expedition.targetName)}</span>` : ''}
    </div>

    <div class="workforce-bar" data-k="workforce-bar">
      <span><b>人力</b>：核心技师 <b>1</b>（免薪·${corePostText}）＋ 普通队员 <b data-k="workers">${s.workers}</b>/<b data-k="worker-cap">${cap}</b>（机械师 ${LEVEL_ROMAN[s.mechanicLevel]}）</span>
      <span class="muted">待命 <b data-k="idle">${idle}</b> · 制造 <b data-k="prod">${prod}</b> · 出征 <b data-k="deployed">${s.deployed}</b></span>
      <span>净收支 <b data-k="net">${fmtNet(f.netPerMinute)}</b> 金/分${s.workers > 0 ? `（${nextWageSec}s 后发薪 ${s.workers} 金）` : ''}</span>
      <button data-act="recruit" class="${recBlock ? '' : 'btn-primary'}" ${recBlock ? 'disabled' : ''} title="${esc(recBlock ?? '招募 1 名普通队员，费用 6 金，工资 1 金/分')}">＋ 招募（${ECONOMY.recruitFee} 金）</button>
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
  'no-recipe': '请选择下方弹药配方以自动投产',
  'no-staff': '无人待机：点击「＋ 派人」自动调配人力',
  'no-material': '缺料待机（补料后自动续产，在制批次不受影响）',
};

function productionView(s: GameState): string {
  const f = forecast(s);
  const idleTotal = idleWorkers(s) + (s.captain.kind === 'idle' ? 1 : 0);
  const recBlock = act.recruitBlock(s);
  const isContract = s.captain.kind === 'contract';

  const linesHtml = s.lines.map((l) => lineCardView(s, l, idleTotal, recBlock)).join('');

  // 专用线开启区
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

  return `
    ${linesHtml}
    <section class="panel">
      <div class="row" style="justify-content:space-between">
        <div>
          <h3>核心技师代加工（零资产兜底／赚现金）</h3>
          <div class="muted">每 30 秒完成 1 单 ＋${ECONOMY.contractPay} 金（＋4 金/分，不耗原料、不增库存）。开启时占用免费核心技师，关闭后自动归回基础线。</div>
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
    <section class="panel">
      <h3>产线熟练度与专用学徒线</h3>
      <div class="muted">预计总产量：手枪弹 <b>${Math.round(f.rounds.pistol1)}</b> 发/分 · 步枪弹 <b>${Math.round(f.rounds.rifle1)}</b> 发/分</div>
      ${apprenticeBtns}
    </section>`;
}

function lineCardView(s: GameState, line: Line, idleTotal: number, recBlock: string | null): string {
  const hasCaptain = s.captain.kind === 'line' && s.captain.lineId === line.id;
  const totalCrew = line.staff + (hasCaptain ? 1 : 0);
  const statuses = stationStatuses(s, line);
  const block = lineStartBlock(s, line);
  const isRunning = line.active && !block;
  const lineTitle = line.kind === 'base' ? '基础弹药流水线' : `专用流水线 · ${RECIPES[line.recipe!].name}`;

  // 可视化人手槽位（最多 5 个工位）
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
              ? '等待移交（不占人）'
              : '无人暂停（进度保留）';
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
      : block
        ? '<span class="badge warn">待机</span>'
        : '<span class="badge ok">自动流转中</span>';

  return `<section class="line-card" data-line-panel="${line.id}">
    <div class="line-visual-head">
      <div class="row" style="margin:0">
        <b>${esc(lineTitle)}</b>
        ${statusBadge}
        ${line.recipe ? `<span class="muted">${RECIPES[line.recipe].name}</span>` : '<span class="muted">未选配方</span>'}
      </div>
      <div class="row" style="margin:0">
        <button data-act="toggle" data-line="${line.id}" ${!line.recipe ? 'disabled' : ''}>${line.active ? '暂停开新批' : '继续生产'}</button>
      </div>
    </div>

    <div class="row">
      <span>选择配方（选定自动开工）：</span>
      ${recipeChips}
    </div>

    <div class="crew-slots" data-k="crew-slots-${line.id}">
      <span>在岗人手（<b>${totalCrew}</b>/5）：</span>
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
    ${
      line.active && block
        ? `<div class="muted" style="margin-top:6px">${(BLOCK_TEXT[block] ?? '')} ${block === 'no-material' ? '<button data-tab="market" style="margin-left:6px">去黑市买料</button>' : ''}</div>`
        : isRunning
          ? '<div class="muted" style="margin-top:6px">选定配方且有人有料即自动流转；撤人暂停保留当前工段进度。</div>'
          : ''
    }
  </section>`;
}

// ---------- 页签 ②：仓库（纯库存、产出总览与结算记录） ----------

function warehouseView(s: GameState): string {
  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint;
  const yardOwned = yard?.owner === 'player';

  return `
    <div class="inv-grid">
      <section class="panel">
        <h3>原料与弹药库存</h3>
        <table>
          <tr><td>子弹原料</td><td><b>${s.materials}</b> 份</td></tr>
          <tr><td>${renderIcon('pistol_ammo', '一级手枪弹', 18)} 一级手枪弹</td><td><b>${s.ammo.pistol1}</b> 发</td></tr>
          <tr><td>${renderIcon('rifle_ammo', '一级步枪弹', 18)} 一级步枪弹</td><td><b>${s.ammo.rifle1}</b> 发</td></tr>
        </table>
      </section>

      <section class="panel">
        <h3>武器装备库存</h3>
        <table>
          <tr><td>完好手枪</td><td><b>${s.pistols}</b> 把</td></tr>
          <tr><td>${renderIcon('ak47', 'AK-47', 18)} 完好 AK-47</td><td><b>${s.rifles}</b> 把</td></tr>
          <tr><td>教学待修 AK-47</td><td><b data-k="damaged-ak47">${s.damagedTutorialAk47}</b> 把</td></tr>
          <tr><td>待拆损坏武器</td><td><b data-k="damaged-weapons">${s.damagedWeapons}</b> 件</td></tr>
        </table>
      </section>

      <section class="panel">
        <h3>零件与图纸库存</h3>
        <table>
          <tr><td>${renderIcon('workbench', '整备台图纸', 18)} 整备台图纸</td><td><b data-k="blueprint">${s.workbenchBlueprint}</b> 张</td></tr>
          <tr><td>设备零件（部署整备台用）</td><td><b data-k="device-parts">${s.deviceParts}</b> 个</td></tr>
          <tr><td>枪械零件（维修／出售用）</td><td><b data-k="gun-parts">${s.gunParts}</b> 个</td></tr>
        </table>
      </section>
    </div>

    <section class="panel">
      <h3>资源点周期产出总览</h3>
      ${
        yardOwned
          ? `<p class="ok"><b>沿岸回收场</b>（已占领）：每满 1 分钟自动向仓库入库 <b>3 份子弹原料</b>（离线与刷新同样生效，无需守军或手动领取）。</p>`
          : `<p class="muted">尚未占领沿岸回收场。修好 AK-47 并配齐双人小队后，前往「区域图」占领沿岸回收场即可开启每分钟 +3 份原料自动供料。</p>`
      }
    </section>

    ${ledgerView()}`;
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
      const canSell = s.ammo[r] >= spec.roundsPerBatch;
      return `<tr>
        <td>${renderIcon(r === 'pistol1' ? 'pistol_ammo' : 'rifle_ammo', spec.name, 18)} ${spec.name}（${spec.roundsPerBatch} 发/批）</td>
        <td>买 ${buyCost} <button data-act="buy-ammo" data-recipe="${r}" ${s.money < buyCost ? 'disabled' : ''}>买入</button></td>
        <td>卖 ${spec.sellBatchPrice} <button data-act="sell-ammo" data-recipe="${r}" ${!canSell ? 'disabled' : ''}>卖出</button></td>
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
                ${depBlock ? `<span class="muted">${esc(depBlock)}</span>` : '<span class="ok">部署后触发机械师 Ⅰ→Ⅱ，普通人力上限 3→5</span>'}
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
      return `<div class="loadout-card" data-preset-card="${esc(p.id)}">
        <div class="row" style="justify-content:space-between">
          <b>${renderIcon(iconSlot, wName, 20)} ${esc(p.name)}</b>
          <span class="badge ${info.maxSets > 0 ? 'ok' : 'warn'}" data-k="preset-sets-${esc(p.id)}">当前可配齐 ${info.maxSets} 套</span>
        </div>
        <div class="muted" style="margin-top:4px">主武器：<b>${wName}</b>（仓库现有 ${info.weaponStock} 把） · 适配弹药：<b>${rName}</b>（现有 ${info.ammoStock} 发）</div>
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
                <button data-tab="production">去生产线造弹</button>
                <button data-tab="market">去黑市／整备台</button>
              </div>`
            : `<div class="row" style="margin-top:6px"><span class="ok">库存就绪，可在「区域图」按套直接出征</span><button data-tab="region">前往区域图</button></div>`
        }
      </div>`;
    })
    .join('');

  return `
    <section class="panel">
      <h3>装备配套方案管理（Loadout Presets）</h3>
      <p class="muted">在此预设并维护出征装备配套方案，出征时只需在「区域图」按套勾选，无需逐人重复填弹。</p>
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
      else if (t.kind === 'resource_point') sub = t.resourcePoint?.owner === 'player' ? '已占领 +3/分' : '2.5D 占领战';
      else if (t.kind === 'explore_spot' && t.testQuota) {
        sub = isExploreSpotClosed(t)
          ? '已关闭'
          : `测试配额 ${totalQuotaRemaining(t.testQuota)}/${totalQuotaInitial(t.testQuota)}`;
      } else {
        sub = '未探索迷雾';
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
      <p><b>性质：</b>一次性教学残骸（无战斗、不授予控制权、不扣普通探索点配额）。</p>
      <p><b>领取状态：</b><span data-k="wreck-claimed" class="${s.world.tutorialWreckClaimed ? 'muted' : 'ok'}">${s.world.tutorialWreckClaimed ? '已领取（再次访问不重复发奖）' : '未领取（首次探索固定入库）'}</span></p>
      <p class="muted">固定首探奖励：整备台图纸×1、设备零件×3、损坏武器×2（含教学待修 AK-47×1、待拆损坏件×1）、子弹原料×3。</p>`;
  } else if (tile.kind === 'resource_point' && tile.resourcePoint) {
    const rp = tile.resourcePoint;
    const nextSec =
      rp.owner === 'player' && rp.lastYieldClockMs !== null
        ? Math.max(1, Math.ceil((rp.lastYieldClockMs + MINUTE_MS - s.clockMs) / 1000))
        : null;
    intelDetail = `
      <p><b>性质：</b>可占领资源点（归属：<span data-k="yard-owner" class="${rp.owner === 'player' ? 'ok' : ''}">${rp.owner === 'player' ? '我方已占领' : '中立'}</span>）。</p>
      <p><b>周期产出：</b>占领后每满 1 分钟自动入仓 <b>${rp.yieldMaterialsPerMin}</b> 份子弹原料（无需常驻守军或手动领取）${nextSec !== null ? ` · 下次入仓：<b>${nextSec}</b> 秒后` : ''}。</p>
      ${
        rp.owner === 'neutral'
          ? '<p class="hint">2.5D 占领战（方案 B）：进场先进入战前部署暂停态，明牌可见 2 只初期守军与右侧巢穴增援口（占领 50% 增援 1 只）；累计占圈 20 秒即胜，首次占领机械师 Ⅱ→Ⅲ（上限 5→7）。</p>'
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
      <p><b>性质：</b>普通探索点 <span class="badge info">测试用配额</span> ${closed ? '<span class="badge warn" data-k="spot-closed">已关闭</span>' : '<span class="badge ok">可探索</span>'}</p>
      <p class="muted">${esc(q.label)} · 总剩余：<b data-k="quota-total">${rem}</b> / ${totalQuotaInitial(q)}（可能仅获资源不扣配额；全部归零后关闭）。</p>
      <table><tr><th>品级（测试用）</th><th>剩余 / 初始</th></tr>${rows}</table>`;
  } else {
    intelDetail = '<p class="muted">未探索迷雾海域，暂不可派遣。</p>';
  }

  let dispatchCard = '';
  if (s.activeBattle) {
    dispatchCard = `
      <section class="panel" data-k="expedition-active">
        <h3>沿岸回收场 2.5D 占领战进行中</h3>
        <div class="muted">请在上方 2.5D 战场指挥小队；出发后快照已锁定，不可增援或中途调回。</div>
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
        return `<div class="preset-pick-row">
          <div>
            <b>${esc(p.name)}</b>
            <span class="muted">（${WEAPONS[p.weapon].name} + ${p.ammo} 发 · 仓库可配 ${info.maxSets} 套）</span>
          </div>
          <div class="row" style="margin:0">
            <button data-act="exp-preset-delta" data-pid="${esc(p.id)}" data-d="-1" ${cnt <= 0 ? 'disabled' : ''}>−</button>
            <b data-k="pick-${esc(p.id)}">${cnt}</b> 套
            <button data-act="exp-preset-delta" data-pid="${esc(p.id)}" data-d="1" ${squad.length >= 5 ? 'disabled' : ''}>＋</button>
          </div>
        </div>`;
      })
      .join('');

    const issueHtml = pvExp.blockReason
      ? `<div class="warn" data-k="loadout-status" style="margin-top:6px">配装未就绪：${esc(pvExp.blockReason)}</div>`
      : '<div class="ok" data-k="loadout-status" style="margin-top:6px">配装校验通过</div>';

    dispatchCard = `
      <section class="panel" data-panel="dispatch-card">
        <h3>出征配置（点击地图格仅选中，点下方「确认出征」才出发）</h3>

        <div class="step-box">
          <div class="row" style="justify-content:space-between">
            <span><b>步骤 ① 人力就绪</b>：已选 <b>${squad.length}</b> 人出征 · 当前待命普通队员 <b>${idle}</b> 人（核心技师免薪且不可出征）</span>
            <div class="row" style="margin:0">
              ${idle < squad.length && prod > 0 ? '<button data-act="pull-worker">从产线抽调 1 人</button>' : ''}
              ${idle < squad.length ? `<button data-act="recruit" class="${recBlock ? '' : 'btn-primary'}" ${recBlock ? 'disabled' : ''}>就地招募（${ECONOMY.recruitFee} 金）</button>` : ''}
            </div>
          </div>
        </div>

        <div class="step-box">
          <div class="row" style="justify-content:space-between">
            <b>步骤 ② 选择装备配套</b>
            <div class="row" style="margin:0">
              <button data-act="exp-quick-solo">单人手枪套</button>
              <button data-act="exp-quick-pair">双人手枪＋步枪套</button>
              <button data-tab="loadout">管理配套方案</button>
            </div>
          </div>
          ${presetRows}
        </div>

        <div class="previews" data-pv="expedition" style="margin-top:8px">
          <div class="preview"><b>岗位变化</b>：待命 ${pvExp.rolesBefore.idle}→${pvExp.rolesAfter.idle} · 制造 ${pvExp.rolesBefore.production}→${pvExp.rolesAfter.production} · 出征 ${pvExp.rolesBefore.deployed}→${pvExp.rolesAfter.deployed}</div>
          <div class="preview"><b>携带装备</b>：手枪 ${pvExp.summary.weaponsNeeded.pistol}（现有 ${s.pistols}）、AK-47 ${pvExp.summary.weaponsNeeded.ak47}（现有 ${s.rifles}）、手枪弹 ${pvExp.summary.ammoNeeded.pistol1}（现有 ${s.ammo.pistol1}）、步枪弹 ${pvExp.summary.ammoNeeded.rifle1}（现有 ${s.ammo.rifle1}）</div>
          <div class="preview"><b>净收支变化</b>：${fmtNet(pvExp.netPerMinuteBefore)}→${fmtNet(pvExp.netPerMinuteAfter)} 金/分</div>
        </div>
        ${issueHtml}
        <div class="row" style="margin-top:10px">
          <button data-act="dispatch" class="${pvExp.canDispatch ? 'btn-primary' : ''}" ${pvExp.canDispatch ? '' : 'disabled'}>确认出征 → ${esc(tile.name)}</button>
          ${pvExp.blockReason ? `<span class="warn" data-k="dispatch-block">${esc(pvExp.blockReason)}</span>` : '<span class="ok">出发后锁定快照，不可增援或中途调回</span>'}
        </div>
      </section>`;
  }

  return `
    <div class="region-layout">
      <section class="panel">
        <h3>${renderIcon('ark', '近海区域图', 22)} 5×5 近海区域图（25 格）</h3>
        <div class="map-grid" data-k="map-grid">${tilesHtml}</div>
        <div class="muted" style="margin-top:8px">点击任意格子查看情报与出征配置，绝不直接开战。</div>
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
  const title = res.outcome === 'victory' ? '占领胜利' : res.outcome === 'retreat' ? '完成撤退' : '战斗失败';
  return `<div class="modal"><div data-k="battle-settlement">
    <h3>战场结算 · ${title}（${esc(res.targetName)}）</h3>
    <table>
      <tr><td>人力结果</td><td>存活 ${res.survivors} 人 · 阵亡 ${res.casualties} 人</td></tr>
      <tr><td>回收武器与余弹</td><td>手枪 ${res.recoveredPistols}、AK-47 ${res.recoveredRifles}、手枪弹 ${res.recoveredPistolAmmo} 发、步枪弹 ${res.recoveredRifleAmmo} 发</td></tr>
      <tr><td>损失武器与余弹</td><td>手枪 ${res.lostPistols}、AK-47 ${res.lostRifles}、手枪弹 ${res.lostPistolAmmo} 发、步枪弹 ${res.lostRifleAmmo} 发</td></tr>
      <tr><td>本场战利品</td><td>子弹原料 +${res.lootGranted.materials}、枪械零件 +${res.lootGranted.gunParts}</td></tr>
      <tr><td>控制权变化</td><td>${res.capturedControl ? '<span class="ok">已占领！每满 1 分钟自动入仓 3 份子弹原料</span>' : '未取得控制权'}</td></tr>
      ${res.mechanicLeveledUp ? '<tr><td>机械师成长</td><td class="ok">机械师等级升至 Ⅲ，普通人力上限 5→7</td></tr>' : ''}
    </table>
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
  const t = e.target as HTMLSelectElement;
  if (t.id === 'new-preset-weapon') {
    newPresetWeapon = t.value as WeaponId;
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
    case 'sell-ammo':
      return run((s) => act.sellAmmoBatch(s, recipe));
    case 'recipe-buy':
      return run((s) => act.buyRecipe(s, recipe), `已购买配方：${RECIPES[recipe].name}`);
    case 'sell-gun-part':
      return run((s) => act.sellGunParts(s, 1), `卖出 1 个枪械零件，获得 ${WORKBENCH.gunPartSellPrice} 金`);
    case 'wb-research':
      return run(act.researchWorkbench, '已完成回收整备台研究（消耗图纸×1、4 金）');
    case 'wb-deploy':
      return run(act.deployWorkbench, '已部署回收整备台：机械师等级升至 Ⅱ，普通人力上限 3→5');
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
      if (loaded.report.elapsedMs >= 5_000) offlineReport = loaded.report;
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
