// M1 仓库页浏览器冒烟：注册 → 队长制首批 → 刷新结算 → 领奖招人。
// 用法：先 `npx vite preview --port 4173`，再 `node scripts/smoke-m1.mjs http://localhost:4173/ out.png`
// 依赖全局安装的 puppeteer（不加入项目依赖）。
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

const require = createRequire(execSync('npm root -g').toString().trim() + '/');
const puppeteer = require('puppeteer');

const [url = 'http://localhost:4173/', shot = 'm1-smoke.png'] = process.argv.slice(2);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const executablePath =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await puppeteer.launch({ headless: true, executablePath });
const page = await browser.newPage();
await page.setViewport({ width: 1240, height: 900 });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
const click = async (sel) => {
  await page.click(sel);
  await wait(150);
};
const text = () => page.$eval('#app', (e) => e.innerText);
const fail = (msg) => {
  console.error('FAIL:', msg);
  process.exitCode = 1;
};

await page.goto(url);
await page.evaluate(() => localStorage.clear());
await page.reload();
await click('[data-act=register]');
await click('[data-act=captain-line][data-line=base]');
await click('[data-act=recipe][data-recipe=pistol1]');
await click('[data-act=toggle][data-line=base]');
await wait(1200);
let t = await text();
if (!t.includes('子弹原料 0')) fail('开工后应立即扣 2 份原料');
if (!t.includes('推进中')) fail('应显示工位推进中');

// 把存档的上次对账时间往回拨 31 秒，模拟时间流逝后刷新
await page.evaluate(() => {
  const k = 'sprout-defense/save';
  const s = JSON.parse(localStorage.getItem(k));
  s.lastRealMs -= 31_000;
  localStorage.setItem(k, JSON.stringify(s));
});
await page.reload();
await wait(500);
t = await text();
if (!t.includes('离开期间')) fail('应显示离线账单');
if (!/金币\s*40/.test(t)) fail('首批任务金应为 40');
if (!/手枪弹\s*12/.test(t)) fail('应入库 12 发');
await click('[data-act=close-offline]');

await page.reload(); // 立即再刷新：不得出现第二份账单或重复奖励
await wait(400);
t = await text();
if (t.includes('离开期间')) fail('立即刷新不应再出账单');
if (!/金币\s*40/.test(t)) fail('刷新后金币应仍为 40');

await click('[data-tab=crew]');
await click('[data-act=recruit]');
t = await text();
if (!/金币\s*34/.test(t)) fail('招募后金币应为 34');
if (!t.includes('普通人力 1/3')) fail('应有 1 名普通人力');

await click('[data-tab=warehouse]');
await page.screenshot({ path: shot, fullPage: true });
if (errors.length) fail('页面错误：' + JSON.stringify(errors));
console.log(process.exitCode ? 'SMOKE FAILED' : 'SMOKE OK');
await browser.close();
