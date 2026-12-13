// 首测 RC3 全量浏览器冒烟验收（A01–A21 + 场景美术内联 + 自动化产线 + 阶梯收购 + 离线防亏冻结 + 6守军持久消耗）：
// 直接以 file:// 打开自包含试玩 HTML，验证零外部请求、WebP 场景背景与图标全内联加载、
// 3 个 RC2 Bug 修复、产线自动买卖、备战就地买装备与绿色反馈、72×72 暗钢仓库网格、
// 海岸战术海图与极简出征、6 守军持久战场与图标化结算、离线盈利 vs 亏损冻结。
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
const [file = 'docs/previews/末世方舟-首测RC3.html', shotDir = 'dist/smoke-all'] = process.argv.slice(2);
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

  // ---------- 1. 新档 + 工坊/仓库/海图 3 张 WebP 场景背景内联 + 72×72 仓库网格 + 极简空闲角标 ----------
  await check('RC3-01-新档场景可视化与自动化产线', async () => {
    await click('[data-act=register]');
    assert.match(await text(), /版本 0\.1\.0-rc3/);
    assert.equal(await num('worker-cap'), 5, 'Ⅰ级雇佣上限应为 5');

    // 验证工坊 WebP 背景内联
    const wsBg = await page.$eval('[data-scene=workshop]', (el) => getComputedStyle(el).backgroundImage);
    assert.match(wsBg, /data:image\/webp;base64,/);

    // 撤下核心技师 -> 验证极简灰字角标「空闲 0/5」（移除弹窗式无人待机提示）
    await click('[data-act=wf-sub][data-line=base]');
    assert.match(await page.$eval('[data-k=idle-badge-base]', (e) => e.innerText), /空闲 0\/5/);

    // 选配方后 +1 派人 -> Bug#1 修复：自动开工并立即扣料
    await click('[data-act=recipe-auto][data-line=base][data-recipe=pistol1]');
    await click('[data-act=toggle][data-line=base]'); // 先手动暂停
    await click('[data-act=wf-add][data-line=base]'); // 再 +1 派人，应自动重新开工
    assert.match(await text(), /自动流转中|推进中/);
    assert.equal(await num('materials'), 0);

    // 切至仓库页验证 WebP 背景 + 72×72 暗钢物资格 + 折叠日志
    await click('[data-tab=warehouse]');
    const whBg = await page.$eval('[data-scene=warehouse]', (el) => getComputedStyle(el).backgroundImage);
    assert.match(whBg, /data:image\/webp;base64,/);
    const slotCount = await page.$$eval('.wh-slot', (els) => els.length);
    assert.ok(slotCount >= 10, '仓库应渲染 72×72 暗钢物资槽位网格');
    await page.screenshot({ path: `${shotDir}/scene-warehouse.png`, fullPage: false });

    // 切至区域图验证海岸海图 WebP 背景 + SVG 航路 + 定制图标零外链
    await click('[data-tab=region]');
    const chartBg = await page.$eval('[data-scene=coastal-chart]', (el) => getComputedStyle(el).backgroundImage);
    assert.match(chartBg, /data:image\/webp;base64,/);
    assert.ok(await page.$('.route-svg'), '区域图应叠加 SVG 虚线航路');
    assert.equal(externalReqs.length, 0, '单文件禁止任何外部请求');
  });

  await click('[data-act=mode-test]');

  // ---------- 2. 顶栏发薪进度条/飘字 + 遣散闲置 + 离线防亏冻结提示 ----------
  await check('RC3-02-顶栏发薪飘字遣散与离线防亏冻结', async () => {
    await preset('A13');
    // 处于净亏损状态（无产出但有 10 名雇佣工）-> 顶栏应显示「离线挂机：已锁定防亏」与红字「净耗」
    assert.match(await page.$eval('[data-k=offline-lamp]', (e) => e.innerText), /已锁定防亏/);
    assert.ok(await page.$('[data-k=loss-warn]'));

    // 模拟离线 9 小时 -> 应触发离线亏损冻结保护（0 收益、0 扣薪）
    await click('[data-act=sim-offline-9h]');
    await page.waitForSelector('[data-k=offline-frozen-msg]');
    assert.match(await page.$eval('[data-k=offline-frozen-msg]', (e) => e.innerText), /已自动锁定离线结算/);
    await click('[data-act=close-offline]');

    // 在线快进 5 秒触发分钟发薪 -> 照常扣薪产生欠薪，顶栏弹出欠薪条与发薪飘字
    await ff(5000);
    assert.ok(await page.$('[data-k=debt-bar]'));
    assert.equal(await num('debt'), 4);
    await click('[data-tab=market]');
    assert.match(await page.$eval('[data-k=tier-price-pistol1]', (e) => e.innerText), /8 金\/批/);
    await click('[data-act=sell-ammo][data-recipe=pistol1][data-batches="1"]');
    await click('[data-act=repay-all]');
    assert.equal(await page.$('[data-k=debt-bar]'), null);

    // 免费遣散 1 名闲置雇佣工
    const wBefore = await num('workers');
    await click('[data-act=dismiss-idle]');
    assert.equal(await num('workers'), wBefore - 1);
  });

  // ---------- 3. A18 保护 + 备战就地买装备与绿色反馈 ----------
  await check('RC3-03-A18保护与备战就地买装备反馈', async () => {
    await preset('A18');
    assert.ok(await page.$('[data-k=a18-banner]'));
    await click('[data-act=wb-dismantle-scrap]');
    await click('[data-act=wb-repair-ak47]');
    assert.equal(await num('rifles'), 1);

    // 切至「备战」页：此时有 16 金、0 发手枪弹 -> 直接点就地买 12 发手枪弹
    await click('[data-tab=loadout]');
    await click('[data-act=quick-buy-ammo][data-recipe=pistol1]');
    assert.equal(await num('pistol1'), 12);
    assert.match(await page.$eval('[data-k=buy-pop]', (e) => e.innerText), /\+12 一级手枪弹/);
  });

  // ---------- 4. 6 守军持久战场（4 巡逻 + 2 巢穴）+ 极简出征 + 图标化结算 ----------
  await check('RC3-04-6守军持久战场与图标化占领结算', async () => {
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
    await page.screenshot({ path: `${shotDir}/battle-rc3-deploy.png`, fullPage: false });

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
    await page.screenshot({ path: `${shotDir}/battle-rc3-settlement.png`, fullPage: false });
    await click('[data-act=close-settlement]');
    assert.equal(await num('worker-cap'), 12, '首次占领机械师 Ⅱ→Ⅲ，雇佣上限升至 12');
  });

  // ---------- 5. A11 普通探索点配额 ----------
  await check('RC3-05-A11普通探索点配额关闭', async () => {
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

  // ---------- 6. A12 盈利态离线超 8 小时账单与刷新幂等 ----------
  await check('RC3-06-A12离线账单与刷新幂等', async () => {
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
  await check('RC3-07-A20战中跨工资时点唯一扣薪', async () => {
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
  await check('RC3-08-A21占点离线9小时与刷新幂等', async () => {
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
