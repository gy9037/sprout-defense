// M1+M2 浏览器冒烟验收：直接以 file:// 打开自包含试玩文件，
// 通过真实点击覆盖 M1 关键流（A01/A02/A13）与 M2 全量（5×5 地图、A04/A05/A06/A18）及刷新恢复。
// 用法：npm run smoke:m2；或 node scripts/smoke-m2.mjs [HTML路径] [截图目录]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const puppeteer = createRequire(globalRoot + '/')('puppeteer');
const [file = 'docs/previews/末世方舟-M2试玩.html', shotDir = 'dist/smoke-m2'] = process.argv.slice(2);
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
  await page.setViewport({ width: 1280, height: 1000 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  const text = () => page.$eval('#app', (e) => e.innerText);
  const num = (k) => page.$eval(`[data-k="${k}"]`, (e) => Number.parseInt(e.textContent, 10)).catch(() => 0);
  const click = async (sel) => {
    await page.locator(sel).click();
    await delay(80);
  };
  const ff = async (ms) => click(`[data-act=ff][data-ms="${ms}"]`);
  const states = () => page.$$eval('[data-line-panel=base] .station', (els) => els.map((e) => e.dataset.state));
  const check = async (id, fn) => {
    try {
      await fn();
      results.push(`✔ ${id}`);
    } catch (e) {
      results.push(`✖ ${id}: ${e.message}`);
    }
    await page.screenshot({ path: `${shotDir}/${id}.png`, fullPage: true });
  };
  const preset = async (id) => {
    await click(`[data-act=preset][data-id=${id}]`);
  };

  await page.goto(url);
  assert.equal(await page.title(), '末世方舟');
  assert.equal(await page.$eval('h1', (el) => el.textContent.trim()), '末世方舟');
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  // ---------- M1 回归：A01 正式存档 + 离线返回 ----------
  await check('M1-A01-新档首批与刷新保档', async () => {
    await click('[data-act=register]');
    const t = await text();
    assert.match(t, /子弹原料\s*2/);
    assert.match(t, /手枪\s*1/);
    assert.match(t, /版本 0\.1\.0-m2/);
    assert.ok((await page.$$('[data-icon-slot]')).length >= 1, '美术图标槽位回退 SVG 已渲染');
    await click('[data-act=captain-line][data-line=base]');
    await click('[data-act=recipe][data-line=base][data-recipe=pistol1]');
    await click('[data-act=toggle][data-line=base]');
    await page.waitForFunction(() => document.querySelector('#app').innerText.includes('推进中'));
    assert.equal(await num('materials'), 0);
    await page.goto('about:blank');
    await delay(31_000);
    await page.goto(url);
    await page.waitForSelector('[data-act=close-offline]');
    await click('[data-act=close-offline]');
    assert.equal(await num('pistol1'), 12);
    assert.equal(await num('money'), 40);
    assert.equal(await num('prof-pistol1'), 1);
    await page.reload();
    assert.equal(await num('money'), 40, '刷新不重发任务金');
  });

  // 切入验收测试存档
  await click('[data-act=mode-test]');
  assert.match(await text(), /验收测试存档/);

  // ---------- M1 回归：A02 / A13 ----------
  await check('M1-A02-调人断料并行', async () => {
    await preset('A02');
    await ff(5000);
    let st = await states();
    assert.equal(st.filter((x) => x !== 'empty').length, 2);
    await click('[data-act=captain-idle]');
    await click('[data-act=staff][data-line=base][data-d="-1"]');
    st = await states();
    assert.ok(!st.includes('working') && st.includes('no-staff'));
  });

  await check('M1-A13-欠薪与主动还款', async () => {
    await preset('A13');
    await ff(5000);
    assert.equal(await num('debt'), 4);
    await click('[data-tab=market]');
    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    assert.equal(await num('debt'), 4, '卖弹收入不自动抵扣欠薪');
    await click('[data-tab=crew]');
    await click('[data-act=repay-all]');
    assert.equal(await page.$('[data-k=debt]'), null);
  });

  // ---------- M2：5×5 近海地图与测试配额 ----------
  await check('M2-区域图-25格与测试配额展示', async () => {
    await preset('A04');
    const tiles = await page.$$('[data-k=map-grid] .map-tile');
    assert.equal(tiles.length, 25, '5×5 地图应有 25 格');
    await click('[data-act=select-tile][data-tile="2,1"]');
    assert.match(await text(), /测试用配额/);
    assert.match(await text(), /普通/);
    await click('[data-act=select-tile][data-tile="3,2"]');
    assert.match(await text(), /沿岸回收场/);
    assert.match(await text(), /M3 预告/);
  });

  // ---------- M2：A04 招人、调岗、预览出发与快照锁定 ----------
  await check('M2-A04-招人调岗预览与快照锁定', async () => {
    await preset('A04');
    assert.ok(await page.$('[data-act=dispatch][disabled]'), '0 名普通队员时队长不可出征');
    assert.match(await text(), /待命普通队员不足/);

    await click('[data-tab=crew]');
    await click('[data-act=recruit]');
    assert.equal(await num('workers'), 1);
    assert.equal(await num('money'), 34);

    // 派上产线后待命为 0，不可出征（岗位互斥）
    await click('[data-tab=warehouse]');
    await click('[data-act=staff][data-line=base][data-d="1"]');
    await click('[data-tab=region]');
    assert.ok(await page.$('[data-act=dispatch][disabled]'), '制造中人员不可直接出征');

    // 调回待命后可预览并出发
    await click('[data-tab=warehouse]');
    await click('[data-act=staff][data-line=base][data-d="-1"]');
    await click('[data-tab=region]');
    const pv = await page.$eval('[data-pv=expedition]', (e) => e.innerText);
    assert.match(pv, /待命 1→0/);
    assert.match(pv, /出征 0→1/);
    assert.match(pv, /每分钟净收支变化：−1→−1/);

    await click('[data-act=dispatch]');
    assert.ok(await page.$('[data-k=expedition-active]'), '出发后进入锁定状态');
    await click('[data-tab=crew]');
    assert.equal(await num('idle'), 0);
    assert.equal(await num('deployed'), 1);

    // 尝试增援与调回均被拒
    await click('[data-tab=region]');
    await click('[data-act=exp-reinforce]');
    assert.match(await text(), /不可增援/);
    await click('[data-act=exp-recall]');
    assert.match(await text(), /不可中途调回/);
    assert.equal(await num('exp-workers'), 1);
  });

  // ---------- M2：A05 教学残骸首探、刷新与重访 ----------
  await check('M2-A05-教学残骸首探与防重复领奖', async () => {
    await preset('A05');
    await click('[data-act=dispatch]');
    await ff(10000);
    assert.equal(await page.$('[data-k=expedition-active]'), null, '首探已完成');
    assert.match(await page.$eval('[data-k=wreck-claimed]', (e) => e.textContent), /已领取/);
    assert.equal(await num('materials'), 3);
    assert.equal(await num('pistols'), 1);
    assert.equal(await num('pistol1'), 12);

    await click('[data-tab=market]');
    assert.equal(await num('blueprint'), 1);
    assert.equal(await num('device-parts'), 3);
    assert.equal(await num('damaged-ak47'), 1);
    assert.equal(await num('damaged-weapons'), 1);

    // 刷新页面 + 再次访问教学残骸：不重复发奖
    await page.reload();
    await click('[data-tab=region]');
    await click('[data-act=dispatch]');
    await ff(10000);
    assert.equal(await num('materials'), 3, '重访不重复发子弹原料');
    await click('[data-tab=market]');
    assert.equal(await num('blueprint'), 1, '重访不重复发图纸');
    assert.equal(await num('device-parts'), 3, '重访不重复发设备零件');
  });

  // ---------- M2：A06 整备台研究部署、拆一修一、买配方造首批步枪弹与双人配装 ----------
  await check('M2-A06-整备台拆修与首批步枪弹双人配装', async () => {
    await preset('A06');
    await click('[data-act=wb-research]');
    assert.equal(await num('blueprint'), 0);
    assert.equal(await num('money'), 30);

    await click('[data-act=wb-deploy]');
    assert.equal(await num('device-parts'), 0);
    assert.equal(await num('worker-cap'), 5, '建成整备台后普通人力上限 3→5');

    await click('[data-act=wb-dismantle-scrap]');
    assert.equal(await num('damaged-weapons'), 0);
    assert.equal(await num('gun-parts'), 2);

    await click('[data-act=wb-repair-ak47]');
    assert.equal(await num('damaged-ak47'), 0);
    assert.equal(await num('gun-parts'), 0);
    assert.equal(await num('rifles'), 1);
    assert.equal(await num('money'), 26);

    await click('[data-act=recipe-buy][data-recipe=rifle1]');
    assert.equal(await num('money'), 18);

    await click('[data-tab=warehouse]');
    await click('[data-act=captain-line][data-line=base]');
    await click('[data-act=recipe][data-line=base][data-recipe=rifle1]');
    await click('[data-act=toggle][data-line=base]');
    await ff(45000);
    assert.equal(await num('rifle1'), 12);
    assert.equal(await num('materials'), 0);

    await click('[data-tab=crew]');
    await click('[data-act=recruit]');
    assert.equal(await num('workers'), 2);
    assert.equal(await num('money'), 12, '符合 PRD 第 05 节 40-12-4-4-8=12 金资源账');

    await click('[data-tab=region]');
    await click('[data-act=select-tile][data-tile="3,2"]');
    await click('[data-act=squad-pair]');
    assert.match(await page.$eval('[data-k=loadout-status]', (e) => e.textContent), /配装校验通过/);
  });

  // ---------- M2：A18 教学防误拆与防误卖保护 ----------
  await check('M2-A18-教学防误拆与防误卖保护', async () => {
    await preset('A18');
    assert.ok(await page.$('[data-k=a18-banner]'), '显示教学保护提示');

    // 尝试拆解/出售教学待修 AK-47 与出售唯一待拆件
    await click('[data-act=wb-dismantle-ak47]');
    assert.match(await text(), /教学保护/);
    assert.equal(await num('damaged-ak47'), 1);
    assert.equal(await num('money'), 20);

    await click('[data-act=wb-sell-ak47]');
    assert.match(await text(), /教学保护/);
    assert.equal(await num('damaged-ak47'), 1);
    assert.equal(await num('money'), 20);

    await click('[data-act=wb-sell-scrap]');
    assert.match(await text(), /教学保护/);
    assert.equal(await num('damaged-weapons'), 1);
    assert.equal(await num('money'), 20);

    // 拆解待拆件得 2 枪械零件，再尝试出售枪械零件应被拒
    await click('[data-act=wb-dismantle-scrap]');
    assert.equal(await num('gun-parts'), 2);
    await click('[data-act=sell-gun-part]');
    assert.match(await text(), /教学保护/);
    assert.equal(await num('gun-parts'), 2);
    assert.equal(await num('money'), 20);

    // 修好首把 AK-47 解除保护后，余料可按 2 金/件正常出售
    await click('[data-act=wb-repair-ak47]');
    assert.equal(await num('rifles'), 1);
    assert.equal(await num('money'), 16);
    assert.equal(await page.$('[data-k=a18-banner]'), null, '首修完成后解除教学保护');

    await click('[data-act=gunparts]');
    assert.equal(await num('gun-parts'), 2);
    await click('[data-act=sell-gun-part]');
    assert.equal(await num('gun-parts'), 1);
    assert.equal(await num('money'), 18);
  });

  await page.screenshot({ path: `${shotDir}/final.png`, fullPage: true });
  if (errors.length) results.push('✖ 页面错误：' + JSON.stringify(errors));
} finally {
  await browser?.close();
}

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('✖')).length;
console.log(failed ? `SMOKE M2 FAILED（${failed} 项）` : `SMOKE M2 OK（${results.length} 项）· ${url}`);
process.exitCode = failed ? 1 : 0;
