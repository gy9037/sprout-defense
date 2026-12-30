import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { emptyReport, type Report } from '../src/core/report.ts';

function extractOfflineRenderer() {
  const src = fs.readFileSync('src/main.ts', 'utf8');
  const billStart = src.indexOf('function fmtOfflineDuration(ms: number): string');
  const billEnd = src.indexOf('// ---------- 事件 ----------', billStart);
  assert.ok(billStart > 0 && billEnd > billStart, '必须能定位 billDetails 与 offlineView');

  const snippet = src
    .slice(billStart, billEnd)
    .replace(/: Report/g, '')
    .replace(/: string\[\]/g, '')
    .replace(/: Array<\{[^}]+\}>/g, '')
    .replace(/ as const/g, '')
    .replace(/\): string/g, ')')
    .replace(/\(ms: number\)/g, '(ms)')
    .replace(/const esc = .*?;/g, '');

  const fmtNum = (n: number): string => Math.round(n).toLocaleString('en-US');
  const fmtSigned = (n: number): string => (n > 0 ? `+${fmtNum(n)}` : n < 0 ? `−${fmtNum(-n)}` : '0');
  const esc = (s: string): string =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const ctx = vm.createContext({ fmtNum, fmtSigned, esc });
  vm.runInContext(snippet, ctx);
  return {
    offlineView: ctx.offlineView as (r: Report) => string,
    billDetails: ctx.billDetails as (r: Report) => string,
  };
}

function makeReport(overrides: Partial<Report>): Report {
  return { ...emptyReport(), rawGapMs: 600_000, elapsedMs: 600_000, ...overrides };
}

test('ARK-21-1: 正常盈利 288/156 → 左卡 +132 金，删去余额变动整行，明细默认折叠且未付欠薪不算已付', () => {
  const { offlineView } = extractOfflineRenderer();
  const r = makeReport({
    startMoney: 100,
    endMoney: 232,
    autoSoldIncome: 200,
    autoSoldBatches: { pistol1: 1, rifle1: 0 },
    contractIncome: 88,
    contractsCompleted: 2,
    income: 288,
    autoSpentMoney: 100,
    autoBoughtMaterials: 20,
    wagesDue: 80,
    wagesPaid: 56,
    debtAdded: 24,
    ammoProduced: { pistol1: 24, rifle1: 0 },
    batchesCompleted: 2,
  });
  const html = offlineView(r);
  assert.match(html, /<span>金币收支<\/span><b[^>]*data-k="off-net-gold">\+132 金<\/b>/);
  assert.doesNotMatch(html, /余额变动/);
  assert.doesNotMatch(html, /off-balance-line/);
  assert.match(html, /<details class="off-more">/);
  assert.doesNotMatch(html, /<details class="off-more" open/);
  assert.match(html, /新增欠薪 24 金/);
  assert.ok(html.indexOf('off-alerts') < html.indexOf('<details class="off-more">'), '欠薪警示须在折叠栏外直接可见');
  assert.match(html, /雇佣工资实付.*−56 金/s);
});

test('ARK-21-2: 亏损显示 −24 金、持平显示 0 金，冻结时不把模拟数当已实现收入', () => {
  const { offlineView } = extractOfflineRenderer();
  const loss = makeReport({
    startMoney: 100,
    endMoney: 76,
    contractIncome: 16,
    income: 16,
    wagesDue: 40,
    wagesPaid: 40,
  });
  assert.match(offlineView(loss), /data-k="off-net-gold">−24 金<\/b>/);

  const even = makeReport({
    startMoney: 100,
    endMoney: 100,
    contractIncome: 40,
    income: 40,
    wagesDue: 40,
    wagesPaid: 40,
  });
  assert.match(offlineView(even), /data-k="off-net-gold">0 金<\/b>/);

  const frozen = makeReport({
    offlineFrozenForLoss: true,
    autoSoldIncome: 500,
    ammoProduced: { pistol1: 60, rifle1: 0 },
    stopReasons: ['预计每分钟净亏 2 金'],
  });
  const frozenHtml = offlineView(frozen);
  assert.match(frozenHtml, /data-k="off-net-gold">0 金<\/b>/);
  assert.match(frozenHtml, /data-k="off-ammo-total">0 发<\/b>/);
  assert.match(frozenHtml, /data-k="offline-frozen-msg"/);
  assert.match(frozenHtml, /预计每分钟净亏 2 金/);
  assert.doesNotMatch(frozenHtml, /\+500 金/);
  assert.doesNotMatch(frozenHtml, /60 发/);
});

