// 本地单页版新档，真实鼠标操作，不接入用户浏览器配置。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { newGame } from '../src/core/state.ts';
import { SAVE_KEY } from '../src/core/save.ts';

const puppeteer = createRequire(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim() + '/')('puppeteer');
const browser = await puppeteer.launch({
  headless: true,
  pipe: true,
  args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-setuid-sandbox'],
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
const shot = name => page.screenshot({ path: `dist/${name}.jpg`, quality: 78 });
const click = async selector => {
  await page.waitForSelector(selector, {visible:true,timeout:5000});
  await page.evaluate(sel=>{
    const el = document.querySelector(sel);
    const r = el.getBoundingClientRect();
    if (r.top<0 || r.bottom>innerHeight-50) el.scrollIntoView({block:'center'});
  },selector);
  const pos = await page.evaluate(sel => {
    const el = document.querySelector(sel);
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return { x, y, hit: el.contains(document.elementFromPoint(x, y)), disabled: el.disabled };
  },selector);
  assert.ok(pos.hit && !pos.disabled, selector + JSON.stringify(pos));
  await page.mouse.click(pos.x, pos.y);
  await wait(180);
};
const w=Number(process.argv[3]||1366);
const next=async selector=>{
  await page.waitForSelector(selector+'.tour-target',{timeout:18000});
  console.log(selector,await page.$eval('.tour strong',el=>el.textContent));
  await click(selector+'.tour-target');
};
const receipt=async name=>{
  await page.waitForSelector('[data-receipt="'+name+'"]',{timeout:14000});
  await shot(name+w);
  await click(name==='wreck'?'[data-act=guide-return]':'[data-act=receipt-close]');
};
// 游戏定时重绘会替换节点。在同一帧查询并测量，避免读取已脱离文档的旧节点。
const geometry = () => page.evaluate(() => Array.from(document.querySelectorAll('.v17-slot.filled'), n => {
  const r = n.getBoundingClientRect();
  return [n.dataset.wsCell, r.left + scrollX, r.top + scrollY, r.width, r.height];
}));
const layoutSnapshot = () => page.evaluate((k) => {
  const saved = JSON.parse(localStorage.getItem(k) || '{}');
  const layout = saved.workshop?.layout || {};
  const nodes = Array.from(document.querySelectorAll('.v17-slot.filled')).map(n => {
    const r = n.getBoundingClientRect();
    return {
      cell: n.dataset.wsCell,
      type: layout[n.dataset.wsCell]?.type ?? '',
      dir: layout[n.dataset.wsCell]?.dir ?? 0,
      x: r.left + scrollX,
      y: r.top + scrollY,
      w: r.width,
      h: r.height,
    };
  }).sort((a, b) => a.cell.localeCompare(b.cell));
  const anchor = nodes.find(n => n.cell === '0,1') || nodes[0] || { x: 0, y: 0 };
  return {
    occupied: nodes.map(n => n.cell),
    devices: nodes.map(n => ({ cell: n.cell, type: n.type, dir: n.dir })),
    rel: nodes.map(n => ({
      cell: n.cell,
      dx: Math.round(n.x - anchor.x),
      dy: Math.round(n.y - anchor.y),
      w: Math.round(n.w),
      h: Math.round(n.h),
    })),
  };
}, SAVE_KEY);
try {
 await page.setViewport({width:w,height:w===1707?1230:w===1366?768:850});
 await page.goto(pathToFileURL(resolve(process.argv[2])).href);
 await click('[data-act=register]');
 await shot('intro'+w);
 await click('[data-act=guide-skip]');
 assert.equal(await page.$('.tour, .tour-shade'),null);
 await click('[data-act=guide-resume]');
 assert.ok(await page.$('.tour-shade:not([hidden])'));
 await next('[data-deck-hot=line]');
 assert.equal((await geometry()).length,0);
 await shot('empty'+w);
 let i=0;
 for(const id of ['0,3','0,2','0,1','1,1','2,1','3,1','4,1']){
   await next('[data-ws-cell="'+id+'"]');
   assert.equal((await geometry()).length,i);
   if(!i) await shot('picker'+w);
   await next('[data-ws-quick-place]');
   assert.equal((await geometry()).length,++i);
 }
 await shot('built'+w);
 await click('[data-ws-act=undo]');
 await next('[data-ws-cell="4,1"]');
 await next('[data-ws-quick-place]');
 await next('[data-ws-cell="2,1"]');
 await shot('press'+w);
 // 等首批完工后关闭机台浮层（避免 D2 避让逻辑隐藏顶部任务按钮的引导高亮）
 await page.waitForSelector('[data-k="task-claim-badge"]', { timeout: 18000 });
 if (await page.$('[data-ws-pop-close]')) await click('[data-ws-pop-close]');
 // 手动打开任务面板领取 40 金，刷新后校验不重复领取且徽标消失
 await next('[data-act="open-tasks"]');
 const moneyBeforeClaim = await page.evaluate(k => JSON.parse(localStorage.getItem(k)).money, SAVE_KEY);
 await click('[data-act="claim-first-ammo"]');
 const moneyAfterClaim = await page.evaluate(k => JSON.parse(localStorage.getItem(k)).money, SAVE_KEY);
 assert.equal(moneyAfterClaim - moneyBeforeClaim, 40, '领取首批弹药任务应恰好增加 40 金');
 assert.equal(await page.$('[data-k="task-claim-badge"]'), null, '领取后任务徽标应消失');
 await click('[data-act="close-tasks"]');
 await page.reload();
 await wait(320);
 if (await page.$('[data-act=close-offline]')) await click('[data-act=close-offline]');
 const moneyAfterReload = await page.evaluate(k => JSON.parse(localStorage.getItem(k)).money, SAVE_KEY);
 assert.equal(moneyAfterReload, moneyAfterClaim, '刷新后不得重复领取 40 金');
 assert.equal(await page.$('[data-k="task-claim-badge"]'), null, '刷新后任务徽标仍应保持消失');
 await click('[data-deck-hot=line]');
 // 逐台勾选自动买料与自动卖弹（替代已移除的引导一键全开）
 await next('[data-ws-cell="2,1"]');
 await next('[data-press-auto-buy="2,1"]');
 await next('[data-press-auto-sell="2,1"]');
 const press21State = await page.evaluate(k => JSON.parse(localStorage.getItem(k)).workshop.layout['2,1'], SAVE_KEY);
 assert.equal(press21State.autoBuyMaterials, true);
 assert.equal(press21State.autoSellAmmo, true);
 if (await page.$('[data-ws-pop-close]')) await click('[data-ws-pop-close]');
 await next('[data-act=recruit]');
 // ARK-27-1224-02: 先经甲板进入真实整备台看清图纸/金币缺口，再从整备台跳转至近海漂浮残骸
 await next('[data-act=go-deck]');
 await next('[data-deck-hot=workbench]');
 await shot('bench-gap'+w);
 await next('[data-act=go-wreck]');
 await shot('chart'+w);
 await next('[data-act=select-tile]');
 await next('[data-act=open-dispatch-modal]');
 await shot('prep'+w);
 await next('[data-act=choose-crew]');
 await next('[data-gun=pistol]');
 await shot('load'+w);
 await next('[data-act=load-mag]');
 await next('[data-act=confirm-dispatch]');
 await shot('sea'+w);
 await page.waitForSelector('[data-act=open-case]',{timeout:15000});
 await shot('case'+w);
 await click('[data-act=open-case]');
 await page.waitForSelector('[data-act=guide-return]');
 assert.equal((await page.$$('[data-found]')).length,5);
 await receipt('wreck');
 await next('[data-deck-hot=workbench]');
 await shot('bench'+w);
 for (const [action,name] of [['research','research'],['deploy','deploy'],['dismantle-scrap','scrap'],['repair-ak47','rifle']]){
  await next('[data-act=wb-'+action+']');await receipt(name);
 }
 await shot('before'+w);
 const beforeSnap=await layoutSnapshot();
 await next('[data-ws-act=expand]');
 await shot('preview'+w);
 assert.equal((await page.$$('.bay-map .extra')).length,8);
 await click('[data-act=cancel-bay]');
 assert.equal((await page.$$('.v17-slot')).length,24);
 await next('[data-ws-act=expand]');
 await click('[data-ws-act=expand-confirm]');
 await receipt('expand');
 await shot('after'+w);
 const afterSnap=await layoutSnapshot();
 console.log('layout-check', { before: beforeSnap.occupied, after: afterSnap.occupied });
 assert.deepEqual(afterSnap.occupied, beforeSnap.occupied, '扩舱居中后已占格集合必须一致');
 assert.deepEqual(afterSnap.devices, beforeSnap.devices, '扩舱居中后设备放置与朝向必须一致');
 assert.deepEqual(afterSnap.rel, beforeSnap.rel, '扩舱居中后设备相对坐标与尺寸必须一致');
 assert.equal(await page.$$eval('.new-bay',els=>els.length),0);
 // ARK-27-1224-02: 统一任务框替代常驻顶部任务条；扩舱后结束引导前实际打开任务框，校验红点亮起→打开后清除与下一步真实目标展示
 assert.ok(await page.$('[data-k="task-red-dot"]'), '扩舱解锁新任务后，任务按钮应亮红点');
 await click('[data-act=open-tasks]');
 await page.waitForSelector('[data-k="task-panel"]');
 assert.equal(await page.$('[data-k="task-red-dot"]'), null, '打开任务框后红点应已清除');
 assert.equal(await page.evaluate(k => JSON.parse(localStorage.getItem(k)).flags.taskBoxOpenedOnce, SAVE_KEY), true, '任务框应记录已打开一次');
 assert.ok(await page.$('[data-k="task-panel"] [data-act=go-salvage]'), '任务框应提供近海据点直达入口');
 await click('[data-act=close-tasks]');
 // 校验扩舱 8x4 四角格子均可真实点击
 for (const corner of ['0,0', '7,0', '0,3', '7,3']) {
  await click(`[data-ws-cell="${corner}"]`);
  if (corner === '7,3') {
   await shot('freemenu'+w);
   assert.equal(await page.$$eval('.ws-quick-btn img',imgs=>imgs.filter(i=>i.width>60||i.height>60).length),0);
  }
  if (await page.$('[data-ws-pop-close]')) await click('[data-ws-pop-close]');
 }
 await click('[data-act=open-tasks]');
 await click('[data-k="task-panel"] [data-act=go-salvage]');
 await click('[data-act=open-dispatch-modal]');
 await click('[data-act=choose-crew]');
 await click('[data-gun=ak47]');
 await click('[data-gun=pistol]');
 await click('[data-act=load-mag]');
 await click('[data-act=release-crew]');
 assert.ok(await page.$('[data-act=confirm-dispatch]:disabled'));
 await page.reload();
 await wait(320);
 if (await page.$('[data-act=close-offline]')) await click('[data-act=close-offline]');
 await click('[data-deck-hot=line]');
 const reloadedSnap=await layoutSnapshot();
 assert.deepEqual(reloadedSnap.occupied, beforeSnap.occupied, '刷新后已占格集合必须一致');
 assert.deepEqual(reloadedSnap.devices, beforeSnap.devices, '刷新后设备放置与朝向必须一致');
 assert.deepEqual(reloadedSnap.rel, beforeSnap.rel, '刷新后设备相对坐标与尺寸必须一致');
 assert.deepEqual(errors,[]);
  const s = newGame(Date.now()-6000);
  s.workshop.active=true;
  s.money=205023;
  s.flags.firstAmmoTaskPaid=true;
  s.proficiency.pistol1=400;
  s.workers=4;
  s.materials=0;
  s.flags.guideSkipped=true;
  Object.assign(s.workshop.layout['2,1'],{autoBuyMaterials:true,autoSellAmmo:true,staff:3});
  s.workshop.layout['0,1'].staff=2;
  await page.goto('about:blank');
  await page.evaluateOnNewDocument((k,s)=>localStorage.setItem(k, JSON.stringify(s)), SAVE_KEY,s);
  await page.goto(pathToFileURL(resolve(process.argv[2])).href);
  await page.waitForSelector('[data-k=offline-bill]', {timeout:3000});
  await shot('tour-bill'+w);
  assert.equal(await page.$$eval('.off-card',els=>els.length),2);
  assert.ok(await page.$('.off-modal details'));
  assert.ok(await page.$('[data-k=cash-lines]'));
  assert.equal(await page.$('.off-card :is(details,table,ul)'),null);
  await click('.off-more summary');
  await wait(500);
  assert.ok(await page.$('.off-more[open]'));
  await click('.off-more summary');
  await click('[data-act=close-offline]');
  await click('[data-deck-hot=line]');
  await wait(1300);
  await shot('tour-line'+w);
  assert.equal(await page.$('.ws-prog,.v17-alert-tag,[data-k=ws-fixed-flow]'),null);
  assert.match(await page.$eval('.v17-hint-desc',e=>e.innerText),/1.88.*1.24.*12 发/);
  assert.deepEqual(errors,[]);
  const duo = newGame(Date.now());
  duo.workshop.active = true;
  duo.workshop.layout = {};
  duo.flags.guideSkipped=true;
  duo.workers=2;
  duo.rifles=1;
  duo.ammo.pistol1=12;
  duo.ammo.rifle1=24;
  duo.money=75;
  await page.evaluateOnNewDocument((k,s)=>localStorage.setItem(k,JSON.stringify(s)), SAVE_KEY,duo);
  await page.goto(pathToFileURL(resolve(process.argv[2])).href);
  await click('[data-tab=region]');
  await click('[data-act=select-tile][data-tile="2,1"]');
  await click('[data-act=open-dispatch-modal]');
  await click('[data-act=choose-crew]');
  await click('[data-gun=pistol]');
  await click('[data-act=load-mag]');
  await click('[data-act=choose-crew]');
  assert.ok(await page.$('[data-gun=pistol]:disabled'));
  await click('[data-gun=ak47]');
  await click('[data-act=load-mag]');
  await click('[data-act=load-mag]');
  await click('[data-act=seat][data-index="0"]');
  await click('[data-act=unload]');
  assert.ok(await page.$('[data-act=confirm-dispatch]:disabled'));
  await click('[data-act=load-mag]');
  await shot('squad'+w);
  await click('[data-act=confirm-dispatch]');
  const dispatched = await page.evaluate(k=>JSON.parse(localStorage.getItem(k)).expedition.snapshot.squad,SAVE_KEY);
  assert.deepEqual(dispatched,[{weapon:'pistol',ammo:12},{weapon:'ak47',ammo:24}]);
  await page.waitForSelector('[data-receipt=find] [data-act=open-case]',{timeout:16000});
  await click('[data-act=open-case]');
  await page.waitForSelector('[data-act=close-cargo]');
  assert.deepEqual(await page.$$eval('[data-found]',nodes=>nodes.map(n=>n.dataset.found)),['materials']);
  await click('[data-act=close-cargo]');
  assert.deepEqual(errors,[]);
  const old = newGame(Date.now());
  old.workshop.active = true;
  old.flags.guideSkipped = true;
  old.flags.firstAmmoTaskPaid = true;
  old.workers = 1;
  old.money = 50;
  old.ammo.pistol1 = 12;
  old.loadoutPresets = old.loadoutPresets.filter(p => p.id !== 'preset-pistol');
  await page.evaluateOnNewDocument((k,s)=>localStorage.setItem(k, JSON.stringify(s)), SAVE_KEY,old);
  await page.goto(pathToFileURL(resolve(process.argv[2])).href);
  await click('[data-tab=region]');
  await click('[data-act=select-tile][data-tile="2,2"]');
  await click('[data-act=open-dispatch-modal]');
  await click('[data-act=choose-crew]');
  await click('[data-gun=pistol]');
  await click('[data-act=load-mag]');
  await click('[data-act=confirm-dispatch]');
  await page.waitForSelector('[data-k=expedition-active]', {timeout:3000});
  assert.deepEqual(errors,[]);
  // 双线逐台自动买卖隔离校验：切换 (2,0) 不得影响 (2,1)
  const iso = newGame(Date.now());
  iso.workshop.active = true;
  iso.flags.guideSkipped = true;
  iso.flags.firstAmmoTaskPaid = true;
  iso.learned.rifle1 = true;
  iso.money = 1000;
  iso.materials = 0;
  iso.workers = 2;
  iso.workshop.layout['1,1'] = { type: 'splitter', dir: 0 };
  iso.workshop.layout['1,0'] = { type: 'belt', dir: 0 };
  iso.workshop.layout['2,0'] = { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, autoBuyMaterials: false, autoSellAmmo: false };
  iso.workshop.layout['3,0'] = { type: 'belt', dir: 0 };
  iso.workshop.layout['4,0'] = { type: 'bin', dir: 0 };
  iso.workshop.layout['2,1'] = { type: 'press', dir: 0, recipe: 'rifle1', staff: 1, autoBuyMaterials: false, autoSellAmmo: false };
  await page.evaluateOnNewDocument((k,s)=>localStorage.setItem(k, JSON.stringify(s)), SAVE_KEY, iso);
  await page.goto(pathToFileURL(resolve(process.argv[2])).href);
  await click('[data-deck-hot=line]');
  await click('[data-ws-cell="2,0"]');
  await click('[data-press-auto-buy="2,0"]');
  await click('[data-press-auto-sell="2,0"]');
  const isoSaved = await page.evaluate(k => JSON.parse(localStorage.getItem(k)).workshop.layout, SAVE_KEY);
  assert.equal(isoSaved['2,0'].autoBuyMaterials, true, '(2,0) 自动买料应已开启');
  assert.equal(isoSaved['2,0'].autoSellAmmo, true, '(2,0) 自动卖弹应已开启');
  assert.equal(isoSaved['2,1'].autoBuyMaterials, false, '双线隔离：(2,1) 自动买料不得被连带开启');
  assert.equal(isoSaved['2,1'].autoSellAmmo, false, '双线隔离：(2,1) 自动卖弹不得被连带开启');
  assert.deepEqual(errors,[]);
  console.log('引导、手动领奖、双线隔离、扩舱居中与四角可点、账单、产线和旧档首航均通过');
} catch (err) {
  await shot('tour-fail'+w);
  console.error(await page.evaluate(()=>document.querySelector('.tour')?.innerText),errors);
  throw err;
} finally { await browser.close(); }
