import './ui/style.css';
import { ECONOMY, MINUTE_MS, RECIPES, STAGE_NAMES, type RecipeId } from './core/config.ts';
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
import type { Report } from './core/report.ts';
import { loadAndSync, register, save, SAVE_KEY, TEST_SAVE_KEY } from './core/save.ts';
import { advance, syncToReal } from './core/sim.ts';
import { idleWorkers, productionWorkers, recipeIds, type GameState, type Line } from './core/state.ts';

type Tab = 'warehouse' | 'crew' | 'market';
type Mode = 'play' | 'test';

const BUILD = __BUILD_ID__;
const MODE_KEY = 'sprout-defense/mode';
const PRESET_KEY = 'sprout-defense/test-preset';

const app = document.getElementById('app')!;
const kv = window.localStorage;
let mode: Mode = kv.getItem(MODE_KEY) === 'test' ? 'test' : 'play';
let state: GameState | null = null;
let tab: Tab = 'warehouse';
let toast = '';
let toastTimer = 0;
let offlineReport: Report | null = null;
let confirmingReset = false;
/** 玩家在还款框里输入的金额；保存在这里，定时重绘不会冲掉 */
let repayInput: number | null = null;
/** 按下鼠标到松开之间暂停定时重绘，避免按钮被替换导致点击丢失 */
let pointerHeld = false;
let lastHtml = '';
/** 本次打开页面后的结算记录（工资、遣散、任务奖励），只用于显示 */
const ledger: string[] = [];

const saveKey = (): string => (mode === 'test' ? TEST_SAVE_KEY : SAVE_KEY);
const persist = (): void => {
  if (state) save(kv, state, saveKey());
};

// ---------- 时钟 ----------

function tick(): void {
  if (!state) return;
  record(syncToReal(state, Date.now()));
  // 输入框获得焦点或鼠标按住时不重绘，避免打断输入或吞掉点击
  if (document.activeElement?.tagName !== 'INPUT' && !pointerHeld) render();
}

/** 把一段推进中的工资、遣散和事件写进结算记录 */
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
  ledger.length = Math.min(ledger.length, 12);
}

// ---------- 动作 ----------

function run(fn: (s: GameState) => act.Result): void {
  if (!state) return;
  record(syncToReal(state, Date.now())); // 动作发生在当前时刻，先结算到此刻
  const r = fn(state);
  if (!r.ok) showToast(r.reason);
  persist();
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
  boot();
  render();
}

function loadPreset(id: string): void {
  const p = findPreset(id);
  if (!p) return;
  state = p.make(Date.now());
  kv.setItem(PRESET_KEY, id);
  ledger.length = 0;
  toast = ''; // 不把上一个存档的提示带进新存档
  ledger.unshift(`已载入测试存档 ${p.title}`);
  persist();
  tab = id === 'A13' || id === 'A14' || id === 'A17' ? 'crew' : 'warehouse';
  render();
}

// ---------- 渲染 ----------

const esc = (v: unknown): string =>
  String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function setHtml(html: string): void {
  if (html === lastHtml) return; // 内容没变就不替换节点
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
      ${tabBtn('market', '黑市')}
    </nav>
    ${tab === 'warehouse' ? warehouseView(s) : tab === 'crew' ? crewView(s) : marketView(s)}
    ${ledgerView()}
    ${footer()}
    ${offlineReport ? offlineView(offlineReport) : ''}
    ${toast ? `<div class="toast">${esc(toast)}</div>` : ''}
  `);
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
      ${location.protocol === 'file:' && decodeURIComponent(location.pathname).endsWith('/末世方舟-M1试玩.html')
        ? '<p class="muted"><a data-previous-playtest href="./萌芽守卫-M1试玩.html" style="color:inherit">从原离线文件继续旧存档</a></p>'
        : ''}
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
        <button data-act="ff" data-ms="30000">快进 30 秒</button>
        <button data-act="ff" data-ms="60000">快进 1 分钟</button>
        <button data-act="ff" data-ms="420000">快进 7 分钟</button>
        <button data-act="gold">＋1 金</button>
        <button data-act="prof300">手枪弹设为 300 批</button>
        <span class="muted">快进与真实等待走同一结算，只用于缩短等待。</span></div>`
          : ''
      }
    </section>`;
}

function header(s: GameState): string {
  const f = forecast(s);
  const nextWage = Math.ceil((MINUTE_MS - (s.clockMs % MINUTE_MS)) / 1000);
  return `
    <header class="bar">
      <span>金币 <b data-k="money">${s.money}</b></span>
      ${s.wageDebt > 0 ? `<span class="debt">欠薪 <b data-k="debt">${s.wageDebt}</b></span>` : ''}
      <span>子弹原料 <b data-k="materials">${s.materials}</b></span>
      <span>手枪弹 <b data-k="pistol1">${s.ammo.pistol1}</b> 发</span>
      ${s.learned.rifle1 || s.ammo.rifle1 ? `<span>步枪弹 <b data-k="rifle1">${s.ammo.rifle1}</b> 发</span>` : ''}
      <span>手枪 ${s.pistols}</span>
      <span>普通人力 <b data-k="workers">${s.workers}</b>/${act.workerCap(s)} · 队长 1</span>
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
  return `
    <section class="panel">
      <h3>库存</h3>
      <div class="row">子弹原料 ${s.materials} 份 · 一级手枪弹 ${s.ammo.pistol1} 发 · 一级步枪弹 ${s.ammo.rifle1} 发 · 在制批次 ${s.lines.reduce((n, l) => n + l.stations.filter(Boolean).length, 0)}</div>
      ${!s.flags.firstAmmoTaskPaid ? '<div class="hint">任务：完成首批弹药入库，奖励 40 金。点「指派队长到此线」→ 选「一级手枪弹」→「开工」，30 秒后入库。</div>' : ''}
    </section>
    ${lines}
    ${apprentice ? `<section class="panel"><h3>熟练度解锁</h3><div class="row">${apprentice}</div><div class="muted">专用线只能做对应配方，需从待命人力里派人，不会凭空增加队员。</div></section>` : ''}
    <section class="panel"><h3>配方熟练度（全队共享，每完成一批 +1）</h3>
      <table><tr><th>配方</th><th>累计</th><th>档位</th><th>产速</th><th>专用线（已开/名额）</th></tr>${prof}</table>
      <div class="muted">门槛：初级工 3 · 中级工 10 · 高级工 25（+1 专用线）· 技师 55 · 高级技师 105 · 特级技师 180 · 首席技师 300（共 +5）</div>
    </section>`;
}

