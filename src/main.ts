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
import { forecast, previewChange, type ForecastChange } from './core/preview.ts';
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
  type SquadMemberLoadout,
} from './core/state.ts';
import {
  findTile,
  isExploreSpotClosed,
  LOOT_GRADE_NAMES,
  totalQuotaInitial,
  totalQuotaRemaining,
} from './core/world.ts';

type Tab = 'warehouse' | 'crew' | 'market' | 'region';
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
let tab: Tab = 'warehouse';
let toast = '';
let toastTimer = 0;
let offlineReport: Report | null = null;
let battleSettlement: BattleSettlement | null = null;
let confirmingReset = false;
let repayInput: number | null = null;
let selectedTileId: string = MAP_TILE_IDS.tutorialWreck;
let squadDraft: SquadMemberLoadout[] = [{ weapon: 'pistol', ammo: 12 }];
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
    units: b.units.map((u) => ({ id: u.id, x: u.x, y: u.y, hp: u.hp, ammo: u.ammo, alive: u.alive, activeWeapon: u.activeWeapon })),
    enemies: b.enemies.map((e) => ({ id: e.id, x: e.x, y: e.y, hp: e.hp, alive: e.alive })),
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
  const statusCls = b.captureStatus === 'capturing' ? 'ok' : b.captureStatus === 'contested' ? 'warn' : 'muted';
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
  const groupInfo = ([1, 2, 3] as const)
    .map((g) => `组${g}:${b.groups[g].length}`)
    .join(' · ');

  battleHud.innerHTML = `
    <div class="battle-hud-bar">
      <b>2.5D 战场 · ${esc(b.targetName)}</b>
      <div class="capture-bar"><div class="capture-fill" style="width:${pct.toFixed(1)}%"></div></div>
      <span>占领 <b data-k="battle-capture">${pct.toFixed(0)}%</b>（${(b.captureMs / 1000).toFixed(1)}/20.0 秒）</span>
      <span class="${statusCls}" data-k="battle-status">${CAPTURE_STATUS_TEXT[b.captureStatus]}</span>
      ${
        b.retreatRemainingMs !== null
          ? `<span class="warn" data-k="battle-retreat">撤离倒计时 ${(b.retreatRemainingMs / 1000).toFixed(1)} 秒（期间仍可移动部署）</span>`
          : ''
      }
    </div>
    <div class="row">
      ${unitTags}
      <span class="muted" data-k="battle-groups">编组（Ctrl+1/2/3 保存，1/2/3 选中）：${groupInfo}</span>
      <span class="muted">本场战利品：原料 ${b.lootCollected.materials}、枪械零件 ${b.lootCollected.gunParts}</span>
    </div>
    <div class="row">
      <button data-battle-act="retreat" ${b.retreatRemainingMs !== null ? 'disabled' : ''}>请求撤退（8 秒）</button>
      <button data-battle-act="abort" class="protected">中途退出（恢复战前快照）</button>
      ${mode === 'test' ? '<button data-battle-act="step-10s">测试：战斗推进 10 秒</button>' : ''}
      <span class="muted">操作：左键单选 / 拖框多选 · 右键地面移动 / 右键敌人集火 · 1/2/3 编组</span>
    </div>`;
}

