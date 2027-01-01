import assert from 'node:assert/strict';
import test from 'node:test';
import { claimFirstAmmoTask, isFirstAmmoTaskClaimable, setPressAutomation } from '../src/core/actions.ts';
import { evaluateOnboarding, skipOnboardingGuide } from '../src/core/onboarding.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import { newGame } from '../src/core/state.ts';
import { placeWorkshopCell } from '../src/core/workshopGrid.ts';
import { evaluateMainlineGoal } from '../src/core/workshopVisual.ts';

test('ARK-27-1223-01 ① 首批弹药完工只产生可领任务（绝不自动发 40 金），手动领取严格幂等', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;

  // 未完工前不可领取
  assert.equal(isFirstAmmoTaskClaimable(s), false);
  assert.equal(claimFirstAmmoTask(s).ok, false);
  assert.equal(s.money, 0);

  // 推进 9 秒完成第 1 批：尚需满 3 批才解锁可领状态
  const rep = advance(s, 9_000);
  assert.equal(rep.batchesCompleted, 1);
  assert.equal(rep.taskRewardIncome, 0);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.money, 0);
  assert.equal(s.flags.firstAmmoTaskCompleted, false);
  // 再推进 18 秒完成第 2、3 批：解锁可领状态，不自动发放 40 金
  const rep2 = advance(s, 18_000);
  assert.equal(rep2.batchesCompleted, 2);
  assert.equal(s.ammo.pistol1, 36);
  assert.equal(s.money, 0);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(s.flags.firstAmmoTaskPaid, false);
  assert.equal(isFirstAmmoTaskClaimable(s), true);

  // 引导与主线目标条应指向手动领取入口
  const ev = evaluateOnboarding(s, { activeTab: 'production' });
  assert.equal(ev.activeTip?.ctaAct, 'open-tasks');
  assert.ok(ev.pulseTargets.has('nav-tasks'));
  const goal = evaluateMainlineGoal(s, { inProductionBay: true });
  assert.equal(goal.ctaAct, 'open-tasks');

  // 手动领取一次：精确 +40 金
  assert.equal(claimFirstAmmoTask(s).ok, true);
  assert.equal(s.money, 40);
  assert.equal(s.flags.firstAmmoTaskPaid, true);
  assert.equal(isFirstAmmoTaskClaimable(s), false);

  // 重复领取被拒绝且不重发
  assert.equal(claimFirstAmmoTask(s).ok, false);
  assert.equal(s.money, 40);
});

test('ARK-27-1223-01 ② 旧存档已领取（firstAmmoTaskPaid=true）反序列化绝不重发', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.money = 10;
  s.flags = { firstAmmoTaskPaid: true };

  const reloaded = deserialize(serialize(s));
  assert.equal(reloaded.flags.firstAmmoTaskPaid, true);
  assert.equal(reloaded.flags.firstAmmoTaskCompleted, true);
  assert.equal(isFirstAmmoTaskClaimable(reloaded), false);
  assert.equal(claimFirstAmmoTask(reloaded).ok, false);
  assert.equal(reloaded.money, 10);

  // 继续推进生产也不会再次触发奖励
  reloaded.materials = 10;
  advance(reloaded, 30_000);
  assert.equal(reloaded.money, 10);
  assert.equal(isFirstAmmoTaskClaimable(reloaded), false);
});

test('ARK-27-1223-01 ③ 跳过引导、延后领取、离线返回与刷新重载后仍可手动领取一次', () => {
  const t0 = 1_700_000_000_000;
  const s = newGame(t0);
  s.workshop.active = true;
  skipOnboardingGuide(s);

  // 跳过引导后，离线 60 秒返回
  const offRep = syncToReal(s, t0 + 60_000, { isOffline: true });
  assert.equal(offRep.taskRewardIncome, 0);
  assert.equal(s.money, 0);
  assert.equal(s.flags.guideSkipped, true);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(s.flags.firstAmmoTaskPaid, false);

  // 延后不领，先刷新重载
  const reloaded = deserialize(serialize(s));
  assert.equal(reloaded.flags.guideSkipped, true);
  assert.equal(isFirstAmmoTaskClaimable(reloaded), true);
  assert.equal(reloaded.money, 0);

  // 重载后再手动领取，精确 +40 金且仅一次
  assert.equal(claimFirstAmmoTask(reloaded).ok, true);
  assert.equal(reloaded.money, 40);
  const reloadedAgain = deserialize(serialize(reloaded));
  assert.equal(isFirstAmmoTaskClaimable(reloadedAgain), false);
  assert.equal(claimFirstAmmoTask(reloadedAgain).ok, false);
  assert.equal(reloadedAgain.money, 40);
});

test('ARK-27-1223-01 ④ 教学 Step2 逐项勾选不推一键全开，并验证留弹与关闭说明 + 双线隔离', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;

  // Step 2 教学绝不脉冲 enable-all-auto，且明确不动自动卖弹开关并说明与黑市买料区别
  const ev = evaluateOnboarding(s, { activeTab: 'production', inProductionBay: true });
  assert.equal(ev.activeTip?.id, 'step2_cashflow_recruit');
  assert.ok(!ev.pulseTargets.has('enable-all-auto'));
  assert.ok(ev.activeTip?.body.includes('不动自动卖弹'));
  assert.ok(ev.activeTip?.body.includes('黑市买料'));

  // 放置第二台加工台 (2,0) 验证双线隔离与旧库存留弹
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0, null).ok, true);
  s.workshop.layout['2,0']!.recipe = 'pistol1';
  s.workshop.layout['2,1']!.recipe = 'pistol1';
  s.ammo.pistol1 = 24;

  // 仅对 (2,1) 勾选自动买料与自动卖弹，(2,0) 必须完全不受影响
  assert.equal(setPressAutomation(s, '2,1', { autoBuyMaterials: true, autoSellAmmo: true }).ok, true);
  assert.equal(Boolean(s.workshop.layout['2,1']?.autoBuyMaterials), true);
  assert.equal(Boolean(s.workshop.layout['2,1']?.autoSellAmmo), true);
  assert.equal(Boolean(s.workshop.layout['2,0']?.autoBuyMaterials), false);
  assert.equal(Boolean(s.workshop.layout['2,0']?.autoSellAmmo), false);

  // 跑 9 秒：(2,1) 直售新产批次，既有仓库库存 24 发保持不动
  advance(s, 9_000);
  assert.equal(s.ammo.pistol1, 24);
  assert.ok(s.money > 0);

  // 取消勾选 (2,1) 自动卖弹后，关闭即时生效且不影响 (2,0)
  assert.equal(setPressAutomation(s, '2,1', { autoSellAmmo: false }).ok, true);
  assert.equal(Boolean(s.workshop.layout['2,1']?.autoSellAmmo), false);
  assert.equal(Boolean(s.workshop.layout['2,0']?.autoSellAmmo), false);
});
