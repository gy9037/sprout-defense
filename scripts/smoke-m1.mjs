// M1 浏览器验收：直接以 file:// 打开自包含试玩文件（与交付给玩家的是同一个文件），
// 只通过点击界面完成 A01/A02/A03/A13/A14/A15/A16/A17 与刷新恢复。
// 用法：npm run smoke:m1（会先生成试玩文件）；或 node scripts/smoke-m1.mjs [HTML路径] [截图目录]
// 依赖全局 puppeteer；浏览器默认本机 Chrome，可用 CHROME_PATH 指定。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const puppeteer = createRequire(globalRoot + '/')('puppeteer');
const [file = 'docs/previews/末世方舟-M1试玩.html', shotDir = 'dist/smoke'] = process.argv.slice(2);
const url = pathToFileURL(resolve(file)).href;
mkdirSync(shotDir, { recursive: true });

const results = [];
let browser;
try {
  browser = await puppeteer.launch({
    headless: true,
    pipe: true,
    args: ['--allow-file-access-from-files'],
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1240, height: 1000 });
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
    await click('[data-tab=warehouse]');
  };

  await page.goto(url);
  assert.equal(await page.title(), "末世方舟");
  assert.equal(await page.$eval("h1", el => el.textContent.trim()), "末世方舟");
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  // ---------- 正式存档：A01 + 恢复 ----------
  await check('A01-新档首批', async () => {
    await click('[data-act=register]');
    const t = await text();
    assert.match(t, /子弹原料\s*2/);
    assert.match(t, /手枪\s*1/);
    assert.match(t, /版本 0\.1\.0-m1/);
    await click('[data-act=captain-line][data-line=base]');
    await click('[data-act=recipe][data-line=base][data-recipe=pistol1]');
    await click('[data-act=toggle][data-line=base]');
    await page.waitForFunction(() => document.querySelector('#app').innerText.includes('推进中'));
    assert.equal(await num('materials'), 0, '开工即扣 2 份');
    // 离开 31 秒再进入：与玩家关掉页面再回来走同一结算
    await page.goto('about:blank');
    await delay(31_000);
    await page.goto(url);
    await page.waitForSelector('[data-act=close-offline]');
    assert.match(await text(), /离开期间/);
    await click('[data-act=close-offline]');
    assert.equal(await num('pistol1'), 12);
    assert.equal(await num('money'), 40);
    assert.equal(await num('prof-pistol1'), 1);
    await page.reload();
    assert.doesNotMatch(await text(), /离开期间/, '立即刷新不出第二份账单');
    assert.equal(await num('money'), 40, '任务金只发一次');
    await click('[data-tab=crew]');
    await click('[data-act=recruit]');
    assert.equal(await num('money'), 34);
    assert.equal(await num('workers'), 1);
  });

  // ---------- 测试存档 ----------
  await click('[data-act=mode-test]');
  assert.match(await text(), /验收测试存档/);

  await check('A02-调人断料并行', async () => {
    await preset('A02');
    await ff(5000);
    let st = await states();
    // 两批分处不同工位、都有人负责（推进中或已完成本段等待移交），不出现缺人
    assert.equal(st.filter((x) => x !== 'empty').length, 2, '两批分处不同工位：' + st);
    assert.ok(st.includes('working') && !st.includes('no-staff'), '两人时无缺人：' + st);
    assert.equal(await num('materials'), 0);
    await click('[data-act=captain-idle]');
    await click('[data-act=staff][data-line=base][data-d="-1"]');
    st = await states();
    // 撤人后没有工位在推进；未完成本段的批次显示缺人暂停（已完成本段的可能在等待移交）
    assert.ok(!st.includes('working') && st.includes('no-staff'), '撤人后缺人暂停：' + st);
    const before = await page.$$eval('.bar-fg', (els) => els.map((e) => e.style.width).join());
    await ff(30000);
    const after = await page.$$eval('.bar-fg', (els) => els.map((e) => e.style.width).join());
    assert.equal(after, before, '无人时进度保留不动');
    await click('[data-act=captain-line][data-line=base]');
    await click('[data-act=staff][data-line=base][data-d="1"]');
    await ff(60000);
    assert.equal(await num('pistol1'), 24);
    assert.match(await text(), /缺料：不再开新批/);
  });

  await check('A03-高级工专用线', async () => {
    await preset('A03');
    await ff(30000);
    assert.equal(await num('prof-pistol1'), 25);
    assert.match(await text(), /高级工/);
    await click('[data-act=apprentice][data-recipe=pistol1]');
    assert.equal(await page.$('[data-act=apprentice][data-recipe=pistol1]'), null, '只开 +1');
    assert.equal(await page.$('[data-act=apprentice][data-recipe=rifle1]'), null, '步枪不共享');
    assert.match(await text(), /一级手枪弹（专用）/);
    await click('[data-act=recipe][data-line=base][data-recipe=rifle1]');
    assert.ok(await page.$('[data-act=recipe][data-line=base][data-recipe=rifle1].on'), '基础线仍通用');
    await click('[data-act=prof300]');
    for (let i = 0; i < 4; i++) await click('[data-act=apprentice][data-recipe=pistol1]');
    assert.equal(await page.$('[data-act=apprentice]'), null);
    assert.equal(await page.$$eval('[data-line-panel]', (e) => e.length), 6, '基础线 + 5 专用线');
  });

  await check('A13-欠薪还款', async () => {
    await preset('A13');
    await ff(5000);
    assert.equal(await num('money'), 0);
    assert.equal(await num('debt'), 4);
    assert.equal(await num('workers'), 6);
    assert.match(await text(), /应付 10，实付 6/);
    await click('[data-tab=market]');
    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    assert.equal(await num('debt'), 4, '新收入不自动还欠');
    await click('[data-tab=crew]');
    assert.match(await text(), /无法招募：欠薪未清/);
    // 像玩家一样在输入框里改金额；输入后等待几次定时重绘，确认输入不被冲掉
    const typeRepay = async (v) => {
      await page.click('#repay', { clickCount: 3 });
      await page.keyboard.type(v);
      await page.$eval('#repay', (e) => e.blur());
      await delay(500);
      assert.equal(await page.$eval('#repay', (e) => e.value), v, '重绘后输入金额保留');
    };
    await typeRepay('2');
    await click('[data-act=repay]');
    assert.equal(await num('debt'), 2);
    assert.ok(await page.$('[data-act=recruit][disabled]'), '还 2 仍禁招');
    await typeRepay('2');
    await click('[data-act=repay]');
    assert.equal(await page.$('[data-k=debt]'), null);
    // 清零后招募仍受名额限制：6 人在册（上限 10）可招
    const m = await num('money');
    await click('[data-act=recruit]');
    assert.equal(await num('money'), m - 6);
  });

  await check('A14-零资产恢复', async () => {
    await preset('A14');
    await click('[data-tab=crew]');
    await click('[data-act=captain-contract]');
    await ff(420000);
    assert.equal(await num('money'), 28);
    assert.equal(await num('pistol1'), 0, '代加工不产自有成品');
    await click('[data-act=captain-idle]');
    await click('[data-tab=market]');
    await click('[data-act=buy-pistol]');
    await click('[data-act=buy-ammo][data-recipe=pistol1]');
    await click('[data-tab=crew]');
    await click('[data-act=recruit]');
    assert.equal(await num('money'), 0);
    assert.equal(await num('workers'), 1);
  });

  await check('A15-买料自制与倒卖', async () => {
    await preset('A15');
    await click('[data-tab=market]');
    await click('[data-act=buy-mat][data-n="2"]');
    assert.equal(await num('money'), 2);
    await click('[data-tab=warehouse]');
    await click('[data-act=captain-line][data-line=base]');
    await click('[data-act=toggle][data-line=base]');
    await ff(30000);
    assert.equal(await num('pistol1'), 12);
    assert.equal(await num('money'), 2, '自用不增金币');
    await click('[data-tab=market]');
    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    assert.equal(await num('money'), 10);
    await click('[data-act=buy-ammo][data-recipe=pistol1]');
    await click('[data-act=sell-ammo][data-recipe=pistol1]');
    assert.equal(await num('money'), 8, '倒卖亏 2');
  });

  await check('A16-等待移交', async () => {
    await preset('A16');
    // 预设：乙批差 1 秒完成装填，甲批冲压需 8 秒。等 1.5 秒（真实时间），乙批应等待移交、甲批仍在冲压
    await delay(1500);
    let st = await states();
    assert.deepEqual(st, ['empty', 'waiting-handoff', 'working', 'empty', 'empty'], String(st));
    await click('[data-act=staff][data-line=base][data-d="-1"]');
    st = await states();
    assert.equal(st[1], 'waiting-handoff', '转岗后乙批仍等待移交');
    assert.equal(st[2], 'working', '队长继续甲批');
    await ff(30000);
    st = await states();
    assert.equal(st[1], 'empty', '下游腾空后已移交');
    await ff(60000);
    await ff(60000);
    assert.equal(await num('pistol1'), 24);
    assert.equal(await num('prof-pistol1'), 2);
    assert.equal(await num('materials'), 0);
    assert.equal(await num('workers'), 1, '工资足额，无遣散');
  });

  await check('A17-遣散顺序', async () => {
    await preset('A17');
    await click('[data-tab=crew]');
    await ff(5000);
    assert.equal(await num('money'), 0);
    assert.equal(await num('workers'), 3);
    await click('[data-act=gold]');
    await ff(60000);
    assert.equal(await num('debt'), 2);
    assert.equal(await num('idle'), 0);
    assert.equal(await num('production'), 1);
    await ff(60000);
    assert.equal(await num('debt'), 3);
    assert.equal(await num('workers'), 0);
    assert.match(await page.$eval('[data-k=captain]', (e) => e.textContent), /待命/, '队长不变');
    await click('[data-tab=warehouse]');
    assert.ok((await states()).includes('no-staff'), '在制批次缺人暂停');
  });

  // ---------- 返工①：调岗前后对比（点击前可见，点击后与预测一致） ----------
  const pvText = (k) => page.$eval(`[data-pv="${k}"]`, (e) => e.textContent.replace(/\s+/g, ' ').trim());
  await check('调岗预览', async () => {
    await preset('A02'); // 队长＋1 人在基础线，手枪弹，余额 0，1 名在册
    assert.equal(await page.$('.toast'), null, '载入存档不带入上一存档的提示');
    assert.match(await pvText('staff--base'), /−1 人：手枪弹 48→24 发\/分 · 净收支 −1→−1 金\/分/);
    assert.match(await pvText('captain-idle-base'), /队长回到待命：手枪弹 48→24 发\/分 · 净收支 −1→−1 金\/分/);
    assert.equal(await page.$('[data-pv="staff+-base"]'), null, '无待命人力时不显示 ＋1 预览');
    await click('[data-act=staff][data-line=base][data-d="-1"]');
    assert.match(await pvText('staff+-base'), /＋1 人：手枪弹 24→48 发\/分 · 净收支 −1→−1 金\/分/, '点击后变为 24，预览反向');
    await click('[data-tab=crew]');
    assert.match(await pvText('captain-contract'), /开始代加工：手枪弹 24→0 发\/分 · 净收支 −1→\+3 金\/分/);
    assert.match(await pvText('recruit'), /招募 1 人：手枪弹 24→24 发\/分 · 净收支 −1→−2 金\/分/);
    await click('[data-act=captain-contract]');
    assert.match(await pvText('captain-idle'), /停止代加工：产量 0→0 发\/分 · 净收支 \+3→−1 金\/分/);
    await click('[data-tab=warehouse]');
    assert.match(await pvText('captain-line-base'), /队长停代加工、到此线：手枪弹 0→24 发\/分 · 净收支 \+3→−1 金\/分/);
  });

  await check('测试存档与正式存档分离', async () => {
    await click('[data-act=mode-play]');
    // 正式存档在测试期间按真实时间照常结算工资（1 人 1 金/分），但物资与进度不受测试影响
    assert.equal(await num('pistol1'), 12);
    assert.equal(await num('prof-pistol1'), 1);
    assert.equal(await num('workers'), 1);
    const m = await num('money');
    assert.ok(m <= 34 && m >= 30, '余额只因真实时间工资减少：' + m);
  });

  // ---------- 返工③：重开、取消、普通刷新（整个脚本使用全新的无头浏览器配置，与用户本机存档隔离） ----------
  const raw = (key) => page.evaluate((k) => localStorage.getItem(k), key);
  await check('重开取消与刷新保档', async () => {
    const before = JSON.parse(await raw('sprout-defense/save'));
    assert.ok(before, '正式存档存在');
    // 普通刷新：保档
    await page.reload();
    assert.equal(await num('pistol1'), 12, '刷新后仍是同一存档');
    // 点重开后取消：保档
    await click('[data-act=reset]');
    assert.match(await text(), /确定清除正式存档/);
    await click('[data-act=reset-no]');
    assert.equal(await num('pistol1'), 12);
    await page.reload();
    assert.equal(await num('pistol1'), 12, '取消后刷新仍保档');
    // 测试档里重开，不影响正式档
    await click('[data-act=mode-test]');
    await preset('A15');
    await click('[data-act=reset]');
    await click('[data-act=reset-yes]');
    assert.equal(await raw('sprout-defense/test-save'), null, '测试档已清除');
    await page.reload();
    assert.equal(await raw('sprout-defense/test-save'), null, '刷新（含 beforeunload 保存）后测试档未复活');
    await click('[data-act=mode-play]');
    assert.equal(await num('pistol1'), 12, '正式档不受测试档重开影响');
    // 确认重开正式档：清除后立即刷新、关闭再打开，都不能复活旧档
    await click('[data-act=reset]');
    await click('[data-act=reset-yes]');
    assert.equal(await raw('sprout-defense/save'), null);
    assert.ok(await page.$('[data-act=register]'), '回到注册页');
    await page.reload();
    assert.equal(await raw('sprout-defense/save'), null, '刷新后旧档未被 beforeunload 写回');
    assert.ok(await page.$('[data-act=register]'));
    await page.goto('about:blank');
    await delay(5_500); // 超过 5 秒自动保存周期
    await page.goto(url);
    assert.equal(await raw('sprout-defense/save'), null, '关闭再打开仍为新档');
    // 重开后新注册：从初始物资开始，旧进度不残留
    await click('[data-act=register]');
    assert.equal(await num('materials'), 2);
    assert.equal(await num('pistol1'), 0);
    assert.equal(await num('money'), 0);
    await page.reload();
    assert.equal(await num('materials'), 2, '新档刷新保留');
  });

  await page.screenshot({ path: `${shotDir}/final.png`, fullPage: true });
  if (errors.length) results.push('✖ 页面错误：' + JSON.stringify(errors));
} finally {
  await browser?.close();
}

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('✖')).length;
console.log(failed ? `SMOKE FAILED（${failed} 项）` : `SMOKE OK（${results.length} 项）· ${url}`);
process.exitCode = failed ? 1 : 0;
