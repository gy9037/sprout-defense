import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
 */
function buildScenario() {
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

  // 推进至 60.272s，明确记录装料台仅向 (2,2) 派料
  advance(s, 60_272);
  const loader = s.workshop.layout['0,1']!;
  loader.inProgress = true;
  loader.inProgressRecipe = 'pistol1';
  loader.progressMs = 0;
  loader.targetPressId = '2,2';
  loader.pendingDeliveryRecipe = null;
  loader.lastTargetPressId = undefined;

  // 推进至 60.500s 后撤工 (2,2)
  advance(s, 60_500 - 60_272);
  assert.equal(setPressStaff(s, '2,2', 0).ok, true);
  // 再推进一小步，触发 reassignInvalidInProgressLoaders 与交货挂起
  advance(s, 5_000);

  return { s, t0 };
}

function assertReloadConsistent(s: ReturnType<typeof newGame>, t0: number, label: string) {
  const before = serialize(s);
  const f = evaluateWorkshopForecast(s, t0);
  assert.equal(serialize(s), before, `${label}: 预测不得改写状态`);

  const reloaded = deserialize(before)!;
  const fr = evaluateWorkshopForecast(reloaded, t0);
  assert.equal(fr.supplyStatus, f.supplyStatus, `${label}: supplyStatus 重载一致`);
  assert.deepEqual(fr.blockedPressIds, f.blockedPressIds, `${label}: blockedPressIds 重载一致`);
  assert.deepEqual(fr.reassignablePressIds, f.reassignablePressIds, `${label}: reassignablePressIds 重载一致`);
  assert.equal(fr.blockedTargetUntraceable, f.blockedTargetUntraceable, `${label}: blockedTargetUntraceable 重载一致`);
  assert.equal(fr.supplyNote, f.supplyNote, `${label}: supplyNote 重载一致`);
  return f;
}

test('SD-8006620382 四组验证：原档/改空台配方/分别复员/目标不可追溯', () => {
  // 组 1：原档（60.272s 派料给 (2,2)，60.500s 撤工）
  const g1 = buildScenario();
  const f1 = assertReloadConsistent(g1.s, g1.t0, 'group1-original');
  assert.equal(f1.supplyStatus, 'blocked');
  assert.deepEqual(f1.blockedPressIds, ['2,2']);
  assert.deepEqual(f1.reassignablePressIds, ['2,0']);
  assert.equal(f1.blockedTargetUntraceable, false);
  assert.match(f1.supplyNote ?? '', /实际堵点为\(2,2\)/);
  assert.match(f1.supplyNote ?? '', /\(2,0\)为可复员改派台/);

  // 组 2：仅改空台 (2,0) 配方为 rifle1
  const g2 = buildScenario();
  assert.equal(setPressRecipe(g2.s, '2,0', 'rifle1').ok, true);
  const f2 = assertReloadConsistent(g2.s, g2.t0, 'group2-recipe-changed');
  assert.equal(f2.supplyStatus, 'blocked');
  assert.deepEqual(f2.blockedPressIds, ['2,2']);
  assert.deepEqual(f2.reassignablePressIds, []);
  assert.equal(f2.blockedTargetUntraceable, false);
  assert.match(f2.supplyNote ?? '', /实际堵点为\(2,2\)/);
  assert.doesNotMatch(f2.supplyNote ?? '', /可复员改派/);

  // 组 3a：复员原目标 (2,2) -> 解堵并恢复产出
  const g3a = buildScenario();
  assert.equal(setPressStaff(g3a.s, '2,2', 1).ok, true);
  advance(g3a.s, 15_000);
  const f3a = assertReloadConsistent(g3a.s, g3a.t0, 'group3a-restaff-2-2');
  assert.notEqual(f3a.supplyStatus, 'blocked');
  assert.deepEqual(f3a.blockedPressIds, []);
  assert.ok((g3a.s.ammo.pistol1 ?? 0) > 0 || (g3a.s.workshop.layout['2,2']?.inputBuffer ?? 0) > 0 || g3a.s.workshop.layout['2,2']?.inProgress);

  // 组 3b：改为复员备用台 (2,0) -> 改派接料并解堵恢复产出
  const g3b = buildScenario();
  assert.equal(setPressStaff(g3b.s, '2,0', 1).ok, true);
  advance(g3b.s, 15_000);
  const f3b = assertReloadConsistent(g3b.s, g3b.t0, 'group3b-restaff-2-0');
  assert.notEqual(f3b.supplyStatus, 'blocked');
  assert.deepEqual(f3b.blockedPressIds, []);
  assert.ok((g3b.s.ammo.pistol1 ?? 0) > 0 || (g3b.s.workshop.layout['2,0']?.inputBuffer ?? 0) > 0 || g3b.s.workshop.layout['2,0']?.inProgress);

  // 组 4：目标不可追溯（模拟旧档缺失 targetPressId / lastTargetPressId）
  const g4 = buildScenario();
  const l4 = g4.s.workshop.layout['0,1']!;
  l4.pendingDeliveryRecipe = 'pistol1';
  l4.targetPressId = undefined;
  l4.lastTargetPressId = undefined;
  const f4 = assertReloadConsistent(g4.s, g4.t0, 'group4-untraceable');
  assert.equal(f4.supplyStatus, 'blocked');
  assert.deepEqual(f4.blockedPressIds, []);
  assert.deepEqual(f4.reassignablePressIds, ['2,0', '2,2']);
  assert.equal(f4.blockedTargetUntraceable, true);
  assert.match(f4.supplyNote ?? '', /线路等待接料/);
  assert.match(f4.supplyNote ?? '', /\(2,0\)、\(2,2\)为可复员改派台/);

  // 静态核查 src/ui/v17Views.ts 三处渲染模板（避免 Node 直接导入 .png）
  const v17Src = fs.readFileSync('src/ui/v17Views.ts', 'utf8');
  assert.match(v17Src, /实际堵点\(\$\{wf\.blockedPressIds\.join\('、'\)\}\)/, '顶栏应渲染实际堵点');
  assert.match(v17Src, /可复员改派\(\$\{wf\.reassignablePressIds\.join\('、'\)\}\)/, '顶栏应单独渲染可复员改派');
  assert.match(v17Src, /线路等待接料/, '顶栏应支持线路等待接料');
  assert.match(v17Src, /data-k="drawer-supply-note">\$\{esc\(\s*supply \?\?/, '抽屉应渲染同一份 supply');
  assert.match(v17Src, /data-k="ws-stop-status" title="\$\{esc\(stopFullText\)\}">\$\{esc\(stopDisplayText\)\}</, '底栏应渲染同一份 stopDisplayText');
});
