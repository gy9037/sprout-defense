import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newGame } from '../src/core/state.ts';
import { forecast } from '../src/core/preview.ts';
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
