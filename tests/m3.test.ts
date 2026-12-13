// M3 验收项自动化测试：A07 A08 A09 A10 A11、副武器切换、以及 M2 QA 数值防护（PRD v1.1 第 03、06–08、10–11 节）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BATTLE, MAP_TILE_IDS, MINUTE_MS } from '../src/core/config.ts';
import * as act from '../src/core/actions.ts';
import { findPreset } from '../src/core/presets.ts';
import { advance } from '../src/core/sim.ts';
import { loadAndSync, save, type KV } from '../src/core/save.ts';
import { idleWorkers } from '../src/core/state.ts';
import { findTile, isExploreSpotClosed, totalQuotaRemaining } from '../src/core/world.ts';

const S = 1000;
const PAIR_SQUAD = [
  { weapon: 'pistol' as const, ammo: 12 },
  { weapon: 'ak47' as const, ammo: 12 },
];

function memKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

test('A07 单选、框选、右键移动/集火、Ctrl+1/2/3 编组与减员后只选存活者、战后清空编组', () => {
  const s = findPreset('A07')!.make(0);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, PAIR_SQUAD).ok, true);
  const b = s.activeBattle!;
  act.startBattlePhase(b);
  assert.equal(b.units.length, 2);

  // 单选 u1 并下达移动，仅 u1 移动，u2 保持不动
  act.selectUnit(b, 'u1');
  assert.deepEqual(b.selectedIds, ['u1']);
  act.commandMove(b, 6.0, 2.5);
  assert.ok(b.units[0]!.moveTarget);
  assert.equal(b.units[1]!.moveTarget, null);

  // Ctrl+1 保存 u1；框选全部并覆盖 Ctrl+1
  act.saveControlGroup(b, 1);
  assert.deepEqual(b.groups[1], ['u1']);
  act.selectUnitsInBox(b, 0, 0, 10, 12);
  assert.deepEqual(b.selectedIds, ['u1', 'u2']);
  act.saveControlGroup(b, 1);
  assert.deepEqual(b.groups[1], ['u1', 'u2']);

  // u1 阵亡后，单按 1 仅选中存活的 u2，阵亡者不响应
  b.units[0]!.alive = false;
  b.units[0]!.hp = 0;
  act.recallControlGroup(b, 1);
  assert.deepEqual(b.selectedIds, ['u2']);
  act.commandMove(b, 8.0, 2.5);
  assert.equal(b.units[1]!.moveTarget?.x, 8.0);
  // 阵亡单位不会接受新的单选
  act.selectUnit(b, 'u1');
  assert.deepEqual(b.selectedIds, []);

  // 战后编组清空
  b.units[1]!.alive = false;
  act.stepBattle(b, 50);
  assert.equal(b.outcome, 'defeat');
  assert.deepEqual(b.groups[1], []);
  assert.deepEqual(b.selectedIds, []);
});

