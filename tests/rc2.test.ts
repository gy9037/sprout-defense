import assert from 'node:assert/strict';
import test from 'node:test';
import * as act from '../src/core/actions.ts';
import { BATTLE, MAP_TILE_IDS } from '../src/core/config.ts';
import { register, loadAndSync, save, type KV } from '../src/core/save.ts';
import { advance } from '../src/core/sim.ts';
import { idleWorkers, newGame } from '../src/core/state.ts';

function memKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

test('RC2 统一人力体系：新档核心人力默认在基础线就位，选配方自动开工，加减人统一调度且不收队长工资', () => {
  const kv = memKV();
  const s = register(kv, 0);
  assert.deepEqual(s.captain, { kind: 'line', lineId: 'base' }, '注册新档后免费核心人力默认在基础线就位');
  assert.equal(act.lineTotalWorkforce(s, 'base'), 1);

  // 选定配方即自动开工（无需再点手动开工）
  assert.equal(act.selectLineRecipeAuto(s, 'base', 'pistol1').ok, true);
  assert.equal(s.lines[0]!.active, true);
  advance(s, 30_000);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.money, 0);
  assert.equal(s.flags.firstAmmoTaskCompleted, false);
  advance(s, 60_000);
  assert.equal(s.ammo.pistol1, 36);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(act.claimFirstAmmoTask(s).ok, true);
  assert.equal(s.money, 40);

  // 招募 1 名普通队员后，产线点 +1 自动补普通队员，点 -1 优先撤回普通队员（便于出征）
  assert.equal(act.recruit(s).ok, true);
  assert.equal(idleWorkers(s), 1);
  assert.equal(act.addLineWorkforce(s, 'base').ok, true);
  assert.equal(act.lineTotalWorkforce(s, 'base'), 2);
  assert.equal(idleWorkers(s), 0);

  assert.equal(act.removeLineWorkforce(s, 'base').ok, true);
  assert.equal(act.lineTotalWorkforce(s, 'base'), 1);
  assert.equal(idleWorkers(s), 1, '撤回优先释放普通队员');
  assert.deepEqual(s.captain, { kind: 'line', lineId: 'base' }, '核心人力留在基础线');

  // 代加工一键开关：开启占用免费核心人力，关闭自动归回基础线
  assert.equal(act.toggleCaptainContract(s, true).ok, true);
  assert.deepEqual(s.captain, { kind: 'contract' });
  assert.equal(act.toggleCaptainContract(s, false).ok, true);
  assert.deepEqual(s.captain, { kind: 'line', lineId: 'base' });
});

test('RC2 装备配套方案：内置双套、支持自定义带弹/增删改、实时计算可配齐套数并按套出征', () => {
  const s = newGame(0);
  s.workers = 2;
  s.pistols = 1;
  s.rifles = 1;
  s.ammo.pistol1 = 24;
  s.ammo.rifle1 = 12;

  assert.equal(s.loadoutPresets.length, 2);
  assert.equal(s.loadoutPresets[0]!.name, '手枪配套');
  assert.equal(s.loadoutPresets[1]!.name, '步枪配套');

  // 修改手枪配套为 24 发，实时评估可配齐套数
  assert.equal(act.updateLoadoutPreset(s, 'preset-pistol', { ammo: 24 }).ok, true);
  const pistolStock = act.evaluatePresetStock(s, s.loadoutPresets[0]!);
  assert.equal(pistolStock.maxSets, 1);
  assert.equal(pistolStock.shortageText, null);

  // 新增自定义配套并删除
  assert.equal(act.addLoadoutPreset(s, '重装步枪', 'ak47', 24).ok, true);
  assert.equal(s.loadoutPresets.length, 3);
  const custom = s.loadoutPresets[2]!;
  const customStock = act.evaluatePresetStock(s, custom);
  assert.equal(customStock.maxSets, 0);
  assert.match(customStock.shortageText ?? '', /一级步枪弹不足/);
  assert.equal(act.deleteLoadoutPreset(s, custom.id).ok, true);
  assert.equal(s.loadoutPresets.length, 2);

  // 按套组装小队并派遣
  const squad = act.buildSquadFromPresetCounts(s, { 'preset-pistol': 1, 'preset-rifle': 1 });
  assert.equal(squad.length, 2);
  assert.deepEqual(squad[0], { weapon: 'pistol', ammo: 24 });
  assert.deepEqual(squad[1], { weapon: 'ak47', ammo: 12 });
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, squad).ok, true);
  assert.equal(s.ammo.pistol1, 0);
  assert.equal(s.ammo.rifle1, 0);
});

test('RC2 方案 B 2.5D 战场：战前部署暂停态、2 只明牌初期守军、部署区调位、可见增援口与剩余增援 1→0', () => {
  const kv = memKV();
  const s = newGame(0);
  s.workers = 2;
  s.pistols = 1;
  s.rifles = 1;
  s.ammo.pistol1 = 12;
  s.ammo.rifle1 = 12;

  assert.equal(
    act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, [
      { weapon: 'pistol', ammo: 12 },
      { weapon: 'ak47', ammo: 12 },
    ]).ok,
    true,
  );
  const b = s.activeBattle!;
  assert.equal(b.phase, 'deploy', '进场默认处于战前部署暂停态');
  assert.equal(b.enemies.length, 4, '开战前已明牌可见 4 只初期巡逻守军');
  assert.equal(b.reinforcementsRemaining, 2, '初始剩余增援为 2 只');

  // 部署暂停态下推进时间：战斗不流逝、敌人不移动、不占领
  const e0x = b.enemies[0]!.x;
  act.stepBattle(b, 5_000);
  assert.equal(b.elapsedMs, 0);
  assert.equal(b.enemies[0]!.x, e0x);

  // 部署暂停态下右键可在部署区内直接调整队员站位（会被限制在部署区内）
  act.selectUnit(b, 'u1');
  act.commandMove(b, 15.0, 3.0);
  assert.ok(b.units[0]!.x <= BATTLE.deployZone.x2 && b.units[0]!.x >= BATTLE.deployZone.x1);
  assert.ok(Math.abs(b.units[0]!.y - 3.0) < 0.01);

  // 点击「开始行动」进入实战态，占领过半时从右侧巢穴增援口刷出第 3 只怪，剩余增援 1→0
  act.startBattlePhase(b);
  assert.equal(b.phase, 'active');
  b.enemies[0]!.alive = false;
  b.enemies[1]!.alive = false;
  b.enemies[2]!.alive = false;
  b.enemies[3]!.alive = false;
  b.units[0]!.x = BATTLE.captureCircle.x;
  b.units[0]!.y = BATTLE.captureCircle.y;
  b.units[1]!.x = BATTLE.captureCircle.x - 1.0;
  b.units[1]!.y = BATTLE.captureCircle.y;
  act.stepBattle(b, 10_000);
  assert.equal(b.wave2Spawned, true);
  assert.equal(b.reinforcementsRemaining, 0, '增援刷出后剩余增援更新为 0');
  assert.equal(b.enemies.length, 6);
  assert.ok(
    Math.hypot(b.enemies[4]!.x - BATTLE.reinforcementPoint.x, b.enemies[4]!.y - BATTLE.reinforcementPoint.y) < 3.0,
    '增援从右侧巢穴增援口出现',
  );

  // 存档加载仍兼容旧档缺失 loadoutPresets
  save(kv, s);
  const reloaded = loadAndSync(kv, 0)!;
  assert.equal(reloaded.state.loadoutPresets.length, 2);
});
