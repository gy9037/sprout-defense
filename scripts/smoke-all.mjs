// 首测 RC4 全量浏览器冒烟验收（A01–A21 + 手铺输送带网格工坊 + 统一黑市/独立整备台 + 自动循环探索 + 2 个新战斗点 + 潜航方舟视觉）：
// 直接以 file:// 打开自包含试玩 HTML，验证零外部请求、WebP 场景/工坊舱框全内联加载、
// 网格工坊铺设/转向/撤销、统一黑市分类筛选与独立整备台子页签、普通探索点进度条与自动循环探索、
// 3 个战斗占领点（6/8/10 守军）、6 守军持久战场与图标化结算、A12/A18/A20/A21 核心不变量。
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
const [file = 'docs/previews/末世方舟-首测RC4.html', shotDir = 'dist/smoke-all'] = process.argv.slice(2);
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
  await page.setViewport({ width: 1280, height: 1080 });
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

  // ---------- 1. 新档 + 手铺输送带网格工坊 + 舱框 WebP 内联 + 仓库/海图 3 个战斗点 ----------
  await check('RC4-01-手铺网格工坊与三场景视觉', async () => {
    await click('[data-act=register]');
    assert.match(await text(), /版本 0\.1\.0-rc4/);
    assert.equal(await num('worker-cap'), 5, 'Ⅰ级雇佣上限应为 5');

    // 验证工坊 WebP 背景与九宫格铆钉舱框均内联为 data URL
    const wsBg = await page.$eval('[data-scene=workshop]', (el) => getComputedStyle(el).backgroundImage);
    assert.match(wsBg, /data:image\/webp;base64,/);
    const frameImg = await page.$eval('.ws-frame', (el) => getComputedStyle(el).borderImageSource);
    assert.match(frameImg, /data:image\/webp;base64,/);
    assert.match(await page.$eval('[data-k=ws-dims]', (e) => e.innerText), /6 × 4 仓位/);
    assert.match(await page.$eval('[data-k=ws-diag]', (e) => e.innerText), /连通|运转/);
    await page.screenshot({ path: `${shotDir}/scene-workshop.png`, fullPage: false });

    // 手铺一段输送带并撤销
    await click('[data-ws-pick=belt]');
    await click('[data-ws-cell="0,0"]');
    await click('[data-ws-act=undo]');

    // 切至仓库页验证 WebP 背景 + 72×72 暗钢物资格
    await click('[data-tab=warehouse]');
    const whBg = await page.$eval('[data-scene=warehouse]', (el) => getComputedStyle(el).backgroundImage);
    assert.match(whBg, /data:image\/webp;base64,/);
    const slotCount = await page.$$eval('.wh-slot', (els) => els.length);
    assert.ok(slotCount >= 10, '仓库应渲染 72×72 暗钢物资槽位网格');
    await page.screenshot({ path: `${shotDir}/scene-warehouse.png`, fullPage: false });

    // 切至区域图验证海岸海图 WebP 背景 + 3 个战斗点（6/8/10 守军）+ SVG 航路
    await click('[data-tab=region]');
    const chartBg = await page.$eval('[data-scene=coastal-chart]', (el) => getComputedStyle(el).backgroundImage);
    assert.match(chartBg, /data:image\/webp;base64,/);
    assert.ok(await page.$('.route-svg'), '区域图应叠加 SVG 虚线航路');
    await click('[data-act=select-tile][data-tile="4,1"]');
    assert.match(await page.$eval('[data-k=node-garrison]', (e) => e.innerText), /8\/8/);
    await click('[data-act=select-tile][data-tile="4,3"]');
    assert.match(await page.$eval('[data-k=node-garrison]', (e) => e.innerText), /10\/10/);
    await page.screenshot({ path: `${shotDir}/scene-coastal-chart.png`, fullPage: false });
    assert.equal(externalReqs.length, 0, '单文件禁止任何外部请求');
  });

  await click('[data-act=mode-test]');

  // ---------- 2. 统一黑市筛选 + 离线防亏冻结 + 发薪欠薪与遣散 ----------
  await check('RC4-02-统一黑市筛选与离线防亏冻结', async () => {
    await preset('A13');
    assert.match(await page.$eval('[data-k=offline-lamp]', (e) => e.innerText), /已锁定防亏/);
    assert.ok(await page.$('[data-k=loss-warn]'));

    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-frozen-msg]');
    assert.match(await page.$eval('[data-k=offline-frozen-msg]', (e) => e.innerText), /已自动锁定离线结算/);
    await click('[data-act=close-offline]');

    await ff(5000);
    assert.ok(await page.$('[data-k=debt-bar]'));
    assert.equal(await num('debt'), 4);

    await click('[data-tab=market]');
    const allRows = await page.$$eval('.mk-row', (els) => els.length);
    assert.equal(allRows, 7, '统一黑市应同排展示全部 7 项商品');
    await page.screenshot({ path: `${shotDir}/scene-market.png`, fullPage: false });
    await click('[data-mk-filter=bp]');
    assert.equal(await page.$$eval('.mk-row', (els) => els.length), 1, '图纸筛选应仅显示 1 项');
    await click('[data-mk-filter=all]');

    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    await click('[data-act=repay-all]');
    assert.equal(await page.$('[data-k=debt-bar]'), null);

    const wBefore = await num('workers');
    await click('[data-act=dismiss-idle]');
    assert.equal(await num('workers'), wBefore - 1);
  });

  // ---------- 3. A18 独立整备台子页签 + 备战就地买装备 ----------
  await check('RC4-03-A18整备台子页签与备战就地买装备', async () => {
    await preset('A18');
    await click('[data-mk-sub=workbench]');
    assert.ok(await page.$('[data-k=a18-banner]'));
    await click('[data-act=wb-dismantle-scrap]');
    await click('[data-act=wb-repair-ak47]');
    assert.equal(await num('rifles'), 1);

    await click('[data-tab=loadout]');
    await click('[data-act=quick-buy-ammo][data-recipe=pistol1]');
    assert.equal(await num('pistol1'), 12);
    assert.match(await page.$eval('[data-k=buy-pop]', (e) => e.innerText), /\+12 一级手枪弹/);
  });

  // ---------- 4. 6 守军持久战场 + 图标化占领结算 ----------
  await check('RC4-04-6守军持久战场与图标化占领结算', async () => {
    await preset('A07');
    await click('[data-act=select-tile][data-tile="3,2"]');
    assert.equal(await page.$('#battle-canvas canvas'), null, '点击地图格绝不可直接开战');
    assert.match(await page.$eval('[data-k=node-garrison]', (e) => e.innerText), /6\/6/);

    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await delay(350);

    let b = await inspectBattle();
    assert.equal(b.phase, 'deploy');
    assert.equal(b.enemies.length, 4, '战前明牌可见 4 只初期巡逻守军');
    assert.equal(b.reinforcementsRemaining, 2, '巢穴剩余增援 2 只');
    assert.match(await hudText(), /剩余增援：2 只/);
    await page.screenshot({ path: `${shotDir}/battle-rc4-deploy.png`, fullPage: false });

    await click('[data-battle-act=start-battle]');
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
    assert.ok(await page.$('[data-k=settle-kills]'), '应渲染图标化结算战报格');
    await click('[data-act=close-settlement]');
    assert.equal(await num('worker-cap'), 12, '首次占领机械师 Ⅱ→Ⅲ，雇佣上限升至 12');
  });

  // ---------- 5. A11 普通探索点进度条与自动循环探索 ----------
  await check('RC4-05-A11探索进度条与自动循环探索', async () => {
    await preset('A11');
    await click('input[data-auto-loop]');
    await click('[data-act=dispatch]');
    await page.waitForSelector('[data-k=exp-rem]');
    await ff(5000);
    assert.ok(await page.$('[data-k=exp-rem]'), '探索途中应持续显示剩余倒计时与进度条');
    // 快进多次让自动循环跑完全部 4 趟并配额归零自动停止
    await ff(30000);
    assert.equal(await num('quota-total'), 0, '自动循环探索应跑空全部配额后自动停止');
    assert.ok(await page.$('[data-act=dispatch][disabled]'));
  });

  // ---------- 6. A12 盈利态离线超 8 小时账单与刷新幂等 ----------
  await check('RC4-06-A12离线账单与刷新幂等', async () => {
    await preset('A12');
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-bill]');
    const bill = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.match(bill, /480\.0 分钟/);
    assert.match(bill, /\+1440 份/);
    assert.match(bill, /\+1920 金/);
    await click('[data-act=close-offline]');
    await page.reload();
    await delay(200);
    assert.equal(await page.$('[data-k=offline-bill]'), null);
    assert.equal(await num('materials'), 1440);
  });

  // ---------- 7. A20 战中跨工资时点 + 退出恢复 + 重进唯一扣薪 ----------
  await check('RC4-07-A20战中跨工资时点唯一扣薪', async () => {
    await preset('A20');
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await ff(5000);
    assert.equal(await num('money'), 1);
    assert.equal(await num('workers'), 2);
    assert.equal(await page.$('[data-k=debt-bar]'), null);

    await click('[data-battle-act=abort]');
    assert.equal(await page.$('#battle-canvas canvas'), null);
    assert.equal(await num('pistols'), 1);
    assert.equal(await num('rifles'), 1);
    assert.equal(await num('money'), 1);

    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await click('[data-battle-act=start-battle]');
    await click('[data-battle-act=retreat]');
    await click('[data-battle-act=step-10s]');
    await page.waitForSelector('[data-k=battle-settlement]');
    await click('[data-act=close-settlement]');
    assert.equal(await num('money'), 1);
    assert.equal(await num('workers'), 2);
  });

  // ---------- 8. A21 占点离线 9 小时与刷新幂等 ----------
  await check('RC4-08-A21占点离线9小时与刷新幂等', async () => {
    await preset('A21');
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-bill]');
    const bill = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.match(bill, /480\.0 分钟/);
    assert.match(bill, /\+1440 份/);
    assert.match(bill, /960／960 金/);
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
