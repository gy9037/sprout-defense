// M1+M2+M3 浏览器冒烟验收：直接以 file:// 打开自包含试玩文件，
// 验证零外部请求、定制美术加载、M1/M2 回归、Phaser 3 2.5D 战场真实键鼠操控（A07/A08/A09）、
// 资源点周期产出（A10）与普通探索点测试配额（A11）。
// 用法：npm run smoke:m3；或 node scripts/smoke-m3.mjs [HTML路径] [截图目录]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const puppeteer = createRequire(globalRoot + '/')('puppeteer');
const [file = 'docs/previews/末世方舟-M3试玩.html', shotDir = 'dist/smoke-m3'] = process.argv.slice(2);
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
    await page.locator(sel).click();
    await delay(90);
  };
  const ff = async (ms) => click(`[data-act=ff][data-ms="${ms}"]`);
  const preset = async (id) => {
    await click(`[data-act=preset][data-id=${id}]`);
  };
  const inspectBattle = () => page.evaluate(() => window.__battleInspect?.() ?? null);

  // 把战场格坐标 (gx, gy) 转成视口像素坐标（基于 24×12 网格）
  const gridToPage = async (gx, gy) => {
    await page.$eval('#battle-host', (el) => el.scrollIntoView({ behavior: 'instant', block: 'start' }));
    const box = await page.$eval('#battle-canvas canvas', (c) => {
      const r = c.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    return {
      x: box.x + (gx / 24) * box.w,
      y: box.y + (gy / 12) * box.h,
    };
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
  assert.equal(await page.$eval('h1', (el) => el.textContent.trim()), '末世方舟');
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  // ---------- 1. M1/M2 快速回归 + 定制美术图标验证 ----------
  await check('M3-01-新档与定制美术零外链', async () => {
    await click('[data-act=register]');
    const t = await text();
    assert.match(t, /版本 0\.1\.0-m3/);
    assert.match(t, /子弹原料\s*2/);
    await click('[data-tab=region]');
    const imgStats = await page.$$eval('#app img.slot-icon', (imgs) =>
      imgs.map((img) => ({ alt: img.alt, complete: img.complete, w: img.naturalWidth, srcPrefix: img.src.slice(0, 11) })),
    );
    assert.ok(imgStats.length >= 4, `区域图应渲染定制美术图标，实际 ${imgStats.length}`);
    for (const im of imgStats) {
      assert.ok(im.complete && im.w > 0, `图标加载失败：${im.alt}`);
      assert.equal(im.srcPrefix, 'data:image/', `图标应为内联 data URI：${im.alt}`);
    }
    assert.equal(externalReqs.length, 0, `单文件不应发出任何外部请求：${externalReqs.join(', ')}`);
  });

  // 切入验收测试存档
  await click('[data-act=mode-test]');
  assert.match(await text(), /验收测试存档/);

  // ---------- 2. M2 回归：A18 教学保护 + 整备台动态徽章 ----------
  await check('M3-02-M2回归-A18与整备台徽章', async () => {
    await preset('A18');
    assert.ok(await page.$('[data-k=a18-banner]'), '显示教学保护提示');
    await click('[data-act=wb-dismantle-ak47]');
    assert.equal(await num('damaged-ak47'), 1);
    assert.match(await text(), /已部署（机械师 Ⅱ 级/);
  });

  // ---------- 3. M3 A07：Phaser 3 2.5D 战场挂载与真实键鼠操控 ----------
  await check('M3-03-A07-Phaser战场键鼠操控与编组', async () => {
    await preset('A07');
    await click('[data-tab=region]');
    await click('[data-act=select-tile][data-tile="3,2"]');
    await click('[data-act=squad-pair]');
    await click('[data-act=dispatch]');

    await page.waitForSelector('#battle-canvas canvas');
    await delay(400);
    const canvasBox = await page.$eval('#battle-canvas canvas', (c) => {
      const r = c.getBoundingClientRect();
      return { w: r.width, h: r.height };
    });
    assert.ok(canvasBox.w >= 400 && canvasBox.h >= 200, `Phaser canvas 尺寸异常：${JSON.stringify(canvasBox)}`);

    let b = await inspectBattle();
    assert.ok(b && b.units.length === 2, '进入战场后应有 2 名单位');

    // 左键单选 1 号单位
    const u0Pos = await gridToPage(b.units[0].x, b.units[0].y);
    await page.mouse.click(u0Pos.x, u0Pos.y, { button: 'left' });
    await delay(120);
    b = await inspectBattle();
    assert.deepEqual(b.selectedIds, ['u1'], '左键单选应只选中 u1');

    // Ctrl+1 保存编组 1（仅 u1）
    await page.keyboard.down('Control');
    await page.keyboard.press('Digit1');
    await page.keyboard.up('Control');
    await delay(100);

    // 左键拖框多选全部 2 名单位
    const pStart = await gridToPage(1.0, 2.0);
    const pEnd = await gridToPage(6.0, 10.0);
    await page.mouse.move(pStart.x, pStart.y);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(pEnd.x, pEnd.y, { steps: 8 });
    await page.mouse.up({ button: 'left' });
    await delay(120);
    b = await inspectBattle();
    assert.equal(b.selectedIds.length, 2, `拖框应多选 2 名单位，实际 ${JSON.stringify(b.selectedIds)}`);

    // Ctrl+2 保存双人编组，按 1 召回 u1，再按 2 召回双人
    await page.keyboard.down('Control');
    await page.keyboard.press('Digit2');
    await page.keyboard.up('Control');
    await delay(100);
    await page.keyboard.press('Digit1');
    await delay(100);
    b = await inspectBattle();
    assert.deepEqual(b.selectedIds, ['u1'], '按 1 应召回编组 1（仅 u1）');
    await page.keyboard.press('Digit2');
    await delay(100);
    b = await inspectBattle();
    assert.equal(b.selectedIds.length, 2, '按 2 应召回编组 2（双人）');

    // 右键地面下达移动指令（上方通道绕过货棚）
    const wpTop = await gridToPage(12.0, 2.3);
    const beforeX = b.units[0].x;
    await page.mouse.click(wpTop.x, wpTop.y, { button: 'right' });
    await delay(800);
    b = await inspectBattle();
    assert.ok(b.units[0].x > beforeX + 0.5, `右键移动后单位应向右推进（${beforeX.toFixed(2)} → ${b.units[0].x.toFixed(2)}）`);
  });

  // ---------- 4. M3 A08：进圈刷怪、占领 20 秒胜利与机械师 Ⅱ→Ⅲ ----------
  await check('M3-04-A08-占领圈刷怪与20秒占领胜利', async () => {
    // 沿上方路径右键进占领圈
    const circlePt = await gridToPage(19.5, 5.5);
    await page.mouse.click(circlePt.x, circlePt.y, { button: 'right' });
    // 用测试推进 10 秒让部队到达圈内并触发第 1 波
    await click('[data-battle-act=step-10s]');
    await delay(150);
    let b = await inspectBattle();
    assert.ok(b, '仍在战场中');
    assert.equal(b.wave1Spawned, true, '首次入圈应触发第 1 波 2 只变异怪');
    assert.ok(b.enemies.length >= 2, `第 1 波至少生成 2 只怪，实际 ${b.enemies.length}`);

    // 拍一张 2.5D 实战交火特写截图供目视检查
    await page.screenshot({ path: `${shotDir}/battle-25d-combat.png`, fullPage: false });

    // 继续右键保持在圈内并推进，直到占领 100% 胜利
    let settled = false;
    for (let i = 0; i < 6; i++) {
      if (await page.$('[data-k=battle-settlement]')) {
        settled = true;
        break;
      }
      const bNow = await inspectBattle();
      if (!bNow) {
        settled = Boolean(await page.$('[data-k=battle-settlement]'));
        break;
      }
      // 保持双人在圈内并优先集火存活敌人
      const aliveEnemy = bNow.enemies.find((e) => e.alive);
      if (aliveEnemy) {
        const ep = await gridToPage(aliveEnemy.x, aliveEnemy.y);
        await page.mouse.click(ep.x, ep.y, { button: 'right' });
        await delay(80);
      }
      await click('[data-battle-act=step-10s]');
      await delay(150);
    }
    assert.ok(settled, '应完成 20 秒占领并弹出结算弹窗');
    const modalText = await page.$eval('[data-k=battle-settlement]', (e) => e.innerText);
    assert.match(modalText, /占领胜利/);
    assert.match(modalText, /机械师等级升至 Ⅲ/);
    assert.match(modalText, /已占领/);
    await click('[data-act=close-settlement]');
    assert.equal(await num('worker-cap'), 7, '首次占领后普通人力上限应升至 7');
  });

  // ---------- 5. M3 A09：8 秒撤退结算 + 中途刷新恢复战前快照 ----------
  await check('M3-05-A09-撤退与中途刷新恢复战前快照', async () => {
    // 子场景 1：请求撤退（8 秒倒计时 → 完成撤退，不占点）
    await preset('A09');
    await click('[data-tab=region]');
    await click('[data-act=select-tile][data-tile="3,2"]');
    await click('[data-act=squad-pair]');
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');

    await click('[data-battle-act=retreat]');
    assert.match(await hudText(), /撤离倒计时/);
    await click('[data-battle-act=step-10s]');
    await page.waitForSelector('[data-k=battle-settlement]');
    const retreatModal = await page.$eval('[data-k=battle-settlement]', (e) => e.innerText);
    assert.match(retreatModal, /完成撤退/);
    assert.match(retreatModal, /未取得控制权/);
    await click('[data-act=close-settlement]');
    assert.equal(await num('workers'), 2);
    assert.equal(await num('pistols'), 1);
    assert.equal(await num('rifles'), 1);

    // 子场景 2：中途刷新页面 → 恢复战前快照，不回滚整备台与首探
    await click('[data-tab=region]');
    await click('[data-act=select-tile][data-tile="3,2"]');
    await click('[data-act=squad-pair]');
    await click('[data-act=dispatch]');
    await page.waitForSelector('#battle-canvas canvas');
    assert.equal(await num('pistols'), 0, '开战中装备应处于出征占用状态');

    await page.reload();
    await delay(250);
    assert.equal(await page.$('#battle-canvas canvas'), null, '刷新后应退出未结算战场');
    assert.equal(await num('workers'), 2, '刷新恢复战前 2 名队员');
    assert.equal(await num('pistols'), 1, '刷新恢复战前 1 把手枪');
    assert.equal(await num('rifles'), 1, '刷新恢复战前 1 把 AK-47');
    assert.equal(await num('pistol1'), 12, '刷新恢复战前 12 发手枪弹');
    assert.equal(await num('rifle1'), 12, '刷新恢复战前 12 发步枪弹');
  });

  // ---------- 6. M3 A10：占领后每分钟自动入仓 3 份原料并立即投产 ----------
  await check('M3-06-A10-资源点周期产出与刷新不重发', async () => {
    await preset('A10');
    assert.equal(await num('materials'), 0);
    await ff(60000);
    // 产出的 3 份原料应立即被一级步枪弹开工消耗（基础线进入推进中）
    const t = await text();
    assert.match(t, /推进中|待移交/);
    assert.equal(await num('materials'), 0, '3 份周期原料已被步枪弹新批立即领用');
    // 关停产线再快进 1 分钟，仓库应直接看到 +3 原料
    await click('[data-act=toggle][data-line=base]');
    await ff(60000);
    assert.equal(await num('materials'), 3, '每满 1 分钟自动入仓 3 份子弹原料');
    await page.reload();
    await delay(200);
    assert.equal(await num('materials'), 3, '刷新后不重复发放周期原料');
  });

  // ---------- 7. M3 A11：普通探索点测试用分品级配额 ----------
  await check('M3-07-A11-普通探索点测试配额消耗与关闭', async () => {
    await preset('A11');
    await click('[data-tab=region]');
    await click('[data-act=select-tile][data-tile="2,1"]');
    assert.match(await text(), /测试用配额/);

    // 第 1 次：仅得资源（+2 原料），不扣道具配额
    await click('[data-act=dispatch]');
    await ff(8000);
    assert.equal(await num('materials'), 2, '首次探索仅得 2 份原料');
    assert.equal(await num('quota-total'), 3, '仅得资源不扣道具配额');

    // 第 2、3、4 次：依次扣完普通×2 + 精良×1，然后关闭
    for (let i = 0; i < 3; i++) {
      await click('[data-act=dispatch]');
      await ff(8000);
    }
    const afterText = await text();
    assert.equal(await num('quota-total'), 0, '所有品级配额归零');
    assert.match(afterText, /已关闭/, '配额归零后该探索点关闭');
    assert.ok(await page.$('[data-act=dispatch][disabled]'), '关闭后不可再派遣');
  });

  if (errors.length) results.push('✖ 页面错误：' + JSON.stringify(errors));
  if (externalReqs.length) results.push('✖ 外部请求：' + JSON.stringify(externalReqs));
} finally {
  await browser?.close();
}

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('✖')).length;
console.log(failed ? `SMOKE M3 FAILED（${failed} 项）` : `SMOKE M3 OK（${results.length} 项）· ${url}`);
process.exitCode = failed ? 1 : 0;