test('A08 首次入圈刷 2 怪、反复进出不重刷、争夺/离圈暂停保留、过半刷 1 怪、有残敌累计 20 秒仍胜', () => {
  const s = findPreset('A08')!.make(0);
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, PAIR_SQUAD).ok, true);
  const b = s.activeBattle!;
  act.startBattlePhase(b);

  // 两人进入占领圈 -> 初期 2 只明牌守军已存在，反复进出不重刷
  b.units[0]!.x = BATTLE.captureCircle.x;
  b.units[0]!.y = BATTLE.captureCircle.y;
  b.units[1]!.x = BATTLE.captureCircle.x - 0.8;
  b.units[1]!.y = BATTLE.captureCircle.y;
  act.stepBattle(b, 50);
  assert.equal(b.wave1Spawned, true);
  assert.equal(b.enemies.length, 4);

  // 反复离圈再进圈：不刷出新怪，且空圈时进度暂停并保留
  const savedProgress = b.captureMs;
  assert.ok(savedProgress > 0);
  b.units[0]!.x = 5;
  b.units[1]!.x = 5;
  act.stepBattle(b, 500);
  assert.equal(b.captureStatus, 'empty');
  assert.equal(b.captureMs, savedProgress, '空圈时进度暂停并保留');

  b.units[0]!.x = BATTLE.captureCircle.x;
  b.units[1]!.x = BATTLE.captureCircle.x - 0.8;
  act.stepBattle(b, 50);
  assert.equal(b.enemies.length, 4, '反复进出圈绝不刷出新怪');

  // 敌方进入圈内形成争夺 -> 进度暂停并保留
  b.enemies[0]!.x = BATTLE.captureCircle.x + 1.0;
  b.enemies[0]!.y = BATTLE.captureCircle.y;
  const beforeContest = b.captureMs;
  act.stepBattle(b, 300);
  assert.equal(b.captureStatus, 'contested');
  assert.equal(b.captureMs, beforeContest, '争夺时进度暂停并保留');

  // 移走敌方并保持一名残敌存活在圈外 -> 累计至 50% 触发第 2 波 1 只怪，继续累计至 20 秒即胜（无需清场）
  b.enemies[0]!.x = 2.0;
  b.enemies[0]!.y = 2.0;
  b.enemies[1]!.alive = false;
  b.enemies[2]!.alive = false;
  b.enemies[3]!.alive = false;
  b.units[0]!.ammo = 0; // 避免把圈外残敌打死，验证有残敌仍可获胜
  b.units[1]!.ammo = 0;

  for (let i = 0; i < 5; i++) {
    b.enemies[0]!.x = 2.0;
    b.enemies[0]!.y = 2.0;
    act.stepBattle(b, 2_000);
  }
  assert.equal(b.wave2Spawned, true, '过半触发第 2 波');
  assert.equal(b.enemies.length, 6, '累计总共 6 只怪，各波仅触发一次');

  // 保持残敌在圈外，继续占满 20 秒
  for (let i = 0; i < 6 && !b.outcome; i++) {
    b.enemies[0]!.x = 2.0;
    b.enemies[0]!.y = 2.0;
    for (const e of b.enemies) {
      if (e.alive) { e.x = 2.0; e.y = 10.0; }
    }
    act.stepBattle(b, 2_000);
  }
  assert.equal(b.captureMs, BATTLE.captureTargetMs);
  assert.equal(b.outcome, 'victory', '有残敌存活时占满 20 秒仍即刻获胜');
  assert.ok(b.enemies.some((e) => e.alive), '确认存在存活残敌');
});

