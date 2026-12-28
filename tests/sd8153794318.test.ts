import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import {
  evaluateTaskBoard,
  isTaskRowActionGuarded,
  TASK_ACTION_GUARD_MS,
} from '../src/core/tasks.ts';

test('SD-8153794318: 已完成的售弹与图纸任务写明实际结算来源且无二次领取入口', () => {
  const s = newGame(1000);
  s.flags.taskFirstSaleDone = true;
  s.world.tutorialWreckClaimed = true;

  const board = evaluateTaskBoard(s);

  const firstSale = board.items.find((it) => it.id === 'first_sale');
  assert.ok(firstSale);
  assert.equal(firstSale.status, 'done');
  assert.match(firstSale.rewardNoneText ?? '', /交易时收入已到账/);
  assert.equal(firstSale.rewardText, undefined);
  assert.equal(firstSale.rewardLabel, undefined);
  assert.equal(firstSale.claimedRecordText, undefined);
  assert.equal(firstSale.ctaAct, undefined);
  assert.equal(firstSale.ctaLabel, undefined);

  const wreck = board.items.find((it) => it.id === 'wreck_blueprint');
  assert.ok(wreck);
  assert.equal(wreck.status, 'done');
  assert.match(wreck.rewardNoneText ?? '', /打捞所得返航结算时已入库/);
  assert.equal(wreck.rewardText, undefined);
  assert.equal(wreck.rewardLabel, undefined);
  assert.equal(wreck.claimedRecordText, undefined);
  assert.equal(wreck.ctaAct, undefined);
  assert.equal(wreck.ctaLabel, undefined);

  const bench = board.items.find((it) => it.id === 'bench_deploy');
  assert.ok(bench);
  assert.equal(
    bench.desc,
    '使用图纸研究整备台，再消耗设备零件完成部署，机械师升至Ⅱ级并解锁免费扩舱。',
  );
});

test('SD-8153794318: 领奖后短防误触窗口准确拦截连点并按时放行', () => {
  assert.equal(isTaskRowActionGuarded(0, 1000), false);
  const until = 1000 + TASK_ACTION_GUARD_MS;
  assert.equal(isTaskRowActionGuarded(until, 1000), true);
  assert.equal(isTaskRowActionGuarded(until, 1042), true);
  assert.equal(isTaskRowActionGuarded(until, until - 1), true);
  assert.equal(isTaskRowActionGuarded(until, until), false);
  assert.equal(isTaskRowActionGuarded(until, until + 100), false);
});
