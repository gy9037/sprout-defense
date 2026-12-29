// 首测 RC9 v17 全量浏览器冒烟验收：
// 覆盖 5 栏导航（工坊/研发/黑市/备战/区域图）、A2 工坊甲板与 4 热区/标签开关持久化、
// 研发室三分支与 4 态、全宽生产间（Canvas 履带/分流器、无右侧常驻栏、建造网格叠层、拖动/转向、L2 侧边浮层无搬移按钮、4 类异常高亮）、
// 全宽回收整备台、底部运营条与双栏实账抽屉，以及 A07/A11/A12/A13/A18/A20/A21 全量回归与零外网请求校验。
// 用法：npm run smoke:all；或 node scripts/smoke-all.mjs [HTML路径] [截图目录]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const puppeteer = createRequire(globalRoot + '/')('puppeteer');
const [file = 'docs/previews/末世方舟-首测RC9.html', shotDir = 'dist/smoke-all'] = process.argv.slice(2);
const url = pathToFileURL(resolve(file)).href;
mkdirSync(shotDir, { recursive: true });

const results = [];
let browser;
try {
  browser = await puppeteer.launch({
    headless: true,
    pipe: true,
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-setuid-sandbox'],
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 1080 });
  const errors = [];
  const externalReqs = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith('file://') && !u.startsWith('data:') && !u.startsWith('blob:') && u !== 'about:blank') {
      externalReqs.push(u);
    }
  });

  const text = () => page.$eval('#app', (e) => e.innerText);
  const hudText = () => page.$eval('#battle-hud', (e) => e.innerText);
  const num = (k) => page.$eval(`[data-k="${k}"]`, (e) => Number.parseInt(e.textContent.replace(/,/g, ''), 10)).catch(() => 0);
  const click = async (sel) => {
    await page.waitForSelector(sel, { timeout: 10000 });
    await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) throw new Error(`element vanished: ${s}`);
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      if (el.disabled) throw new Error(`button disabled: ${el.outerHTML.slice(0, 140)}`);
      el.click();
    }, sel);
    await delay(90);
  };
  const ff = async (ms) => click(`[data-act=ff][data-ms="${ms}"]`);
  const preset = async (id) => click(`[data-act=preset][data-id=${id}]`);
  const dispatchViaModal = async () => {
    await click('[data-act=open-dispatch-modal]');
    await page.waitForSelector('[data-k=dispatch-prep-modal]');
    await click('[data-act=confirm-dispatch]');
  };
  const inspectBattle = () => page.evaluate(() => window.__battleInspect?.() ?? null);

  const cellCenter = async (cid) =>
    page.evaluate((id) => {
      const el = document.querySelector(`[data-ws-cell="${id}"]`);
      if (!el) throw new Error(`cell not found: ${id}`);
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, cid);

  const gridToPage = async (gx, gy) => {
    await page.$eval('#battle-host', (el) => el.scrollIntoView({ behavior: 'instant', block: 'start' }));
    const box = await page.evaluate(() => {
      const c = document.querySelector('#battle-canvas canvas');
      const r = c.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    return { x: box.x + (gx / 24) * box.w, y: box.y + (gy / 12) * box.h };
  };

  const check = async (id, fn) => {
    try {
      await fn();
      results.push(`✔ ${id}`);
    } catch (e) {
      results.push(`✖ ${id}: ${e.message}`);
    }
    await page.screenshot({ path: `${shotDir}/${id}.png`, fullPage: true });
  };

  await page.goto(url);
  assert.equal(await page.title(), '末世方舟');
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  // ---------- 1. 5 栏导航 + A2 工坊甲板（4 热区/标签开关持久化）+ 研发室三分支 + 全宽生产间交互 ----------
  await check('RC9-01-五栏甲板研发与全宽生产间交互', async () => {
    await click('[data-act=register]');
    assert.match(await text(), /V0\.1\.6/);

    // 1) 顶栏严格为 5 栏（工坊 / 研发 / 黑市 / 备战 / 区域图）
    const navTabs = await page.$$eval('[data-k=main-nav] button', (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(navTabs, ['工坊', '研发', '黑市', '区域图', '任务']);

    // 2) A2 甲板与 4 个热区 + 标签默认开启且切换持久化到 localStorage
    await page.waitForSelector('[data-k=deck-scene]');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const deckBg = await page.evaluate(() => {
      const el = document.querySelector('[data-k=deck-scene]');
      return el ? getComputedStyle(el).backgroundImage : '';
    });
    assert.match(deckBg, /data:image\/webp;base64,/);
    const hotIds = await page.$$eval('[data-deck-hot]', (els) => els.map((e) => e.dataset.deckHot));
    assert.deepEqual(hotIds, ['line', 'research', 'workbench', 'warehouse']);
    // 校验 1504x1000 / 1280x800 / 1366x1080 视口下 4 个热区与标签 100% 完整可见、零右/下边界裁切
    for (const vp of [{ width: 1504, height: 1000 }, { width: 1280, height: 800 }, { width: 1366, height: 1080 }]) {
      await page.setViewport(vp);
      await delay(140);
      const bounds = await page.evaluate(() => {
        const scene = document.querySelector('[data-k=deck-scene]').getBoundingClientRect();
        const items = [...document.querySelectorAll('[data-deck-hot]')].map((el) => {
          const hr = el.getBoundingClientRect();
          const br = el.querySelector('.deck-badge').getBoundingClientRect();
          return { id: el.dataset.deckHot, hr: { l: hr.left, r: hr.right, t: hr.top, b: hr.bottom }, br: { l: br.left, r: br.right, t: br.top, b: br.bottom } };
        });
        return { scene: { l: scene.left, r: scene.right, t: scene.top, b: scene.bottom }, items };
      });
      for (const it of bounds.items) {
        assert.ok(it.hr.l >= bounds.scene.l - 1 && it.hr.r <= bounds.scene.r + 1 && it.hr.t >= bounds.scene.t - 1 && it.hr.b <= bounds.scene.b + 1,
          `${vp.width}x${vp.height} 热区 ${it.id} 超出甲板范围: ${JSON.stringify(it.hr)} vs ${JSON.stringify(bounds.scene)}`);
        assert.ok(it.br.l >= bounds.scene.l - 1 && it.br.r <= bounds.scene.r + 1 && it.br.t >= bounds.scene.t - 1 && it.br.b <= bounds.scene.b + 1,
          `${vp.width}x${vp.height} 标签 ${it.id} 被甲板裁切: ${JSON.stringify(it.br)} vs ${JSON.stringify(bounds.scene)}`);
      }
      if (vp.width === 1504) {
        await page.screenshot({ path: `${shotDir}/scene-deck-1504.png`, fullPage: false });
      }
    }
    await page.screenshot({ path: `${shotDir}/scene-deck-v17.png`, fullPage: false });

    // #49-4 顶栏左右分区 + 弹药汇总展开/收起 + #25 四页签导航（移除独立备战页）
    assert.equal(await page.$$eval('.v17-nav button[data-tab]', (els) => els.length), 4, '导航栏应为 4 页签（移除独立备战页）');
    assert.equal(await page.$('[data-tab=loadout]'), null, '不应存在独立备战页签');
    const topbarGeo = await page.evaluate(() => {
      const left = document.querySelector('[data-k=topbar-left]')?.getBoundingClientRect();
      const right = document.querySelector('[data-k=topbar-right]')?.getBoundingClientRect();
      return {
        hasLeft: Boolean(left && left.width > 0),
        hasRight: Boolean(right && right.width > 0),
        nonOverlap: Boolean(left && right && left.right <= right.left + 2),
      };
    });
    assert.equal(topbarGeo.hasLeft && topbarGeo.hasRight && topbarGeo.nonOverlap, true, `顶栏左右布局异常: ${JSON.stringify(topbarGeo)}`);
    await click('[data-act=toggle-ammo-breakdown]');
    assert.ok(await page.$('[data-k=ammo-dropdown-wrap].open'), '点击弹药汇总应展开分弹种浮层');
    await click('[data-act=close-ammo-breakdown]');
    assert.equal(await page.$('[data-k=ammo-dropdown-wrap].open'), null, '点击关闭按钮应折叠弹药明细');

    // #49-3 标签开关移出甲板场景外且滑块在开/关双态居中对称
    const switchOutside = await page.evaluate(() => {
      const sw = document.querySelector('[data-act=toggle-deck-labels]');
      const scene = document.querySelector('[data-k=deck-scene]');
      const toolbar = document.querySelector('[data-k=deck-toolbar]');
      return Boolean(sw && scene && toolbar && toolbar.contains(sw) && !scene.contains(sw));
    });
    assert.equal(switchOutside, true, '标签开关应位于甲板场景外的工具栏');

    const measureSwitch = () => page.evaluate(() => {
      const track = document.querySelector('[data-act=toggle-deck-labels] i');
      const tr = track.getBoundingClientRect();
      const cs = getComputedStyle(track);
      const after = getComputedStyle(track, '::after');
      const w = parseFloat(after.width);
      const h = parseFloat(after.height);
      const padL = parseFloat(cs.paddingLeft);
      const padT = parseFloat(cs.paddingTop);
      const m = after.transform && after.transform !== 'none' ? after.transform.match(/matrix\(([^)]+)\)/) : null;
      const tx = m ? parseFloat(m[1].split(',')[4]) : 0;
      const leftInset = padL + tx;
      const rightInset = tr.width - (leftInset + w);
      const topInset = padT;
      const botInset = tr.height - (topInset + h);
      return { leftInset, rightInset, topInset, botInset, vDiff: Math.abs(topInset - botInset) };
    });
    const swOn = await measureSwitch();
    assert.ok(swOn.vDiff <= 1 && Math.abs(swOn.rightInset - 3) <= 1, `标签开关开启态滑块未居中/对称: ${JSON.stringify(swOn)}`);
    await click('[data-act=toggle-deck-labels]');
    assert.ok(await page.$('[data-k=deck-scene].hidden-labels'), '关闭标签开关后应隐藏甲板常驻标签');
    const swOff = await measureSwitch();
    assert.ok(swOff.vDiff <= 1 && Math.abs(swOff.leftInset - 3) <= 1 && Math.abs(swOff.leftInset - swOn.rightInset) <= 1, `标签开关关闭态滑块未居中/对称: ${JSON.stringify(swOff)}`);
    assert.equal(await page.evaluate(() => localStorage.getItem('sprout-defense/deck-labels')), 'off');
    await click('[data-act=toggle-deck-labels]');
    assert.equal(await page.$('[data-k=deck-scene].hidden-labels'), null, '重新开启后标签应恢复显示');

    // 3) 从甲板点击「研发室」进入三分支视图并校验 12 个节点 + 详情卡
    await click('[data-deck-hot=research]');
    await page.waitForSelector('[data-k=research-view]');
    assert.equal(await page.$$eval('.v17-tnode', (els) => els.length), 12, '研发室应渲染 3×4=12 个节点');
    await click('[data-tech-idx="6"]');
    assert.match(await page.$eval('[data-k=research-spec]', (e) => e.innerText), /一级步枪弹配方/);
    // Orca ⑦：灯塔与油轮在研发树中不得被误标为前置未开（lock），与地图开放条件一致
    const navStates = await page.evaluate(() => ({
      lh: document.querySelector('[data-tech-idx="10"]')?.className ?? '',
      tk: document.querySelector('[data-tech-idx="11"]')?.className ?? '',
    }));
    assert.doesNotMatch(navStates.lh, /\block\b/, '灯塔航道节点不得标为前置未开(lock)');
    assert.doesNotMatch(navStates.tk, /\block\b/, '油轮航路节点不得标为前置未开(lock)');
    await page.screenshot({ path: `${shotDir}/scene-research-v17.png`, fullPage: false });
    await click('[data-act=go-deck]');

    // 4) 从甲板点击「物资仓」验证仓库网格与面包屑返回
    await click('[data-deck-hot=warehouse]');
    const whQtys = await page.$$eval('.wh-slot .wh-slot-qty', (els) => els.map((e) => Number(e.textContent?.trim() || '0')));
    assert.ok(whQtys.length > 0 && whQtys.every((q) => q > 0), `物资仓应仅显示正库存持有物，实得: ${JSON.stringify(whQtys)}`);
    await click('[data-act=go-deck]');

    // 5) 从甲板点击「生产间」进入全宽生产间（无右侧常驻 .ws-console）
    await click('[data-deck-hot=line]');
    await page.waitForSelector('[data-k=ws-canvas]');
    assert.equal(await page.$('.ws-console'), null, '生产间应为全宽视图，已移除右侧常驻栏');
    const canvasRect = await page.evaluate(() => {
      const c = document.querySelector('[data-k=ws-canvas]');
      const r = c.getBoundingClientRect();
      return { w: r.width, h: r.height, cw: c.width, ch: c.height };
    });
    assert.ok(canvasRect.w > 400 && canvasRect.h > 200 && canvasRect.cw > 0, 'Canvas 履带层应正常渲染');

    // 自由建造测试前先跳过新手引导（否则建造教学会锁定非目标格与建造/布线切换按钮）
    if (await page.$('[data-act=guide-skip]')) {
      await click('[data-act=guide-skip]');
    }
    // 日常态不显示建造网格，开启建造模式后显示 6 种工具与网格叠层
    assert.equal(await page.$('[data-k=ws-board].build'), null, '日常态应隐藏建造网格');
    await click('[data-ws-act=toggle-build]');
    assert.ok(await page.$('[data-k=ws-board].build'), '建造模式应叠加网格');
    const palNames = await page.$$eval('[data-k=ws-palette] button b', (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(palNames, ['输送带', '分流器', '原料架', '装料台', '加工台', '收货箱']);

    // 退出建造后：单击空位 (0,0) -> 快捷建造放置输送带
    await click('[data-ws-act=toggle-build]');
    await click('[data-ws-cell="0,0"]');
    await page.waitForSelector('[data-k=ws-quick-popover]');
    await click('[data-ws-quick-place=belt]');
    assert.ok(await page.$('[data-ws-cell="0,0"].filled'), '快捷建造应成功在空位放置输送带');

    // 右键单击 (0,0) -> 顺时针旋转 90°（→ 变 ↓）
    const p00 = await cellCenter('0,0');
    await page.mouse.click(p00.x, p00.y, { button: 'right' });
    await delay(100);
    assert.equal(await page.$eval('[data-ws-cell="0,0"] .v17-dir-pill', (e) => e.textContent.trim()), '↓');

    // 左键拖动 (0,0) 到空位 (1,0)
    const fromPt = await cellCenter('0,0');
    const toPt = await cellCenter('1,0');
    await page.mouse.move(fromPt.x, fromPt.y);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(toPt.x, toPt.y, { steps: 6 });
    await page.mouse.up({ button: 'left' });
    await delay(120);
    assert.ok(await page.$('[data-ws-cell="0,0"].empty'), '源仓位应清空');
    assert.ok(await page.$('[data-ws-cell="1,0"].filled'), '目标仓位应收到拖动后的设备');
    assert.equal(await page.$eval('[data-ws-cell="1,0"] .v17-dir-pill', (e) => e.textContent.trim()), '↓');

    // 单击加工台 (2,1) -> L2 侧边详情浮层（新档空舱教学跳过后先快捷放置加工台再验收浮层）
    if (await page.$('[data-ws-cell="2,1"].empty')) {
      await click('[data-ws-cell="2,1"]');
      await page.waitForSelector('[data-k=ws-quick-popover]');
      await click('[data-ws-quick-place=press]');
    }
    if (!(await page.$('[data-k=ws-cell-popover]'))) {
      await click('[data-ws-cell="2,1"]');
    }
    await page.waitForSelector('[data-k=ws-cell-popover]');
    const popTxt = await page.$eval('[data-k=ws-cell-popover]', (e) => e.innerText);
    assert.match(popTxt, /[01]\/3 · 1\.0×/);
    assert.doesNotMatch(popTxt, /搬移/, 'L2 浮层不应包含搬移按钮');
    assert.ok(await page.$('[data-k=pop-press-auto]'), '加工台浮层应含单台自动买料/卖弹控件');
    const popTheme = await page.evaluate(() => {
      const el = document.querySelector('[data-k=ws-cell-popover]');
      if (!el) return { bg: '', bgImg: '', color: '' };
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, bgImg: cs.backgroundImage, color: cs.color };
    });
    assert.match(popTheme.bgImg + ' ' + popTheme.bg, /rgb\(\s*(1[0-9]|2[0-9]|3[0-5])\s*,/, `L2 浮层应为 v17 深色工业风，实际: ${JSON.stringify(popTheme)}`);
    await page.screenshot({ path: `${shotDir}/scene-workshop-v17.png`, fullPage: false });
    await click('[data-ws-pop-close="1"]');

    // 最底行 (2,3) 快捷放置输送带并点击校验 L2 浮层向上自适应翻转、不被 .v17-floor 或底栏截断且不遮挡落点
    await click('[data-ws-cell="2,3"]');
    await page.waitForSelector('[data-k=ws-quick-popover]');
    await click('[data-ws-quick-place=belt]');
    await click('[data-ws-cell="2,3"]');
    await page.waitForSelector('[data-k=ws-cell-popover]');
    await delay(100);
    const bottomPop = await page.evaluate(() => {
      const pop = document.querySelector('[data-k=ws-cell-popover]').getBoundingClientRect();
      const cell = document.querySelector('[data-ws-cell="2,3"]').getBoundingClientRect();
      const footer = document.querySelector('[data-k=ops-footer]').getBoundingClientRect();
      const floor = document.querySelector('.v17-floor');
      const btn = document.querySelector('[data-k=ws-cell-popover] [data-ws-act=return]').getBoundingClientRect();
      return {
        pop: { l: pop.left, r: pop.right, t: pop.top, b: pop.bottom },
        cell: { l: cell.left, r: cell.right, t: cell.top, b: cell.bottom },
        footerTop: footer.top,
        floorOverflow: getComputedStyle(floor).overflow,
        btnBottom: btn.bottom,
      };
    });
    assert.equal(bottomPop.floorOverflow, 'visible', '.v17-floor 不应再以 overflow:hidden 裁切 L2 浮层');
    assert.ok(bottomPop.pop.t >= 0 && bottomPop.pop.b <= bottomPop.footerTop + 1 && bottomPop.btnBottom <= bottomPop.footerTop + 1,
      `底行 L2 浮层被截断: ${JSON.stringify(bottomPop)}`);
    const overlapsCell =
      bottomPop.pop.l < bottomPop.cell.r - 2 &&
      bottomPop.pop.r > bottomPop.cell.l + 2 &&
      bottomPop.pop.t < bottomPop.cell.b - 2 &&
      bottomPop.pop.b > bottomPop.cell.t + 2;
    assert.equal(overlapsCell, false, `底行 L2 浮层遮挡了落点格: ${JSON.stringify(bottomPop)}`);
    await page.screenshot({ path: `${shotDir}/scene-popover-bottom.png`, fullPage: false });
    await click('[data-k=ws-cell-popover] [data-ws-act=return]');
    assert.ok(await page.$('[data-ws-cell="2,3"].empty'), '底行 L2 浮层底部收起按钮应可直接点击生效');

    // 底部运营条与可展开双栏实账抽屉
    await page.waitForSelector('[data-k=ops-footer]');
    await click('[data-act=toggle-ops-drawer]');
    await page.waitForSelector('[data-k=ops-drawer]');
    assert.ok(await page.$('input[data-top-contract="1"]'), '收支抽屉应含核心技师代加工开关');
    await click('[data-act=toggle-ops-drawer]');

    // #22 加工台浮层严禁残留「保留发数」控件 + SD-7883662495 顶部与抽屉现金预估同步联动
    await click('[data-ws-cell="2,1"]');
    assert.equal(await page.$('[data-press-auto-keep]'), null, '加工台浮层不应存在保留发数下拉框');
    assert.ok(!(await page.$eval('.v17-popover', (e) => e.innerText)).includes('保留发数'), '加工台浮层不应含保留发数文案');
    // 隔离实时推进竞态与旧页 beforeunload/pagehide 回写：写完准备档后屏蔽旧页 Storage.setItem 再 reload
    await page.evaluate(() => {
      const patched = {};
      for (const key of ['sprout-defense/save', 'sprout-defense/test-save']) {
        const v = localStorage.getItem(key);
        if (!v) continue;
        const raw = JSON.parse(v);
        raw.money = 0;
        raw.materials = 0;
        raw.clockMs = 0;
        raw.lastRealMs = Date.now();
        raw.flags = { ...(raw.flags || {}), firstAmmoTaskPaid: true };
        raw.captain = { kind: 'idle' };
        if (Array.isArray(raw.lines)) {
          for (const line of raw.lines) {
            if (!line || typeof line !== 'object') continue;
            line.inProgress = false;
            line.progressMs = 0;
          }
        }
        if (raw.workshop) {
          raw.workshop.layout = {
            '0,3': { type: 'source', dir: 3 },
            '0,2': { type: 'belt', dir: 3 },
            '0,1': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
            '1,1': { type: 'belt', dir: 0 },
            '2,1': { type: 'press', dir: 0, recipe: 'pistol1', inputBuffer: 0, staff: 1, inProgress: false, progressMs: 0, autoBuyMaterials: false, autoSellAmmo: false, autoSellKeepRounds: 24 },
            '3,1': { type: 'belt', dir: 0 },
            '4,1': { type: 'bin', dir: 0 },
          };
          raw.workshop.active = true;
          for (const cell of Object.values(raw.workshop.layout)) {
            if (!cell || typeof cell !== 'object') continue;
            cell.inProgress = false;
            cell.progressMs = 0;
            cell.inProgressRecipe = undefined;
            cell.pendingDeliveryRecipe = undefined;
            cell.targetPressId = undefined;
            cell.inputBuffer = 0;
            if (cell.type === 'press') {
              cell.autoBuyMaterials = false;
              cell.autoSellAmmo = false;
            }
          }
        }
        patched[key] = JSON.stringify(raw);
      }
      for (const [key, val] of Object.entries(patched)) {
        localStorage.setItem(key, val);
      }
      Storage.prototype.setItem = () => {};
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await click('[data-deck-hot=line]');
    await page.waitForSelector('[data-k=ws-canvas]');
    await click('[data-ws-cell="2,1"]');
    await page.waitForSelector('[data-k=ws-cell-popover]');
    // 新局 0 金 0 料时开启自动买料：绝不虚报盈利，顶部/抽屉/底部三处统一显示 0 金/分且提示金币不足
    await click('input[data-press-auto-buy="2,1"]');
    await click('[data-act=toggle-ops-drawer]');
    const extraZeroDelayMs = Number(process.env.RC9_ZERO_GOLD_DELAY_MS || 0);
    if (extraZeroDelayMs > 0) await delay(extraZeroDelayMs);
    const diag0 = await page.evaluate(() => {
      const saveRaw = localStorage.getItem('sprout-defense/save') || localStorage.getItem('sprout-defense/test-save');
      const parsed = saveRaw ? JSON.parse(saveRaw) : null;
      const layoutCells = parsed?.workshop?.layout ? Object.values(parsed.workshop.layout) : [];
      const anyWip = layoutCells.some((c) => Boolean(c && (c.inProgress || c.pendingDeliveryRecipe || (c.inputBuffer ?? 0) > 0)));
      return {
        gold: Number((document.querySelector('[data-k=money]')?.textContent || '').replace(/[^0-9.-]/g, '')),
        mats: Number((document.querySelector('[data-k=materials]')?.textContent || '').replace(/[^0-9.-]/g, '')),
        gameTimeMs: parsed?.clockMs ?? null,
        captain: parsed?.captain?.kind ?? null,
        firstAmmoTaskPaid: Boolean(parsed?.flags?.firstAmmoTaskPaid),
        anyWip,
      };
    });
    const topCash0 = await page.$eval('[data-k=ws-top-cash]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const drCash0 = await page.$eval('[data-k=drawer-cash-net]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const ftCash0 = await page.$eval('[data-k=ws-footer-cash]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const drSupply0 = await page.$eval('[data-k=drawer-supply-note]', (e) => e.textContent.trim());
    console.log(`[RC9-01 零金断言] delayMs=${extraZeroDelayMs} gold=${diag0.gold} mats=${diag0.mats} gameTimeMs=${diag0.gameTimeMs} captain=${diag0.captain} firstAmmoTaskPaid=${diag0.firstAmmoTaskPaid} anyWip=${diag0.anyWip} top="${topCash0.text}" drawer="${drCash0.text}" footer="${ftCash0.text}" supply="${drSupply0}"`);
    assert.equal(diag0.gold, 0, `RC9-01 零金断言前置余额必须为 0，实际: ${JSON.stringify(diag0)}`);
    assert.equal(diag0.mats, 0, `RC9-01 零金断言前置余料必须为 0，实际: ${JSON.stringify(diag0)}`);
    assert.notEqual(diag0.captain, 'contract', `RC9-01 零金断言前置技师严禁处于代加工态，实际: ${JSON.stringify(diag0)}`);
    assert.equal(diag0.firstAmmoTaskPaid, true, `RC9-01 零金断言前置首奖必须已结清，实际: ${JSON.stringify(diag0)}`);
    assert.equal(diag0.anyWip, false, `RC9-01 零金断言前置不应有残留在线制品，实际: ${JSON.stringify(diag0)}`);
    assert.equal(topCash0.text, '0 金/分', `0 金 0 料时不应虚报盈利或买料流出: ${JSON.stringify(topCash0)} ${JSON.stringify(diag0)}`);
    assert.equal(ftCash0.text, topCash0.text, `底部与顶部预计现金流必须一致: ${ftCash0.text} vs ${topCash0.text}`);
    assert.ok(drCash0.text.startsWith('0 金/分'), `抽屉现金流应一致: ${drCash0.text}`);
    assert.match(drSupply0, /金币不足|缺原料且金币不足/, `0 金 0 料抽屉应明确提示金币不足受限原因，实际: ${drSupply0} ${JSON.stringify(diag0)}`);
    // 还原开关并关闭抽屉与浮层
    await click('input[data-press-auto-buy="2,1"]');
    await click('[data-act=toggle-ops-drawer]');
    await click('[data-ws-pop-close="1"]');

    // 切至区域图验证 #25 实景海图 + 定向出征备战弹窗缺口提示 + 零成本取消 + 3 个战斗点与零外网请求
    await click('[data-tab=region]');
    assert.ok(await page.$('[data-k=sea-chart]'), '区域图应渲染实景海岸战术海图');
    assert.equal(await page.$('.map-grid'), null, '区域图不应再使用 5x5 矩形格子网');
    await click('[data-act=select-tile][data-tile="2,2"]');
    const moneyBeforeModal = await num('money');
    await click('[data-act=open-dispatch-modal]');
    await page.waitForSelector('[data-k=dispatch-prep-modal]');
    assert.ok((await page.$('.pick-shortage-line')) || (await page.$('[data-k=dispatch-prep-modal] .warn')), '出征备战弹窗无法加人时应直接展示缺口原因与补齐按钮');
    await click('[data-act=close-dispatch-modal]');
    assert.equal(await page.$('[data-k=dispatch-prep-modal]'), null, '关闭备战弹窗应立即收起');
    assert.ok((await num('money')) >= moneyBeforeModal, '取消出征备战弹窗应零消耗（不扣金币）');
    await click('[data-act=select-tile][data-tile="4,1"]');
    assert.match(await page.$eval('[data-k=node-garrison]', (e) => e.innerText), /8\/8/);
    await click('[data-act=select-tile][data-tile="4,3"]');
    assert.match(await page.$eval('[data-k=node-garrison]', (e) => e.innerText), /10\/10/);
    assert.equal(externalReqs.length, 0, '单文件禁止任何外部请求');
  });

  await click('[data-act=mode-test]');

  // ---------- 2. 统一黑市筛选 + 离线防亏冻结 + 发薪欠薪与遣散 ----------
  await check('RC9-02-统一黑市筛选与离线防亏冻结', async () => {
    await preset('A13');
    assert.match(await page.$eval('[data-k=offline-lamp]', (e) => e.innerText), /已锁定防亏/);
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-frozen-msg]');
    await click('[data-act=close-offline]');

    await ff(5000);
    assert.ok(await page.$('[data-k=debt-bar]'));
    assert.equal(await num('debt'), 4);

    await click('[data-tab=market]');
    assert.equal(await page.$$eval('.mk-row', (els) => els.length), 7);
    await click('[data-mk-filter=bp]');
    assert.equal(await page.$$eval('.mk-row', (els) => els.length), 1);
    await click('[data-mk-filter=all]');

    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    await click('[data-act=repay-all]');
    assert.equal(await page.$('[data-k=debt-bar]'), null);

    const wBefore = await num('workers');
    if (!(await page.$('[data-k=ops-drawer]'))) await click('[data-act=toggle-ops-drawer]');
    await page.waitForSelector('[data-k=ops-drawer]');
    await click('[data-act=dismiss-idle]');
    assert.equal(await num('workers'), wBefore - 1);
    if (await page.$('[data-k=ops-drawer]')) await click('[data-act=toggle-ops-drawer]');
  });

  // ---------- 3. A18 全宽整备台 + 备战弹夹制（1 弹夹 = 12 发，步进器 + 2/4/6/8 夹快捷档位） ----------
  await check('RC9-03-A18全宽整备台与备战弹夹制', async () => {
    await preset('A18');
    await page.waitForSelector('[data-k=a18-banner]');
    await page.screenshot({ path: `${shotDir}/scene-workbench-v17.png`, fullPage: false });
    await click('[data-act=wb-dismantle-scrap]');
    await click('[data-act=wb-repair-ak47]');
    assert.equal(await num('rifles'), 1);

    await click('[data-tab=region]');
    await click('[data-act=select-tile][data-tile="2,2"]');
    await click('[data-act=open-dispatch-modal]');
    await page.waitForSelector('[data-k=dispatch-prep-modal]');
    await click('[data-act=preset-toggle-edit][data-pid=preset-pistol]');
    assert.match(await page.$eval('[data-k="preset-mags-preset-pistol"]', (e) => e.innerText), /1 夹（12 发）/);
    await click('[data-act=preset-mag-delta][data-pid=preset-pistol][data-d="1"]');
    assert.match(await page.$eval('[data-k="preset-mags-preset-pistol"]', (e) => e.innerText), /2 夹（24 发）/);
    await click('[data-act=preset-ammo][data-pid=preset-pistol][data-ammo="48"]');
    assert.match(await page.$eval('[data-k="preset-mags-preset-pistol"]', (e) => e.innerText), /4 夹（48 发）/);
    await click('[data-act=quick-buy-ammo][data-recipe=pistol1]');
    assert.equal(await num('ammo-total'), 12);
    assert.match(await page.$eval('[data-k=buy-pop]', (e) => e.innerText), /\+12 一级手枪弹/);
    await click('[data-act=close-dispatch-modal]');
  });

  // ---------- 4. 战斗单击开战修复（验证按钮 DOM 跨帧持久不销毁 + 真实鼠标单击立即开战） ----------
  await check('RC9-04-战斗单击开战修复与6守军占领胜利', async () => {
    await preset('A07');
    await click('[data-act=select-tile][data-tile="3,2"]');
    await dispatchViaModal();
    await page.waitForSelector('#battle-canvas canvas');
    await delay(250);

    const sameBtn = await page.evaluate(async () => {
      const start1 = document.querySelector('[data-battle-act="start-battle"]');
      const ret1 = document.querySelector('[data-battle-act="retreat"]');
      await new Promise((r) => setTimeout(r, 450));
      const start2 = document.querySelector('[data-battle-act="start-battle"]');
      const ret2 = document.querySelector('[data-battle-act="retreat"]');
      return Boolean(start1 && ret1 && start1 === start2 && ret1 === ret2);
    });
    assert.equal(sameBtn, true, 'Phaser 帧循环期间绝不可销毁重建战斗操作按钮节点');

    await page.click('[data-battle-act="start-battle"]');
    await delay(100);
    let b = await inspectBattle();
    assert.equal(b.phase, 'active', '单击「开始行动」应立即生效进入行动阶段');

    const p1 = await gridToPage(0.8, 2.0);
    const p2 = await gridToPage(4.8, 10.0);
    await page.mouse.move(p1.x, p1.y);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(p2.x, p2.y, { steps: 6 });
    await page.mouse.up({ button: 'left' });
    await delay(100);
    const center = await gridToPage(19.5, 6.0);
    await page.mouse.click(center.x, center.y, { button: 'right' });

    let won = false;
    for (let i = 0; i < 10; i++) {
      if (await page.$('[data-k=battle-settlement]')) {
        won = true;
        break;
      }
      const bNow = await inspectBattle();
      if (!bNow) {
        won = Boolean(await page.$('[data-k=battle-settlement]'));
        break;
      }
      const enemy = bNow.enemies.find((e) => e.alive);
      if (enemy) {
        const ep = await gridToPage(enemy.x, enemy.y);
        await page.mouse.click(ep.x, ep.y, { button: 'right' });
        await delay(70);
      } else {
        const cPt = await gridToPage(19.5, 6.0);
        await page.mouse.click(cPt.x, cPt.y, { button: 'right' });
        await delay(70);
      }
      await click('[data-battle-act=step-10s]');
      await delay(140);
    }
    assert.ok(won, '应完成 20 秒占领胜利');
    assert.match(await page.$eval('[data-k=battle-settlement]', (e) => e.innerText), /占领胜利/);
    await click('[data-act=close-settlement]');
    assert.equal(await num('worker-cap'), 12);
  });

  // ---------- 5. A11 普通探索点进度条与自动循环探索 ----------
  await check('RC9-05-A11探索进度条与自动循环探索', async () => {
    await preset('A11');
    await click('[data-act=open-dispatch-modal]');
    await page.waitForSelector('[data-k=dispatch-prep-modal]');
    await click('input[data-auto-loop]');
    await click('[data-act=confirm-dispatch]');
    await page.waitForSelector('[data-k=exp-rem]');
    await ff(5000);
    assert.ok(await page.$('[data-k=exp-rem]'));
    await ff(30000);
    assert.equal(await num('quota-total'), 0);
    assert.ok(await page.$('[data-act=open-dispatch-modal][disabled]'));
  });

  // ---------- 6. A12 盈利态离线超 8 小时账单与刷新幂等 ----------
  await check('RC9-06-A12离线账单与刷新幂等', async () => {
    await preset('A12');
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-bill]');
    const bill = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.equal(await page.$('.off-hero'), null, '#21 不应再有顶部三卡总览');
    assert.equal(await page.$('.off-ledger-grid'), null, '#21 不应再有下方重复双栏明细');
    assert.ok(await page.$('.off-two-cards'), '#21 应展示金币收入/支出两张主卡');
    assert.equal(await page.$$eval('.off-two-cards .off-card', (els) => els.length), 2, '#21 顶部主卡必须恰好为 2 张');
    assert.match(bill, /已按 8 小时上限结算/);
    assert.match(bill, /金币收支\s*0 金/, '#21 A12 收支相抵(1920-1920)左卡应显示 0 金');
    assert.match(bill, /弹药产量\s*0 发/, '#21 A12 零产右卡应显示 0 发');
    assert.doesNotMatch(bill, /余额变动/, '#21 不得再出现单独的余额变动整行');
    assert.doesNotMatch(bill, /1,?440 份/, '折叠态不应展示资源点原料明细');
    await click('[data-k=offline-bill] details.off-more summary');
    const billExpanded = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.match(billExpanded, /1,?920 金/, '展开后应在明细内展示 1,920 金收支来源');
    assert.match(billExpanded, /1,?440 份/, '展开后应展示资源点原料明细');
    await click('[data-act=close-offline]');
    await page.reload();
    await delay(200);
    assert.equal(await page.$('[data-k=offline-bill]'), null);
    assert.equal(await num('materials'), 1440);
  });

  // ---------- 7. A20 战中跨工资时点 + 真实单击撤退立即生效 ----------
  await check('RC9-07-A20战中跨工资与单击撤退修复', async () => {
    await preset('A20');
    await dispatchViaModal();
    await page.waitForSelector('#battle-canvas canvas');
    await ff(5000);
    assert.equal(await num('money'), 1);
    assert.equal(await num('workers'), 2);
    assert.equal(await page.$('[data-k=debt-bar]'), null);

    await click('[data-battle-act="abort"]');
    await delay(120);
    assert.equal(await page.$('#battle-canvas canvas'), null);

    await dispatchViaModal();
    await page.waitForSelector('#battle-canvas canvas');
    await delay(200);
    await page.$eval('#battle-host', (el) => el.scrollIntoView({ behavior: 'instant', block: 'start' }));
    await delay(80);
    await page.click('[data-battle-act="start-battle"]');
    await delay(120);
    await page.click('[data-battle-act="retreat"]');
    await delay(100);
    assert.match(await hudText(), /撤离倒计时/, '单击「请求撤退」应立即触发 8 秒撤离倒计时');

    await click('[data-battle-act=step-10s]');
    await page.waitForSelector('[data-k=battle-settlement]');
    await click('[data-act=close-settlement]');
    assert.equal(await num('money'), 1);
    assert.equal(await num('workers'), 2);
  });

  // ---------- 8. A21 占点离线 9 小时与刷新幂等 ----------
  await check('RC9-08-A21占点离线9小时与刷新幂等', async () => {
    await preset('A21');
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-bill]');
    const bill = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.match(bill, /已按 8 小时上限结算/);
    assert.match(bill, /−960 金/);
    assert.doesNotMatch(bill, /\+1,?440 份/, '折叠态不应展示资源点原料明细');
    await click('[data-k=offline-bill] details.off-more summary');
    const billExpanded = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.match(billExpanded, /\+1,?440 份/, '展开后应展示资源点原料明细');
    await click('[data-act=close-offline]');
    assert.equal(await num('money'), 40);
    assert.equal(await num('materials'), 1445);

    await page.reload();
    await delay(200);
    assert.equal(await page.$('[data-k=offline-bill]'), null);
    assert.equal(await num('money'), 40);
    assert.equal(await num('materials'), 1445);
  });

  // ---------- 9. RC9-feedback49 #49-2 生产间多视口/多尺寸零越界与精确点击检验 ----------
  await check('RC9-09-生产间6x4与10x5与12x5双视口零越界对称留白', async () => {
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await delay(180);
    await click('[data-act=register]');
    await click('[data-tab=workshop]');
    if (await page.$('[data-deck-hot=line]')) await click('[data-deck-hot=line]');
    await page.waitForSelector('.v17-floor');

    const checkLayout = async (label, expectedCols, expectedRows) => {
      for (const vp of [{ width: 1707, height: 960 }, { width: 1366, height: 820 }]) {
        await page.setViewport(vp);
        await delay(120);
        const geo = await page.evaluate(() => {
          const fac = document.querySelector('.v17-factory').getBoundingClientRect();
          const flr = document.querySelector('.v17-floor').getBoundingClientRect();
          const well = document.querySelector('.v17-well').getBoundingClientRect();
          return {
            facL: fac.left, facR: fac.right,
            flrL: flr.left, flrR: flr.right,
            wellL: well.left, wellR: well.right, wellW: well.width, wellH: well.height,
          };
        });
        assert.ok(geo.flrR <= geo.facR + 0.5, `${label} @${vp.width}x${vp.height} .v17-floor 右越界: ${JSON.stringify(geo)}`);
        assert.ok(geo.flrL >= geo.facL - 0.5, `${label} @${vp.width}x${vp.height} .v17-floor 左越界: ${JSON.stringify(geo)}`);
        const leftGap = geo.flrL - geo.facL;
        const rightGap = geo.facR - geo.flrR;
        assert.ok(Math.abs(leftGap - rightGap) <= 1.5, `${label} @${vp.width}x${vp.height} 左右留白不对称: L=${leftGap.toFixed(1)} R=${rightGap.toFixed(1)}`);
        const ratio = geo.wellW / geo.wellH;
        const expRatio = expectedCols / expectedRows;
        assert.ok(Math.abs(ratio - expRatio) <= 0.03, `${label} @${vp.width}x${vp.height} 网格纵横比偏移: ${ratio.toFixed(3)} vs ${expRatio.toFixed(3)}`);
        const cornerHit = await page.evaluate(([c, r]) => {
          const tl = document.querySelector('[data-ws-cell="0,0"]');
          const br = document.querySelector(`[data-ws-cell="${c - 1},${r - 1}"]`);
          const hit = (el) => {
            el.scrollIntoView({ behavior: 'instant', block: 'center' });
            const b = el.getBoundingClientRect();
            const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
            return Boolean(top && (top === el || el.contains(top)));
          };
          return Boolean(tl && br && hit(tl) && hit(br));
        }, [expectedCols, expectedRows]);
        assert.equal(cornerHit, true, `${label} @${vp.width}x${vp.height} 角格点击命中偏移`);
      }
    };

    await checkLayout('6x4', 6, 4);

    for (const [lv, cols, rows] of [[3, 10, 5], [4, 12, 5]]) {
      await page.evaluate((targetLv) => {
        for (const key of ['sprout-defense/save', 'sprout-defense/test-save']) {
          const v = localStorage.getItem(key);
          if (!v) continue;
          const raw = JSON.parse(v);
          raw.mechanicLevel = targetLv;
          raw.lastRealMs = Date.now();
          localStorage.setItem(key, JSON.stringify(raw));
        }
        Storage.prototype.setItem = () => {};
      }, lv);
      await page.reload();
      await delay(220);
      if (await page.$('[data-act=close-offline]')) await click('[data-act=close-offline]');
      await click('[data-tab=workshop]');
      if (await page.$('[data-deck-hot=line]')) await click('[data-deck-hot=line]');
      await page.waitForSelector('[data-ws-act="expand"]');
      await click('[data-ws-act="expand"]');
      if (await page.$('[data-ws-act="expand-confirm"]')) {
        await click('[data-ws-act="expand-confirm"]');
      }
      if (await page.$('[data-act="receipt-close"]')) {
        await click('[data-act="receipt-close"]');
      }
      if (await page.$('[data-act="close-tasks"]')) {
        await click('[data-act="close-tasks"]');
      }
      await delay(150);
      await checkLayout(`${cols}x${rows}`, cols, rows);
    }
    // SD-7884385447 有资金态三处 UI 现金口径同步核验（关卖弹负/warn + 入库 info；开卖弹正/ok + 入库 0）
    await page.evaluate(() => {
      for (const key of ['sprout-defense/save', 'sprout-defense/test-save']) {
        const v = localStorage.getItem(key);
        if (!v) continue;
        const raw = JSON.parse(v);
        raw.money = 2000;
        raw.materials = 0;
        raw.workers = 1;
        raw.lastRealMs = Date.now();
        if (raw.workshop) {
          raw.workshop.layout = {
            '0,3': { type: 'source', dir: 3 },
            '0,2': { type: 'belt', dir: 3 },
            '0,1': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
            '1,1': { type: 'belt', dir: 0 },
            '2,1': { type: 'press', dir: 0, recipe: 'pistol1', inputBuffer: 0, staff: 1, inProgress: false, progressMs: 0, autoBuyMaterials: false, autoSellAmmo: false, autoSellKeepRounds: 24 },
            '3,1': { type: 'belt', dir: 0 },
            '4,1': { type: 'bin', dir: 0 },
          };
          raw.workshop.active = true;
          raw.workshop.layout['2,1'].autoBuyMaterials = true;
          raw.workshop.layout['2,1'].autoSellAmmo = false;
        }
        localStorage.setItem(key, JSON.stringify(raw));
      }
      Storage.prototype.setItem = () => {};
    });
    await page.reload();
    await delay(220);
    if (await page.$('[data-act=close-offline]')) await click('[data-act=close-offline]');
    await click('[data-tab=workshop]');
    if (await page.$('[data-deck-hot=line]')) await click('[data-deck-hot=line]');
    await click('[data-act=toggle-ops-drawer]');
    const topOff = await page.$eval('[data-k=ws-top-cash]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const topStockOff = await page.$eval('[data-k=ws-top-stock]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const drOff = await page.$eval('[data-k=drawer-cash-net]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const ftOff = await page.$eval('[data-k=ws-footer-cash]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    assert.ok(topOff.text.startsWith('−') && topOff.cls.includes('warn'), `有资金关卖弹顶部应负/warn: ${JSON.stringify(topOff)}`);
    assert.ok(topStockOff.text.startsWith('+') && topStockOff.cls.includes('info'), `有资金关卖弹入库货值应正/info: ${JSON.stringify(topStockOff)}`);
    assert.ok(drOff.text.startsWith(topOff.text) && drOff.cls.includes('warn'), `抽屉应与顶部一致: ${drOff.text} vs ${topOff.text}`);
    assert.equal(ftOff.text, topOff.text, `底部应与顶部一致: ${ftOff.text} vs ${topOff.text}`);
    await click('[data-ws-cell="2,1"]');
    await click('input[data-press-auto-sell="2,1"]');
    const topOn = await page.$eval('[data-k=ws-top-cash]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const topStockOn = await page.$eval('[data-k=ws-top-stock]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const drOn = await page.$eval('[data-k=drawer-cash-net]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const ftOn = await page.$eval('[data-k=ws-footer-cash]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    assert.ok(topOn.text.startsWith('+') && topOn.cls.includes('ok'), `开卖弹顶部应正/ok: ${JSON.stringify(topOn)}`);
    assert.ok(topStockOn.text.startsWith('0') && topStockOn.cls.includes('muted'), `开卖弹入库货值应 0/muted: ${JSON.stringify(topStockOn)}`);
    assert.ok(drOn.text.startsWith(topOn.text) && drOn.cls.includes('ok'), `开卖弹抽屉应与顶部一致: ${drOn.text} vs ${topOn.text}`);
    assert.equal(ftOn.text, topOn.text, `开卖弹底部应与顶部一致: ${ftOn.text} vs ${topOn.text}`);
    // SD-7885180300 盈利混合售卖（+36 金/分）底栏严禁出现「持续消耗现金」矛盾警示
    await page.evaluate(() => {
      for (const key of ['sprout-defense/save', 'sprout-defense/test-save']) {
        const v = localStorage.getItem(key);
        if (!v) continue;
        const raw = JSON.parse(v);
        raw.money = 2000;
        raw.materials = 0;
        raw.workers = 6;
        raw.proficiency = { pistol1: 300, rifle1: 300 };
        raw.lastRealMs = Date.now();
        raw.workshop.layout['0,1'].staff = 2;
        raw.workshop.layout['1,1'] = { type: 'splitter', dir: 0 };
        raw.workshop.layout['1,0'] = { type: 'belt', dir: 0 };
        raw.workshop.layout['2,0'] = { type: 'press', dir: 0, recipe: 'pistol1', staff: 3, autoBuyMaterials: true, autoSellAmmo: true };
        raw.workshop.layout['3,0'] = { type: 'belt', dir: 0 };
        raw.workshop.layout['4,0'] = { type: 'bin', dir: 0 };
        raw.workshop.layout['2,1'] = { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, autoBuyMaterials: true, autoSellAmmo: false };
        localStorage.setItem(key, JSON.stringify(raw));
      }
      Storage.prototype.setItem = () => {};
    });
    await page.reload();
    await delay(220);
    if (await page.$('[data-act=close-offline]')) await click('[data-act=close-offline]');
    await click('[data-tab=workshop]');
    if (await page.$('[data-deck-hot=line]')) await click('[data-deck-hot=line]');
    const mixTop = await page.$eval('[data-k=ws-top-cash]', (e) => ({ text: e.textContent.trim(), cls: e.className }));
    const mixFt = await page.$eval('[data-k=ws-footer-cash]', (e) => e.textContent.trim());
    const mixStop = await page.$('[data-k=ws-stop-status]');
    assert.equal(mixTop.text, '+36 金/分', `混合盈利组顶部应为 +36 金/分: ${JSON.stringify(mixTop)}`);
    assert.ok(mixTop.cls.includes('ok'), `混合盈利组顶部应为 ok 态: ${JSON.stringify(mixTop)}`);
    assert.equal(mixFt, '+36 金/分', `混合盈利组底部应为 +36 金/分: ${mixFt}`);
    assert.equal(mixStop, null, '混合盈利组底栏严禁误显持续消耗现金或停工告警');
    // SD-7885870114 部分直售亏损组（−6 金/分）底栏应明确区分「部分机台直售不足以覆盖买料与工资」，严禁误称「未开自动卖弹」
    await page.evaluate(() => {
      for (const key of ['sprout-defense/save', 'sprout-defense/test-save']) {
        const v = localStorage.getItem(key);
        if (!v) continue;
        const raw = JSON.parse(v);
        raw.money = 2000;
        raw.materials = 0;
        raw.workers = 6;
        raw.proficiency = { pistol1: 300, rifle1: 300 };
        raw.lastRealMs = Date.now();
        raw.workshop.layout['0,1'].staff = 2;
        raw.workshop.layout['2,0'].staff = 1;
        raw.workshop.layout['2,0'].autoSellAmmo = false;
        raw.workshop.layout['2,1'].staff = 3;
        raw.workshop.layout['2,1'].autoSellAmmo = true;
        localStorage.setItem(key, JSON.stringify(raw));
      }
      Storage.prototype.setItem = () => {};
    });
    await page.reload();
    await delay(220);
    if (await page.$('[data-act=close-offline]')) await click('[data-act=close-offline]');
    await click('[data-tab=workshop]');
    if (await page.$('[data-deck-hot=line]')) await click('[data-deck-hot=line]');
    const lossFt = await page.$eval('[data-k=ws-footer-cash]', (e) => e.textContent.trim());
    const lossStop = await page.$eval('[data-k=ws-stop-status]', (e) => e.textContent.trim());
    assert.equal(lossFt, '−6 金/分', `部分直售亏损组底部应为 −6 金/分: ${lossFt}`);
    assert.ok(lossStop.includes('部分机台直售（+128 金/分）不足以覆盖买料与工资'), `部分直售亏损底栏文案应精准: ${lossStop}`);
    assert.ok(!lossStop.includes('未开自动卖弹'), `部分机台已开直售时严禁称未开自动卖弹: ${lossStop}`);
    // SD-7886753928 直售已勾但关买料缺料（−94 金/分）：严禁称「未开自动卖弹」，且明确区分总净耗 -94 与工资 -6
    await page.evaluate(() => {
      for (const key of ['sprout-defense/save', 'sprout-defense/test-save']) {
        const v = localStorage.getItem(key);
        if (!v) continue;
        const raw = JSON.parse(v);
        raw.lastRealMs = Date.now();
        raw.workshop.layout['2,1'].autoBuyMaterials = false;
        raw.workshop.layout['2,1'].autoSellAmmo = true;
        localStorage.setItem(key, JSON.stringify(raw));
      }
      Storage.prototype.setItem = () => {};
    });
    await page.reload();
    await delay(220);
    if (await page.$('[data-act=close-offline]')) await click('[data-act=close-offline]');
    await click('[data-tab=workshop]');
    if (await page.$('[data-deck-hot=line]')) await click('[data-deck-hot=line]');
    const starvedDom = await page.evaluate(() => ({
      topCash: document.querySelector('[data-k=ws-top-cash]')?.textContent?.trim() ?? '',
      ftCash: document.querySelector('[data-k=ws-footer-cash]')?.textContent?.trim() ?? '',
      ftStop: document.querySelector('[data-k=ws-stop-status]')?.textContent?.trim() ?? '',
      lossWarn: document.querySelector('[data-k=loss-warn]')?.textContent?.trim() ?? '',
    }));
    assert.equal(starvedDom.topCash, '−94 金/分', `直售缺料组顶部应为 −94 金/分: ${JSON.stringify(starvedDom)}`);
    assert.equal(starvedDom.ftCash, '−94 金/分', `直售缺料组底部应为 −94 金/分: ${JSON.stringify(starvedDom)}`);
    assert.ok(starvedDom.ftStop.includes('直售机台未开买料且缺料'), `直售缺料底栏应精准说明缺料零产: ${starvedDom.ftStop}`);
    assert.ok(!starvedDom.ftStop.includes('未开自动卖弹'), `直售已勾时底栏严禁称未开自动卖弹: ${starvedDom.ftStop}`);
    assert.ok(starvedDom.lossWarn.includes('总净耗 -94/分') && starvedDom.lossWarn.includes('买料 -88') && starvedDom.lossWarn.includes('工资 -6'),
      `底栏应明确区分总净耗与买料/工资: ${starvedDom.lossWarn}`);
    await page.setViewport({ width: 1280, height: 800 });
  });

  if (errors.length) results.push('✖ 页面错误：' + JSON.stringify(errors));
  if (externalReqs.length) results.push('✖ 外部请求：' + JSON.stringify(externalReqs));
} finally {
  await browser?.close();
}

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('✖')).length;
console.log(failed ? `SMOKE ALL FAILED（${failed} 项）` : `SMOKE ALL OK（${results.length} 项）· ${url}`);
process.exitCode = failed ? 1 : 0;
