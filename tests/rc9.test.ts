import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newGame } from '../src/core/state.ts';
import { serialize, deserialize } from '../src/core/save.ts';
import { MAP_TILE_IDS } from '../src/core/config.ts';
import {
  evaluateOnboarding,
  isTipSeen,
  markTipSeen,
  resumeOnboardingGuide,
  skipOnboardingGuide,
} from '../src/core/onboarding.ts';
import { gridCapForLevel, WORKSHOP_TILE_META } from '../src/core/workshopGrid.ts';
import { createSalvageYardBattle } from '../src/core/battle.ts';

test('RC9 引导 1~4 步完整推进：默认产线 → 自动买卖/招募 → 安全首探 → 整备台四步', () => {
  const s = newGame(0);

  // Step 1: 首批弹药未完工前，指向工坊默认产线
  let ev = evaluateOnboarding(s, { activeTab: 'production' });
  assert.equal(ev.activeTip?.id, 'step1_first_batch');
  assert.ok(ev.pulseTargets.has('ws-board-default'));

  // 切到其他页签时，脉冲应回到工坊页签
  ev = evaluateOnboarding(s, { activeTab: 'market' });
  assert.equal(ev.activeTip?.id, 'step1_first_batch');
  assert.ok(ev.pulseTargets.has('tab-production'));

  // Step 2: 首批弹药发奖后，引导开启自动买卖 + 招募首名队员
  s.flags.firstAmmoTaskPaid = true;
  ev = evaluateOnboarding(s, { activeTab: 'production' });
  assert.equal(ev.activeTip?.id, 'step2_cashflow_recruit');
  assert.ok(!ev.pulseTargets.has('enable-all-auto'), '引导不得强推一键全开自动买卖');
  assert.ok(ev.pulseTargets.has('ws-board-default'));
  assert.ok(ev.pulseTargets.has('recruit'));

  // Step 3: 自动买卖打开且已有 1 名队员，引导安全首探近海漂浮残骸
  for (const cell of Object.values(s.workshop.layout)) {
    if (cell.type === 'press') cell.autoBuyMaterials = true;
  }
  s.workers = 1;
  ev = evaluateOnboarding(s, { activeTab: 'production' });
  assert.equal(ev.activeTip?.id, 'step3_safe_wreck');
  assert.ok(ev.pulseTargets.has('tab-region'));

  ev = evaluateOnboarding(s, { activeTab: 'region' });
  assert.ok(ev.pulseTargets.has(`tile-${MAP_TILE_IDS.tutorialWreck}`));

  // Step 4: 残骸首探完成后，引导进入黑市/整备台并按步骤高亮
  s.world.tutorialWreckClaimed = true;
  s.workbenchBlueprint = 1;
  s.deviceParts = 3;
  s.damagedTutorialAk47 = 1;
  s.damagedWeapons = 1;

  ev = evaluateOnboarding(s, { activeTab: 'region' });
  assert.equal(ev.activeTip?.id, 'step4_workbench_ak47');
  assert.ok(ev.pulseTargets.has('tab-market'));

  ev = evaluateOnboarding(s, { activeTab: 'market', marketSubTab: 'goods' });
  assert.ok(ev.pulseTargets.has('mk-sub-workbench'));

  ev = evaluateOnboarding(s, { activeTab: 'market', marketSubTab: 'workbench' });
  assert.ok(ev.pulseTargets.has('wb-research'));

  s.workbench.researched = true;
  ev = evaluateOnboarding(s, { activeTab: 'market', marketSubTab: 'workbench' });
  assert.ok(ev.pulseTargets.has('wb-deploy'));

  s.workbench.deployed = true;
  ev = evaluateOnboarding(s, { activeTab: 'market', marketSubTab: 'workbench' });
  assert.ok(ev.pulseTargets.has('wb-dismantle-scrap'));

  s.gunParts = 2;
  ev = evaluateOnboarding(s, { activeTab: 'market', marketSubTab: 'workbench' });
  assert.ok(ev.pulseTargets.has('wb-repair-ak47'));

  s.workbench.firstRifleRepaired = true;
  for (const c of Object.values(s.workshop.layout)) if (c.type === 'press') c.autoBuyMaterials = true;
  ev = evaluateOnboarding(s, { activeTab: 'market', marketSubTab: 'workbench' });
  assert.equal(ev.activeTip, null);
  assert.equal(ev.pulseTargets.size, 0);
});

