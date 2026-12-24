import test from 'node:test';
import assert from 'node:assert/strict';
import { newGame } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import {
  evaluateWorkshopForecast,
  placeWorkshopCell,
  setPressAutomation,
  setPressRecipe,
  setPressStaff,
} from '../src/core/workshopGrid.ts';

/**
 * 构建共享分流器三加工台场景：
 * - (2,0)：手枪弹（闲置备用台，0 人）
 * - (2,1)：步枪弹（在岗运行，1 人，确保评估不走 idle 早退）
 * - (2,2)：手枪弹（60.272s 实际派料目标，60.500s 撤工）
 * @param extraMs 60.500s 撤工后再推进的毫秒数（250ms -> 60.750s 在途；5000ms -> 65.500s 待交）
 */
function buildScenario(extraMs: number) {
  const t0 = new Date(2026, 11, 24, 10, 0, 0, 0).getTime();
  const s = newGame(t0);
  s.workshop.active = true;
  s.flags.guideSkipped = true;
  s.flags.firstAmmoTaskPaid = true;
  s.learned.rifle1 = true;
  s.workers = 4;
  s.money = 1000;
  s.materials = 10;

  s.workshop.layout['1,1'] = { type: 'splitter', dir: 0 };
  assert.equal(placeWorkshopCell(s, '1,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,0', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,0', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,0', 'bin', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '1,2', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '2,2', 'press', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '3,2', 'belt', 0).ok, true);
  assert.equal(placeWorkshopCell(s, '4,2', 'bin', 0).ok, true);

  setPressRecipe(s, '2,0', 'pistol1');
  setPressRecipe(s, '2,1', 'rifle1');
  setPressRecipe(s, '2,2', 'pistol1');
  setPressAutomation(s, '2,0', { autoBuyMaterials: false, autoSellAmmo: false });
  setPressAutomation(s, '2,1', { autoBuyMaterials: false, autoSellAmmo: false });
  setPressAutomation(s, '2,2', { autoBuyMaterials: false, autoSellAmmo: false });
  setPressStaff(s, '2,0', 0);
  setPressStaff(s, '2,1', 1);
  setPressStaff(s, '2,2', 1);

  advance(s, 60_272);
  const loader = s.workshop.layout['0,1']!;
  loader.inProgress = true;
  loader.inProgressRecipe = 'pistol1';
  loader.progressMs = 0;
  loader.targetPressId = '2,2';
  loader.pendingDeliveryRecipe = null;
  loader.lastTargetPressId = undefined;

  advance(s, 60_500 - 60_272);
  assert.equal(setPressStaff(s, '2,2', 0).ok, true);
  advance(s, extraMs);

  return { s, t0 };
}

function assertBlockedOn22(s: ReturnType<typeof newGame>, t0: number, label: string) {
  const loader = s.workshop.layout['0,1']!;
  assert.equal(loader.targetPressId, undefined, `${label}: 不应恢复已解除预留 targetPressId`);
  assert.equal(loader.lastTargetPressId, '2,2', `${label}: 同批应保留 lastTargetPressId='2,2'`);

  const before = serialize(s);
  const f = evaluateWorkshopForecast(s, t0);
  assert.equal(serialize(s), before, `${label}: 预测不得改写状态`);
  assert.equal(f.supplyStatus, 'blocked', `${label}: 应为 blocked`);
  assert.deepEqual(f.blockedPressIds, ['2,2'], `${label}: blockedPressIds 应仅含 2,2`);
  assert.deepEqual(f.reassignablePressIds, ['2,0'], `${label}: reassignablePressIds 应仅含 2,0`);
  assert.equal(f.blockedTargetUntraceable, false, `${label}: 不应标记为不可追溯`);
  assert.match(f.supplyNote ?? '', /实际堵点为\(2,2\)/, `${label}: 应指出实际堵点 (2,2)`);
  assert.match(f.supplyNote ?? '', /\(2,0\)为可复员改派台/, `${label}: 应指出 (2,0) 为可复员改派台`);
  assert.doesNotMatch(f.supplyNote ?? '', /线路等待接料/, `${label}: 不应误报线路等待接料`);
  return before;
}

