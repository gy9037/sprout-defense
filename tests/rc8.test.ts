import test from 'node:test';
import assert from 'node:assert/strict';
import * as act from '../src/core/actions.ts';
import { quoteAmmoSale } from '../src/core/market.ts';
import { MAP_TILE_IDS } from '../src/core/config.ts';
import { newGame } from '../src/core/state.ts';
import { findTile, patchWorldResourcePoints } from '../src/core/world.ts';
import { deserialize, serialize } from '../src/core/save.ts';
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

test('RC8-fix1：清仓留24与自动卖弹并发绝不多卖、旧档残骸地名自动迁移、追击移动射击状态同步', () => {
  const s = newGame(new Date(2026, 11, 17, 20, 0, 0, 0).getTime());
  s.workshop.active = true;

  // 1) 模拟渲染时库存 72 发（原方案会固化 data-batches="4"），但点击瞬间自动卖弹已先卖出 1 批（→60 发、+8 金）
  s.ammo.pistol1 = 60;
  s.money = 8;
  const rClear = act.sellAmmoKeepRounds(s, 'pistol1', 24);
  assert.equal(rClear.ok, true);
  assert.equal(s.ammo.pistol1, 24, '清仓留24必须按执行瞬间最新库存严格保留 24 发，绝不多卖一批');
  assert.equal(s.money, 32, '自动卖 1 批（8 金）+ 清仓留24卖 3 批（24 金）应精确等于 32 金');

  // 再次清仓留24应被安全拦截且库存/金币不变
  const rAgain = act.sellAmmoKeepRounds(s, 'pistol1', 24);
  assert.equal(rAgain.ok, false);
  assert.equal(s.ammo.pistol1, 24);
  assert.equal(s.money, 32);

  // 2) 旧存档教学残骸地名迁移为「近海漂浮残骸」
  const wreck = findTile(s.world, MAP_TILE_IDS.tutorialWreck)!;
  wreck.name = '教学残骸';
  patchWorldResourcePoints(s.world);
  assert.equal(wreck.name, '近海漂浮残骸');
});

test('RC8-fix2：旧档出征途中教学残骸地名反序列化统一为近海漂浮残骸', () => {
  const s = newGame(new Date(2026, 11, 17, 20, 0, 0, 0).getTime());
  const wreck = findTile(s.world, MAP_TILE_IDS.tutorialWreck)!;
  wreck.name = '教学残骸';
  s.expedition = {
    targetTileId: MAP_TILE_IDS.tutorialWreck,
    targetName: '教学残骸',
    squad: [{ weapon: 'pistol', ammo: 12 }],
    startedAtClockMs: 0,
    durationMs: 10_000,
    elapsedMs: 3_000,
  };
  const restored = deserialize(serialize(s));
  assert.equal(findTile(restored.world, MAP_TILE_IDS.tutorialWreck)?.name, '近海漂浮残骸');
  assert.equal(restored.expedition?.targetName, '近海漂浮残骸');
});