test('A09 四种战斗出口结算：胜利、撤退、战败、中途退出/刷新恢复战前快照', () => {
  // 1. 胜利：1 存活 1 阵亡，仍回收阵亡者装备与余弹，带回战利品，取得控制权并升机械师 Ⅱ→Ⅲ（上限 5→7）
  {
    const s = findPreset('A09')!.make(0);
    assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, PAIR_SQUAD).ok, true);
    const b = s.activeBattle!;
    b.units[0]!.ammo = 7; // 手枪兵剩 7 发并阵亡
    b.units[0]!.alive = false;
    b.units[1]!.ammo = 5; // 步枪兵剩 5 发存活
    b.lootCollected = { materials: 2, gunParts: 1 };
    b.outcome = 'victory';

    const res = act.settleActiveBattle(s)!;
    assert.equal(res.outcome, 'victory');
    assert.equal(res.casualties, 1);
    assert.equal(s.workers, 1);
    assert.equal(s.deployed, 0);
    assert.equal(s.pistols, 1, '胜利回收阵亡成员手枪');
    assert.equal(s.rifles, 1);
    assert.equal(s.ammo.pistol1, 7, '胜利回收阵亡成员余弹');
    assert.equal(s.ammo.rifle1, 5);
    assert.equal(s.materials, 2);
    assert.equal(s.gunParts, 1);
    assert.equal(findTile(s.world, MAP_TILE_IDS.salvageYard)!.resourcePoint!.owner, 'player');
    assert.equal(s.mechanicLevel, 3);
    assert.equal(act.workerCap(s), 12);
    assert.equal(act.settleActiveBattle(s), null, '幂等：重复结算无效');
  }

  // 2. 完成撤退：8 秒倒计时，幸存者带走装备与余弹，阵亡者装备与余弹损失，保留战利品，不占点
  {
    const s = findPreset('A09')!.make(0);
    assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, PAIR_SQUAD).ok, true);
    const b = s.activeBattle!;
    b.units[0]!.ammo = 9;
    b.units[0]!.alive = false; // 手枪兵阵亡
    b.units[1]!.ammo = 8; // 步枪兵存活
    b.lootCollected = { materials: 2, gunParts: 1 };
    act.requestRetreat(b);
    assert.equal(b.retreatRemainingMs, BATTLE.retreatDurationMs);
    act.stepBattle(b, BATTLE.retreatDurationMs);
    assert.equal(b.outcome, 'retreat');

    const res = act.settleActiveBattle(s)!;
    assert.equal(res.outcome, 'retreat');
    assert.equal(s.workers, 1);
    assert.equal(s.pistols, 0, '撤退时阵亡者手枪损失');
    assert.equal(s.ammo.pistol1, 0, '撤退时阵亡者余弹损失');
    assert.equal(s.rifles, 1, '幸存者带回步枪');
    assert.equal(s.ammo.rifle1, 8, '幸存者带回余弹');
    assert.equal(s.materials, 2, '撤退保留战利品');
    assert.equal(s.gunParts, 1);
    assert.equal(findTile(s.world, MAP_TILE_IDS.salvageYard)!.resourcePoint!.owner, 'neutral');
  }

  // 3. 战败：全员阵亡，部署装备、余弹与战利品全损，不占点
  {
    const s = findPreset('A09')!.make(0);
    assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, PAIR_SQUAD).ok, true);
    const b = s.activeBattle!;
    b.units[0]!.alive = false;
    b.units[1]!.alive = false;
    b.lootCollected = { materials: 2, gunParts: 1 };
    b.outcome = 'defeat';

    act.settleActiveBattle(s);
    assert.equal(s.workers, 0);
    assert.equal(s.pistols, 0);
    assert.equal(s.rifles, 0);
    assert.equal(s.ammo.pistol1, 0);
    assert.equal(s.ammo.rifle1, 0);
    assert.equal(s.materials, 0, '战败丢失本场战利品');
    assert.equal(s.gunParts, 0);
    assert.equal(findTile(s.world, MAP_TILE_IDS.salvageYard)!.resourcePoint!.owner, 'neutral');
  }

  // 4. 中途退出 / 刷新读档：恢复战前快照，不按战败或撤退结算，不回滚更早的首探与整备账本
  {
    const kv = memKV();
    const s = findPreset('A09')!.make(0);
    assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, PAIR_SQUAD).ok, true);
    const b = s.activeBattle!;
    b.units[0]!.alive = false; // 哪怕战中已经减员并耗弹
    b.units[1]!.ammo = 2;
    b.lootCollected = { materials: 2, gunParts: 1 };
    save(kv, s);

    const reloaded = loadAndSync(kv, 0)!;
    assert.equal(reloaded.battleAbortedOnReload, true);
    assert.equal(reloaded.state.activeBattle, null);
    assert.equal(reloaded.state.workers, 2, '恢复战前人力');
    assert.equal(idleWorkers(reloaded.state), 2);
    assert.equal(reloaded.state.pistols, 1, '恢复战前武器');
    assert.equal(reloaded.state.rifles, 1);
    assert.equal(reloaded.state.ammo.pistol1, 12, '恢复战前余弹');
    assert.equal(reloaded.state.ammo.rifle1, 12);
    assert.equal(reloaded.state.materials, 0, '不发本场战利品');
    assert.equal(reloaded.state.world.tutorialWreckClaimed, true, '不回滚更早首探');
    assert.equal(reloaded.state.workbench.deployed, true, '不回滚更早整备');
  }
});

test('A10 占领后每满 1 分钟自动入仓 3 份原料，可立即可用于制造，刷新与切片一致', () => {
  const kv = memKV();
  const s = findPreset('A10')!.make(0);
  save(kv, s);

  // 推进 1 分钟：自动获得 3 份原料，且同一时刻被开工中的步枪弹线消耗进入领料工位
  const r1 = loadAndSync(kv, MINUTE_MS)!;
  assert.equal(r1.report.materialsGained, 3);
  assert.equal(r1.state.lines[0]!.stations[0]?.recipe, 'rifle1', '周期产出原料立即投入下一批制造');
  assert.equal(r1.state.materials, 0);

  // 立即刷新不重复发料
  const rAgain = loadAndSync(kv, MINUTE_MS)!;
  assert.equal(rAgain.report.materialsGained, 0);

  // 切片一致性：3 分钟整段推进与 13ms 切片结果完全一致
  const a = findPreset('A10')!.make(0);
  const b = findPreset('A10')!.make(0);
  a.lines[0]!.active = false;
  b.lines[0]!.active = false;
  advance(a, 3 * MINUTE_MS);
  for (let t = 0; t < 3 * MINUTE_MS; t += 13) advance(b, Math.min(13, 3 * MINUTE_MS - t));
  assert.equal(a.materials, 9);
  assert.deepEqual(a, b);
});

