import { renderIcon } from '../assets/icons.ts';
import { SCENE_BGS, WORKSHOP_ART, machineSpriteStyle } from '../assets/scenes.ts';
import * as act from '../core/actions.ts';
import {
  ECONOMY,
  MAP_TILE_IDS,
  MINUTE_MS,
  RECIPES,
  WORKBENCH,
} from '../core/config.ts';
import { evaluateOfflineProfitability, forecast } from '../core/preview.ts';
import { evaluateOfflineLampHint, summarizeRecentCashflow } from '../core/sim.ts';
import { idleWorkers, productionWorkers, type GameState } from '../core/state.ts';
import {
  DIR_ARROWS,
  DIR_NAMES,
  PRESS_MAX_STAFF,
  WORKSHOP_TILE_META,
  diagnoseSplitterCell,
  evaluateWorkshopBalance,
  evaluateWorkshopForecast,
  getWorkshopStaffSnapshot,
  gridCapForLevel,
  loaderTargetMs,
  parseCellId,
  pressSpeedMultiplier,
  pressTargetMs,
  remainingQuota,
  type Dir,
  type WorkshopTileType,
} from '../core/workshopGrid.ts';
import {
  DECK_A2_SIZE,
  evaluateResearchTree,
  evaluateWorkshopAlerts,
  projectCoverHotspot,
  type ResearchBranchView,
  type ResearchNodeView,
  type ResearchStateKind,
} from '../core/workshopVisual.ts';
import { findTile } from '../core/world.ts';

const LEVEL_ROMAN = ['', 'Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ'] as const;

const esc = (v: unknown): string =>
  String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const fmtNum = (n: number): string => Math.round(n).toLocaleString('en-US');
const fmtNet = (n: number): string => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

export type DeckHotspotId = 'line' | 'research' | 'workbench' | 'warehouse';

export interface DeckHotspotDef {
  id: DeckHotspotId;
  name: string;
  rect: { x: number; y: number; w: number; h: number };
}

/** A2 工坊甲板（1672×941，cover 偏上 44%）四热区归一化矩形 */
export const DECK_HOTSPOTS: readonly DeckHotspotDef[] = [
  { id: 'line', name: '生产间', rect: { x: 0.32, y: 0.12, w: 0.4, h: 0.36 } },
  { id: 'research', name: '研发室', rect: { x: 0.83, y: 0.16, w: 0.14, h: 0.3 } },
  { id: 'workbench', name: '回收整备台', rect: { x: 0.06, y: 0.47, w: 0.32, h: 0.36 } },
  { id: 'warehouse', name: '物资仓', rect: { x: 0.68, y: 0.49, w: 0.3, h: 0.36 } },
];

/** 随 A2 甲板 cover 裁切换算 4 个热点的像素定位，并对近边界热区与标签做严格视口钳制（零裁切） */
export function syncDeckHotspots(root: HTMLElement): void {
  const scene = root.querySelector<HTMLElement>('[data-k="deck-scene"]');
  if (!scene) return;
  const rect = scene.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const pad = 10;
  for (const h of DECK_HOTSPOTS) {
    const el = scene.querySelector<HTMLElement>(`[data-deck-hot="${h.id}"]`);
    if (!el) continue;
    const box = projectCoverHotspot(rect.width, rect.height, h.rect, DECK_A2_SIZE.width, DECK_A2_SIZE.height);
    const left = Math.max(0, Math.min(rect.width - 24, box.left));
    const right = Math.max(left + 24, Math.min(rect.width, box.left + box.width));
    const top = Math.max(0, Math.min(rect.height - 24, box.top));
    const bottom = Math.max(top + 24, Math.min(rect.height, box.top + box.height));
    el.style.left = `${left.toFixed(1)}px`;
    el.style.top = `${top.toFixed(1)}px`;
    el.style.width = `${(right - left).toFixed(1)}px`;
    el.style.height = `${(bottom - top).toFixed(1)}px`;

    const badge = el.querySelector<HTMLElement>('.deck-badge');
    if (badge) {
      badge.style.marginLeft = '0px';
      badge.style.marginTop = '0px';
      const br = badge.getBoundingClientRect();
      let dx = 0;
      let dy = 0;
      if (br.right > rect.right - pad) dx = rect.right - pad - br.right;
      else if (br.left < rect.left + pad) dx = rect.left + pad - br.left;
      if (br.top < rect.top + pad) dy = rect.top + pad - br.top;
      else if (br.bottom > rect.bottom - pad) dy = rect.bottom - pad - br.bottom;
      if (dx !== 0) badge.style.marginLeft = `${dx.toFixed(1)}px`;
      if (dy !== 0) badge.style.marginTop = `${dy.toFixed(1)}px`;
    }
  }
}

/** 生产间 L2 详情浮层可视区钳制：防止任意行列浮层被底栏或视口边缘截断 */
export function clampWorkshopPopover(root: HTMLElement): void {
  const pop = root.querySelector<HTMLElement>('[data-k="ws-cell-popover"], [data-k="ws-quick-popover"]');
  if (!pop) return;
  pop.style.marginTop = '0px';
  pop.style.marginLeft = '0px';
  const pr = pop.getBoundingClientRect();
  const footerEl = root.querySelector<HTMLElement>('[data-k="ops-footer"]');
  const bottomLimit = footerEl ? footerEl.getBoundingClientRect().top - 10 : window.innerHeight - 58;
  const topLimit = 12;
  let dy = 0;
  if (pr.bottom > bottomLimit) {
    dy = bottomLimit - pr.bottom;
  }
  if (pr.top + dy < topLimit) {
    dy = topLimit - pr.top;
  }
  if (dy !== 0) {
    pop.style.marginTop = `${dy.toFixed(1)}px`;
  }
  let dx = 0;
  if (pr.right > window.innerWidth - 12) dx = window.innerWidth - 12 - pr.right;
  else if (pr.left < 12) dx = 12 - pr.left;
  if (dx !== 0) {
    pop.style.marginLeft = `${dx.toFixed(1)}px`;
  }
}

export function subCrumb(title: string, rightHtml = ''): string {
  return `<div class="v17-crumb" data-k="v17-crumb">
    <button class="v17-crumb-back" data-act="go-deck">‹ 返回工坊甲板</button>
    <span class="v17-crumb-sep">/</span>
    <b>${esc(title)}</b>
    ${rightHtml ? `<span class="v17-crumb-right">${rightHtml}</span>` : ''}
  </div>`;
}

