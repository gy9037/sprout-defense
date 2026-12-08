// npm run smoke:m1 builds and serves the game. An existing URL and screenshot
// path can also be supplied directly: node scripts/smoke-m1.mjs URL PATH.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { preview } from 'vite';

const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const puppeteer = createRequire(globalRoot + '/')('puppeteer');
const [providedUrl, screenshot = 'dist/m1-warehouse-smoke.png'] = process.argv.slice(2);
let server;
let browser;
try {
  if (!providedUrl) {
    server = await preview({ preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  }
  const url = providedUrl ?? ('http://127.0.0.1:' + server.httpServer.address().port + '/');
  browser = await puppeteer.launch({
    headless: true,
    pipe: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1240, height: 900 });
  const errors = [];
  page.on('pageerror', error => {
    errors.push(error.message);
    console.error('浏览器脚本错误:', error.message);
  });
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const text = () => page.$eval('#app', element => element.innerText);
  const click = selector => page.locator(selector).click();
  await page.goto(url);
  await click('[data-act=register]');
  await click('[data-act=captain-line][data-line=base]');
  await click('[data-act=recipe][data-recipe=pistol1]');
  await click('[data-act=toggle][data-line=base]');
  await page.waitForFunction(() => document.querySelector('#app').innerText.includes('推进中'));
  assert.match(await text(), /子弹原料\s*0/, '开工扣料');

  // Unloading saves the live game. Wait outside the game so re-entry exercises
  // the same elapsed-time calculation as a player returning after one batch.
  await page.goto('about:blank');
  await delay(31_000);
  await page.goto(url);
  await page.waitForSelector('[data-act=close-offline]');
  assert.match(await text(), /金币\s*40/, '首批奖励');
  assert.match(await text(), /手枪弹\s*12/, '首批入库');
  await click('[data-act=close-offline]');
  await page.reload();
  assert.doesNotMatch(await text(), /离开期间/, '立即刷新不能再次弹出账单');
  assert.match(await text(), /金币\s*40/, '刷新后奖励不重复');
  await click('[data-tab=crew]');
  await click('[data-act=recruit]');
  assert.match(await text(), /金币\s*34/, '招募扣费');
  assert.match(await text(), /普通人力 1\/3/, '招募入队');
  await click('[data-tab=warehouse]');
  await page.screenshot({ path: screenshot, fullPage: true });
  assert.deepEqual(errors, [], '浏览器报错');
  console.log('SMOKE OK · 首批 12 发、40 金，刷新不重复，招募后 34 金。截图 ' + screenshot);
} finally {
  try { await browser?.close(); }
  finally { if (server) await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve())); }
}