test('A11 普通探索点测试用分品级配额：资源不扣配额、已空品级不出道具、全部归零关闭', () => {
  const s = findPreset('A11')!.make(0);
  const north = findTile(s.world, MAP_TILE_IDS.exploreNorth)!;
  assert.equal(north.testQuota!.isTestQuota, true);
  assert.deepEqual(north.testQuota!.remaining, { common: 2, uncommon: 1, rare: 0 });

  // 第 1 次派遣：仅获资源（+2 原料），不扣配额
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.exploreNorth, [{ weapon: 'pistol', ammo: 12 }]).ok, true);
  advance(s, 8 * S);
  assert.equal(s.materials, 2);
  assert.equal(totalQuotaRemaining(north.testQuota!), 3, '仅获资源不扣测试配额');

  // 第 2、3 次派遣：扣尽普通品级（2→1→0）
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.exploreNorth, [{ weapon: 'pistol', ammo: 12 }]).ok, true);
  advance(s, 8 * S);
  assert.equal(north.testQuota!.remaining.common, 1);
  assert.equal(s.deviceParts, 1);

  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.exploreNorth, [{ weapon: 'pistol', ammo: 12 }]).ok, true);
  advance(s, 8 * S);
  assert.equal(north.testQuota!.remaining.common, 0);
  assert.equal(s.deviceParts, 2);
  assert.equal(isExploreSpotClosed(north), false, '仍有精良品级余量，尚未关闭');

  // 尝试再请求已空的 common 品级：不会再出 common，而是转出剩余的 uncommon
  const res = act.resolveExploreSpot(s, north, undefined, 'common');
  assert.equal(res.kind, 'item');
  if (res.kind === 'item') assert.equal(res.grade, 'uncommon');
  assert.equal(north.testQuota!.remaining.uncommon, 0);
  assert.equal(totalQuotaRemaining(north.testQuota!), 0);
  assert.equal(isExploreSpotClosed(north), true, '全部品级归零后关闭');

  // 关闭后禁止再次派遣
  const blocked = act.dispatchExpedition(s, MAP_TILE_IDS.exploreNorth, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /已关闭/);
});

test('副武器切换与 M2 QA 数值参数非有限数防护', () => {
  const s = findPreset('A07')!.make(0);
  s.pistols = 2; // 给 AK-47 兵多带一把备用手枪
  s.ammo.pistol1 = 24;
  const squad = [
    { weapon: 'pistol' as const, ammo: 12 },
    { weapon: 'ak47' as const, ammo: 1, backupPistol: true, backupPistolAmmo: 6 },
  ];
  assert.equal(act.dispatchExpedition(s, MAP_TILE_IDS.salvageYard, squad).ok, true);
  const b = s.activeBattle!;
  act.startBattlePhase(b);
  b.enemies.push({ id: 'm-test', hp: 200, maxHp: 200, x: 6.0, y: 6.0, cooldownMs: 500, alive: true, alerted: true });
  act.stepBattle(b, 100); // AK-47 打完唯一 1 发并自动切换为备用手枪
  assert.equal(b.units[1]!.ammo, 0);
  assert.equal(b.units[1]!.activeWeapon, 'pistol', '主武器断弹且带备用手枪与余弹时自动切换');

  // M2 QA 建议：NaN / Infinity 参数防护
  assert.equal(act.buyMaterials(s, Number.NaN).ok, false);
  assert.equal(act.repayDebt(s, Number.POSITIVE_INFINITY).ok, false);
  assert.equal(act.sellGunParts(s, Number.NaN).ok, false);
  const sum = act.summarizeSquad([{ weapon: 'pistol', ammo: Number.NaN }]);
  assert.equal(sum.ammoNeeded.pistol1, 0);
});
