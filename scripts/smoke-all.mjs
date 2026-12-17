// 首测 RC5 全量浏览器冒烟验收：
// 覆盖 4 页签合并仓库、工坊去编号与直觉键鼠交互（空位弹菜单/右键转向/左键拖动换位/右键取消）、
// 单台加工台 1~3 人浮层与角标、战斗单击开战/单击撤退持久按钮修复、备战弹夹制，以及 A01–A21/RC2–RC4 全量回归。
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
const [file = 'docs/previews/末世方舟-首测RC8.html', shotDir = 'dist/smoke-all'] = process.argv.slice(2);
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
  await page.setViewport({ width: 1280, height: 1120 });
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
  const num = (k) => page.$eval(`[data-k="${k}"]`, (e) => Number.parseInt(e.textContent, 10)).catch(() => 0);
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
    const box = await page.$eval('#battle-canvas canvas', (c) => {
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

  // ---------- 1. 4 页签合并仓库 + 工坊去编号 + 直觉键鼠交互（空位弹菜单/右键转向/拖动换位/右键取消） ----------
  await check('RC6-01-两工序堵料配比与快捷派人', async () => {
    await click('[data-act=register]');
    assert.match(await text(), /版本 0\.1\.0-rc8/);

    // 顶栏严格为 4 个页签（工坊与仓库 / 黑市／整备台 / 备战 / 区域图）
    const navTabs = await page.$$eval('[data-k=main-nav] button', (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(navTabs, ['工坊与仓库', '黑市／整备台', '备战', '区域图']);

    // 工坊无 A1..F4 格子编号，且加工台角标显示 👤 1/3
    assert.equal(await page.$$eval('.ws-coord', (els) => els.length), 0, '工坊棋盘不应再显示格子坐标编号');
    assert.match(await page.$eval('[data-k="ws-staff-2,1"]', (e) => e.innerText), /1\/3/);
    // RC6: 6 种底部组件（含装料台）
    const palNames = await page.$$eval('[data-k=ws-palette] button b', (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(palNames, ['输送带', '分流器', '原料架', '装料台', '加工台', '收货箱']);
    // RC6: 默认 1 装料台 (0,1) + 1 加工台 (2,1) 呈堵料状态，且有实时进度条
    assert.match(await page.$eval('[data-k="ws-staff-0,1"]', (e) => e.innerText), /1\/3/);
    assert.match(await page.$eval('[data-k="ws-status-0,1"]', (e) => e.innerText), /堵料/);
    assert.match(await page.$eval('[data-k=ws-balance]', (e) => e.innerText), /堵料/);
    assert.ok(await page.$('[data-k="ws-prog-0,1"]'), '装料台应显示实时进度条');
    assert.ok(await page.$('[data-k="ws-prog-2,1"]'), '加工台应显示实时进度条');
    // RC6: 右侧常驻「工坊人力快捷调度」可直接 -/+ 调配，无需点击棋盘
    assert.ok(await page.$('[data-k=ws-quick-staff]'), '右侧应常驻工坊人力快捷调度列表');
    assert.equal(await page.$eval('[data-k="ws-qs-val-2,1"]', (e) => e.innerText.trim()), '1/3');
    await click('[data-ws-quick-staff="2,1"][data-delta="-1"]');
    assert.equal(await page.$eval('[data-k="ws-qs-val-2,1"]', (e) => e.innerText.trim()), '0/3');
    await click('[data-ws-quick-staff="2,1"][data-delta="1"]');
    assert.equal(await page.$eval('[data-k="ws-qs-val-2,1"]', (e) => e.innerText.trim()), '1/3');

    // 仓库 72×72 网格已直接内嵌到「工坊与仓库」页下方
    const whBg = await page.$eval('[data-scene=warehouse]', (el) => getComputedStyle(el).backgroundImage);
    assert.match(whBg, /data:image\/webp;base64,/);
    assert.ok((await page.$$eval('.wh-slot', (els) => els.length)) >= 10);

    // 1) 单击空位 (0,0) -> 弹出快捷建造菜单 -> 点选「输送带」放入
    await click('[data-ws-cell="0,0"]');
    await page.waitForSelector('[data-k=ws-quick-popover]');
    await click('[data-ws-quick-place=belt]');
    assert.ok(await page.$('[data-ws-cell="0,0"].filled'), '快捷建造应成功在空位放置输送带');

    // 2) 右键单击已部署设备 (0,0) -> 顺时针旋转 90°（→ 变 ↓）
    const p00 = await cellCenter('0,0');
    await page.mouse.click(p00.x, p00.y, { button: 'right' });
    await delay(100);
    assert.equal(await page.$eval('[data-ws-cell="0,0"] .ws-dir', (e) => e.textContent.trim()), '↓');

    // 3) 左键拖动已部署设备 (0,0) 到空位 (1,0)
    const fromPt = await cellCenter('0,0');
    const toPt = await cellCenter('1,0');
    await page.mouse.move(fromPt.x, fromPt.y);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(toPt.x, toPt.y, { steps: 6 });
    await page.mouse.up({ button: 'left' });
    await delay(120);
    assert.ok(await page.$('[data-ws-cell="0,0"].empty'), '源仓位应清空');
    assert.ok(await page.$('[data-ws-cell="1,0"].filled'), '目标仓位应收到拖动后的设备');
    assert.equal(await page.$eval('[data-ws-cell="1,0"] .ws-dir', (e) => e.textContent.trim()), '↓', '拖动后应保留原朝向');

    // 4) 手持底部建造工具时右键单击 -> 取消建造模式
    await click('[data-ws-pick=splitter]');
    await page.mouse.click(fromPt.x, fromPt.y, { button: 'right' });
    await delay(100);
    assert.equal(await page.$('[data-ws-pick=splitter][aria-pressed="true"]'), null, '右键应取消手持工具');

    // RC7 #22: 顶栏外包代工开关 + 工坊估算净产金
    assert.ok(await page.$('input[data-top-contract="1"]'), '顶栏应包含外包代工开关');
    assert.ok(await page.$('.hud-ws-est'), '顶栏应包含工坊估算净产金');
    assert.ok(await page.$('input[data-press-auto-buy="2,1"]'), '右侧面板应含单台自动买料开关');
    assert.ok(await page.$('input[data-press-auto-sell="2,1"]'), '右侧面板应含单台自动卖弹开关');

    // 5) 单击加工台 (2,1) -> 弹出紧凑浮层（含配方切换、人力步进器与单台自动化）
    await click('[data-ws-cell="2,1"]');
    await page.waitForSelector('[data-k=ws-cell-popover]');
    assert.match(await page.$eval('[data-k=pop-press-staff]', (e) => e.innerText), /1\/3 · 1\.0×/);
    assert.ok(await page.$('[data-k=pop-press-auto]'), '加工台浮层应含单台自动买料/卖弹控件');
    await page.screenshot({ path: `${shotDir}/scene-workshop-rc7.png`, fullPage: false });
    await click('[data-ws-pop-close="1"]');

    // 切至区域图验证 RC7 #23 缺口提示 + 3 个战斗点与零外网请求
    await click('[data-tab=region]');
    await click('[data-act=select-tile][data-tile="2,2"]');
    assert.ok(await page.$('.pick-shortage-line'), '区域图无法加人时应直接展示缺口原因与补齐按钮');
    await click('[data-act=select-tile][data-tile="4,1"]');
    assert.match(await page.$eval('[data-k=node-garrison]', (e) => e.innerText), /8\/8/);
    await click('[data-act=select-tile][data-tile="4,3"]');
    assert.match(await page.$eval('[data-k=node-garrison]', (e) => e.innerText), /10\/10/);
    assert.equal(externalReqs.length, 0, '单文件禁止任何外部请求');
  });

  await click('[data-act=mode-test]');

  // ---------- 2. 统一黑市筛选 + 离线防亏冻结 + 发薪欠薪与遣散 ----------
  await check('RC5-02-统一黑市筛选与离线防亏冻结', async () => {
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
    await click('[data-act=dismiss-idle]');
    assert.equal(await num('workers'), wBefore - 1);
  });

  // ---------- 3. A18 整备台 + 备战弹夹制（1 弹夹 = 12 发，步进器 + 2/4/6/8 夹快捷档位） ----------
  await check('RC5-03-A18整备台与备战弹夹制', async () => {
    await preset('A18');
    await click('[data-mk-sub=workbench]');
    assert.ok(await page.$('[data-k=a18-banner]'));
    await click('[data-act=wb-dismantle-scrap]');
    await click('[data-act=wb-repair-ak47]');
    assert.equal(await num('rifles'), 1);

    await click('[data-tab=loadout]');
    assert.ok(await page.$('.loadout-card.compact'), '备战页应展示极简结果优先卡片');
    await page.screenshot({ path: `${shotDir}/scene-loadout-rc7.png`, fullPage: false });
    await click('[data-act=preset-toggle-edit][data-pid=preset-pistol]');
    assert.match(await page.$eval('[data-k="preset-mags-preset-pistol"]', (e) => e.innerText), /1 夹（12 发）/);
    await click('[data-act=preset-mag-delta][data-pid=preset-pistol][data-d="1"]');
    assert.match(await page.$eval('[data-k="preset-mags-preset-pistol"]', (e) => e.innerText), /2 夹（24 发）/);
    await click('[data-act=preset-ammo][data-pid=preset-pistol][data-ammo="48"]');
    assert.match(await page.$eval('[data-k="preset-mags-preset-pistol"]', (e) => e.innerText), /4 夹（48 发）/);
    await click('[data-act=quick-buy-ammo][data-recipe=pistol1]');
    assert.equal(await num('pistol1'), 12);
    assert.match(await page.$eval('[data-k=buy-pop]', (e) => e.innerText), /\+12 一级手枪弹/);
  });

  // ---------- 4. 战斗单击开战修复（验证按钮 DOM 跨帧持久不销毁 + 真实鼠标单击立即开战） ----------
  await check('RC5-04-战斗单击开战修复与6守军占领胜利', async () => {
    await preset('A07');
    await click('[data-act=select-tile][data-tile="3,2"]');
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await delay(250);

    // 验证跨 450ms Phaser 帧循环后，「开始行动」与「请求撤退」按钮 DOM 引用 100% 未被销毁重建
    const sameBtn = await page.evaluate(async () => {
      const start1 = document.querySelector('[data-battle-act="start-battle"]');
      const ret1 = document.querySelector('[data-battle-act="retreat"]');
      await new Promise((r) => setTimeout(r, 450));
      const start2 = document.querySelector('[data-battle-act="start-battle"]');
      const ret2 = document.querySelector('[data-battle-act="retreat"]');
      return Boolean(start1 && ret1 && start1 === start2 && ret1 === ret2);
    });
    assert.equal(sameBtn, true, 'Phaser 帧循环期间绝不可销毁重建战斗操作按钮节点');

    // 使用真实鼠标单击（page.click）测试一次点击即开战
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
  await check('RC5-05-A11探索进度条与自动循环探索', async () => {
    await preset('A11');
    await click('input[data-auto-loop]');
    await click('[data-act=dispatch]');
    await page.waitForSelector('[data-k=exp-rem]');
    await ff(5000);
    assert.ok(await page.$('[data-k=exp-rem]'));
    await ff(30000);
    assert.equal(await num('quota-total'), 0);
    assert.ok(await page.$('[data-act=dispatch][disabled]'));
  });

  // ---------- 6. A12 盈利态离线超 8 小时账单与刷新幂等 ----------
  await check('RC5-06-A12离线账单与刷新幂等', async () => {
    await preset('A12');
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-bill]');
    const bill = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.ok(await page.$('.off-hero'), '离线账单应包含顶部核心结论卡');
    assert.ok(await page.$('.off-ledger-grid'), '离线账单应包含收入/支出分组对账栏');
    assert.match(bill, /480\.0 分钟/);
    assert.match(bill, /1,?440 份/);
    assert.match(bill, /1,?920 金/);
    await click('[data-act=close-offline]');
    await page.reload();
    await delay(200);
    assert.equal(await page.$('[data-k=offline-bill]'), null);
    assert.equal(await num('materials'), 1440);
  });

  // ---------- 7. A20 战中跨工资时点 + 真实单击撤退立即生效 ----------
  await check('RC5-07-A20战中跨工资与单击撤退修复', async () => {
    await preset('A20');
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await ff(5000);
    assert.equal(await num('money'), 1);
    assert.equal(await num('workers'), 2);
    assert.equal(await page.$('[data-k=debt-bar]'), null);

    await click('[data-battle-act="abort"]');
    await delay(120);
    assert.equal(await page.$('#battle-canvas canvas'), null);
    assert.equal(await num('pistols'), 1);
    assert.equal(await num('rifles'), 1);

    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await delay(200);
    await page.click('[data-battle-act="start-battle"]');
    await delay(120);
    // 真实鼠标单击「请求撤退（8 秒）」应立即启动撤离倒计时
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
  await check('RC5-08-A21占点离线9小时与刷新幂等', async () => {
    await preset('A21');
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-bill]');
    const bill = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.match(bill, /480\.0 分钟/);
    assert.match(bill, /\+1,?440 份/);
    assert.match(bill, /−960 金/);
    await click('[data-act=close-offline]');
    assert.equal(await num('money'), 40);
    assert.equal(await num('materials'), 1445);

    await page.reload();
    await delay(200);
    assert.equal(await page.$('[data-k=offline-bill]'), null);
    assert.equal(await num('money'), 40);
    assert.equal(await num('materials'), 1445);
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