test('SD-8014360944: 60.750s 在途与 65.500s 待交，原档/移回/重载/重开四态一致', () => {
  for (const [label, extraMs, expectInProgress, expectPending] of [
    ['60.750s-inProgress', 250, true, false],
    ['65.500s-pendingDelivery', 5000, false, true],
  ] as const) {
    const { s, t0 } = buildScenario(extraMs);
    const l0 = s.workshop.layout['0,1']!;
    assert.equal(Boolean(l0.inProgress), expectInProgress, `${label}: inProgress 状态`);
    assert.equal(Boolean(l0.pendingDeliveryRecipe), expectPending, `${label}: pendingDelivery 状态`);

    // 1. 原档
    assertBlockedOn22(s, t0, `${label}/原档`);

    // 2. 移动往返（拖离至空仓位 (0,0) 再拖回 (0,1)）
    assert.equal(placeWorkshopCell(s, '0,0', 'loader', 0, '0,1').ok, true);
    assert.equal(s.workshop.layout['0,0']?.targetPressId, undefined, `${label}/移出: 不恢复 targetPressId`);
    assert.equal(s.workshop.layout['0,0']?.lastTargetPressId, '2,2', `${label}/移出: 保留 lastTargetPressId`);
    assert.equal(placeWorkshopCell(s, '0,1', 'loader', 0, '0,0').ok, true);
    const saved = assertBlockedOn22(s, t0, `${label}/移回`);

    // 3. 重载
    const reloaded = deserialize(saved)!;
    assertBlockedOn22(reloaded, t0, `${label}/重载`);

    // 4. 重开（再次独立反序列化）
    const reopened = deserialize(serialize(reloaded))!;
    assertBlockedOn22(reopened, t0, `${label}/重开`);
  }
});

