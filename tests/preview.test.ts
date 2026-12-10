import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newGame } from '../src/core/state.ts';
import { forecast, previewChange } from '../src/core/preview.ts';
import * as act from '../src/core/actions.ts';

test('预计产量：学徒工 24 发/分、技师 36 发/分；多人受最慢工位限制', () => {
  const s = newGame(0);
  act.assignCaptain(s, { kind: 'line', lineId: 'base' });
  act.setLineRecipe(s, 'base', 'pistol1');
  act.setLineActive(s, 'base', true);
  assert.equal(forecast(s).rounds.pistol1, 24);
  assert.equal(forecast(s).materialsPerMinute, 4);
  s.proficiency.pistol1 = 55;
  assert.equal(forecast(s).rounds.pistol1, 36);
  s.proficiency.pistol1 = 0;
  s.workers = 4;
  // 5 人：min(5×2, 60/8=7.5) 批 = 90 发
  assert.equal(forecast(s, { staff: { lineId: 'base', staff: 4 } }).rounds.pistol1, 90);
});

test('净收支：代加工 +4/分，工资按全部普通在册人数，招募预览 −1', () => {
  const s = newGame(0);
  s.workers = 2;
  assert.equal(forecast(s).netPerMinute, -2);
  assert.equal(forecast(s, { captain: { kind: 'contract' } }).netPerMinute, 2);
  assert.equal(forecast(s, { workersDelta: 1 }).netPerMinute, -3);
});

// 返工①：调岗前后对比
test('普通人力 ＋1／−1 的前后对比：产量变化，工资不变（待命也计薪）', () => {
  const s = newGame(0);
  s.workers = 2;
  act.assignCaptain(s, { kind: 'line', lineId: 'base' });
  act.setLineRecipe(s, 'base', 'pistol1');
  act.setLineActive(s, 'base', true);
  const plus = previewChange(s, { staff: { lineId: 'base', staff: 1 } });
  assert.equal(plus.before.rounds.pistol1, 24);
  assert.equal(plus.after.rounds.pistol1, 48);
  assert.equal(plus.after.netPerMinute, plus.before.netPerMinute);
  assert.equal(plus.text, '手枪弹 24→48 发/分 · 净收支 −2→−2 金/分');
  act.setLineStaff(s, 'base', 1);
  const minus = previewChange(s, { staff: { lineId: 'base', staff: 0 } });
  assert.equal(minus.text, '手枪弹 48→24 发/分 · 净收支 −2→−2 金/分');
});

test('队长改岗前后对比：产线→代加工、待命→产线、代加工→待命', () => {
  const s = newGame(0);
  s.workers = 1;
  act.setLineRecipe(s, 'base', 'pistol1');
  act.setLineActive(s, 'base', true);
  act.assignCaptain(s, { kind: 'line', lineId: 'base' });
  assert.equal(
    previewChange(s, { captain: { kind: 'contract' } }).text,
    '手枪弹 24→0 发/分 · 净收支 −1→+3 金/分',
  );
  assert.equal(previewChange(s, { captain: { kind: 'idle' } }).text, '手枪弹 24→0 发/分 · 净收支 −1→−1 金/分');
  act.assignCaptain(s, { kind: 'idle' });
  assert.equal(
    previewChange(s, { captain: { kind: 'line', lineId: 'base' } }).text,
    '手枪弹 0→24 发/分 · 净收支 −1→−1 金/分',
  );
  act.assignCaptain(s, { kind: 'contract' });
  assert.equal(previewChange(s, { captain: { kind: 'idle' } }).text, '产量 0→0 发/分 · 净收支 +3→−1 金/分');
});

test('招募前后对比：工资增加 1 金/分，产量不变', () => {
  const s = newGame(0);
  s.workers = 1;
  assert.equal(previewChange(s, { workersDelta: 1 }).text, '产量 0→0 发/分 · 净收支 −1→−2 金/分');
});

test('预览不修改状态', () => {
  const s = newGame(0);
  s.workers = 2;
  const before = JSON.stringify(s);
  previewChange(s, { staff: { lineId: 'base', staff: 2 }, captain: { kind: 'contract' }, workersDelta: 1 });
  assert.equal(JSON.stringify(s), before);
});
