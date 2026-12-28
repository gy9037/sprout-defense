import assert from 'node:assert/strict';
import test from 'node:test';
import { claimFirstAmmoTask } from '../src/core/actions.ts';
import { ECONOMY } from '../src/core/config.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { newGame } from '../src/core/state.ts';
import {
  evaluateTaskBoard,
  formatClaimedRewardSummary,
  partitionTaskItems,
} from '../src/core/tasks.ts';

test('SD-8140976277: 既有奖励种类与数量源自配置，无奖励任务不伪造奖励', () => {
  const s = newGame(1000);
  const board = evaluateTaskBoard(s);

  const first = board.items.find((it) => it.id === 'first_ammo');
  assert.ok(first);
  assert.equal(first.rewardText, `+${ECONOMY.firstAmmoTaskReward} 金`);
  assert.equal(first.rewardLabel, `奖励：金币 +${ECONOMY.firstAmmoTaskReward}`);
  assert.equal(first.rewardNoneText, undefined);
  assert.equal(first.claimedRecordText, undefined);

  const others = board.items.filter((it) => it.id !== 'first_ammo');
  assert.ok(others.length >= 6);
  for (const it of others) {
    assert.equal(it.rewardText, undefined, `${it.id} 不应伪造 rewardText`);
    assert.equal(it.rewardLabel, undefined, `${it.id} 不应伪造 rewardLabel`);
    assert.equal(it.rewardNoneText, '无额外任务奖励', `${it.id} 应中性说明无额外奖励`);
    assert.equal(it.claimedRecordText, undefined);
  }
});

test('SD-8140976277: 防重复领取、已领记录经序列化/重载保持且零新增存档字段', () => {
  const s = newGame(2000);
  const startMoney = s.money;
  const startKeys = Object.keys(s).sort();
  const startFlagKeys = Object.keys(s.flags).sort();

  // 未完工时不可领取
  const preRes = claimFirstAmmoTask(s);
  assert.equal(preRes.ok, false);
  assert.equal(s.money, startMoney);

  // 完工后可领取，且只展示待领奖励无已领记录
  s.flags.firstAmmoTaskCompleted = true;
  let board = evaluateTaskBoard(s);
  let first = board.items.find((it) => it.id === 'first_ammo');
  assert.equal(first?.status, 'claimable');
  assert.equal(first?.claimedRecordText, undefined);
  assert.equal(formatClaimedRewardSummary(partitionTaskItems(board.items).doneItems), '');

  // 首次领取成功发放金币
  const claimOk = claimFirstAmmoTask(s);
  assert.equal(claimOk.ok, true);
  assert.equal(s.money, startMoney + ECONOMY.firstAmmoTaskReward);
  assert.equal(s.flags.firstAmmoTaskPaid, true);

  // 重复领取被拒绝且金币不变
  const dupRes = claimFirstAmmoTask(s);
  assert.equal(dupRes.ok, false);
  assert.equal(s.money, startMoney + ECONOMY.firstAmmoTaskReward);

  // 确认零新增存档字段
  assert.deepEqual(Object.keys(s).sort(), startKeys);
  assert.deepEqual(Object.keys(s.flags).sort(), startFlagKeys);

  // 序列化与反序列化重载后，已领记录仍可由既有标记准确还原
  const reloaded = deserialize(serialize(s));
  assert.ok(reloaded);
  assert.equal(reloaded.flags.firstAmmoTaskPaid, true);
  board = evaluateTaskBoard(reloaded);
  const { activeItems, doneItems } = partitionTaskItems(board.items);
  assert.equal(activeItems.some((it) => it.id === 'first_ammo'), false);
  first = doneItems.find((it) => it.id === 'first_ammo');
  assert.ok(first);
  assert.equal(first.status, 'done');
  assert.equal(first.claimedRecordText, `已领记录：金币 +${ECONOMY.firstAmmoTaskReward}`);
  assert.equal(
    formatClaimedRewardSummary(doneItems),
    `已领记录：金币 +${ECONOMY.firstAmmoTaskReward}`,
  );
});
