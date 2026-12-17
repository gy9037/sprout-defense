import test from 'node:test';
import assert from 'node:assert/strict';
import * as act from '../src/core/actions.ts';
import { quoteAmmoSale } from '../src/core/market.ts';
import { MAP_TILE_IDS } from '../src/core/config.ts';
import { newGame } from '../src/core/state.ts';
import { findTile } from '../src/core/world.ts';
import { evaluateWorkshopBalance } from '../src/core/workshopGrid.ts';

test('RC8：近海漂浮残骸沉浸命名、堵料提示标点闭合与黑市批量阶梯卖弹精确对账', () => {
  const s = newGame(new Date(2026, 11, 17, 20, 0, 0, 0).getTime());
  s.workshop.active = true;

  // 1) 残骸节点使用沉浸式命名「近海漂浮残骸」
  const wreck = findTile(s.world, MAP_TILE_IDS.tutorialWreck);
  assert.ok(wreck);
  assert.equal(wreck.name, '近海漂浮残骸');

  // 2) 工坊 1:1 堵料提示括号配对完整
  const bal = evaluateWorkshopBalance(s);
  assert.equal(bal.overallStatus, 'jammed');
  assert.ok(bal.overallHint.includes('堵料（') && bal.overallHint.includes('）：'), `堵料提示应配对括号，实际=${bal.overallHint}`);

  // 3) 黑市 5 批卖出与清仓留 24 发按阶梯精确入账
  s.ammo.pistol1 = 120; // 10 批
  const m0 = s.money;
  const q5 = quoteAmmoSale(s, 'pistol1', 5);
  assert.equal(q5.batches, 5);
  const r5 = act.sellAmmoBatch(s, 'pistol1', 5);
  assert.equal(r5.ok, true);
  assert.equal(s.ammo.pistol1, 60);
  assert.equal(s.money, m0 + q5.totalRevenue);

  const clearBatches = Math.floor(Math.max(0, s.ammo.pistol1 - 24) / 12);
  assert.equal(clearBatches, 3);
  const qClear = quoteAmmoSale(s, 'pistol1', clearBatches);
  const rClear = act.sellAmmoBatch(s, 'pistol1', clearBatches);
  assert.equal(rClear.ok, true);
  assert.equal(s.ammo.pistol1, 24);
  assert.equal(s.money, m0 + q5.totalRevenue + qClear.totalRevenue);
});