test('RC9 引导 5~6 步事件触发：战场部署态战术卡、堵料分流提示、扩舱红点脉冲', () => {
  const s = newGame(0);
  s.flags.firstAmmoTaskPaid = true;
  s.workers = 2;
  s.world.tutorialWreckClaimed = true;
  s.workbench.researched = true;
  s.workbench.deployed = true;
  s.workbench.firstRifleRepaired = true;

  for (const c of Object.values(s.workshop.layout)) if (c.type === 'press') c.autoBuyMaterials = true;
  // Step 6a: 机械师升Ⅱ级后，6x4 < 8x4 触发扩舱门脉冲
  s.mechanicLevel = 2;
  let ev = evaluateOnboarding(s, { activeTab: 'production' });
  assert.equal(ev.activeTip?.id, 'step6_expand_door');
  assert.ok(ev.pulseTargets.has('ws-expand-door'));

  // 确认看过扩舱提示后不再弹出气泡
  markTipSeen(s, 'step6_expand_door');
  ev = evaluateOnboarding(s, { activeTab: 'production' });
  assert.equal(ev.activeTip, null);

  // Step 6b: 堵料时触发分流器单次提示
  ev = evaluateOnboarding(s, { activeTab: 'production', isWorkshopJammed: true });
  assert.equal(ev.activeTip?.id, 'step6_jam_splitter');
  assert.ok(ev.pulseTargets.has('ws-pick-splitter'));
  markTipSeen(s, 'step6_jam_splitter');

  // Step 5: 进入 2.5D 战场部署态，触发战术教学脉冲开始行动按钮
  const yard = s.world.tiles.find((t) => t.id === MAP_TILE_IDS.salvageYard)!;
  s.activeBattle = createSalvageYardBattle(
    yard.id,
    yard.name,
    [{ weapon: 'ak47', ammo: 60, backupPistol: true, backupPistolAmmo: 24 }],
    s.clockMs,
  );
  assert.equal(s.activeBattle.phase, 'deploy');
  ev = evaluateOnboarding(s, { activeTab: 'region' });
  assert.equal(ev.activeTip?.id, 'step5_battle_deploy');
  assert.ok(ev.pulseTargets.has('battle-start'));

  // 标记看过后不再触发
  markTipSeen(s, 'step5_battle_deploy');
  ev = evaluateOnboarding(s, { activeTab: 'region' });
  assert.equal(ev.activeTip, null);
});

test('RC9 引导单次触发与跳过状态持久化 + RC8 旧存档向后兼容', () => {
  const s = newGame(0);
  markTipSeen(s, 'step1_first_batch');
  skipOnboardingGuide(s);

  // 序列化再反序列化后，seenTips 与 guideSkipped 完整保留
  const reloaded = deserialize(serialize(s));
  assert.equal(isTipSeen(reloaded, 'step1_first_batch'), true);
  assert.equal(reloaded.flags.guideSkipped, true);

  let ev = evaluateOnboarding(reloaded, { activeTab: 'production' });
  assert.equal(ev.activeTip, null);
  assert.equal(ev.pulseTargets.size, 0);

  // 恢复引导后，已看过的 step1 气泡不再弹出，但脉冲目标仍可温和引导
  resumeOnboardingGuide(reloaded);
  ev = evaluateOnboarding(reloaded, { activeTab: 'production' });
  assert.equal(ev.activeTip, null);
  assert.ok(ev.pulseTargets.has('ws-board-default'));

  // 模拟 RC8 旧存档（flags 中不含 guideSkipped / seenTips）
  const rawObj = JSON.parse(serialize(newGame(0)));
  delete rawObj.flags.guideSkipped;
  delete rawObj.flags.seenTips;
  const legacy = deserialize(JSON.stringify(rawObj));
  assert.equal(legacy.flags.guideSkipped, false);
  assert.deepEqual(legacy.flags.seenTips, {});
});

test('RC9 零回退守恒：6×4 初始工坊、四级扩建规格与 6 类设备完整保留', () => {
  const s = newGame(0);
  assert.equal(s.workshop.cols, 6);
  assert.equal(s.workshop.rows, 4);
  assert.deepEqual([gridCapForLevel(1).cols, gridCapForLevel(1).rows], [6, 4]);
  assert.deepEqual([gridCapForLevel(2).cols, gridCapForLevel(2).rows], [8, 4]);
  assert.deepEqual([gridCapForLevel(3).cols, gridCapForLevel(3).rows], [10, 5]);
  assert.deepEqual([gridCapForLevel(4).cols, gridCapForLevel(4).rows], [12, 5]);

  const tileTypes = Object.keys(WORKSHOP_TILE_META).sort();
  assert.deepEqual(tileTypes, ['belt', 'bin', 'loader', 'press', 'source', 'splitter']);
});
