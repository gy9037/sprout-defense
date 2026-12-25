import assert from 'node:assert/strict';
import test from 'node:test';
import * as act from '../src/core/actions.ts';
import { evaluateOfflineProfitability } from '../src/core/preview.ts';
import { advance } from '../src/core/sim.ts';
import { newGame } from '../src/core/state.ts';
import {
  PRESS_STAFF_MULTIPLIERS,
  adjustPressStaff,
  evaluateWorkshopForecast,
  getWorkshopStaffSnapshot,
  placeWorkshopCell,
  pressSpeedMultiplier,
  pressTargetMs,
  setPressStaff,
} from '../src/core/workshopGrid.ts';

test('RC5 单台加工台 0~3 人速度倍率（1.0×/1.6×/2.2×）与严格人力守恒', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.materials = 100;
  s.money = 100;
  s.workers = 2; // 可用总人力 = 1 核心技师 + 2 雇佣工 = 3 人

  // 默认单台 1 人 = 1.0×（6000ms/批）
  assert.equal(pressSpeedMultiplier(0), 0);
  assert.equal(pressSpeedMultiplier(1), 1.0);
  assert.equal(pressSpeedMultiplier(2), 1.6);
  assert.equal(pressSpeedMultiplier(3), 2.2);
  assert.deepEqual([...PRESS_STAFF_MULTIPLIERS], [0, 1.0, 1.6, 2.2]);

  let snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.pressStaff['2,1'], 1);
  assert.equal(snap.totalStaffAssigned, 1);
  assert.equal(snap.idlePersons, 2);
  assert.equal(pressTargetMs(s, 'pistol1', 1), 6000);

  // 增员至 2 人 -> 1.6×（3750ms/批）
  const r2 = adjustPressStaff(s, '2,1', 1);
  assert.equal(r2.ok, true);
  snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.pressStaff['2,1'], 2);
  assert.equal(snap.totalStaffAssigned, 2);
  assert.equal(snap.idlePersons, 1);
  assert.equal(snap.hiredUsedInWorkshop, 1);
  assert.equal(pressTargetMs(s, 'pistol1', 2), 3750);

  // 增员至 3 人 -> 2.2×（2727ms/批）
  const r3 = adjustPressStaff(s, '2,1', 1);
  assert.equal(r3.ok, true);
  snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.pressStaff['2,1'], 3);
  assert.equal(snap.totalStaffAssigned, 3);
  assert.equal(snap.idlePersons, 0);
  assert.equal(snap.hiredUsedInWorkshop, 2);
  assert.equal(pressTargetMs(s, 'pistol1', 3), 2727);

  // 上限 3 人不可再加
  assert.equal(adjustPressStaff(s, '2,1', 1).ok, false);

  // 推进 6000ms：预置 2 批半成品测纯加工台 3 人 2.2× 速（2727ms × 2 = 5454ms < 6000ms），应产出 2 批
  s.workshop.layout['2,1']!.inputBuffer = 2;
  const rep = advance(s, 6000);
  assert.equal(rep.batchesCompleted, 2);
  assert.equal(s.ammo.pistol1, 24);

  // 设为 0 人停机待命，释放全部 3 名人力，推进 10s 不再出货
  assert.equal(setPressStaff(s, '2,1', 0).ok, true);
  snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.runningPressIds.length, 0);
  assert.equal(snap.pausedPressIds.includes('2,1'), true);
  // 装料台 (0,1) 仍由 1 名核心技师值守，故实际在岗 1 人、待命 2 人（SD-8064496973 #4 修复仅装料计零人）
  assert.equal(snap.totalStaffAssigned, 1);
  assert.equal(snap.idlePersons, 2);
  const repPaused = advance(s, 10_000);
  assert.equal(repPaused.batchesCompleted, 0);
});

test('RC5 单台增员严格受待命人力限制，且搬移保留配方/方向/在岗人数', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.learned.rifle1 = true;
  s.workers = 1; // 总可用 2 人（1 核心 + 1 雇佣）

  // 1→2 成功，2→3 因无待命人力被拒绝
  assert.equal(adjustPressStaff(s, '2,1', 1).ok, true);
  const blocked = adjustPressStaff(s, '2,1', 1);
  assert.equal(blocked.ok, false);

  // 切换配方为 rifle1 并搬移到 2,2，验证配方、方向、在岗人数 2 全部保留
  assert.equal(act.setPressRecipe(s, '2,1', 'rifle1').ok, true);
  const moved = placeWorkshopCell(s, '2,2', 'press', 0, '2,1');
  assert.equal(moved.ok, true);
  assert.equal(s.workshop.layout['2,1'], undefined);
  assert.equal(s.workshop.layout['2,2']?.recipe, 'rifle1');
  assert.equal(s.workshop.layout['2,2']?.dir, 0);
  assert.equal(s.workshop.layout['2,2']?.staff, 2);
});

test('RC5 稳态产量与离线盈利/防亏判定随 1/2/3 人加速精确同步', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.materials = 200;
  s.workers = 2; // 工资 2 金/分，可用 3 人

  const f1 = evaluateWorkshopForecast(s);
  assert.equal(Math.round(f1.roundsPerMin.pistol1), 120); // 10 批/分 × 12 发

  assert.equal(setPressStaff(s, '2,1', 2).ok, true);
  const f2 = evaluateWorkshopForecast(s);
  assert.equal(Math.round(f2.roundsPerMin.pistol1), 192); // 16 批/分 × 12 发

  s.workers = 3;
  assert.equal(setPressStaff(s, '0,1', 2).ok, true);
  assert.equal(setPressStaff(s, '2,1', 3).ok, true);
  const f3 = evaluateWorkshopForecast(s);
  assert.ok(f3.roundsPerMin.pistol1 > 260 && f3.roundsPerMin.pistol1 < 268); // 2.2× ≈ 264 发/分
  assert.ok(f3.stockedValuePerMin > f2.stockedValuePerMin && f2.stockedValuePerMin > f1.stockedValuePerMin);
  assert.equal(f1.netGoldPerMin, -2);
  assert.equal(f3.netGoldPerMin, -3);

  // 3 人运转盈利，离线应解锁可收益
  assert.equal(evaluateOfflineProfitability(s).isLoss, false);

  // 停机（0 人）且有 2 名雇佣工发薪 -> 离线防亏锁定
  assert.equal(setPressStaff(s, '2,1', 0).ok, true);
  assert.equal(evaluateOfflineProfitability(s).isLoss, true);
});

test('RC5 备战弹夹制（1 弹夹 = 12 发，支持 1~10 夹快捷档位）', () => {
  const s = newGame(1_700_000_000_000);
  const pistolPreset = s.loadoutPresets.find((p) => p.weapon === 'pistol')!;
  assert.equal(pistolPreset.ammo, 12); // 1 弹夹

  for (const mags of [2, 4, 6, 8, 10]) {
    const r = act.updateLoadoutPreset(s, pistolPreset.id, { ammo: mags * 12 });
    assert.equal(r.ok, true);
    assert.equal(pistolPreset.ammo, mags * 12);
  }
  // 超过 10 夹（120 发）被夹紧至 120 发
  act.updateLoadoutPreset(s, pistolPreset.id, { ammo: 132 });
  assert.equal(pistolPreset.ammo, 120);
});
