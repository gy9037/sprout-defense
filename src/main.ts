import './ui/style.css';
import { ECONOMY, RECIPES, STAGE_NAMES, type RecipeId } from './core/config.ts';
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
import type { Report } from './core/report.ts';
import { loadAndSync, register, save, SAVE_KEY } from './core/save.ts';
import { syncToReal } from './core/sim.ts';
import { idleWorkers, productionWorkers, recipeIds, type GameState, type Line } from './core/state.ts';

type Tab = 'warehouse' | 'crew' | 'market';

const app = document.getElementById('app')!;
const kv = window.localStorage;
let state: GameState | null = null;
let tab: Tab = 'warehouse';
let toast = '';
let toastTimer = 0;
let offlineReport: Report | null = null;

// ---------- 启动 ----------

const loaded = loadAndSync(kv, Date.now());
if (loaded) {
  state = loaded.state;
  if (loaded.report.elapsedMs >= 5_000) offlineReport = loaded.report;
}

setInterval(tick, 200);
setInterval(() => state && save(kv, state), 5_000);
window.addEventListener('beforeunload', () => state && save(kv, state));
render();

function tick(): void {
  if (!state) return;
  const r = syncToReal(state, Date.now());
  if (r.events.length) showToast(r.events.join('；'));
  // 输入框获得焦点时不重绘，避免打断输入
  if (document.activeElement?.tagName !== 'INPUT') render();
}

// ---------- 动作 ----------

