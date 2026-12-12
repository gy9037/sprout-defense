// 首测 RC1 全量浏览器冒烟验收（A01–A21）：直接以 file:// 打开自包含试玩 HTML，
// 验证零外部请求、定制美术加载、M1/M2/M3 回归、Phaser 3 2.5D 战场编队分离与键鼠操作，
// 以及 M4 新增 A12 离线账单、A20 战中跨工资时点、A21 占点离线 9 小时与刷新幂等。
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
const [file = 'docs/previews/末世方舟-首测RC1.html', shotDir = 'dist/smoke-all'] = process.argv.slice(2);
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
  const num = (k) => page.$eval(`[data-k="${k}"]`, (e) => Number.parseInt(e.textContent, 10)).catch(() => 0);
  const click = async (sel) => {
    await page.locator(sel).click();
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

  // ---------- 1. A01 新档 + 定制美术零外链 ----------
  await check('RC1-01-A01新档与定制美术零外链', async () => {
    await click('[data-act=register]');
    assert.match(await text(), /版本 0\.1\.0-rc1/);
    await click('[data-tab=region]');
    const imgs = await page.$$eval('#app img.slot-icon', (els) =>
      els.map((img) => ({ alt: img.alt, ok: img.complete && img.naturalWidth > 0, dataUri: img.src.startsWith('data:image/') })),
    );
    assert.ok(imgs.length >= 4 && imgs.every((i) => i.ok && i.dataUri), '定制图标须全部内联加载');
    assert.equal(externalReqs.length, 0, '单文件禁止任何外部请求');
  });

  await click('[data-act=mode-test]');

  // ---------- 2. M1 回归（A02/A13/A14） ----------
  await check('RC1-02-M1回归-产线欠薪与零资产恢复', async () => {
    await preset('A13');
    await ff(5000);
    assert.equal(await num('debt'), 4);
    await click('[data-tab=market]');
    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    assert.equal(await num('debt'), 4, '卖弹收入不自动抵扣欠薪');
    await click('[data-tab=crew]');
    await click('[data-act=repay-all]');
    assert.equal(await page.$('[data-k=debt]'), null);

    await preset('A14');
    await click('[data-act=captain-contract]');
    await ff(420000);
    assert.equal(await num('money'), 28);
  });

  // ---------- 3. M2 回归（A05/A06/A18） ----------
  await check('RC1-03-M2回归-首探整备与A18保护', async () => {
    await preset('A18');
    assert.ok(await page.$('[data-k=a18-banner]'));
    await click('[data-act=wb-dismantle-ak47]');
    assert.equal(await num('damaged-ak47'), 1);
    await click('[data-act=wb-dismantle-scrap]');
    await click('[data-act=wb-repair-ak47]');
    assert.equal(await num('rifles'), 1);
    assert.equal(await page.$('[data-k=a18-banner]'), null);
  });

  // ---------- 4. M3 A07/A08：Phaser 战场操控、编队防重叠分离与 20 秒占领胜利 ----------
  await check('RC1-04-A07A08-Phaser25D编队分离与占领胜利', async () => {
    await preset('A07');
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await delay(300);

    // 单选 + Ctrl+1 + 框选 + 右键移动至占领圈中心
    let b = await inspectBattle();
    const u0 = await gridToPage(b.units[0].x, b.units[0].y);
    await page.mouse.click(u0.x, u0.y, { button: 'left' });
    await delay(100);
    assert.deepEqual((await inspectBattle()).selectedIds, ['u1']);

    const p1 = await gridToPage(1.0, 2.0);
    const p2 = await gridToPage(6.0, 10.0);
    await page.mouse.move(p1.x, p1.y);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(p2.x, p2.y, { steps: 6 });
    await page.mouse.up({ button: 'left' });
    await delay(100);
    assert.equal((await inspectBattle()).selectedIds.length, 2);

    const center = await gridToPage(19.5, 6.0);
    await page.mouse.click(center.x, center.y, { button: 'right' });
    await click('[data-battle-act=step-10s]');
    await delay(150);

    b = await inspectBattle();
    assert.equal(b.wave1Spawned, true, '首次入圈触发第 1 波');
    const alive = b.units.filter((u) => u.alive);
    if (alive.length === 2) {
      const sep = Math.hypot(alive[0].x - alive[1].x, alive[0].y - alive[1].y);
      assert.ok(sep >= 0.9, `双人编队应分离防重叠，实际 ${sep.toFixed(2)}`);
    }
    await page.screenshot({ path: `${shotDir}/battle-25d-formation.png`, fullPage: false });

    let won = false;
    for (let i = 0; i < 6; i++) {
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
      }
      await click('[data-battle-act=step-10s]');
      await delay(130);
    }
    assert.ok(won, '应完成 20 秒占领胜利');
    assert.match(await page.$eval('[data-k=battle-settlement]', (e) => e.innerText), /占领胜利/);
    await click('[data-act=close-settlement]');
    assert.equal(await num('worker-cap'), 7);
  });

  // ---------- 5. M3 A10/A11 回归 ----------
  await check('RC1-05-A10A11-周期产出与普通点配额', async () => {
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

  // ---------- 6. M4 A12：离线 9 小时截断 8 小时与离线账单 UI ----------
  await check('RC1-06-A12-离线超8小时账单与刷新幂等', async () => {
    await preset('A12');
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-bill]');
    const bill = await page.$eval('[data-k=offline-bill]', (e) => e.innerText);
    assert.match(bill, /480\.0 分钟/);
    assert.match(bill, /已按 8 小时上限截断/);
    assert.match(bill, /\+1440 份/);
    assert.match(bill, /\+1920 金/);
    assert.match(bill, /无人停工/);
    await click('[data-act=close-offline]');
    const matAfter = await num('materials');
    assert.equal(matAfter, 1440);
    await page.reload();
    await delay(200);
    assert.equal(await page.$('[data-k=offline-bill]'), null, '刷新不弹第二份离线账单');
    assert.equal(await num('materials'), 1440, '刷新不重复发料');
  });

  // ---------- 7. M4 A20：战中跨工资时点、退出恢复与工资唯一归属 ----------
  await check('RC1-07-A20-战中跨工资时点退出重进唯一扣薪', async () => {
    await preset('A20');
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    // 战中快进 5 秒跨过工资时点（2 人应付 2、余额 3→1、欠薪 0、0 遣散）
    await ff(5000);
    assert.equal(await num('money'), 1);
    assert.equal(await num('workers'), 2);
    assert.equal(await page.$('[data-k=debt]'), null);

    // 中途退出恢复战前装备，已扣工资不回滚
    await click('[data-battle-act=abort]');
    assert.equal(await page.$('#battle-canvas canvas'), null);
    assert.equal(await num('pistols'), 1);
    assert.equal(await num('rifles'), 1);
    assert.equal(await num('money'), 1);

    // 下一工资时点前重进并正式撤退结算：同一区间总计只付 2、余额 1、欠薪 0
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    await click('[data-battle-act=retreat]');
    await click('[data-battle-act=step-10s]');
    await page.waitForSelector('[data-k=battle-settlement]');
    await click('[data-act=close-settlement]');
    assert.equal(await num('money'), 1);
    assert.equal(await num('workers'), 2);
    assert.equal(await page.$('[data-k=debt]'), null);
  });

  // ---------- 8. M4 A21：整分钟占点后离线 9 小时与刷新幂等 ----------
  await check('RC1-08-A21-占点离线9小时与刷新幂等', async () => {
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
    assert.equal(await page.$('[data-k=debt]'), null);

    // 立即刷新：余额与原料不变且不弹第二份离线账单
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