/** 顶栏：金币 / 原料 / 弹药 / 待命船员 + 离线状态灯 + 欠薪内联条 */
export function v17HeaderView(
  s: GameState,
  opts: {
    wagePopText: string;
    repayInput: number | null;
    pulseCls: (t: string) => string;
    ammoBreakdownOpen?: boolean;
  },
): string {
  const nowMs = Date.now();
  const offlineHint = evaluateOfflineLampHint(s, nowMs);
  const idle = idleWorkers(s);
  const cap = act.workerCap(s);
  const recBlock = act.recruitBlock(s);
  const repayMax = Math.min(s.money, s.wageDebt);
  const repayVal = opts.repayInput ?? repayMax;
  const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)?.resourcePoint;
  const yardOwned = yard?.owner === 'player';
  const nextYieldSec =
    yardOwned && yard?.lastYieldClockMs !== null
      ? Math.max(1, Math.ceil((yard.lastYieldClockMs + MINUTE_MS - s.clockMs) / 1000))
      : null;
  const totalAmmo = s.ammo.pistol1 + s.ammo.rifle1;
  const ammoEntries: Array<{ id: 'pistol1' | 'rifle1'; name: string; count: number; learned: boolean }> = [
    { id: 'pistol1', name: RECIPES.pistol1.name, count: s.ammo.pistol1, learned: s.learned.pistol1 },
    { id: 'rifle1', name: RECIPES.rifle1.name, count: s.ammo.rifle1, learned: s.learned.rifle1 || s.ammo.rifle1 > 0 },
  ];
  const visibleAmmoEntries = ammoEntries.filter((e) => e.learned || e.count > 0);

  return `<header class="v17-topbar" data-k="v17-topbar">
    <div class="v17-topbar-main">
      <div class="v17-topbar-left" data-k="topbar-left">
        <div class="v17-brand">
          <b>末世方舟</b>
          <small>机械师 ${LEVEL_ROMAN[s.mechanicLevel]} · ${s.workshop.cols}×${s.workshop.rows}</small>
          <span class="offline-lamp ${offlineHint.status}" data-k="offline-lamp" title="${esc(offlineHint.tooltip)}">
            <span class="dot"></span>${esc(offlineHint.label)}
          </span>
          ${yardOwned ? `<span class="ok" style="font-size:12px" data-k="yard-yield">回收场 +3料/分（${nextYieldSec}s）</span>` : ''}
          ${s.activeBattle ? `<span class="badge ok">交战中：${esc(s.activeBattle.targetName)}</span>` : s.expedition ? `<span class="badge ok">出征中：${esc(s.expedition.targetName)}</span>` : ''}
        </div>
        <div class="v17-crew-group" data-k="topbar-crew-group">
          <span class="v17-cap">待命船员 <strong data-k="idle">${idle}</strong><span class="v17-cap-sub">/ 雇佣 <b data-k="workers">${s.workers}</b>/<b data-k="worker-cap">${cap}</b></span></span>
          <span class="v17-crew-quick">
            <button data-act="recruit" class="${recBlock ? '' : 'btn-primary'}${opts.pulseCls('recruit')}" ${recBlock ? 'disabled' : ''} title="${esc(recBlock ?? '招募 1 名雇佣工，费用 6 金，工资 1 金/分')}">＋招募 ${ECONOMY.recruitFee}金</button>
          </span>
        </div>
      </div>
      <div class="v17-topbar-right v17-capsules" data-k="topbar-right">
        <span class="v17-cap gold">金币 <strong data-k="money">${fmtNum(s.money)}</strong>${opts.wagePopText ? `<span class="float-pop wage" data-k="wage-pop">${esc(opts.wagePopText)}</span>` : ''}</span>
        <span class="v17-cap">原料 <strong data-k="materials">${s.materials}</strong></span>
        <div class="v17-ammo-wrap${opts.ammoBreakdownOpen ? ' open' : ''}" data-k="ammo-dropdown-wrap">
          <button type="button" class="v17-cap v17-ammo-trigger" data-act="toggle-ammo-breakdown" aria-expanded="${Boolean(opts.ammoBreakdownOpen)}" title="悬停或点击查看各弹种库存明细">
            <span>弹药</span>
            <strong data-k="ammo-total">${fmtNum(totalAmmo)}</strong>
            <span class="v17-cap-sub">发 ▾</span>
          </button>
          <div class="v17-ammo-popover" data-k="ammo-breakdown" role="region" aria-label="弹药库存明细">
            <div class="v17-ammo-pop-head">
              <b>库存弹药明细</b>
              <button type="button" class="v17-ammo-pop-close" data-act="close-ammo-breakdown" aria-label="收起弹药明细">✕</button>
            </div>
            <div class="v17-ammo-pop-list">
              ${visibleAmmoEntries
                .map(
                  (e) => `<div class="v17-ammo-pop-row">
                    <span>${esc(e.name)}</span>
                    <b><span data-k="${e.id}">${fmtNum(e.count)}</span> 发</b>
                  </div>`,
                )
                .join('')}
              ${
                !s.learned.rifle1 && s.ammo.rifle1 === 0
                  ? `<div class="v17-ammo-pop-row muted"><span>${esc(RECIPES.rifle1.name)}（未解锁）</span><span><b data-k="rifle1">0</b> 发</span></div>`
                  : ''
              }
            </div>
            <div class="v17-ammo-pop-foot">
              <span>总计</span>
              <b>${fmtNum(totalAmmo)} 发</b>
            </div>
          </div>
        </div>
      </div>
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

/** A2 工坊甲板全宽场景与 4 个可点击热点 */
export function v17DeckView(
  s: GameState,
  opts: {
    deckLabelsOn: boolean;
    pulseCls: (t: string) => string;
    expeditionPresetCounts?: Readonly<Record<string, number>>;
  },
): string {
  const alerts = evaluateWorkshopAlerts(s);
  const snap = getWorkshopStaffSnapshot(s);
  const bal = evaluateWorkshopBalance(s, snap);
  const tech = evaluateResearchTree(s, opts.expeditionPresetCounts);
  const totalAmmo = s.ammo.pistol1 + s.ammo.rifle1;

  const badgeInfo: Record<DeckHotspotId, { status: string; color: string }> = {
    line:
      alerts.count > 0
        ? { status: `异常 ${alerts.count} 处`, color: 'var(--v17-a)' }
        : bal.effectiveBatchesPerMin > 0
          ? { status: `运行中 · ${Math.round(bal.effectiveBatchesPerMin)}批/分`, color: 'var(--v17-g)' }
          : { status: `${s.workshop.cols}×${s.workshop.rows} 待机`, color: 'var(--v17-dim)' },
    research:
      tech.readyCount > 0
        ? { status: `${tech.readyCount} 项可研发`, color: 'var(--v17-b)' }
        : { status: `已研发 ${tech.doneCount}/12`, color: 'var(--v17-g)' },
    workbench: s.workbench.firstRifleRepaired
      ? { status: `已就绪 · AK-47 ×${s.rifles}`, color: 'var(--v17-g)' }
      : s.workbench.deployed
        ? { status: `待修 AK-47 ×${s.damagedTutorialAk47}`, color: 'var(--v17-a)' }
        : s.workbench.researched
          ? { status: '待部署', color: 'var(--v17-b)' }
          : { status: '未建成', color: 'var(--v17-dim)' },
    warehouse: {
      status: `原料 ${s.materials} · 弹 ${totalAmmo}`,
      color: 'var(--v17-g)',
    },
  };

  const hotspotsHtml = DECK_HOTSPOTS.map((h) => {
    const info = badgeInfo[h.id];
    const pulse = h.id === 'line' ? (opts.pulseCls('deck-hot-line') || opts.pulseCls('ws-board-default')) : h.id === 'workbench' ? opts.pulseCls('mk-sub-workbench') : '';
    return `<button class="deck-hot${pulse}" data-deck-hot="${h.id}" aria-label="进入${esc(h.name)}（${esc(info.status)}）">
      <span class="deck-badge" style="--c:${info.color}">
        <b>${esc(h.name)}</b>
        <span>${esc(info.status)}</span>
      </span>
    </button>`;
  }).join('');

  return `<div class="v17-deck-shell" data-k="deck-shell">
    <div class="v17-deck-toolbar" data-k="deck-toolbar">
      <span class="v17-deck-toolbar-hint">工坊甲板 · 点击各舱室入口进入操作</span>
      <button class="v17-label-switch" data-act="toggle-deck-labels" aria-pressed="${opts.deckLabelsOn}" title="切换甲板热区标签显示（隐藏后悬停或键盘聚焦仍可逐个识别）">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
          <path d="M2 12s3.8-6 10-6 10 6 10 6-3.8 6-10 6-10-6-10-6Z"/>
          <circle cx="12" cy="12" r="3"/>
        </svg>
        <span>标签</span>
        <i aria-hidden="true"></i>
      </button>
    </div>
    <section class="v17-deck-scene${opts.deckLabelsOn ? '' : ' hidden-labels'}" data-k="deck-scene" style="background-image:url('${SCENE_BGS.workshop}')">
      <div class="v17-deck-veil" aria-hidden="true"></div>
      ${hotspotsHtml}
    </section>
  </div>`;
}

function splitterGuideHtml(dir: Dir, diagInfo: ReturnType<typeof diagnoseSplitterCell>): string {
  const inlet = ((dir + 2) % 4) as Dir;
  const straight = dir;
  const right = ((dir + 1) % 4) as Dir;
  const left = ((dir + 3) % 4) as Dir;
  const connSet = new Set(diagInfo?.connectedOutlets.map((o) => o.dir) ?? []);
  const revSet = new Set(diagInfo?.reversedOutlets.map((o) => o.dir) ?? []);
  const cellTag = (d: Dir): { cls: string; txt: string } => {
    if (d === inlet) return { cls: 'in', txt: `来料 ${DIR_ARROWS[dir]}` };
    if (revSet.has(d)) return { cls: 'rev', txt: '顶回!' };
    if (connSet.has(d)) return { cls: 'out on', txt: `已接 ${DIR_ARROWS[d]}` };
    if (d === straight || d === right || d === left) return { cls: 'out', txt: `出口 ${DIR_ARROWS[d]}` };
    return { cls: '', txt: '' };
  };
  const top = cellTag(3);
  const bottom = cellTag(1);
  const leftC = cellTag(2);
  const rightC = cellTag(0);
  const liveLine = diagInfo
    ? `<div class="ws-split-live ${diagInfo.reversedOutlets.length > 0 ? 'warn' : diagInfo.connectedCount >= 2 ? 'ok' : 'muted'}" data-k="splitter-live-diag">${esc(diagInfo.summary)}</div>`
    : '<div class="muted" style="font-size:11.5px">自动按真实下游加工台空位与优先级分配，过料灯随批次亮起</div>';
  return `<div class="ws-split-guide" data-k="splitter-guide">
    <div style="font-size:12px"><b>自动分流器（1:3）</b>：无手动锁口，自动跳过不可接料分支</div>
    <div class="ws-split-diagram" aria-label="分流器方向示意图">
      <span></span><span class="sd-cell ${top.cls}">${top.txt}</span><span></span>
      <span class="sd-cell ${leftC.cls}">${leftC.txt}</span>
      <span class="sd-cell core">1:3<br>${DIR_ARROWS[dir]}</span>
      <span class="sd-cell ${rightC.cls}">${rightC.txt}</span>
      <span></span><span class="sd-cell ${bottom.cls}">${bottom.txt}</span><span></span>
    </div>
    ${liveLine}
  </div>`;
}

function toolThumbHtml(type: WorkshopTileType): string {
  if (type === 'source') return `<img src="${WORKSHOP_ART.machineSource}" alt="">`;
  if (type === 'press') return `<img src="${WORKSHOP_ART.machinePress}" alt="">`;
  if (type === 'bin') return `<img src="${WORKSHOP_ART.machineBin}" alt="">`;
  if (type === 'loader') return `<img src="${WORKSHOP_ART.machineLoader}" alt="">`;
  if (type === 'splitter') return '<span style="font-weight:700;color:#efb66a">1:3</span>';
  return '<span style="font-weight:700;color:#89d5af">››</span>';
}

export function v17MachineSpriteHtml(type: WorkshopTileType, dir: Dir = 0, ghost = false): string {
  if (type === 'source' || type === 'press' || type === 'bin' || type === 'loader') {
    const art =
      type === 'source'
        ? WORKSHOP_ART.machineSource
        : type === 'press'
          ? WORKSHOP_ART.machinePress
          : type === 'loader'
            ? WORKSHOP_ART.machineLoader
            : WORKSHOP_ART.machineBin;
    return `<span class="v17-sprite-wrap${ghost ? ' ghost' : ''}" aria-hidden="true"><img src="${art}" alt="" style="${machineSpriteStyle(type)}"></span>`;
  }
  if (ghost) {
    return `<span class="v17-sprite-wrap ghost" aria-hidden="true" style="display:grid;place-items:center;font-weight:700;color:#ffe09c">${type === 'splitter' ? `1:3 ${DIR_ARROWS[dir]}` : DIR_ARROWS[dir]}</span>`;
  }
  return '';
}

/** 全宽生产间视图（移除右侧常驻栏，Canvas 实时履带/弯道/分流器 + 4 类异常高亮 + L2 侧边浮层） */
export function v17ProductionView(
  s: GameState,
  opts: {
    wsBuildMode: boolean;
    wsTool: WorkshopTileType | null;
    wsSelected: string | null;
    wsQuickBuildCell: string | null;
    wsDragFrom: string | null;
    wsDragOver: string | null;
    wsDir: Dir;
    wsNotice: string;
    wsFloatPops: Record<string, { text: string; until: number }>;
    pulseCls: (t: string) => string;
    legacyBlock: string;
  },
): string {
  const ws = s.workshop;
  const snap = getWorkshopStaffSnapshot(s);
  const diag = snap.diagnosis;
  const bal = evaluateWorkshopBalance(s, snap);
  const wf = evaluateWorkshopForecast(s);
  const alerts = evaluateWorkshopAlerts(s);
  const capNow = gridCapForLevel(s.mechanicLevel);
  const canExpand = ws.cols < capNow.cols || ws.rows < capNow.rows;
  const nextLv = Math.min(4, s.mechanicLevel + 1);
  const nextCap = gridCapForLevel(nextLv);
  const runningLoaderSet = new Set(snap.runningLoaderIds);
  const runningPressSet = new Set(snap.runningPressIds);
  const isBuildOverlay = opts.wsBuildMode || Boolean(opts.wsTool) || Boolean(opts.wsDragFrom);
  const isLargeBay = ws.cols >= 10;
  const nowMs = Date.now();

  for (const [k, v] of Object.entries(opts.wsFloatPops)) {
    if (nowMs >= v.until) delete opts.wsFloatPops[k];
  }

  const cellsHtml: string[] = [];
  for (let y = 0; y < ws.rows; y++) {
    for (let x = 0; x < ws.cols; x++) {
      const id = `${x},${y}`;
      const m = ws.layout[id];
      const sel = opts.wsSelected === id;
      const alert = alerts.byCell[id];
      const isLoader = m?.type === 'loader';
      const isPress = m?.type === 'press';
      const isMachine = isLoader || isPress;
      const isWorking =
        ws.active && ((isLoader && runningLoaderSet.has(id)) || (isPress && runningPressSet.has(id)));
      const effStaff = isLoader
        ? (snap.loaderStaff[id] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(m.staff ?? 1))))
        : isPress
          ? (snap.pressStaff[id] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(m.staff ?? 1))))
          : 0;

      let progHtml = '';
      if (!isLargeBay && isLoader && isWorking) {
        const target = loaderTargetMs(effStaff);
        const pct = Math.min(100, Math.max(0, Math.round(((m.progressMs ?? 0) / target) * 100)));
        progHtml = `<span class="ws-prog loader" data-k="ws-prog-${id}"><i style="width:${pct}%"></i></span>`;
      } else if (!isLargeBay && isPress && (isWorking || m.inProgress)) {
        const rec = m.recipe ?? 'pistol1';
        const target = pressTargetMs(s, rec, Math.max(1, effStaff));
        const pct = Math.min(100, Math.max(0, Math.round(((m.progressMs ?? 0) / target) * 100)));
        progHtml = `<span class="ws-prog" data-k="ws-prog-${id}"><i style="width:${pct}%"></i></span>`;
      }

      const cls = [
        'v17-slot',
        m ? 'filled' : 'empty',
        opts.wsTool && m && !(opts.wsTool === 'belt' && m.type === 'belt') ? 'invalid' : '',
        alert ? `alert-${alert.severity}` : '',
        opts.wsDragFrom === id ? 'drag-src' : '',
        opts.wsDragOver === id ? 'drag-over' : '',
      ]
        .filter(Boolean)
        .join(' ');

      const floatPop = opts.wsFloatPops[id];
      const titleText = m
        ? `${WORKSHOP_TILE_META[m.type].name}${alert ? `（${alert.label}：${alert.detail}）` : ''} · 拖动换位 / 右键转向 / 点击配置`
        : isBuildOverlay
          ? '空仓位（点击建造）'
          : '空仓位（开启建造模式或点击快捷建造）';

      cellsHtml.push(`<button class="${cls}" data-ws-cell="${id}" aria-pressed="${sel}" title="${esc(titleText)}">
        ${m ? v17MachineSpriteHtml(m.type, m.dir, false) : '<span class="ws-preview"></span>'}
        ${!isLargeBay && isMachine ? `<span class="ws-staff-badge ${effStaff === 0 ? 'zero' : ''}" data-k="ws-staff-${id}">👤${effStaff}/${PRESS_MAX_STAFF}</span>` : ''}
        ${alert ? `<span class="v17-alert-tag ${alert.severity}" data-k="ws-alert-${id}">${esc(alert.label)}</span>` : ''}
        ${m && m.type !== 'bin' ? `<span class="v17-dir-pill">${DIR_ARROWS[m.dir]}</span>` : ''}
        ${progHtml}
        ${floatPop ? `<span class="ws-float-pop" data-k="ws-pop-${id}">${esc(floatPop.text)}</span>` : ''}
      </button>`);
    }
  }

  const paletteTypes: WorkshopTileType[] = ['belt', 'splitter', 'source', 'loader', 'press', 'bin'];
  const buildBarHtml = `
    <div class="v17-build-bar" data-k="ws-palette">
      ${paletteTypes
        .map((key) => {
          const meta = WORKSHOP_TILE_META[key];
          const rem = remainingQuota(ws, key);
          const nextCls = diag.expected === key ? ' nextpick' : '';
          const guideCls = key === 'splitter' ? opts.pulseCls('ws-pick-splitter') : '';
          return `<button class="v17-tool-btn${nextCls}${guideCls}" data-ws-pick="${key}" aria-pressed="${opts.wsTool === key}" ${rem <= 0 ? 'disabled' : ''}>
            ${toolThumbHtml(key)}
            <span><b>${meta.name}</b> <small>×${rem}</small></span>
          </button>`;
        })
        .join('')}
      <button class="v17-tool-btn" data-ws-act="rotate" title="旋转当前待放置或已选设备（快捷键 R）">转向 ${DIR_ARROWS[opts.wsDir]}</button>
      <button class="v17-tool-btn" data-ws-act="cancel" ${!opts.wsTool && !opts.wsSelected && !opts.wsBuildMode ? 'disabled' : ''}>退出建造</button>
    </div>`;

  // L2 详情浮层：严格置于点击格左/右侧，不遮挡目标格落点；保留自由拖动与转向，无「搬移」按钮
  let popoverHtml = '';
  const existing = opts.wsSelected ? ws.layout[opts.wsSelected] : undefined;
  const popAnchorId =
    opts.wsQuickBuildCell && !ws.layout[opts.wsQuickBuildCell]
      ? opts.wsQuickBuildCell
      : !opts.wsTool && existing && opts.wsSelected
        ? opts.wsSelected
        : null;

  if (popAnchorId) {
    const [px, py] = parseCellId(popAnchorId);
    const placeOnRight = px < ws.cols / 2;
    const hStyle = placeOnRight
      ? `left:${Math.min(72, ((px + 1.06) / ws.cols) * 100).toFixed(1)}%`
      : `right:${Math.min(72, ((ws.cols - px + 0.06) / ws.cols) * 100).toFixed(1)}%`;
    const isBottomHalf = py >= Math.floor(ws.rows / 2);
    const vStyle = isBottomHalf
      ? `bottom:${Math.max(2, ((ws.rows - 1 - py) / ws.rows) * 100).toFixed(1)}%`
      : `top:${Math.max(2, (py / ws.rows) * 100).toFixed(1)}%`;
    const popStyle = `${hStyle};${vStyle}`;

    if (opts.wsQuickBuildCell && !ws.layout[opts.wsQuickBuildCell]) {
      const quickBtns = paletteTypes
        .map((key) => {
          const rem = remainingQuota(ws, key);
          return `<button class="ws-quick-btn" data-ws-quick-place="${key}" ${rem <= 0 ? 'disabled' : ''}>
            ${toolThumbHtml(key)}
            <span><b>${WORKSHOP_TILE_META[key].name}</b> <small>余 ${rem}</small></span>
          </button>`;
        })
        .join('');
      popoverHtml = `<div class="v17-popover" data-k="ws-quick-popover" style="${popStyle}">
        <div class="v17-popover-head">
          <b>快捷建造（${px + 1},${py + 1}）</b>
          <button class="v17-popover-close" data-ws-pop-close="1" aria-label="关闭">✕</button>
        </div>
        <div class="ws-quick-grid">${quickBtns}</div>
      </div>`;
    } else if (existing && opts.wsSelected) {
      const cellAlert = alerts.byCell[opts.wsSelected];
      let body = cellAlert
        ? `<div class="ws-pop-sec" style="margin-top:0;border-top:0;padding-top:0">
            <b style="color:${cellAlert.severity === 'coral' ? '#ef7d64' : '#efb66a'}">⚠ ${esc(cellAlert.label)}</b>
            <div class="muted" style="font-size:12px">${esc(cellAlert.detail)}</div>
          </div>`
        : '';

      if (existing.type === 'press') {
        const curRec = existing.recipe ?? 'pistol1';
        const effStaff = snap.pressStaff[opts.wsSelected] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(existing.staff ?? 1)));
        const mult = pressSpeedMultiplier(effStaff);
        body += `<div class="ws-pop-sec">
          <div class="muted" style="font-size:12px">本台配方</div>
          <div class="row" style="margin:4px 0 0">
            <button data-ws-recipe="pistol1" class="${curRec === 'pistol1' ? 'on' : ''}">手枪弹</button>
            <button data-ws-recipe="rifle1" class="${curRec === 'rifle1' ? 'on' : ''}" ${s.learned.rifle1 ? '' : 'disabled'} title="${s.learned.rifle1 ? '' : '需先在研发室或黑市解锁步枪弹配方'}">步枪弹</button>
          </div>
        </div>
        <div class="ws-pop-sec">
          <div class="v17-pop-kv">
            <span>在岗船员（待命 ${snap.idlePersons}）</span>
            <span class="row" style="margin:0;gap:5px">
              <button data-ws-staff-delta="-1" ${effStaff <= 0 ? 'disabled' : ''}>−</button>
              <b data-k="pop-press-staff">${effStaff}/${PRESS_MAX_STAFF} · ${effStaff > 0 ? `${mult.toFixed(1)}×` : '停'}</b>
              <button data-ws-staff-delta="1" ${effStaff >= PRESS_MAX_STAFF || snap.idlePersons <= 0 ? 'disabled' : ''}>＋</button>
            </span>
          </div>
        </div>
        <div class="ws-pop-sec ws-press-auto" data-k="pop-press-auto">
          <label style="display:block;font-size:12px"><input type="checkbox" data-press-auto-buy="${opts.wsSelected}" ${existing.autoBuyMaterials ? 'checked' : ''}> 缺料自动买料（${ECONOMY.materialPrice} 金/份）</label>
          <div class="row" style="margin:4px 0 0">
            <label style="font-size:12px"><input type="checkbox" data-press-auto-sell="${opts.wsSelected}" ${existing.autoSellAmmo ? 'checked' : ''}> 自动卖弹（仅直售本台新产）</label>
          </div>
        </div>`;
      } else if (existing.type === 'loader') {
        const effStaff = snap.loaderStaff[opts.wsSelected] ?? Math.max(0, Math.min(PRESS_MAX_STAFF, Math.floor(existing.staff ?? 1)));
        const mult = pressSpeedMultiplier(effStaff);
        body += `<div class="ws-pop-sec">
          <div class="v17-pop-kv">
            <span>在岗船员（待命 ${snap.idlePersons}）</span>
            <span class="row" style="margin:0;gap:5px">
              <button data-ws-staff-delta="-1" ${effStaff <= 0 ? 'disabled' : ''}>−</button>
              <b data-k="pop-loader-staff">${effStaff}/${PRESS_MAX_STAFF} · ${effStaff > 0 ? `${mult.toFixed(1)}×` : '停'}</b>
              <button data-ws-staff-delta="1" ${effStaff >= PRESS_MAX_STAFF || snap.idlePersons <= 0 ? 'disabled' : ''}>＋</button>
            </span>
          </div>
          <div class="muted" style="font-size:11.5px">1人 20 批/分，经分流器可稳定供 2 台加工台</div>
        </div>`;
      } else if (existing.type === 'splitter') {
        body += `<div class="ws-pop-sec">${splitterGuideHtml(existing.dir, diagnoseSplitterCell(ws, opts.wsSelected))}</div>`;
      } else if (existing.type === 'source') {
        body += `<div class="ws-pop-sec">
          <div class="v17-pop-kv"><span>当前原料仓存</span><b>${s.materials} 份</b></div>
          <button class="v17-pop-link" data-tab="market">去黑市购料 →</button>
        </div>`;
      } else if (existing.type === 'bin') {
        body += `<div class="ws-pop-sec">
          <div class="v17-pop-kv"><span>手枪弹 / 步枪弹</span><b>${s.ammo.pistol1} / ${s.ammo.rifle1}</b></div>
          <button class="v17-pop-link" data-act="go-warehouse">查看物资仓 →</button>
        </div>`;
      }

      body += `<div class="ws-pop-sec">
        <div class="row" style="margin:0;justify-content:space-between">
          <span class="row" style="margin:0">
            ${existing.type !== 'bin' ? '<button data-ws-act="rotate">转向 R</button>' : ''}
            <button data-ws-act="return" class="protected">收回</button>
          </span>
          <span class="muted" style="font-size:11px">拖动换位</span>
        </div>
      </div>`;

      popoverHtml = `<div class="v17-popover" data-k="ws-cell-popover" style="${popStyle}">
        <div class="v17-popover-head">
          <b>${WORKSHOP_TILE_META[existing.type].name}${existing.type === 'bin' ? '' : ` · 向${DIR_NAMES[existing.dir]}`}</b>
          <button class="v17-popover-close" data-ws-pop-close="1" aria-label="关闭">✕</button>
        </div>
        ${body}
      </div>`;
    }
  }

  const deployedPressCount = Object.values(ws.layout).filter((c) => c.type === 'press').length;
  const expandBtn =
    ws.cols < 12 || ws.rows < 5
      ? `<button class="v17-tool-btn${canExpand ? ' nextpick' : ''}${opts.pulseCls('ws-expand-door')}" data-ws-act="expand" title="${canExpand ? `扩建至 ${capNow.cols}×${capNow.rows}` : `需晋升机械师 ${LEVEL_ROMAN[nextLv]} 级后可扩至 ${nextCap.cols}×${nextCap.rows}`}">${canExpand ? `扩舱至 ${capNow.cols}×${capNow.rows}` : `下级舱 ${nextCap.cols}×${nextCap.rows}`}</button>`
      : '';

  const r1 = (n: number): number => Math.round(n * 10) / 10;
  const topCash = r1(wf.netGoldPerMin);
  const topStock = r1(wf.stockedValuePerMin);
  const topSell = r1(wf.autoSellIncomePerMin);
  const topBuy = r1(wf.autoBuyExpensePerMin);
  const topWages = r1(wf.wagesPerMin);
  const topCashCls = topCash > 0 ? 'ok' : topCash < 0 ? 'warn' : 'muted';
  const topStockCls = topStock > 0 ? 'info' : 'muted';
  const topExtraGold = wf.freeGoldPerMin + wf.contractGoldPerMin;
  const topExtraLabel =
    wf.freeGoldPerMin > 0 && wf.contractGoldPerMin > 0
      ? '含据点+代加工'
      : wf.freeGoldPerMin > 0
        ? '含据点'
        : '含代加工';
  const topSupplyShort =
    wf.supplyStatus === 'blocked'
      ? `堵料受阻${wf.blockedPressIds.length ? `(${wf.blockedPressIds.join('、')})` : ''}`
      : wf.supplyStatus === 'finite_stock'
        ? (wf.shortTermNetGoldPerMin !== null
            ? `库存期 ${fmtNet(wf.shortTermNetGoldPerMin)}${topExtraGold > 0 ? `（${topExtraLabel} ${fmtNet(r1(wf.shortTermNetGoldPerMin + topExtraGold))}）` : ''} → 长期 ${fmtNet(topCash)}${topExtraGold > 0 ? `（${topExtraLabel} ${fmtNet(r1(wf.netGoldPerMin + topExtraGold))}）` : ''}`
            : '仅靠库存短期维持')
        : wf.supplyStatus === 'no_supply'
          ? '缺料停产'
          : wf.supplyStatus === 'low_cash'
            ? '金币不足'
            : wf.supplyStatus === 'idle'
              ? '产线待机'
              : !wf.isReliableSteadyState
                ? (wf.supplyNote?.includes('一次性余金') ? '过渡耗金→稳态' : '现金即将见底')
                : '';
  const topCashTitle = `稳态口径（金/分）：自动卖弹 +${topSell} − 自动买料 ${topBuy} − 工资 ${topWages}（工资仅扣一次）；未售弹药仅计入入库货值，不计现金${wf.supplyNote ? ` · ${wf.supplyNote}` : ''}`;
  const topSupplyBadge = topSupplyShort
    ? ` · <span class="warn" data-k="ws-top-supply-note" title="${esc(wf.supplyNote ?? topSupplyShort)}">⚠ ${esc(topSupplyShort)}</span>`
    : '';
  const crumbRight = `装料 ${snap.runningLoaderIds.length}/${diag.connectedLoaderIds.length} · 加工 ${snap.runningPressIds.length}/${diag.connectedPressIds.length} · <span title="${esc(topCashTitle)}">预计现金流 <b class="${topCashCls}" data-k="ws-top-cash">${fmtNet(topCash)} 金/分</b></span> · <span title="未开启自动卖弹的压弹台稳态产出折算货值（按当前阶梯收购价，不计现金）">入库货值 <b class="${topStockCls}" data-k="ws-top-stock">${topStock > 0 ? `+${topStock}` : '0'} 金/分</b></span>${topSupplyBadge}`;

  return `${subCrumb('生产间', crumbRight)}
  <section class="v17-factory" data-scene="workshop">
    <div class="v17-line-head">
      <h2>生产间</h2>
      <span class="v17-dim-pill" data-k="ws-dims">${ws.cols} × ${ws.rows} · ${capNow.label}</span>
      <button class="v17-build-btn${isBuildOverlay ? ' chosen' : ''}" data-ws-act="toggle-build">${isBuildOverlay ? '完成建造' : '建造 / 布线'}</button>
      <button class="v17-tool-btn" data-ws-act="undo" ${ws.history.length === 0 ? 'disabled' : ''}>撤销布局</button>
      <button class="v17-tool-btn${opts.pulseCls('enable-all-auto')}" data-ws-act="enable-all-auto" ${deployedPressCount === 0 ? 'disabled' : ''}>一键全开自动买卖</button>
      ${expandBtn}
      <span class="v17-alert-count ${alerts.count > 0 ? 'has-alert' : 'all-ok'}" data-k="ws-alert-count">
        ${alerts.count > 0 ? `异常 ${alerts.count} 处` : '产线正常'}
      </span>
    </div>

    ${isBuildOverlay ? buildBarHtml : ''}

    <div class="v17-floor">
      <div class="v17-floor-clip" aria-hidden="true">
        <div class="v17-floor-bg" style="background-image:url('${SCENE_BGS.workshopFloor}')"></div>
      </div>
      <div class="v17-well" style="--cols:${ws.cols};--rows:${ws.rows}">
        <canvas class="v17-canvas" data-k="ws-canvas"></canvas>
        <div class="v17-board${isBuildOverlay ? ' build' : ''}${isLargeBay ? ' large-bay' : ''}${opts.pulseCls('ws-board-default')}" data-k="ws-board">
          ${cellsHtml.join('')}
          ${popoverHtml}
        </div>
      </div>
    </div>

    <div class="v17-hint" data-k="ws-hint">
      <span class="v17-hint-pos">${isLargeBay ? '大舱静默模式' : '自由布线'}</span>
      <span class="v17-hint-desc">${esc(
        opts.wsNotice ||
          (diag.ok
            ? `${bal.overallHint}（装料 ${bal.totalLoaderRatePerMin.toFixed(0)} 批/分 vs 加工 ${bal.totalPressDemandPerMin.toFixed(0)} 批/分 · 实效 ${bal.effectiveBatchesPerMin.toFixed(0)} 批/分）`
            : diag.hint),
      )}</span>
      <span class="v17-hint-extra">左键拖动换位 · 右键 / R 转向 · 点击机台配置</span>
    </div>
    ${opts.legacyBlock}
  </section>`;
}

const BRANCH_ICONS: Record<ResearchBranchView['icon'], string> = {
  wrench:
    '<svg viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M27.5 7.5a7.5 7.5 0 0 0-8.6 9.8L9 27.2a2.7 2.7 0 0 0 3.8 3.8l9.9-9.9a7.5 7.5 0 0 0 9.8-8.6l-4.2 4.2-4.8-1.2-1.2-4.8 4.2-4.2Z"/></svg>',
  shell:
    '<svg viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M15 33h10V17c0-5-2.2-10-5-12-2.8 2-5 7-5 12v16Z"/><path d="M14 27h12M14 31h12"/></svg>',
  compass:
    '<svg viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2.1"><circle cx="20" cy="20" r="13"/><polygon points="20,10 24,20 20,30 16,20" fill="currentColor" fill-opacity="0.25"/></svg>',
};

const STATE_LABEL: Record<ResearchStateKind, string> = {
  good: '已研发',
  next: '可研发',
  short: '缺材料',
  busy: '出征中',
  lock: '前置未开',
};

const STATE_COLOR: Record<ResearchStateKind, string> = {
  good: '#85d3aa',
  next: '#7acbff',
  short: '#f4b35e',
  busy: '#72b8e8',
  lock: '#71808b',
};

function researchSeal(state: ResearchStateKind): string {
  if (state === 'good') return '✓';
  if (state === 'next') return '★';
  if (state === 'busy') return '↻';
  if (state === 'short') return '!';
  return '×';
}

function researchActionBtn(node: ResearchNodeView): string {
  if (node.actionType === 'expand') {
    return `<button class="v17-spec-action" data-ws-act="expand">${esc(node.actionLabel)}</button>`;
  }
  if (node.actionType === 'wb-research') {
    return `<button class="v17-spec-action" data-act="wb-research">${esc(node.actionLabel)}</button>`;
  }
  if (node.actionType === 'recipe-rifle1') {
    return `<button class="v17-spec-action" data-act="recipe-buy" data-recipe="rifle1">${esc(node.actionLabel)}</button>`;
  }
  if (node.actionType === 'wb-deploy') {
    return `<button class="v17-spec-action" data-act="wb-deploy">${esc(node.actionLabel)}</button>`;
  }
  if (node.actionType === 'jump' && node.jumpTarget) {
    return `<button class="v17-spec-action" data-act="jump-target" data-target="${node.jumpTarget}">${esc(node.actionLabel)}</button>`;
  }
  return `<button class="v17-spec-action" disabled>${esc(node.actionLabel)}</button>`;
}

/** 研发室三分支视图（4×3 器械图集 + 4 态样式 + 真实工程解锁能力） */
export function v17ResearchView(
  s: GameState,
  selectedIdx: number,
  expeditionPresetCounts?: Readonly<Record<string, number>>,
): string {
  const tree = evaluateResearchTree(s, expeditionPresetCounts);
  const idx = Math.max(0, Math.min(tree.nodes.length - 1, selectedIdx));
  const cur = tree.nodes[idx]!;
  const curCol = cur.index % 4;
  const curRow = Math.floor(cur.index / 4);

  const rowsHtml = tree.branches
    .map(
      (b) => `<div class="v17-trow">
        <div class="v17-branch">
          ${BRANCH_ICONS[b.icon]}
          <b>${esc(b.name)}</b>
          <small>BRANCH ${b.code}</small>
        </div>
        ${b.nodes
          .map((n) => {
            const col = n.index % 4;
            const row = Math.floor(n.index / 4);
            const nLabel = n.statusLabel ?? STATE_LABEL[n.state];
            return `<button class="v17-tnode ${n.state}${n.index === cur.index ? ' selected' : ''}" data-tech-idx="${n.index}" data-state="${n.state}" title="${esc(`${n.name} · ${nLabel}`)}" aria-pressed="${n.index === cur.index}">
              <span class="v17-ring">
                <span class="v17-art" style="background-image:url('${SCENE_BGS.researchAtlas}');--x:${(col * 33.3333).toFixed(4)}%;--y:${(row * 50).toFixed(2)}%"></span>
                <span class="v17-seal" aria-hidden="true">${researchSeal(n.state)}</span>
              </span>
              <b>${esc(n.name)}</b>
            </button>`;
          })
          .join('')}
      </div>`,
    )
    .join('');

  return `${subCrumb('研发室', `已完成 ${tree.doneCount}/12 · 可研发 ${tree.readyCount} 项`)}
  <section class="v17-tech" data-k="research-view">
    <div class="v17-tech-head">
      <h2>研发室</h2>
      <span class="dim">三分支工程蓝图 · 全部绑定真实解锁</span>
      <div class="v17-tech-parts">
        <span>图纸 <b>${s.workbenchBlueprint}</b></span>
        <span>设备零件 <b>${s.deviceParts}</b></span>
        <span>枪械零件 <b>${s.gunParts}</b></span>
      </div>
    </div>

    <div class="v17-bench-grid">
      <div class="v17-graph">
        <i class="v17-screw" style="left:9px;top:9px"></i>
        <i class="v17-screw" style="right:9px;top:9px"></i>
        <i class="v17-screw" style="left:9px;bottom:9px"></i>
        <i class="v17-screw" style="right:9px;bottom:9px"></i>
        ${rowsHtml}
      </div>

      <aside class="v17-spec" data-k="research-spec" style="--c:${STATE_COLOR[cur.state]}">
        <div class="v17-spec-top">
          <b>${esc(cur.statusLabel ?? STATE_LABEL[cur.state])}</b>
          <small>NODE ${String(cur.index + 1).padStart(2, '0')} / 12</small>
        </div>
        <h3>${esc(cur.name)}</h3>
        <div class="v17-diagram">
          <svg viewBox="0 0 220 220" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true">
            <circle cx="110" cy="110" r="96" stroke="#6aa5c4" stroke-dasharray="4 5"/>
            <circle cx="110" cy="110" r="70" stroke="#5c8498"/>
            <path d="M10 110H210M110 10V210" stroke="#476677"/>
          </svg>
          <span class="v17-art" style="background-image:url('${SCENE_BGS.researchAtlas}');--x:${(curCol * 33.3333).toFixed(4)}%;--y:${(curRow * 50).toFixed(2)}%"></span>
        </div>
        <p>${esc(cur.desc)}</p>
        <div class="v17-spec-res">
          <div><b>解锁条件 / 消耗：</b>${esc(cur.costText)}</div>
        </div>
        ${researchActionBtn(cur)}
      </aside>
    </div>

    <div class="v17-tech-legend">
      <span><i class="v17-dot" style="background:#85d3aa"></i>已研发</span>
      <span><i class="v17-dot" style="background:#7acbff"></i>可研发</span>
      <span><i class="v17-dot" style="background:#f4b35e"></i>缺材料/缺弹</span>
      <span><i class="v17-dot" style="background:#72b8e8"></i>出征中</span>
      <span><i class="v17-dot" style="background:#71808b"></i>前置未开</span>
    </div>
  </section>`;
}

/** 全宽回收整备台视图（移除右侧常驻栏，底部保留一键跳转短缺条） */
export function v17WorkbenchView(
  s: GameState,
  opts: { pulseCls: (t: string) => string },
): string {
  const wb = s.workbench;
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

  let shortageText = '所有整备台关键材料已就绪，可直接前往区域图点选目标出征，或在生产间扩充弹药。';
  let shortageBtn = '<button class="v17-jump-btn" data-act="go-production">去生产间 →</button>';
  if (!wbStep1Done) {
    shortageText = '缺少整备台图纸：需先派遣 1 名船员探索「近海漂浮残骸」（无战斗，必得图纸与待修 AK-47）。';
    shortageBtn = '<button class="v17-jump-btn" data-act="go-wreck">去区域图探索残骸 →</button>';
  } else if (!wb.researched && s.money < WORKBENCH.researchMoneyCost) {
    shortageText = `研究整备台还差 ${WORKBENCH.researchMoneyCost - s.money} 金：可在生产间造弹出售或黑市交易筹资。`;
    shortageBtn = '<button class="v17-jump-btn" data-act="go-production">去生产间 →</button>';
  } else if (wb.researched && !wb.deployed && s.deviceParts < WORKBENCH.deployDevicePartsCost) {
    shortageText = `部署整备台需 ${WORKBENCH.deployDevicePartsCost} 个设备零件（当前 ${s.deviceParts} 个）：可在黑市直接购入。`;
    shortageBtn = '<button class="v17-jump-btn" data-tab="market">去黑市购零件 →</button>';
  } else if (wb.deployed && !wb.firstRifleRepaired && s.money < WORKBENCH.repairMoneyCost) {
    shortageText = `修复教学 AK-47 还差 ${WORKBENCH.repairMoneyCost - s.money} 金：可在生产间自动卖弹获取资金。`;
    shortageBtn = '<button class="v17-jump-btn" data-act="go-production">去生产间 →</button>';
  } else if (wb.firstRifleRepaired) {
    shortageText = `教学 AK-47 已修复（现有完好 AK-47 ×${s.rifles}）：可前往区域图点选据点并配装出征，或去生产间制造步枪弹。`;
    shortageBtn = '<button class="v17-jump-btn" data-act="go-salvage">去区域图出征 →</button>';
  }

  return `${subCrumb('回收整备台', wb.deployed ? '已部署 · 机械师 Ⅱ 级解锁' : wb.researched ? '已研究待部署' : '未建成')}
  <section class="v17-bench-shell" data-panel="workbench">
    <div class="v17-bench-top">
      <h2>${renderIcon('workbench', '回收整备台', 24)} 回收整备台</h2>
      <span class="badge ${wb.deployed ? 'ok' : wb.researched ? 'info' : ''}">${wb.deployed ? '已部署' : wb.researched ? '已研究待部署' : '未建成'}</span>
    </div>
    ${wbStepperHtml}
    ${tutorialProtected ? '<div class="protect-banner" data-k="a18-banner">教学防误拆／防误卖保护已开启：首把教学 AK-47 修复前，禁止拆解或出售必经材料。</div>' : ''}
    <div class="v17-bench-card">
      <div class="v17-bench-art">
        <div style="text-align:center">
          ${renderIcon('ak47', 'AK-47', 64)}
          <div style="margin-top:10px;font-size:15px;font-weight:700;color:#f1f0e8">${wb.firstRifleRepaired ? '完好 AK-47 已入库' : '教学待修 AK-47 拆修台'}</div>
          <div class="muted" style="font-size:12.5px;margin-top:4px">拆解损坏武器得枪械零件 ×${WORKBENCH.dismantleGunPartsYield}，消耗 ${WORKBENCH.repairGunPartsCost} 零件 + ${WORKBENCH.repairMoneyCost} 金修复</div>
        </div>
      </div>
      <div>
        <div class="v17-bench-kv"><span>整备台图纸</span><b>${s.workbenchBlueprint} 张</b></div>
        <div class="v17-bench-kv"><span>设备零件（部署用）</span><b>${s.deviceParts} 个</b></div>
        <div class="v17-bench-kv"><span>枪械零件（修枪用）</span><b data-k="gun-parts">${s.gunParts} 个</b></div>
        <div class="v17-bench-kv"><span>待修 AK-47 / 待拆损坏件</span><span><b data-k="tut-ak">${s.damagedTutorialAk47}</b> / <b data-k="dmg-wpn">${s.damagedWeapons}</b></span></div>
        <div class="v17-bench-kv"><span>完好 AK-47 库存</span><b class="ok"><span data-k="rifles">${s.rifles}</span> 把</b></div>

        <div style="margin-top:14px">
          ${
            !wb.researched
              ? `<div class="row"><button data-act="wb-research" class="${researchBlock ? '' : 'btn-primary'}${opts.pulseCls('wb-research')}" ${researchBlock ? 'disabled' : ''}>研究整备台（图纸×1 + ${WORKBENCH.researchMoneyCost} 金）</button>${researchBlock ? `<span class="muted">${esc(researchBlock)}</span>` : ''}</div>`
              : !wb.deployed
                ? `<div class="row"><button data-act="wb-deploy" class="${deployBlock ? '' : 'btn-primary'}${opts.pulseCls('wb-deploy')}" ${deployBlock ? 'disabled' : ''}>部署整备台（设备零件×${WORKBENCH.deployDevicePartsCost}）</button>${deployBlock ? `<span class="muted">${esc(deployBlock)}</span>` : ''}</div>`
                : `<div class="row">
                    <button data-act="wb-dismantle-scrap" class="${opts.pulseCls('wb-dismantle-scrap').trim()}" ${dismantleBlock ? 'disabled' : ''}>拆解待拆损坏武器（得枪械零件×${WORKBENCH.dismantleGunPartsYield}）</button>
                    <button data-act="wb-repair-ak47" class="${repairBlock ? '' : 'btn-primary'}${opts.pulseCls('wb-repair-ak47')}" ${repairBlock ? 'disabled' : ''}>修复教学 AK-47（枪械零件×${WORKBENCH.repairGunPartsCost} + ${WORKBENCH.repairMoneyCost} 金）</button>
                  </div>
                  <div class="row" style="margin-top:6px">
                    <button data-act="wb-dismantle-ak47" class="protected" ${s.damagedTutorialAk47 < 1 ? 'disabled' : ''}>尝试拆解教学 AK-47</button>
                    <button data-act="wb-sell-ak47" class="protected" ${s.damagedTutorialAk47 < 1 ? 'disabled' : ''}>尝试出售教学 AK-47</button>
                    <button data-act="wb-sell-scrap" class="${!wb.firstRifleRepaired ? 'protected' : ''}" ${s.damagedWeapons < 1 ? 'disabled' : ''}>出售待拆损坏武器（+${WORKBENCH.damagedWeaponSellPrice} 金）</button>
                  </div>`
          }
        </div>
      </div>
    </div>

    <div class="v17-shortage-bar" data-k="bench-shortage-bar">
      <span>${esc(shortageText)}</span>
      ${shortageBtn}
    </div>
  </section>`;
}

/** 底部运营条 + 可展开双栏收支/日志抽屉（全部读取实账数据） */
export function v17OpsFooterView(
  s: GameState,
  opts: {
    opsDrawerOpen: boolean;
    ledger: string[];
    buildId: string;
    mode: 'play' | 'test';
    confirmingReset: boolean;
    pulseCls: (t: string) => string;
  },
): string {
  const f = forecast(s);
  const nowMs = Date.now();
  const prof = evaluateOfflineProfitability(s, nowMs);
  const offlineHint = evaluateOfflineLampHint(s, nowMs);
  const wf = evaluateWorkshopForecast(s);
  const recentCash = summarizeRecentCashflow(s);
  const wageElapsedMs = s.clockMs % MINUTE_MS;
  const nextWageSec = Math.ceil((MINUTE_MS - wageElapsedMs) / 1000);
  const idle = idleWorkers(s);
  const prod = productionWorkers(s);
  const isContract = s.captain.kind === 'contract';
  const r1 = (n: number): number => Math.round(n * 10) / 10;
  const wsCashNet = r1(wf.netGoldPerMin);
  const wsSellIn = r1(wf.autoSellIncomePerMin);
  const wsBuyOut = r1(wf.autoBuyExpensePerMin);
  const wsWagesOut = r1(wf.wagesPerMin);
  const wsStockVal = r1(wf.stockedValuePerMin);
  const wsMatPerMin = r1(wf.materialsPerMin);
  const wsCashCls = wsCashNet > 0 ? 'ok' : wsCashNet < 0 ? 'warn' : 'muted';
  const wsFooterCashCls = wsCashNet > 0 ? 'green' : wsCashNet < 0 ? 'warn' : 'muted';
  const wsStockCls = wsStockVal > 0 ? 'info' : 'muted';
  const recentCashCls = recentCash.net > 0 ? 'ok' : recentCash.net < 0 ? 'warn' : 'muted';
  const recentFooterCls = recentCash.net > 0 ? 'green' : recentCash.net < 0 ? 'warn' : 'muted';
  const totalCashLoss = Math.max(0, Math.round(-prof.actualCashNetPerMin * 10) / 10);
  const lossWarnLabel =
    wsBuyOut > 0 && wsSellIn === 0
      ? `总净耗 -${totalCashLoss}/分（买料 -${wsBuyOut} · 工资 -${wsWagesOut}）`
      : wsWagesOut > 0
        ? `总净耗 -${totalCashLoss}/分（含工资 -${wsWagesOut}）`
        : `总净耗 -${totalCashLoss}/分`;
  const fixedExtraGold = wf.freeGoldPerMin + wf.contractGoldPerMin;
  const fixedExtraLabel =
    wf.freeGoldPerMin > 0 && wf.contractGoldPerMin > 0
      ? '含据点+代加工'
      : wf.freeGoldPerMin > 0
        ? '含据点'
        : '含代加工';
  const pTier = act.getAmmoSellTierInfo(s, 'pistol1');
  const rTier = act.getAmmoSellTierInfo(s, 'rifle1');

  const drawerHtml = opts.opsDrawerOpen
    ? `<div class="v17-ops-drawer" data-k="ops-drawer">
        <section>
          <h4>实账收支明细与人力</h4>
          <p><span>近 ${Math.max(1, Math.round(recentCash.windowMs / 1000))} 秒现金净流</span><b class="${recentCashCls}">${fmtNet(recentCash.net)} 金（入 +${fmtNum(recentCash.income)} / 买料 −${fmtNum(recentCash.autoBuy)} / 薪 −${fmtNum(recentCash.wages)}）</b></p>
          <p><span>稳态预计现金流（金/分）</span><b class="${wsCashCls}" data-k="drawer-cash-net">${fmtNet(wsCashNet)} 金/分（卖弹 +${wsSellIn} / 买料 −${wsBuyOut} / 工资 −${wsWagesOut}${fixedExtraGold > 0 ? ` · ${fixedExtraLabel}账户 ${fmtNet(r1(prof.actualCashNetPerMin))} 金/分` : ''}）</b></p>
          <p><span>稳态入库货值（金/分）</span><b class="${wsStockCls}" data-k="drawer-stock-val">${wsStockVal > 0 ? `+${wsStockVal}` : '0'} 金/分（耗料 ${wsMatPerMin} 份/分 · 未售不计现金）</b></p>
          <p><span>供料与可持续状态</span><b class="${!wf.isReliableSteadyState || wf.supplyStatus !== 'sustainable' || (offlineHint.workshopStopReason && prof.actualCashNetPerMin < 0) ? 'warn' : 'ok'}" data-k="drawer-supply-note">${esc(
            wf.supplyNote ??
              (offlineHint.workshopStopReason && prof.actualCashNetPerMin < 0
                ? offlineHint.workshopStopReason.replace(/^工坊：/, '')
                : wf.freeMaterialsPerMin > 0
                  ? fixedExtraGold > 0
                    ? `可持续供料正常（含据点免费 +${wf.freeMaterialsPerMin} 份/分、${fixedExtraLabel} +${fixedExtraGold} 金/分，账户净 ${fmtNet(r1(prof.actualCashNetPerMin))} 金/分）`
                    : `可持续供料正常（含据点免费 +${wf.freeMaterialsPerMin} 份/分）`
                  : fixedExtraGold > 0
                    ? `可持续供料正常（${fixedExtraLabel} +${fixedExtraGold} 金/分，账户净 ${fmtNet(r1(prof.actualCashNetPerMin))} 金/分）`
                    : '可持续供料正常（自动买料维持稳态）'),
          )}</b></p>
          <p class="muted" style="font-size:11.5px;margin-top:4px">口径说明：稳态按真实分流与可持续供料 1 分钟折算，工资全局仅扣一次；首分钟因流水线预热填满与整批离散结算，实测批数与现金流通常略低于稳态预估。</p>
          <p><span>今日收购档位</span><b>手枪 ${pTier.unitPrice}金/批 · 步枪 ${rTier.unitPrice}金/批</b></p>
          <p><span>固定现金流（代加工+据点−工资）</span><b data-k="net-detail">${fmtNet(f.netPerMinute)} 金/分${s.workers > 0 ? ` · ${nextWageSec}s 后发薪` : ''}</b></p>
          <p><span>雇佣工分布（核心技师永久免薪）</span><span>待命 <b>${idle}</b> · 制造 <b data-k="prod">${prod}</b> · 出征 <b data-k="deployed">${s.deployed}</b></span></p>
          <div class="row" style="margin-top:10px">
            <label class="top-contract-toggle ${isContract ? 'on' : ''}" data-k="top-contract-wrap">
              <input type="checkbox" data-top-contract="1" ${isContract ? 'checked' : ''}>
              <span>核心技师代加工 (+4金/分)</span>
            </label>
            <button data-act="dismiss-idle" ${idle <= 0 ? 'disabled' : ''}>遣散闲置</button>
          </div>
        </section>
        <section>
          <h4>运行与结算日志（${opts.ledger.length} 条）</h4>
          <div class="muted" data-k="ledger" style="font-size:12.5px;line-height:1.65">${opts.ledger.length ? opts.ledger.map(esc).join('<br>') : '暂无记录'}</div>
        </section>
      </div>`
    : '';

  const stopFullText =
    wf.supplyStatus === 'blocked' || wf.supplyStatus === 'low_cash' || wf.supplyStatus === 'no_supply' || wf.supplyStatus === 'finite_stock'
      ? wf.supplyNote ?? '非稳态供料'
      : offlineHint.workshopStopReason && wsCashNet < 0
        ? offlineHint.workshopStopReason.replace(/^工坊：/, '')
        : !wf.isReliableSteadyState && wf.supplyNote
          ? wf.supplyNote
          : '';
  const stopDisplayText =
    !wf.isReliableSteadyState &&
    wf.supplyStatus === 'sustainable' &&
    !(offlineHint.workshopStopReason && wsCashNet < 0) &&
    wf.supplyNote?.includes('一次性余金')
      ? '过渡耗金→稳态（离线防亏冻结）'
      : stopFullText;

  return `${drawerHtml}
  <footer class="v17-ops-footer" data-k="ops-footer">
    <div class="v17-ops-metrics">
      <span class="v17-ops-metric-fixed" data-k="ws-actual-cash">实收 <b class="${recentFooterCls}">${fmtNet(recentCash.net)} 金/分</b></span>
      <span class="v17-ops-est-wrap" data-k="ws-est-gold"><span class="v17-ops-est-core">预计现金流 <b class="${wsFooterCashCls}" data-k="ws-footer-cash">${fmtNet(wsCashNet)} 金/分</b>${
        fixedExtraGold > 0 && wf.supplyStatus === 'sustainable'
          ? ` · ${fixedExtraLabel}账户 <b class="${prof.actualCashNetPerMin > 0 ? 'green' : prof.actualCashNetPerMin < 0 ? 'warn' : 'muted'}" data-k="ws-account-cash">${fmtNet(r1(prof.actualCashNetPerMin))} 金/分</b>`
          : ''
      }${
        wsStockVal > 0 ? ` · 入库货值 <b class="info" data-k="ws-footer-stock">+${wsStockVal} 金/分</b>` : ''
      }</span>${
        stopDisplayText
          ? `<span class="v17-ops-sep" aria-hidden="true">·</span><b class="warn v17-ops-stop-status" data-k="ws-stop-status" title="${esc(stopFullText)}">${esc(stopDisplayText)}</b>`
          : ''
      }</span>
      <span class="v17-ops-metric-fixed" data-k="ws-fixed-flow">固流 <b data-k="net">${fmtNet(f.netPerMinute)}</b>/分${s.workers > 0 ? `（${nextWageSec}s）` : ''}</span>
      ${offlineHint.workshopIsLoss && totalCashLoss > 0 ? `<span class="loss-warn v17-ops-metric-fixed" data-k="loss-warn">${esc(lossWarnLabel)}</span>` : ''}
    </div>
    <div class="v17-ops-right">
      <button class="v17-drawer-btn" data-act="toggle-ops-drawer" aria-expanded="${opts.opsDrawerOpen}">${opts.opsDrawerOpen ? '收起收支/日志 ▾' : '收支 / 日志 ▴'}</button>
      <span class="muted v17-ops-build" style="font-size:11.5px">${esc(opts.buildId)}</span>
      ${opts.mode === 'play' ? '<button data-act="mode-test">验收测试</button>' : ''}
      ${
        opts.confirmingReset
          ? `<button data-act="reset-yes" class="protected">确认清档</button><button data-act="reset-no">取消</button>`
          : `<button data-act="reset">${opts.mode === 'test' ? '清测试档' : '重置'}</button>`
      }
    </div>
  </footer>`;
}
