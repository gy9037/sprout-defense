// 返工②：工资边界切分时间；同一时刻先收入后发工资；推进结果与切分方式无关
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newGame, type GameState } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import * as act from '../src/core/actions.ts';

function contractCase(): GameState {
  const s = newGame(0);
  s.clockMs = 59_950;
  s.workers = 1;
  s.money = 0;
  s.captain = { kind: 'contract' };
  s.contractProgressMs = 29_925;
  return s;
}

const view = (s: GameState) => ({
  clock: s.clockMs,
  money: s.money,
  debt: s.wageDebt,
  workers: s.workers,
  contract: s.contractProgressMs,
});

test('复现：50ms 后先发薪（缺 1 金并遣散），再 25ms 才收到 2 金', () => {
  const s = contractCase();
  const r1 = advance(s, 50);
  assert.equal(s.clockMs, 60_000);
  assert.equal(r1.wagesDue, 1);
  assert.equal(r1.wagesPaid, 0);
  assert.equal(s.wageDebt, 1);
  assert.equal(s.workers, 0, '付不起的 1 人被遣散');
  assert.equal(s.money, 0, '代加工尚未完成');
  const r2 = advance(s, 25);
  assert.equal(r2.income, 2);
  assert.equal(s.money, 2);
  assert.equal(s.wageDebt, 1, '新收入不自动还欠薪');
});

test('advance(100) 与 advance(50)+advance(50) 及更细切分结果一致', () => {
  const a = contractCase();
  advance(a, 100);
  const b = contractCase();
  advance(b, 50);
  advance(b, 50);
  const c = contractCase();
  for (let i = 0; i < 20; i++) advance(c, 5);
  const d = contractCase();
  advance(d, 30);
  advance(d, 45);
  advance(d, 25);
  assert.deepEqual(view(a), view(b));
  assert.deepEqual(view(a), view(c));
  assert.deepEqual(view(a), view(d));
  // 29925 + 100 = 30025：完成 1 单，余 25ms
  assert.deepEqual(view(a), { clock: 60_050, money: 2, debt: 1, workers: 0, contract: 25 });
});

test('同一时刻先收入后发工资：代加工恰在整分钟完成时，收入可用于当期工资', () => {
  const s = contractCase();
  s.clockMs = 59_925; // 75ms 后同时到达整分钟与代加工完成
  const r = advance(s, 75);
  assert.equal(s.clockMs, 60_000);
  assert.equal(r.income, 2);
  assert.equal(r.wagesPaid, 1);
  assert.equal(s.wageDebt, 0);
  assert.equal(s.workers, 1);
  assert.equal(s.money, 1);
});

test('跨多个工资边界的长推进与逐段推进一致（含生产）', () => {
  const mk = () => {
    const s = newGame(0);
    s.clockMs = 12_345;
    s.money = 5;
    s.materials = 10;
    s.workers = 2;
    act.assignCaptain(s, { kind: 'line', lineId: 'base' });
    act.setLineRecipe(s, 'base', 'pistol1');
    act.setLineActive(s, 'base', true);
    act.setLineStaff(s, 'base', 1);
    return s;
  };
  const a = mk();
  advance(a, 200_000);
  const b = mk();
  for (let t = 0; t < 200_000; t += 100) advance(b, 100);
  const c = mk();
  for (let t = 0; t < 200_000; t += 50) advance(c, 50);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(JSON.stringify(a), JSON.stringify(c));
});
