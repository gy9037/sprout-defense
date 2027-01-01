import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAndSync, register, save, deserialize, type KV } from '../src/core/save.ts';
import * as act from '../src/core/actions.ts';
import { advance } from '../src/core/sim.ts';

function memKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

const MIN = 60_000;

test('无存档返回 null；注册后可读回初始资产', () => {
  const kv = memKV();
  assert.equal(loadAndSync(kv, 0), null);
  register(kv, 0);
  const r = loadAndSync(kv, 0)!;
  assert.equal(r.state.materials, 6);
  assert.equal(r.report.elapsedMs, 0);
});

test('刷新与重复登录不重复结算；任务金与在制批次跨存档保持一次', () => {
  const kv = memKV();
  const s = register(kv, 0);
  s.materials = 2;
  s.proficiency.pistol1 = 2; // V0.1.9 首批任务需满 3 批
  act.assignCaptain(s, { kind: 'line', lineId: 'base' });
  act.setLineRecipe(s, 'base', 'pistol1');
  act.setLineActive(s, 'base', true);
  advance(s, 10_000);
  s.lastRealMs = 10_000;
  save(kv, s);

  const a = loadAndSync(kv, 40_000)!;
  assert.equal(a.state.ammo.pistol1, 12);
  assert.equal(a.state.money, 0);
  assert.equal(a.state.flags.firstAmmoTaskCompleted, true);
  assert.equal(a.state.flags.firstAmmoTaskPaid, false);
  assert.equal(act.claimFirstAmmoTask(a.state).ok, true);
  assert.equal(a.state.money, 40);
  assert.equal(a.state.materials, 0);
  save(kv, a.state);

  const b = loadAndSync(kv, 40_000)!;
  assert.equal(b.report.elapsedMs, 0, '同一时刻再次刷新不新增账单');
  assert.equal(b.state.money, 40);
  assert.equal(b.state.ammo.pistol1, 12);
  assert.equal(act.claimFirstAmmoTask(b.state).ok, false);
});

test('离线 9 小时只结 8 小时工资，再刷新不扣第二次', () => {
  const kv = memKV();
  const s = register(kv, 0);
  s.workers = 2;
  s.captain = { kind: 'contract' };
  s.money = 1000;
  save(kv, s);
  const a = loadAndSync(kv, 9 * 60 * MIN)!;
  assert.equal(a.report.wagesPaid, 960);
  assert.equal(a.state.money, 1000 + 480 * 4 - 960);
  const b = loadAndSync(kv, 9 * 60 * MIN)!;
  assert.equal(b.state.money, 1000 + 480 * 4 - 960);
});

test('版本不符的存档拒绝读取', () => {
  assert.throws(() => deserialize('{"version":999}'), /版本不兼容/);
});