test('SD-8014360944 六边界：真实改派/真无历史/双复员/全退料/交货/开新单', () => {
  // ① 真实改派：在途移回后复员 (2,0) 触发真实改派，更新 targetPressId 并清空 lastTargetPressId
  {
    const { s } = buildScenario(250);
    assert.equal(placeWorkshopCell(s, '0,0', 'loader', 0, '0,1').ok, true);
    assert.equal(placeWorkshopCell(s, '0,1', 'loader', 0, '0,0').ok, true);
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    advance(s, 50);
    const l = s.workshop.layout['0,1']!;
    assert.equal(l.targetPressId, '2,0', '真实改派应写入新目标 (2,0)');
    assert.equal(l.lastTargetPressId, undefined, '真实改派应清空历史目标 lastTargetPressId');
  }

  // ② 真无历史：targetPressId 与 lastTargetPressId 均为空 -> 线路等待接料
  {
    const { s, t0 } = buildScenario(5000);
    const l = s.workshop.layout['0,1']!;
    l.targetPressId = undefined;
    l.lastTargetPressId = undefined;
    const f = evaluateWorkshopForecast(s, t0);
    assert.equal(f.supplyStatus, 'blocked');
    assert.deepEqual(f.blockedPressIds, []);
    assert.deepEqual(f.reassignablePressIds, ['2,0', '2,2']);
    assert.equal(f.blockedTargetUntraceable, true);
    assert.match(f.supplyNote ?? '', /线路等待接料/);
  }

  // ③ 双复员路径：移回后分别复员 (2,2) 与 (2,0)，均解堵并恢复产出
  for (const pressId of ['2,2', '2,0'] as const) {
    const { s, t0 } = buildScenario(5000);
    assert.equal(placeWorkshopCell(s, '0,0', 'loader', 0, '0,1').ok, true);
    assert.equal(placeWorkshopCell(s, '0,1', 'loader', 0, '0,0').ok, true);
    assert.equal(setPressStaff(s, pressId, 1).ok, true);
    advance(s, 15_000);
    const f = evaluateWorkshopForecast(s, t0);
    assert.notEqual(f.supplyStatus, 'blocked', `复员 ${pressId} 后应解堵`);
    assert.deepEqual(f.blockedPressIds, [], `复员 ${pressId} 后不应有堵点`);
    assert.ok(
      (s.ammo.pistol1 ?? 0) > 0 ||
        (s.workshop.layout[pressId]?.inputBuffer ?? 0) > 0 ||
        s.workshop.layout[pressId]?.inProgress,
      `复员 ${pressId} 后应恢复产弹或接料`,
    );
  }

  // ④ 全退料：切换全部同配方加工台为其他配方触发全退料并清空 lastTargetPressId
  {
    const { s } = buildScenario(5000);
    const matsBefore = s.materials;
    assert.equal(placeWorkshopCell(s, '0,0', 'loader', 0, '0,1').ok, true);
    assert.equal(placeWorkshopCell(s, '0,1', 'loader', 0, '0,0').ok, true);
    assert.equal(s.workshop.layout['0,1']?.lastTargetPressId, '2,2');
    assert.equal(setPressRecipe(s, '2,0', 'rifle1').ok, true);
    assert.equal(setPressRecipe(s, '2,2', 'rifle1').ok, true);
    const l = s.workshop.layout['0,1']!;
    assert.equal(Boolean(l.inProgress), false, '全退料后 inProgress 应为空');
    assert.equal(l.pendingDeliveryRecipe, null, '全退料后 pendingDeliveryRecipe 应为空');
    assert.equal(l.targetPressId, undefined, '全退料后 targetPressId 应为空');
    assert.equal(l.lastTargetPressId, undefined, '全退料后 lastTargetPressId 应清空');
    assert.ok(s.materials > matsBefore, '全退料应返还原料');
  }

  // ⑤ 交货：复员原目标 (2,2) 完成待交交付后，清空 lastTargetPressId
  {
    const { s } = buildScenario(5000);
    assert.equal(placeWorkshopCell(s, '0,0', 'loader', 0, '0,1').ok, true);
    assert.equal(placeWorkshopCell(s, '0,1', 'loader', 0, '0,0').ok, true);
    assert.equal(s.workshop.layout['0,1']?.lastTargetPressId, '2,2');
    assert.equal(setPressStaff(s, '2,2', 1).ok, true);
    // 推进极短时间（50ms）触发 pendingDeliveryRecipe 交付，且不足以完成新批次
    advance(s, 50);
    const l = s.workshop.layout['0,1']!;
    assert.equal(l.pendingDeliveryRecipe, null, '交货后 pendingDeliveryRecipe 应清空');
    assert.equal(l.lastTargetPressId, undefined, '交货后应清空旧批 lastTargetPressId');
  }

  // ⑥ 开新单：旧批次结束后新开一批，targetPressId 指向新台、旧 lastTargetPressId 被清空
  {
    const { s } = buildScenario(5000);
    assert.equal(placeWorkshopCell(s, '0,0', 'loader', 0, '0,1').ok, true);
    assert.equal(placeWorkshopCell(s, '0,1', 'loader', 0, '0,0').ok, true);
    // 先复员 (2,0) 接手旧批并让其交货+开新单
    assert.equal(setPressStaff(s, '2,0', 1).ok, true);
    s.materials = 10;
    advance(s, 50);
    const l = s.workshop.layout['0,1']!;
    assert.equal(l.inProgress, true, '交货后有余料应自动开启新批');
    assert.ok(l.targetPressId === '2,0' || l.targetPressId === '2,1', `新批 targetPressId 应指向在岗台，实得 ${l.targetPressId}`);
    assert.notEqual(l.targetPressId, '2,2', '新批不得残留已撤工原台 (2,2)');
    assert.equal(l.lastTargetPressId, undefined, '新批不应残留上一批 lastTargetPressId');
  }
});