/** 操作按钮旁的前后对比，点击前即可看到（PRD 第 03、09 节） */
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
  return `
    <section class="panel">
      <h3>人力</h3>
      <table>
        <tr><th>岗位</th><th>人数</th></tr>
        <tr><td>待命</td><td data-k="idle">${idleWorkers(s)}</td></tr>
        <tr><td>制造</td><td data-k="production">${productionWorkers(s)}</td></tr>
        <tr><td>出征</td><td>${s.deployed}</td></tr>
        <tr><td>队长（免费，不占名额，不出征）</td><td data-k="captain">${capPost}</td></tr>
      </table>
      <p class="muted">工资按全部普通在册人数计：${ECONOMY.wagePerWorkerPerMinute} 金/人/分钟，待命也计薪。付不起时先遣散待命、再遣散制造；遣散不抹欠薪。制造人员在「仓库／制造」页用 ＋／− 调配。</p>
    </section>
    <section class="panel">
      <h3>招募</h3>
      <div class="row">
        <button data-act="recruit" ${block ? 'disabled' : ''}>招募 1 人（${ECONOMY.recruitFee} 金）</button>
        <span class="muted">名额 ${s.workers}/${act.workerCap(s)}</span>
      </div>
      <div class="previews">${pv('recruit', '招募 1 人', { workersDelta: 1 })}<div class="muted">新人默认待命，计薪但不产出；到「仓库／制造」用 ＋ 派上产线。</div></div>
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
        ${[1, 2, 3]
          .map(
            (n) =>
              `<button data-act="buy-mat" data-n="${n}" ${s.money < ECONOMY.materialPrice * n ? 'disabled' : ''}>买 ${n} 份（${ECONOMY.materialPrice * n} 金）</button>`,
          )
          .join('')}
      </div>
      <div class="row">备用手枪 ${ECONOMY.sparePistolPrice} 金 <button data-act="buy-pistol" ${s.money < ECONOMY.sparePistolPrice ? 'disabled' : ''}>购买</button></div>
    </section>
    <section class="panel">
      <h3>弹药（买价与卖价分列）</h3>
      <table><tr><th>弹种</th><th>黑市卖给你</th><th>黑市收购</th><th>配方</th><th>自制成本</th></tr>${rows}</table>
      <div class="muted">余额不足时按钮置灰，失败不扣钱。卖出只按整批（12 发）。</div>
    </section>`;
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

// 事件委托在 #app 上：重绘替换按钮也不会丢失绑定
app.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (b && !b.disabled) onClick(b);
});
app.addEventListener('input', (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === 'repay') repayInput = Number(t.value) || null;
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
      render();
      return;
    case 'close-offline':
      offlineReport = null;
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
      ledger.length = 0;
      tab = 'warehouse';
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
    case 'prof300':
      return run((s) => {
        s.proficiency.pistol1 = 300;
        return { ok: true };
      });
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
      return run((s) => act.buyRecipe(s, recipe));
  }
}

// ---------- 启动 ----------

function boot(): void {
  state = null;
  try {
    const loaded = loadAndSync(kv, Date.now(), saveKey());
    if (loaded) {
      state = loaded.state;
      if (loaded.report.elapsedMs >= 5_000) offlineReport = loaded.report;
    }
  } catch (e) {
    showToast(`存档无法读取（${(e as Error).message}），请重新开始`);
  }
}

boot();
setInterval(tick, 200);
setInterval(persist, 5_000);
window.addEventListener('beforeunload', persist);
render();