test('ARK-21-3: 零产时右卡显示 0 发', () => {
  const { offlineView } = extractOfflineRenderer();
  const r = makeReport({
    startMoney: 50,
    endMoney: 50,
    ammoProduced: { pistol1: 0, rifle1: 0 },
    materialsGained: 10,
  });
  assert.match(offlineView(r), /<span>弹药产量<\/span><b[^>]*data-k="off-ammo-total">0 发<\/b>/);
});

test('ARK-21-4: 自动卖弹 60+48=108 发卖 24 发，右卡仍显示 108 发（不含原有库存/购入/战利品）', () => {
  const { offlineView } = extractOfflineRenderer();
  const r = makeReport({
    startMoney: 100,
    endMoney: 180,
    startAmmo: { pistol1: 200, rifle1: 100 },
    endAmmo: { pistol1: 236, rifle1: 148 },
    ammoProduced: { pistol1: 60, rifle1: 48 },
    autoSoldRounds: { pistol1: 24, rifle1: 0 },
    autoSoldBatches: { pistol1: 2, rifle1: 0 },
    autoSoldIncome: 80,
    income: 80,
    materialsGained: 50,
    batchesCompleted: 9,
  });
  const html = offlineView(r);
  assert.match(html, /<span>弹药产量<\/span><b[^>]*data-k="off-ammo-total">108 发<\/b>/);
  assert.match(html, /一级手枪弹[\s\S]*\+60 发[\s\S]*−24 发/);
  assert.match(html, /一级步枪弹[\s\S]*\+48 发[\s\S]*−0 发/);
});

test('ARK-21-5: 据点补给来源行在折叠栏内唯一保留一次，不在折叠栏外提前出现', () => {
  const { offlineView } = extractOfflineRenderer();
  const r = makeReport({
    startMoney: 1000,
    endMoney: 40,
    wagesDue: 960,
    wagesPaid: 960,
    resourceMaterialsGained: 1440,
    materialsGained: 1440,
    resourceMoneyGained: 0,
  });
  const html = offlineView(r);
  const detailsIdx = html.indexOf('<details class="off-more">');
  assert.ok(detailsIdx > 0);
  const outside = html.slice(0, detailsIdx);
  const inside = html.slice(detailsIdx);
  assert.doesNotMatch(outside, /data-k="off-rp-summary"/);
  assert.equal((inside.match(/data-k="off-rp-summary"/g) ?? []).length, 1);
  assert.match(inside, /原料 \+1,440 份/);
});

test('ARK-21-6: 展开明细不重复输出同因停工原因，保留独立欠薪提示与返回时各台状态', () => {
  const { offlineView } = extractOfflineRenderer();
  const stopMsg = '加工台 (C1、C2)：返回时缺料（自动买料：关），停开新批';
  const r = makeReport({
    startMoney: 10,
    endMoney: 11,
    contractIncome: 25,
    income: 25,
    wagesDue: 32,
    wagesPaid: 24,
    debtAdded: 8,
    dismissedIdle: 1,
    dismissedProduction: 2,
    ammoProduced: { pistol1: 24, rifle1: 0 },
    batchesCompleted: 2,
    stopReasons: [stopMsg, stopMsg],
    pressReturnStatuses: [
      { cellId: 'c1', coord: 'C1', recipe: 'pistol1', autoBuyMaterials: false, state: 'short_no_autobuy' },
      { cellId: 'c2', coord: 'C2', recipe: 'pistol1', autoBuyMaterials: false, state: 'short_no_autobuy' },
    ],
  });
  const html = offlineView(r);
  const detailsIdx = html.indexOf('<details class="off-more">');
  assert.ok(detailsIdx > 0);
  const outside = html.slice(0, detailsIdx);
  const inside = html.slice(detailsIdx);

  // 整张账单（含展开明细）中同一停工原因只出现 1 次，且只在折叠栏外 off-alerts
  assert.equal(html.split(stopMsg).length - 1, 1, '同一 C1/C2 缺料停工原因整张账单只能出现 1 次');
  assert.equal(outside.split(stopMsg).length - 1, 1, '停工原因须在折叠栏外可见');
  assert.equal(inside.split(stopMsg).length - 1, 0, '折叠明细内不得重复停工原因');

  // 保留独立欠薪提示、遣散人数与各台返回状态
  assert.match(outside, /新增欠薪 8 金/);
  assert.match(outside, /因欠薪遣散：待命 1 人、制造 2 人/);
  assert.equal((outside.match(/data-k="off-press-row"/g) ?? []).length, 2);

  // 无停工原因时，明细内仍显示“无停工”
  const cleanHtml = offlineView(makeReport({ stopReasons: [] }));
  const cleanInside = cleanHtml.slice(cleanHtml.indexOf('<details class="off-more">'));
  assert.match(cleanInside, /<tr><td>停工原因<\/td><td class="num">无停工<\/td><\/tr>/);
});
