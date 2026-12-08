// 规则返工：熟练度升档的加速只从升档那一批完工之后生效；
// 同一时段内其他批次（同线或跨线）仍按时段开始时的速率推进，结果与切分方式无关。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newGame, makeLine, type GameState } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';

/** 中级工（24 批，+20%）：下游入库段 progress=280000，再 1000ms 完成第 25 批 → 高级工（+35%） */
function sameLine(): GameState {
  const s = newGame(0);
  s.flags.firstAmmoTaskPaid = true;
  s.materials = 0;
  s.proficiency.pistol1 = 24;
  s.workers = 1;
  s.money = 100;
  const line = s.lines[0]!;
  line.recipe = 'pistol1';
  line.staff = 1;
  line.stations[4] = { id: 1, recipe: 'pistol1', stage: 4, progress: 280_000, waitingHandoff: false };
  line.stations[1] = { id: 2, recipe: 'pistol1', stage: 1, progress: 0, waitingHandoff: false };
  s.nextBatchId = 3;
  s.captain = { kind: 'line', lineId: 'base' };
  return s;
}

/** 同样的两批分在两条线：完工的批次在基础线（队长），上游批次在手枪专用线（1 人）。order 决定两条线在数组中的先后 */
function crossLine(order: 'completing-first' | 'completing-last'): GameState {
  const s = newGame(0);
  s.flags.firstAmmoTaskPaid = true;
  s.materials = 0;
  s.proficiency.pistol1 = 24;
  s.workers = 1;
  s.money = 100;
  const base = s.lines[0]!;
  base.recipe = 'pistol1';
  base.stations[4] = { id: 1, recipe: 'pistol1', stage: 4, progress: 280_000, waitingHandoff: false };
  const app = makeLine('apprentice-pistol1-1', 'apprentice', 'pistol1');
  app.staff = 1;
  app.stations[1] = { id: 2, recipe: 'pistol1', stage: 1, progress: 0, waitingHandoff: false };
  s.lines = order === 'completing-first' ? [base, app] : [app, base];
  s.nextBatchId = 3;
  s.captain = { kind: 'line', lineId: 'base' };
  return s;
}

const upstream = (s: GameState) => s.lines.flatMap((l) => l.stations).find((b) => b?.id === 2)!.progress;

function slices(mk: () => GameState, total: number, step: number): GameState {
  const s = mk();
  for (let t = 0; t < total; t += step) advance(s, Math.min(step, total - t));
  return s;
}

test('同线：advance(1000) 后上游 120000，第 25 批完工后才按高级工加速', () => {
  const s = sameLine();
  advance(s, 1000);
  assert.equal(s.proficiency.pistol1, 25, '第 25 批入库');
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(upstream(s), 120_000, '1000ms × 中级工 120');
  advance(s, 1000);
  assert.equal(upstream(s), 255_000, '其后 1000ms × 高级工 135');
});

test('同线：1000 / 1ms×1000 / 7ms 切片 / 500+500 结果一致', () => {
  const ref = sameLine();
  advance(ref, 1000);
  for (const step of [1, 7, 500, 999]) {
    const s = slices(sameLine, 1000, step);
    assert.equal(upstream(s), 120_000, `切片 ${step}ms`);
    assert.equal(JSON.stringify(s), JSON.stringify(ref), `切片 ${step}ms 整份存档一致`);
  }
});

for (const order of ['completing-first', 'completing-last'] as const) {
  test(`跨线（完工线排在${order === 'completing-first' ? '前' : '后'}）：上游 120000，切片一致`, () => {
    const ref = crossLine(order);
    advance(ref, 1000);
    assert.equal(ref.proficiency.pistol1, 25);
    assert.equal(upstream(ref), 120_000);
    for (const step of [1, 3, 250]) {
      const s = slices(() => crossLine(order), 1000, step);
      assert.equal(JSON.stringify(s), JSON.stringify(ref), `切片 ${step}ms`);
    }
    advance(ref, 1000);
    assert.equal(upstream(ref), 255_000);
  });
}

test('长时间多次升档（3 / 10 / 25 批）：整段推进与 1ms、13ms 切片整份存档一致', () => {
  const mk = () => {
    const s = newGame(0);
    s.flags.firstAmmoTaskPaid = true;
    s.materials = 80;
    s.workers = 3;
    s.money = 1000;
    const line = s.lines[0]!;
    line.recipe = 'pistol1';
    line.active = true;
    line.staff = 3;
    s.captain = { kind: 'line', lineId: 'base' };
    return s;
  };
  const ref = mk();
  advance(ref, 6 * 60_000);
  assert.ok(ref.proficiency.pistol1 >= 25, `跨过高级工门槛：${ref.proficiency.pistol1}`);
  for (const step of [1, 13]) {
    const s = slices(mk, 6 * 60_000, step);
    assert.equal(JSON.stringify(s), JSON.stringify(ref), `切片 ${step}ms`);
  }
});
