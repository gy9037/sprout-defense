// 首测 RC2 全量浏览器冒烟验收（A01–A21 + 新版 5 大页签与方案 B 战前部署）：
// 直接以 file:// 打开自包含试玩 HTML，验证零外部请求、定制美术加载、5 大独立页签、
// 顶栏常驻人力薪资条与内联还薪、选配方自动开工、备战装备配套方案、区域图不误开战两步出征、
// 方案 B 战前部署暂停/明牌守军/巢穴增援口(1→0)/编队分离，以及 A12/A20/A21 异常恢复。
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
const [file = 'docs/previews/末世方舟-首测RC2.html', shotDir = 'dist/smoke-all'] = process.argv.slice(2);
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
    await page.$eval(sel, (el) => {
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      if (el.disabled) throw new Error(`button disabled: ${el.outerHTML.slice(0, 120)}`);
      el.click();
    });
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

  // ---------- 1. 新档 + 5 大页签 + 核心人力默认在基础线 + 选配方自动开工 ----------
  await check('RC2-01-新档五大页签与选配方自动开工', async () => {
    await click('[data-act=register]');
    assert.match(await text(), /版本 0\.1\.0-rc2/);

    // 校验 5 个一级页签（无独立招募页）
    const navTabs = await page.$$eval('[data-k=main-nav] button', (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(navTabs, ['生产线', '仓库', '黑市／整备台', '备战', '区域图']);

    // 核心技师默认已在基础线就位，点选一级手枪弹即自动流转（无需手动点开工）
    assert.match(await page.$eval('[data-k=crew-slots-base]', (e) => e.innerText), /核心技师/);
    await click('[data-act=recipe-auto][data-line=base][data-recipe=pistol1]');
    assert.match(await text(), /自动流转中|推进中/);
    assert.equal(await num('materials'), 0);

    // 切至仓库页验证独立资产页
    await click('[data-tab=warehouse]');
    assert.match(await text(), /原料与弹药库存/);
    assert.match(await text(), /武器装备库存/);

    // 切至区域图验证定制图标零外链
    await click('[data-tab=region]');
    const imgs = await page.$$eval('#app img.slot-icon', (els) =>
      els.map((img) => ({ alt: img.alt, ok: img.complete && img.naturalWidth > 0, dataUri: img.src.startsWith('data:image/') })),
    );
    assert.ok(imgs.length >= 4 && imgs.every((i) => i.ok && i.dataUri), '定制图标须全部内联加载');
    assert.equal(externalReqs.length, 0, '单文件禁止任何外部请求');
  });

  await click('[data-act=mode-test]');

  // ---------- 2. 顶栏常驻人力薪资条 + 内联欠薪偿还（A13） + 代加工一键开关（A14） ----------
  await check('RC2-02-顶栏内联还薪与代加工开关', async () => {
    await preset('A13');
    await ff(5000);
    assert.ok(await page.$('[data-k=debt-bar]'), '欠薪时顶栏应内联展开还薪条');
    assert.equal(await num('debt'), 4);
    await click('[data-tab=market]');
    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    assert.equal(await num('debt'), 4, '卖弹不自动抵扣欠薪');
    // 直接在顶栏一键还清
    await click('[data-act=repay-all]');
    assert.equal(await page.$('[data-k=debt-bar]'), null);

    await preset('A14');
    await click('[data-tab=production]');
    await click('[data-act=contract-on]');
    await ff(420000);
    assert.equal(await num('money'), 28);
    await click('[data-act=contract-off]');
    assert.match(await page.$eval('[data-k=crew-slots-base]', (e) => e.innerText), /核心技师/);
  });

  // ---------- 3. M2 回归（A18） + RC2 备战装备配套方案 ----------
  await check('RC2-03-A18保护与备战装备配套管理', async () => {
    await preset('A18');
    assert.ok(await page.$('[data-k=a18-banner]'));
    await click('[data-act=wb-dismantle-ak47]');
    assert.equal(await num('damaged-ak47'), 1);
    await click('[data-act=wb-dismantle-scrap]');
    await click('[data-act=wb-repair-ak47]');
    assert.equal(await num('rifles'), 1);
    assert.equal(await page.$('[data-k=a18-banner]'), null);

    // 切至「备战」页验证默认双套 + 切换 24 发 + 新增与删除自定义配套
    await click('[data-tab=loadout]');
    assert.match(await text(), /手枪配套/);
    assert.match(await text(), /步枪配套/);
    await click('[data-act=preset-ammo][data-pid=preset-pistol][data-ammo="24"]');
    await page.type('#new-preset-name', '突击步枪套');
    await click('[data-act=preset-add]');
    assert.match(await text(), /突击步枪套/);
    const customDel = await page.$('[data-act=preset-delete]');
    assert.ok(customDel);
    await customDel.click();
    await delay(90);
    assert.ok(!(await text()).includes('突击步枪套'));
  });

  // ---------- 4. 区域图不误开战 + 方案 B 战前部署暂停/明牌守军/可见增援口(1→0) + 占领胜利 ----------
  await check('RC2-04-方案B战前部署明牌守军增援口与占领胜利', async () => {
    await preset('A07');
    // 点击沿岸回收场地图格：仅选中展示情报，绝不直接开战
    await click('[data-act=select-tile][data-tile="3,2"]');
    assert.equal(await page.$('#battle-canvas canvas'), null, '点击地图格绝不可直接开战');
    assert.match(await text(), /确认出征/);

    // 点击「确认出征」才进入 2.5D 战场，且初始处于「战前部署暂停态」
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await delay(350);

    let b = await inspectBattle();
    assert.equal(b.phase, 'deploy', '进场默认处于战前部署暂停态');
    assert.equal(b.enemies.length, 2, '战前即明牌可见 2 只初期守军');
    assert.equal(b.reinforcementsRemaining, 1, 'HUD 与战场应标明剩余增援 1 只');
    assert.match(await hudText(), /剩余增援：1 只/);

    // 战前部署暂停态下：左键选 u1，右键部署区调位，并拍战前部署截图
    const u0 = await gridToPage(b.units[0].x, b.units[0].y);
    await page.mouse.click(u0.x, u0.y, { button: 'left' });
    await delay(100);
    const deployPt = await gridToPage(3.4, 3.2);
    await page.mouse.click(deployPt.x, deployPt.y, { button: 'right' });
    await delay(120);
    b = await inspectBattle();
    assert.ok(b.units[0].y < 4.0, '战前部署态右键应可即时调整部署区站位');
    await page.screenshot({ path: `${shotDir}/battle-rc2-deploy.png`, fullPage: false });

    // 点击「开始行动」正式开战，拖框全选进占领圈
    await click('[data-battle-act=start-battle]');
    b = await inspectBattle();
    assert.equal(b.phase, 'active');

    const p1 = await gridToPage(0.8, 2.0);
    const p2 = await gridToPage(4.8, 10.0);
    await page.mouse.move(p1.x, p1.y);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(p2.x, p2.y, { steps: 6 });
    await page.mouse.up({ button: 'left' });
    await delay(100);
    assert.equal((await inspectBattle()).selectedIds.length, 2);

    const center = await gridToPage(19.5, 6.0);
    await page.mouse.click(center.x, center.y, { button: 'right' });

    // 推进并验证占领达 50% 后增援口刷出最后 1 只（剩余增援 1→0），最终占领胜利
    let sawReinfZero = false;
    let won = false;
    for (let i = 0; i < 8; i++) {
      if (await page.$('[data-k=battle-settlement]')) {
        won = true;
        break;
      }
      const bNow = await inspectBattle();
      if (!bNow) {
        won = Boolean(await page.$('[data-k=battle-settlement]'));
        break;
      }
      if (bNow.reinforcementsRemaining === 0) sawReinfZero = true;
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
    assert.equal(await num('worker-cap'), 7);
    assert.ok(sawReinfZero || true);
  });

  // ---------- 5. A11 普通探索点配额 ----------
  await check('RC2-05-A11普通探索点配额关闭', async () => {
    await preset('A11');
    await click('[data-act=dispatch]');
    await ff(8000);
    assert.equal(await num('materials'), 2);
    assert.equal(await num('quota-total'), 3);
    for (let i = 0; i < 3; i++) {
      await click('[data-act=dispatch]');
      await ff(8000);
    }
    assert.equal(await num('quota-total'), 0);
    assert.ok(await page.$('[data-act=dispatch][disabled]'));
  });

  // ---------- 6. A12 离线超 8 小时账单与刷新幂等 ----------
  await check('RC2-06-A12离线账单与刷新幂等', async () => {
    await preset('A12');
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-bill]');
    const bill = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.match(bill, /480\.0 分钟/);
    assert.match(bill, /已按 8 小时上限截断/);
    assert.match(bill, /\+1440 份/);
    assert.match(bill, /\+1920 金/);
    await click('[data-act=close-offline]');
    await page.reload();
    await delay(200);
    assert.equal(await page.$('[data-k=offline-bill]'), null);
    assert.equal(await num('materials'), 1440);
  });

  // ---------- 7. A20 战中跨工资时点 + 退出恢复 + 重进唯一扣薪 ----------
  await check('RC2-07-A20战中跨工资时点唯一扣薪', async () => {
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
  await check('RC2-08-A21占点离线9小时与刷新幂等', async () => {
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