battleHost.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button');
  if (!btn || btn.disabled || !state?.activeBattle) return;
  const a = btn.dataset.battleAct;
  if (a === 'retreat') {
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
  if (document.activeElement?.tagName !== 'INPUT' && !pointerHeld) render();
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
  ledger.length = Math.min(ledger.length, 14);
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
    ledger.length = Math.min(ledger.length, 14);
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
    squadDraft = [
      { weapon: 'pistol', ammo: 12 },
      { weapon: 'ak47', ammo: 12 },
    ];
    tab = 'region';
  } else if (id === 'A11') {
    selectedTileId = MAP_TILE_IDS.exploreNorth;
    squadDraft = [{ weapon: 'pistol', ammo: 12 }];
    tab = 'region';
  } else if (id === 'A04' || id === 'A05') {
    selectedTileId = MAP_TILE_IDS.tutorialWreck;
    squadDraft = [{ weapon: 'pistol', ammo: 12 }];
    tab = 'region';
  } else if (id === 'A06' || id === 'A18') {
    selectedTileId = MAP_TILE_IDS.tutorialWreck;
    squadDraft = [{ weapon: 'pistol', ammo: 12 }];
    tab = 'market';
  } else if (id === 'A13' || id === 'A14' || id === 'A17') {
    tab = 'crew';
  } else {
    tab = 'warehouse';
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
    <nav class="tabs">
      ${tabBtn('warehouse', '仓库／制造')}
      ${tabBtn('crew', '招募／调度')}
      ${tabBtn('market', '黑市／整备台')}
      ${tabBtn('region', '区域图／备战')}
    </nav>
    ${
      tab === 'warehouse'
        ? warehouseView(s)
        : tab === 'crew'
          ? crewView(s)
          : tab === 'market'
            ? marketView(s)
            : regionView(s)
    }
    ${ledgerView()}
    ${footer()}
    ${offlineReport ? offlineView(offlineReport) : ''}
    ${battleSettlement ? battleSettlementView(battleSettlement) : ''}
    ${toast ? `<div class="toast" data-k="toast">${esc(toast)}</div>` : ''}
  `);
}

function tabBtn(t: Tab, label: string): string {
  return `<button data-tab="${t}" class="${tab === t ? 'on' : ''}">${label}</button>`;
}

function registerView(): string {
  return `
    <section class="panel" style="max-width:560px;margin:60px auto">
      <h3>${renderIcon('ark', '方舟', 24)} 末世基地 · 探险队登记</h3>
      <p>城外的旧世界已经塌了，基地靠探险队从废墟里带回物资活下去。你是基地里的机械师，今天来登记自己的探险队。</p>
      <p class="muted">登记后获得：仓库、队长、一把手枪、一级手枪弹配方、2 份子弹原料。</p>
      <button data-act="register">注册探险队</button>
    </section>`;
}

function testBanner(): string {
  const current = kv.getItem(PRESET_KEY);
  const p = current ? findPreset(current) : undefined;
  const opts = PRESETS.map(
    (x) => `<button data-act="preset" data-id="${x.id}" class="${x.id === current ? 'on' : ''}">${x.id}</button>`,
  ).join('');
  return `
    <section class="panel test">
      <h3>验收测试存档（与正式存档分开，不影响正式进度）</h3>
      <div class="row">载入：${opts} <button data-act="mode-play">返回正式存档</button></div>
      ${p ? `<p><b>${esc(p.title)}</b>：${esc(p.guide)}</p>` : '<p class="muted">选一个验收编号载入对应存档，按说明操作。</p>'}
      ${
        state
          ? `<div class="row">测试工具：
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
        <span class="muted">快进与真实等待走同一结算，只用于缩短等待。</span></div>`
          : ''
      }
    </section>`;
}

function header(s: GameState): string {
  const f = forecast(s);
  const nextWage = Math.ceil((MINUTE_MS - (s.clockMs % MINUTE_MS)) / 1000);
  const lv = LEVEL_ROMAN[s.mechanicLevel] ?? String(s.mechanicLevel);
  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint;
  const nextYield =
    yard && yard.owner === 'player' && yard.lastYieldClockMs !== null
      ? Math.max(1, Math.ceil((yard.lastYieldClockMs + MINUTE_MS - s.clockMs) / 1000))
      : null;

  return `
    <header class="bar">
      <span>金币 <b data-k="money">${s.money}</b></span>
      ${s.wageDebt > 0 ? `<span class="debt">欠薪 <b data-k="debt">${s.wageDebt}</b></span>` : ''}
      <span>子弹原料 <b data-k="materials">${s.materials}</b></span>
      <span>${renderIcon('pistol_ammo', '手枪弹', 18)} 手枪弹 <b data-k="pistol1">${s.ammo.pistol1}</b> 发</span>
      ${s.learned.rifle1 || s.ammo.rifle1 ? `<span>${renderIcon('rifle_ammo', '步枪弹', 18)} 步枪弹 <b data-k="rifle1">${s.ammo.rifle1}</b> 发</span>` : ''}
      <span>手枪 <b data-k="pistols">${s.pistols}</b></span>
      ${s.rifles > 0 || s.workbench.firstRifleRepaired ? `<span>${renderIcon('ak47', 'AK-47', 18)} AK-47 <b data-k="rifles">${s.rifles}</b></span>` : ''}
      <span>普通人力 <b data-k="workers">${s.workers}</b>/<b data-k="worker-cap">${act.workerCap(s)}</b>（机械师 ${lv}）· 队长 1</span>
      ${
        nextYield !== null
          ? `<span class="ok" data-k="header-yield">沿岸回收场 +3 料/分（${nextYield} 秒后入仓）</span>`
          : ''
      }
      ${
        s.expedition
          ? `<span class="exp-tag" data-k="header-exp">出征中：${esc(s.expedition.targetName)}（${Math.ceil(s.expedition.remainingMs / 1000)} 秒）</span>`
          : s.activeBattle
            ? `<span class="exp-tag" data-k="header-exp">交战中：${esc(s.activeBattle.targetName)}</span>`
            : ''
      }
      <span class="muted">每分钟净收支 ${f.netPerMinute >= 0 ? '+' : ''}${f.netPerMinute}（未售成品不计）${s.workers ? ` · ${nextWage} 秒后发工资` : ''}</span>
    </header>`;
}

const BLOCK_TEXT: Record<Exclude<LineBlock, null>, string> = {
  inactive: '未开工',
  'no-recipe': '未选择配方',
  'not-learned': '配方未学会',
  'no-material': '缺料：不再开新批（已扣料批次会做完）',
  'no-staff': '缺人：没有空闲人手开新批',
  'station-occupied': '领料工位被占用',
};

function warehouseView(s: GameState): string {
  const lines = s.lines.map((l) => lineView(s, l)).join('');
  const apprentice = recipeIds()
    .filter((r) => s.learned[r])
    .map((r) => {
      const allowed = apprenticeLinesAllowed(s, r);
      const open = apprenticeLinesOpen(s, r);
      return allowed > open
        ? `<button data-act="apprentice" data-recipe="${r}">开设${RECIPES[r].name}专用线（${open}/${allowed}）</button>`
        : '';
    })
    .join('');
  const prof = recipeIds()
    .filter((r) => s.learned[r])
    .map((r) => {
      const t = tierOf(s.proficiency[r]);
      return `<tr><td>${RECIPES[r].name}</td><td data-k="prof-${r}">${s.proficiency[r]} 批</td><td>${t.name}</td><td>+${t.speedBonusPct}%</td><td>${apprenticeLinesOpen(s, r)}/${t.extraLines}</td></tr>`;
    })
    .join('');
  const partsSummary =
    s.workbenchBlueprint || s.deviceParts || s.gunParts || s.damagedTutorialAk47 || s.damagedWeapons || s.rifles
      ? `<div class="row muted">装备与整备物资：手枪 ${s.pistols} · AK-47 ${s.rifles} · 整备台图纸 ${s.workbenchBlueprint} · 设备零件 ${s.deviceParts} · 枪械零件 ${s.gunParts} · 待修 AK-47 ${s.damagedTutorialAk47} · 待拆损坏件 ${s.damagedWeapons}</div>`
      : '';
  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint;
  const yieldBanner =
    yard && yard.owner === 'player'
      ? `<div class="hint" data-k="warehouse-yield">已占领「沿岸回收场」：每满 1 分钟自动入仓 <b>${yard.yieldMaterialsPerMin}</b> 份子弹原料（无需战斗、手动领取或常驻守军），可直接投入下方产线。</div>`
      : '';
  return `
    <section class="panel">
      <h3>${renderIcon('warehouse', '仓库', 20)} 仓库库存</h3>
      <div class="row">子弹原料 ${s.materials} 份 · ${renderIcon('pistol_ammo', '一级手枪弹', 18)} 一级手枪弹 ${s.ammo.pistol1} 发 · ${renderIcon('rifle_ammo', '一级步枪弹', 18)} 一级步枪弹 ${s.ammo.rifle1} 发 · 在制批次 ${s.lines.reduce((n, l) => n + l.stations.filter(Boolean).length, 0)}</div>
      ${partsSummary}
      ${yieldBanner}
      ${!s.flags.firstAmmoTaskPaid ? '<div class="hint">任务：完成首批弹药入库，奖励 40 金。点「指派队长到此线」→ 选「一级手枪弹」→「开工」，30 秒后入库。</div>' : ''}
    </section>
    ${lines}
    ${apprentice ? `<section class="panel"><h3>熟练度解锁</h3><div class="row">${apprentice}</div><div class="muted">专用线只能做对应配方，需从待命人力里派人，不会凭空增加队员。</div></section>` : ''}
    <section class="panel"><h3>配方熟练度（全队共享，每完成一批 +1）</h3>
      <table><tr><th>配方</th><th>累计</th><th>档位</th><th>产速</th><th>专用线（已开/名额）</th></tr>${prof}</table>
      <div class="muted">门槛：初级工 3 · 中级工 10 · 高级工 25（+1 专用线）· 技师 55 · 高级技师 105 · 特级技师 180 · 首席技师 300（共 +5）</div>
    </section>`;
}

function pv(key: string, label: string, change: ForecastChange): string {
  return `<div class="preview" data-pv="${key}"><b>${label}</b>：${esc(previewChange(state!, change).text)}</div>`;
}

const CAPTAIN_IDLE: ForecastChange = { captain: { kind: 'idle' } };
const CAPTAIN_CONTRACT: ForecastChange = { captain: { kind: 'contract' } };

function lineView(s: GameState, l: Line): string {
  const statuses = stationStatuses(s, l);
  const captainHere = s.captain.kind === 'line' && s.captain.lineId === l.id;
  const block = lineStartBlock(s, l);
  const stations = l.stations
    .map((b, i) => {
      const st = statuses[i]!;
      if (!b)
        return `<div class="station" data-st="${i}" data-state="empty"><div class="name">${STAGE_NAMES[i]}</div><span class="muted">空</span></div>`;
      const need = RECIPES[b.recipe].stageMs[i]! * 100;
      const pct = Math.min(100, (b.progress / need) * 100);
      const label = { working: '推进中', 'no-staff': '缺人暂停', 'waiting-handoff': '等待移交', empty: '' }[st];
      return `<div class="station ${st}" data-st="${i}" data-state="${st}"><div class="name">${STAGE_NAMES[i]}</div>#${b.id} ${RECIPES[b.recipe].name}<br><span class="${st === 'working' ? 'ok' : 'warn'}">${label}</span>
        <div class="bar-bg"><div class="bar-fg" style="width:${pct.toFixed(0)}%"></div></div></div>`;
    })
    .join('');
  const recipeSel =
    l.kind === 'base'
      ? recipeIds()
          .map(
            (r) =>
              `<button data-act="recipe" data-line="${l.id}" data-recipe="${r}" class="${l.recipe === r ? 'on' : ''}" ${s.learned[r] ? '' : 'disabled title="未学会，可在黑市购买配方"'}>${RECIPES[r].name}</button>`,
          )
          .join('')
      : `<span>${RECIPES[l.recipe!].name}（专用）</span>`;
  const f = forecast(s);
  const persons = l.staff + (captainHere ? 1 : 0);
  const canAdd = idleWorkers(s) > 0 && l.staff < 5;
  const toLine: ForecastChange = { captain: { kind: 'line', lineId: l.id } };
  const captainBtn =
    l.kind !== 'base'
      ? ''
      : captainHere
        ? `<button data-act="captain-idle">队长回到待命</button>`
        : `<button data-act="captain-line" data-line="${l.id}">指派队长到此线</button>`;
  const captainPv =
    l.kind !== 'base'
      ? ''
      : captainHere
        ? pv(`captain-idle-${l.id}`, '队长回到待命', CAPTAIN_IDLE)
        : pv(`captain-line-${l.id}`, s.captain.kind === 'contract' ? '队长停代加工、到此线' : '指派队长到此线', toLine);
  return `
    <section class="panel" data-line-panel="${l.id}">
      <h3>${l.kind === 'base' ? '基础手工线（队长提供，通用）' : '专用学徒线'} · ${esc(l.id)}</h3>
      <div class="row">配方：${recipeSel}
        <button data-act="toggle" data-line="${l.id}">${l.active ? '停止开新批' : '开工'}</button>
        ${captainBtn}
      </div>
      <div class="row">普通人力 <b>${l.staff}</b>
        <button data-act="staff" data-line="${l.id}" data-d="-1" ${l.staff <= 0 ? 'disabled' : ''}>−</button>
        <button data-act="staff" data-line="${l.id}" data-d="1" ${canAdd ? '' : 'disabled'}>＋</button>
        <span class="muted">${canAdd ? '' : l.staff >= 5 ? '每条线最多 5 个工位' : '没有待命人力可加（去招募）'}</span>
      </div>
      <div class="previews">
        ${captainPv}
        ${canAdd ? pv(`staff+-${l.id}`, '＋1 人', { staff: { lineId: l.id, staff: l.staff + 1 } }) : ''}
        ${l.staff > 0 ? pv(`staff--${l.id}`, '−1 人', { staff: { lineId: l.id, staff: l.staff - 1 } }) : ''}
        <div class="muted">调普通人力只改产量；工资按在册人数计，待命也计薪，所以净收支不变。自用或未售成品不计收入。</div>
      </div>
      <div class="stations">${stations}</div>
      <div class="muted">${block && block !== 'station-occupied' ? `<span class="warn" data-k="block-${l.id}">${BLOCK_TEXT[block]}</span> · ` : ''}在岗 ${persons} 人 · 全部线预计 手枪弹 ${f.rounds.pistol1.toFixed(0)} 发/分、步枪弹 ${f.rounds.rifle1.toFixed(0)} 发/分 · 耗料 ${f.materialsPerMinute.toFixed(1)} 份/分</div>
    </section>`;
}

function crewView(s: GameState): string {
  const block = act.recruitBlock(s);
  const capPost =
    s.captain.kind === 'idle' ? '待命' : s.captain.kind === 'contract' ? '代加工' : `产线 ${s.captain.lineId}`;
  const lv = LEVEL_ROMAN[s.mechanicLevel] ?? String(s.mechanicLevel);
  return `
    <section class="panel">
      <h3>人力（机械师等级 ${lv} · 普通上限 ${act.workerCap(s)}）</h3>
      <table>
        <tr><th>岗位</th><th>人数</th></tr>
        <tr><td>待命</td><td data-k="idle">${idleWorkers(s)}</td></tr>
        <tr><td>制造</td><td data-k="production">${productionWorkers(s)}</td></tr>
        <tr><td>出征</td><td data-k="deployed">${s.deployed}</td></tr>
        <tr><td>队长（免费，不占名额，不出征）</td><td data-k="captain">${capPost}</td></tr>
      </table>
      <p class="muted">待命、制造、出征人数严格互斥；工资按全部普通在册人数计：${ECONOMY.wagePerWorkerPerMinute} 金/人/分钟，待命与出征均计薪。付不起时先遣散待命、再遣散制造，出征人员受保护；遣散不抹欠薪。</p>
    </section>
    <section class="panel">
      <h3>招募</h3>
      <div class="row">
        <button data-act="recruit" ${block ? 'disabled' : ''}>招募 1 人（${ECONOMY.recruitFee} 金）</button>
        <span class="muted">名额 ${s.workers}/${act.workerCap(s)}（建整备台升至 5、首占资源点升至 7）</span>
      </div>
      <div class="previews">${pv('recruit', '招募 1 人', { workersDelta: 1 })}<div class="muted">新人默认待命，计薪但不产出；可去「仓库／制造」派上产线，或去「区域图／备战」出征。</div></div>
      ${block ? `<div class="warn" data-k="recruit-block">无法招募：${esc(block)}</div>` : ''}
    </section>
    <section class="panel">
      <h3>欠薪</h3>
      <div class="row">欠薪余额 <b class="${s.wageDebt ? 'warn' : ''}">${s.wageDebt}</b> 金
        ${s.wageDebt > 0 ? `<input type="number" id="repay" min="1" max="${s.wageDebt}" value="${repayInput ?? Math.max(1, Math.min(s.wageDebt, s.money))}"> <button data-act="repay">偿还欠薪</button> <button data-act="repay-all" ${s.money < s.wageDebt ? 'disabled' : ''}>全部还清</button> <span class="muted">可用余额 ${s.money}</span>` : ''}
      </div>
      <div class="muted">售货与代加工收入不会自动抵扣欠薪。欠薪未清时禁止招募。</div>
    </section>
    <section class="panel">
      <h3>队长</h3>
      <div class="row">当前：${capPost}
        ${s.captain.kind === 'contract' ? `<button data-act="captain-idle">停止代加工</button> <span>本单 ${(s.contractProgressMs / 1000).toFixed(0)}/30 秒（停止后本单进度清零）</span>` : `<button data-act="captain-contract">开始代加工</button>`}
        ${s.captain.kind === 'line' ? '<button data-act="captain-idle">队长回到待命</button>' : ''}
      </div>
      <div class="previews">
        ${s.captain.kind === 'contract' ? pv('captain-idle', '停止代加工', CAPTAIN_IDLE) : pv('captain-contract', '开始代加工', CAPTAIN_CONTRACT)}
        ${s.captain.kind === 'line' ? pv('captain-idle-crew', '队长回到待命', CAPTAIN_IDLE) : ''}
      </div>
      <div class="muted">代加工：委托方供料，30 秒/单得 ${ECONOMY.contractPay} 金，不得自有成品；与队长自制互斥（开始后队长离开产线）。</div>
    </section>`;
}

function marketView(s: GameState): string {
  const rows = recipeIds()
    .map((r) => {
      const x = RECIPES[r];
      const iconKey = r === 'pistol1' ? 'pistol_ammo' : 'rifle_ammo';
      return `<tr><td>${renderIcon(iconKey, x.name, 20)} ${x.name}（${x.roundsPerBatch} 发/批）</td>
        <td>买 ${x.buyBatchPrice} <button data-act="buy-ammo" data-recipe="${r}" ${s.money < x.buyBatchPrice ? 'disabled' : ''}>买入</button></td>
        <td>卖 ${x.sellBatchPrice} <button data-act="sell-ammo" data-recipe="${r}" ${s.ammo[r] < x.roundsPerBatch ? 'disabled' : ''}>卖出</button></td>
        <td>${s.learned[r] ? '<span class="ok">已学会</span>' : `<button data-act="recipe-buy" data-recipe="${r}" ${s.money < x.recipePrice ? 'disabled' : ''}>购买配方 ${x.recipePrice} 金</button>${s.money < x.recipePrice ? ` <span class="warn">缺 ${x.recipePrice - s.money} 金</span>` : ''}`}</td>
        <td class="muted">自制 ${x.materialsPerBatch} 份原料＝${x.materialsPerBatch * ECONOMY.materialPrice} 金</td></tr>`;
    })
    .join('');

  const protectedNow = act.isTutorialProtectionActive(s);
  const researchBlock = act.researchWorkbenchBlock(s);
  const deployBlock = act.deployWorkbenchBlock(s);
  const repairBlock = act.repairTutorialRifleBlock(s);
  const dismantleScrapBlock = act.dismantleWeaponBlock(s, 'damaged_weapon');
  const sellPartsBlock = act.sellGunPartsBlock(s, 1);
  const sellScrapBlock = act.sellDamagedWeaponBlock(s, 'damaged_weapon');
  const lv = LEVEL_ROMAN[s.mechanicLevel] ?? String(s.mechanicLevel);

  const wbStatus = s.workbench.deployed
    ? `<span class="badge ok">已部署（机械师 ${lv} 级 · 人力上限 ${act.workerCap(s)}）</span>`
    : s.workbench.researched
      ? '<span class="badge info">已研究 · 待部署</span>'
      : '<span class="badge">未研究</span>';

  return `
    <section class="panel" data-panel="workbench">
      <h3>${renderIcon('workbench', '回收整备台', 24)} 回收整备台 ${wbStatus}</h3>
      <div class="row">
        <span>整备台图纸 <b data-k="blueprint">${s.workbenchBlueprint}</b></span>
        <span>设备零件 <b data-k="device-parts">${s.deviceParts}</b></span>
        <span>枪械零件 <b data-k="gun-parts">${s.gunParts}</b></span>
        <span>待修 AK-47 <b data-k="damaged-ak47">${s.damagedTutorialAk47}</b></span>
        <span>待拆损坏武器 <b data-k="damaged-weapons">${s.damagedWeapons}</b></span>
        <span>完好 AK-47 <b data-k="wb-rifles">${s.rifles}</b></span>
      </div>
      ${
        protectedNow
          ? `<div class="protect-banner" data-k="a18-banner"><b>教学保护生效中：</b>「教学待修 AK-47」是首把主武器，维修需保留 2 个枪械零件。首修完成前将阻止拆解/出售该待修 AK-47，以及出售会导致凑不齐 2 个枪械零件的库存；首修完成后自动解除保护。</div>`
          : s.workbench.firstRifleRepaired
            ? `<div class="muted">首把 AK-47 已修好，教学保护已解除，余料枪械零件可按 ${WORKBENCH.gunPartSellPrice} 金/件正常出售。</div>`
            : ''
      }
      <div class="row">
        ${
          !s.workbench.researched
            ? `<button data-act="wb-research">研究整备台（图纸×1 + ${WORKBENCH.researchMoneyCost} 金）</button> ${researchBlock ? `<span class="warn" data-k="wb-research-block">${esc(researchBlock)}</span>` : '<span class="ok">可研究：研究后解锁部署</span>'}`
            : !s.workbench.deployed
              ? `<button data-act="wb-deploy">部署整备台（设备零件×${WORKBENCH.deployDevicePartsCost} → 人力上限 3→5）</button> ${deployBlock ? `<span class="warn" data-k="wb-deploy-block">${esc(deployBlock)}</span>` : '<span class="ok">可部署：首次建成升至机械师 Ⅱ 级</span>'}`
              : '<span class="ok">回收整备台已就绪：可进行拆卸与维修（设备零件不可替代枪械零件）。</span>'
        }
      </div>

      <div class="wb-card ${protectedNow ? 'highlight' : ''}">
        <div class="row">
          ${renderIcon('ak47', '教学待修 AK-47', 24)}
          <b>教学待修 AK-47</b>
          <span class="badge ${s.damagedTutorialAk47 > 0 ? 'warn' : ''}">库存 ${s.damagedTutorialAk47}</span>
          ${protectedNow ? '<span class="badge warn">教学必需 · 请保留用于首修</span>' : ''}
        </div>
        <div class="muted">维修预览：枪械零件 −${WORKBENCH.repairGunPartsCost}、金币 −${WORKBENCH.repairMoneyCost} → 完好 AK-47 ＋1（设备零件不可替代枪械零件）。</div>
        <div class="row">
          <button data-act="wb-repair-ak47">维修教学 AK-47（${WORKBENCH.repairGunPartsCost} 枪械零件 + ${WORKBENCH.repairMoneyCost} 金）</button>
          ${
            s.damagedTutorialAk47 > 0
              ? `<button data-act="wb-dismantle-ak47" class="${protectedNow ? 'protected' : ''}">拆解教学 AK-47${protectedNow ? '（受保护）' : ''}</button>
                 <button data-act="wb-sell-ak47" class="${protectedNow ? 'protected' : ''}">出售教学 AK-47${protectedNow ? '（受保护）' : ''}</button>`
              : ''
          }
          ${repairBlock && s.damagedTutorialAk47 > 0 ? `<span class="warn" data-k="wb-repair-block">${esc(repairBlock)}</span>` : ''}
        </div>
      </div>

      <div class="wb-card">
        <div class="row">
          ${renderIcon('damaged_weapon', '待拆损坏武器', 20)}
          <b>待拆损坏武器</b>
          <span class="badge">库存 ${s.damagedWeapons}</span>
        </div>
        <div class="muted">拆卸预览：损坏武器 −1 → 枪械零件 ＋${WORKBENCH.dismantleGunPartsYield}。</div>
        <div class="row">
          <button data-act="wb-dismantle-scrap">拆解 1 件（得 ${WORKBENCH.dismantleGunPartsYield} 枪械零件）</button>
          <button data-act="wb-sell-scrap" class="${sellScrapBlock && s.damagedWeapons > 0 ? 'protected' : ''}" ${s.damagedWeapons <= 0 ? 'disabled' : ''}>出售 1 件（+${WORKBENCH.damagedWeaponSellPrice} 金）</button>
          ${dismantleScrapBlock && s.damagedWeapons > 0 ? `<span class="warn">${esc(dismantleScrapBlock)}</span>` : ''}
          ${sellScrapBlock && s.damagedWeapons > 0 ? `<span class="warn">${esc(sellScrapBlock)}</span>` : ''}
        </div>
      </div>
    </section>

    <section class="panel">
      <h3>黑市 · 原料、装备与零件</h3>
      <div class="row">子弹原料 ${ECONOMY.materialPrice} 金/份
        ${[1, 2, 3]
          .map(
            (n) =>
              `<button data-act="buy-mat" data-n="${n}" ${s.money < ECONOMY.materialPrice * n ? 'disabled' : ''}>买 ${n} 份（${ECONOMY.materialPrice * n} 金）</button>`,
          )
          .join('')}
      </div>
      <div class="row">
        ${renderIcon('pistol', '备用手枪', 18)}
        <span>备用手枪 ${ECONOMY.sparePistolPrice} 金</span>
        <button data-act="buy-pistol" ${s.money < ECONOMY.sparePistolPrice ? 'disabled' : ''}>购买</button>
        ${s.money < ECONOMY.sparePistolPrice ? `<span class="muted">余额不足（缺 ${ECONOMY.sparePistolPrice - s.money} 金）</span>` : ''}
      </div>
      <div class="row">
        <span>枪械零件收购 ${WORKBENCH.gunPartSellPrice} 金/件（库存 ${s.gunParts}）</span>
        <button data-act="sell-gun-part" class="${protectedNow && s.gunParts > 0 ? 'protected' : ''}" ${s.gunParts <= 0 ? 'disabled' : ''}>卖出 1 个（+${WORKBENCH.gunPartSellPrice} 金）</button>
        ${sellPartsBlock && s.gunParts > 0 ? `<span class="warn" data-k="sell-parts-block">${esc(sellPartsBlock)}</span>` : ''}
      </div>
    </section>

    <section class="panel">
      <h3>黑市 · 弹药（买价与卖价分列）</h3>
      <table><tr><th>弹种</th><th>黑市卖给你</th><th>黑市收购</th><th>配方</th><th>自制成本</th></tr>${rows}</table>
      <div class="muted">余额不足时按钮置灰，失败不扣钱不吞物。卖出只按整批（12 发）。</div>
    </section>`;
}

function regionView(s: GameState): string {
  const tilesHtml = s.world.tiles
    .map((t) => {
      let sub = '';
      if (t.kind === 'ark') sub = '大本营';
      else if (t.kind === 'tutorial_wreck') sub = s.world.tutorialWreckClaimed ? '已领取' : '一次性物资';
      else if (t.kind === 'resource_point')
        sub = t.resourcePoint?.owner === 'player' ? '已占领 +3/分' : '2.5D 占领战';
      else if (t.kind === 'explore_spot' && t.testQuota) {
        const rem = totalQuotaRemaining(t.testQuota);
        sub = rem > 0 ? `测试配额 ${rem}/${totalQuotaInitial(t.testQuota)}` : '已关闭（0）';
      } else sub = '航道/迷雾';

      return `<button class="map-tile kind-${t.kind} ${selectedTileId === t.id ? 'selected' : ''}" data-act="select-tile" data-tile="${t.id}">
        ${renderIcon(t.kind, t.name, 28)}
        <span class="tile-name">${esc(t.name)}</span>
        <span class="tile-sub">${esc(sub)}</span>
      </button>`;
    })
    .join('');

  const tile = findTile(s.world, selectedTileId) ?? s.world.tiles[0]!;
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
          ? '<p class="hint">2.5D 占领战：24×12 沿岸回收场，仅我方在右侧占领圈累计 20 秒即刻获胜（不要求清场）；首次占领升级机械师 Ⅱ→Ⅲ（上限 5→7）。</p>'
          : '<p class="ok">该资源点已稳定供料，无需重复出征。</p>'
      }`;
  } else if (tile.kind === 'explore_spot' && tile.testQuota) {
    const q = tile.testQuota;
    const rem = totalQuotaRemaining(q);
    const closed = isExploreSpotClosed(tile);
    const rows = (Object.keys(q.remaining) as Array<keyof typeof q.remaining>)
      .map(
        (g) =>
          `<tr><td>${LOOT_GRADE_NAMES[g]}</td><td data-k="quota-${g}">${q.remaining[g]} / ${q.initial[g]}</td></tr>`,
      )
      .join('');
    intelDetail = `
      <p><b>性质：</b>普通探索点 <span class="badge info">测试用配额</span> ${closed ? '<span class="badge warn" data-k="spot-closed">已关闭</span>' : '<span class="badge ok">可探索</span>'}</p>
      <p class="muted">${esc(q.label)} · 总剩余：<b data-k="quota-total">${rem}</b> / ${totalQuotaInitial(q)}（可能仅获资源不扣配额；仅正式取得道具扣对应品级，全部归零后关闭）。</p>
      <table><tr><th>品级（测试用）</th><th>剩余 / 初始</th></tr>${rows}</table>`;
  } else {
    intelDetail = '<p class="muted">近海航道／迷雾格，暂不可直接派遣。</p>';
  }

  let prepHtml = '';
  if (s.activeBattle) {
    prepHtml = `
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
    const squadList = exp.snapshot.squad
      .map((m, i) => `队员 #${i + 1}：${WEAPONS[m.weapon].name} + ${m.ammo} 发${RECIPES[WEAPONS[m.weapon].ammoRecipe].name}`)
      .join('<br>');
    prepHtml = `
      <section class="panel" data-k="expedition-active">
        <h3>出征进行中（快照已锁定）</h3>
        <div class="row">
          <span>目标：<b>${esc(exp.targetName)}</b></span>
          <span>出征人数：<b data-k="exp-workers">${exp.snapshot.workers}</b> 名普通队员</span>
          <span>预计返回：<b data-k="exp-rem">${Math.ceil(exp.remainingMs / 1000)}</b> 秒</span>
        </div>
        <div class="previews">
          <div class="preview"><b>锁定装备快照</b>：<br>${squadList}</div>
          <div class="muted">出发后已锁定快照，不可增援、修改装备或中途调回；出征队员在行动中受保护，归来后默认待命。</div>
        </div>
        <div class="row">
          <button data-act="exp-reinforce" class="protected">尝试增援（已锁定）</button>
          <button data-act="exp-recall" class="protected">尝试中途调回（已锁定）</button>
        </div>
      </section>`;
  } else {
    const pvExp = act.previewExpedition(s, tile.id, squadDraft);
    const squadRows = squadDraft
      .map((m, i) => {
        const ammoName = RECIPES[WEAPONS[m.weapon].ammoRecipe].name;
        return `<div class="squad-row" data-squad-idx="${i}">
          <b>出征队员 #${i + 1}</b>
          <button data-act="squad-weapon" data-idx="${i}" data-weapon="pistol" class="${m.weapon === 'pistol' ? 'on' : ''}">手枪</button>
          <button data-act="squad-weapon" data-idx="${i}" data-weapon="ak47" class="${m.weapon === 'ak47' ? 'on' : ''}">AK-47</button>
          <span>适配弹（${ammoName}）：</span>
          <input type="number" class="squad-ammo-input" data-squad-ammo-idx="${i}" min="0" max="999" value="${m.ammo}">
          <span>发</span>
        </div>`;
      })
      .join('');

    const issueHtml = pvExp.loadoutIssues.length
      ? `<div class="warn" data-k="loadout-status">配装未就绪：${pvExp.loadoutIssues.map(esc).join('；')}</div>`
      : '<div class="ok" data-k="loadout-status">配装校验通过：人力、武器与适配余弹均满足出征条件。</div>';

    prepHtml = `
      <section class="panel" data-panel="expedition-prep">
        <h3>备战与出发预览</h3>
        <div class="muted">仅普通队员可出征；队长免费且不可出征、不占普通人力名额。当前待命 ${idleWorkers(s)} 人（制造中 ${productionWorkers(s)} 人需先调回待命）。</div>
        <div class="row">
          <button data-act="squad-add">＋ 增加出征位</button>
          <button data-act="squad-remove" ${squadDraft.length <= 1 ? 'disabled' : ''}>− 减少出征位</button>
          <button data-act="squad-pair">一键双人配装（手枪+12 / AK-47+12）</button>
        </div>
        ${squadRows}
        <div class="previews" data-pv="expedition">
          <div class="preview"><b>出征人数与岗位变化</b>：待命 ${pvExp.rolesBefore.idle}→${pvExp.rolesAfter.idle} · 制造 ${pvExp.rolesBefore.production}→${pvExp.rolesAfter.production} · 出征 ${pvExp.rolesBefore.deployed}→${pvExp.rolesAfter.deployed}</div>
          <div class="preview"><b>携带装备与适配余弹</b>：手枪 ${pvExp.summary.weaponsNeeded.pistol}（现有 ${s.pistols}）、AK-47 ${pvExp.summary.weaponsNeeded.ak47}（现有 ${s.rifles}）、一级手枪弹 ${pvExp.summary.ammoNeeded.pistol1} 发（现有 ${s.ammo.pistol1}）、一级步枪弹 ${pvExp.summary.ammoNeeded.rifle1} 发（现有 ${s.ammo.rifle1}）</div>
          <div class="preview"><b>每分钟净收支变化</b>：${fmtNet(pvExp.netPerMinuteBefore)}→${fmtNet(pvExp.netPerMinuteAfter)} 金/分（待命与出征均计薪）</div>
          <div class="preview"><b>目标回报</b>：${esc(pvExp.targetTypeLabel)}</div>
        </div>
        ${issueHtml}
        <div class="row">
          <button data-act="dispatch" ${pvExp.canDispatch ? '' : 'disabled'}>正式派遣至「${esc(tile.name)}」</button>
          ${pvExp.blockReason ? `<span class="warn" data-k="dispatch-block">${esc(pvExp.blockReason)}</span>` : '<span class="ok">出发后锁定快照，不可增援或中途调回</span>'}
        </div>
      </section>`;
  }

  return `
    <div class="region-layout">
      <section class="panel">
        <h3>${renderIcon('ark', '近海区域图', 22)} 5×5 近海区域图（25 格）</h3>
        <div class="map-grid" data-k="map-grid">${tilesHtml}</div>
        <div class="muted" style="margin-top:8px">图例：方舟 1 · 一次性教学残骸 1 · 可占领沿岸回收场 1 · 普通探索点 2（测试配额） · 航道/迷雾 20</div>
      </section>
      <div>
        <section class="panel" data-panel="tile-intel">
          <h3>${renderIcon(tile.kind, tile.name, 22)} ${esc(tile.name)}（${tile.x}, ${tile.y}）</h3>
          ${intelDetail}
        </section>
        ${prepHtml}
      </div>
    </div>`;
}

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
    <div class="row" style="margin-top:12px"><button data-act="close-settlement">确认并返回仓库</button></div>
  </div></div>`;
}

function ledgerView(): string {
  if (!ledger.length) return '';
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
    <div class="row" style="margin-top:10px"><button data-act="close-offline">确认并继续经营</button></div>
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
  } else if (t.dataset.squadAmmoIdx !== undefined) {
    const idx = Number(t.dataset.squadAmmoIdx);
    if (squadDraft[idx]) {
      squadDraft[idx]!.ammo = Math.max(0, Math.floor(Number(t.value) || 0));
      render();
    }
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
      tab = 'warehouse';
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
    case 'recipe':
      return run((s) => act.setLineRecipe(s, line, recipe));
    case 'toggle':
      return run((s) => act.setLineActive(s, line, !s.lines.find((l) => l.id === line)?.active));
    case 'captain-line':
      return run((s) => act.assignCaptain(s, { kind: 'line', lineId: line }));
    case 'captain-contract':
      return run((s) => act.assignCaptain(s, { kind: 'contract' }));
    case 'captain-idle':
      return run((s) => act.assignCaptain(s, { kind: 'idle' }));
    case 'staff':
      return run((s) => act.setLineStaff(s, line, (s.lines.find((l) => l.id === line)?.staff ?? 0) + Number(d.d)));
    case 'apprentice':
      return run((s) => act.openApprenticeLine(s, recipe));
    case 'recruit':
      return run(act.recruit);
    case 'repay': {
      const v = Number((document.getElementById('repay') as HTMLInputElement | null)?.value ?? 0);
      repayInput = null;
      return run((s) => act.repayDebt(s, v));
    }
    case 'repay-all':
      repayInput = null;
      return run((s) => act.repayDebt(s, s.wageDebt));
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
    case 'select-tile':
      selectedTileId = d.tile ?? MAP_TILE_IDS.tutorialWreck;
      render();
      return;
    case 'squad-add':
      if (squadDraft.length < 5) squadDraft.push({ weapon: 'pistol', ammo: 12 });
      render();
      return;
    case 'squad-remove':
      if (squadDraft.length > 1) squadDraft.pop();
      render();
      return;
    case 'squad-pair':
      squadDraft = [
        { weapon: 'pistol', ammo: 12 },
        { weapon: 'ak47', ammo: 12 },
      ];
      render();
      return;
    case 'squad-weapon': {
      const idx = Number(d.idx);
      const w = d.weapon as WeaponId;
      if (squadDraft[idx]) {
        squadDraft[idx] = { weapon: w, ammo: WEAPONS[w].defaultRounds };
        render();
      }
      return;
    }
    case 'dispatch':
      return run(
        (s) => act.dispatchExpedition(s, selectedTileId, squadDraft),
        `已派遣 ${squadDraft.length} 名普通队员出发，快照已锁定`,
      );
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