function run(fn: (s: GameState) => act.Result): void {
  if (!state) return;
  syncToReal(state, Date.now()); // 动作发生在当前时刻，先结算到此刻
  const r = fn(state);
  if (!r.ok) showToast(r.reason);
  save(kv, state);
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

// ---------- 渲染 ----------

const esc = (v: unknown): string =>
  String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function render(): void {
  if (!state) {
    app.innerHTML = registerView();
    bind();
    return;
  }
  const s = state;
  app.innerHTML = `
    ${header(s)}
    <nav class="tabs">
      ${tabBtn('warehouse', '仓库／制造')}
      ${tabBtn('crew', '招募／调度')}
      ${tabBtn('market', '黑市')}
    </nav>
    ${tab === 'warehouse' ? warehouseView(s) : tab === 'crew' ? crewView(s) : marketView(s)}
    ${offlineReport ? offlineView(offlineReport) : ''}
    ${toast ? `<div class="toast">${esc(toast)}</div>` : ''}
  `;
  bind();
}

function tabBtn(t: Tab, label: string): string {
  return `<button data-tab="${t}" class="${tab === t ? 'on' : ''}">${label}</button>`;
}

function registerView(): string {
  return `
    <section class="panel" style="max-width:560px;margin:60px auto">
      <h3>末世基地 · 探险队登记</h3>
      <p>城外的旧世界已经塌了，基地靠探险队从废墟里带回物资活下去。你是基地里的机械师，今天来登记自己的探险队。</p>
      <p class="muted">登记后获得：仓库、队长、一把手枪、一级手枪弹配方、2 份子弹原料。</p>
      <button data-act="register">注册探险队</button>
    </section>`;
}

function header(s: GameState): string {
  const f = forecast(s);
  return `
    <header class="bar">
      <span>金币 <b>${s.money}</b></span>
      ${s.wageDebt > 0 ? `<span class="debt">欠薪 ${s.wageDebt}</span>` : ''}
      <span>子弹原料 <b>${s.materials}</b></span>
      <span>手枪弹 <b>${s.ammo.pistol1}</b> 发</span>
      ${s.learned.rifle1 || s.ammo.rifle1 ? `<span>步枪弹 <b>${s.ammo.rifle1}</b> 发</span>` : ''}
      <span>手枪 ${s.pistols}</span>
      <span>普通人力 ${s.workers}/${act.workerCap(s)} · 队长 1</span>
      <span class="muted">每分钟净收支 ${f.netPerMinute >= 0 ? '+' : ''}${f.netPerMinute}（未售成品不计）</span>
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
      return `<tr><td>${RECIPES[r].name}</td><td>${s.proficiency[r]} 批</td><td>${t.name}</td><td>+${t.speedBonusPct}%</td><td>专用线 ${t.extraLines}</td></tr>`;
    })
    .join('');
  return `
    <section class="panel">
      <h3>库存</h3>
      <div class="row">子弹原料 ${s.materials} 份 · 一级手枪弹 ${s.ammo.pistol1} 发 · 一级步枪弹 ${s.ammo.rifle1} 发 · 在制批次 ${s.lines.reduce((n, l) => n + l.stations.filter(Boolean).length, 0)}</div>
      ${!s.flags.firstAmmoTaskPaid ? '<div class="muted">任务：完成首批弹药入库，奖励 40 金。指派队长到基础线，选配方并开工。</div>' : ''}
    </section>
    ${lines}
    ${apprentice ? `<section class="panel"><h3>熟练度解锁</h3><div class="row">${apprentice}</div></section>` : ''}
    <section class="panel"><h3>配方熟练度（全队共享）</h3>
      <table><tr><th>配方</th><th>累计</th><th>档位</th><th>产速</th><th>额外线</th></tr>${prof}</table>
    </section>`;
}

function lineView(s: GameState, l: Line): string {
  const statuses = stationStatuses(s, l);
  const captainHere = s.captain.kind === 'line' && s.captain.lineId === l.id;
  const block = lineStartBlock(s, l);
  const stations = l.stations
    .map((b, i) => {
      const st = statuses[i]!;
      if (!b) return `<div class="station"><div class="name">${STAGE_NAMES[i]}</div><span class="muted">空</span></div>`;
      const need = RECIPES[b.recipe].stageMs[i]! * 100;
      const pct = Math.min(100, (b.progress / need) * 100);
      const label = { working: '推进中', 'no-staff': '缺人暂停', 'waiting-handoff': '等待移交', empty: '' }[st];
      return `<div class="station ${st}"><div class="name">${STAGE_NAMES[i]}</div>#${b.id} ${RECIPES[b.recipe].name}<br><span class="${st === 'working' ? 'ok' : 'warn'}">${label}</span>
        <div class="bar-bg"><div class="bar-fg" style="width:${pct.toFixed(0)}%"></div></div></div>`;
    })
    .join('');
  const recipeSel =
    l.kind === 'base'
      ? recipeIds()
          .map(
            (r) =>
              `<button data-act="recipe" data-line="${l.id}" data-recipe="${r}" ${l.recipe === r ? 'class="on"' : ''} ${s.learned[r] ? '' : 'disabled title="未学会"'}>${RECIPES[r].name}</button>`,
          )
          .join('')
      : `<span>${RECIPES[l.recipe!].name}（专用）</span>`;
  const f = forecast(s);
  return `
    <section class="panel">
      <h3>${l.kind === 'base' ? '基础手工线（队长提供，通用）' : '专用学徒线'} · ${esc(l.id)}</h3>
      <div class="row">配方：${recipeSel}
        <button data-act="toggle" data-line="${l.id}">${l.active ? '停止开新批' : '开工'}</button>
        ${l.kind === 'base' ? `<button data-act="captain-line" data-line="${l.id}" ${captainHere ? 'disabled' : ''}>${captainHere ? '队长在此线' : '指派队长到此线'}</button>` : ''}
        <span>普通人力 ${l.staff}</span>
        <button data-act="staff" data-line="${l.id}" data-d="-1" ${l.staff <= 0 ? 'disabled' : ''}>−</button>
        <button data-act="staff" data-line="${l.id}" data-d="1" ${idleWorkers(s) <= 0 ? 'disabled title="没有待命人力"' : ''}>＋</button>
      </div>
      <div class="stations">${stations}</div>
      <div class="muted">${block && block !== 'station-occupied' ? `<span class="warn">${BLOCK_TEXT[block]}</span> · ` : ''}在岗 ${l.staff + (captainHere ? 1 : 0)} 人 · 全部线预计 手枪弹 ${f.rounds.pistol1.toFixed(0)} 发/分、步枪弹 ${f.rounds.rifle1.toFixed(0)} 发/分 · 耗料 ${f.materialsPerMinute.toFixed(1)} 份/分</div>
    </section>`;
}

function crewView(s: GameState): string {
  const block = act.recruitBlock(s);
  const now = forecast(s);
  const after = forecast(s, { workersDelta: 1 });
  const capPost =
    s.captain.kind === 'idle' ? '待命' : s.captain.kind === 'contract' ? '代加工' : `产线 ${s.captain.lineId}`;
  return `
    <section class="panel">
      <h3>人力</h3>
      <table>
        <tr><th>岗位</th><th>人数</th></tr>
        <tr><td>待命</td><td>${idleWorkers(s)}</td></tr>
        <tr><td>制造</td><td>${productionWorkers(s)}</td></tr>
        <tr><td>出征</td><td>${s.deployed}</td></tr>
        <tr><td>队长（免费，不占名额，不出征）</td><td>${capPost}</td></tr>
      </table>
      <p class="muted">工资按全部普通在册人数计：${ECONOMY.wagePerWorkerPerMinute} 金/人/分钟，待命也计薪。欠付时先遣散待命、再遣散制造。</p>
    </section>
    <section class="panel">
      <h3>招募</h3>
      <div class="row">
        <button data-act="recruit" ${block ? 'disabled' : ''}>招募 1 人（${ECONOMY.recruitFee} 金）</button>
        <span class="muted">名额 ${s.workers}/${act.workerCap(s)} · 每分钟净收支 ${now.netPerMinute} → ${after.netPerMinute}</span>
      </div>
      ${block ? `<div class="warn">无法招募：${esc(block)}</div>` : ''}
    </section>
    <section class="panel">
      <h3>欠薪</h3>
      <div class="row">欠薪余额 <b class="${s.wageDebt ? 'warn' : ''}">${s.wageDebt}</b> 金
        ${s.wageDebt > 0 ? `<input type="number" id="repay" min="1" max="${s.wageDebt}" value="${Math.min(s.wageDebt, s.money) || 1}"> <button data-act="repay">偿还欠薪</button> <button data-act="repay-all" ${s.money < s.wageDebt ? 'disabled' : ''}>全部还清</button>` : ''}
      </div>
      <div class="muted">售货与代加工收入不会自动抵扣欠薪。欠薪未清时禁止招募。</div>
    </section>
    <section class="panel">
      <h3>队长代加工</h3>
      <div class="row">
        ${s.captain.kind === 'contract' ? `<button data-act="captain-idle">停止代加工</button> <span>本单 ${(s.contractProgressMs / 1000).toFixed(0)}/30 秒</span>` : `<button data-act="captain-contract">开始代加工</button>`}
        <span class="muted">委托方供料，30 秒/单得 ${ECONOMY.contractPay} 金，不得自有成品；与队长自制互斥。每分钟净收支变为 ${forecast(s, { captain: { kind: 'contract' } }).netPerMinute}</span>
      </div>
    </section>`;
}

function marketView(s: GameState): string {
  const rows = recipeIds()
    .map((r) => {
      const x = RECIPES[r];
      return `<tr><td>${x.name}（${x.roundsPerBatch} 发/批）</td>
        <td>买 ${x.buyBatchPrice} <button data-act="buy-ammo" data-recipe="${r}" ${s.money < x.buyBatchPrice ? 'disabled' : ''}>买入</button></td>
        <td>卖 ${x.sellBatchPrice} <button data-act="sell-ammo" data-recipe="${r}" ${s.ammo[r] < x.roundsPerBatch ? 'disabled' : ''}>卖出</button></td>
        <td>${s.learned[r] ? '<span class="ok">已学会</span>' : `<button data-act="recipe-buy" data-recipe="${r}" ${s.money < x.recipePrice ? 'disabled' : ''}>购买配方 ${x.recipePrice} 金</button>`}</td>
        <td class="muted">自制 ${x.materialsPerBatch} 份原料＝${x.materialsPerBatch * ECONOMY.materialPrice} 金</td></tr>`;
    })
    .join('');
  return `
    <section class="panel">
      <h3>原料与装备</h3>
      <div class="row">子弹原料 ${ECONOMY.materialPrice} 金/份
        <button data-act="buy-mat" data-n="1" ${s.money < ECONOMY.materialPrice ? 'disabled' : ''}>买 1 份</button>
        <button data-act="buy-mat" data-n="2" ${s.money < ECONOMY.materialPrice * 2 ? 'disabled' : ''}>买 2 份</button>
        <button data-act="buy-mat" data-n="3" ${s.money < ECONOMY.materialPrice * 3 ? 'disabled' : ''}>买 3 份</button>
      </div>
      <div class="row">备用手枪 ${ECONOMY.sparePistolPrice} 金 <button data-act="buy-pistol" ${s.money < ECONOMY.sparePistolPrice ? 'disabled' : ''}>购买</button></div>
    </section>
    <section class="panel">
      <h3>弹药（买价与卖价分列）</h3>
      <table><tr><th>弹种</th><th>黑市卖给你</th><th>黑市收购</th><th>配方</th><th>自制成本</th></tr>${rows}</table>
    </section>`;
}

function offlineView(r: Report): string {
  const min = (r.elapsedMs / 60_000).toFixed(1);
  return `<div class="modal"><div>
    <h3>离开期间</h3>
    <table>
      <tr><td>有效离线时间</td><td>${min} 分钟（最多计 8 小时）</td></tr>
      <tr><td>完成批次</td><td>${r.batchesCompleted}（手枪弹 +${r.ammoProduced.pistol1}，步枪弹 +${r.ammoProduced.rifle1}）</td></tr>
      <tr><td>消耗原料</td><td>${r.materialsUsed}</td></tr>
      <tr><td>收入（代加工 ${r.contractsCompleted} 单等）</td><td>${r.income}</td></tr>
      <tr><td>工资应付／实付</td><td>${r.wagesDue}／${r.wagesPaid}</td></tr>
      <tr><td>新增欠薪</td><td class="${r.debtAdded ? 'warn' : ''}">${r.debtAdded}</td></tr>
      <tr><td>遣散</td><td>待命 ${r.dismissedIdle}，制造 ${r.dismissedProduction}</td></tr>
    </table>
    ${r.events.length ? `<p class="muted">${r.events.map(esc).join('<br>')}</p>` : ''}
    <button data-act="close-offline">知道了</button>
  </div></div>`;
}

// ---------- 事件 ----------

function bind(): void {
  app.querySelectorAll<HTMLButtonElement>('button').forEach((b) => (b.onclick = () => onClick(b)));
}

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
      state = register(kv, Date.now());
      render();
      return;
    case 'close-offline':
      offlineReport = null;
      render();
      return;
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
      return run((s) => act.repayDebt(s, v));
    }
    case 'repay-all':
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
      return run((s) => act.buyRecipe(s, recipe));
  }
}

// 开发用：控制台 window.__resetSave() 清档
(window as unknown as { __resetSave: () => void }).__resetSave = () => {
  kv.removeItem(SAVE_KEY);
  location.reload();
};
