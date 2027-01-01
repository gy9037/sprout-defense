import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame, idleWorkers } from '../src/core/state.ts';
import { serialize, deserialize } from '../src/core/save.ts';
import { pullWorkerFromProduction } from '../src/core/actions.ts';
import { dispatchExpedition } from '../src/core/expedition.ts';
import { MAP_TILE_IDS } from '../src/core/config.ts';
import {
  diagnoseSplitterCell,
  recordWorkshopRawTransit,
  getWorkshopStaffSnapshot,
  setMachineStaff,
  syncWorkshopStaffToBaseLine,
} from '../src/core/workshopGrid.ts';
import { readFileSync } from 'node:fs';

test('SD-8084068042 #4a: 加工全停、两座连通装料台各 1 人时，可抽出唯一雇工且存档读档后可出征', () => {
  const s = newGame(10_000);
  s.learned.pistol1 = true;
  s.workers = 1;
  s.deployed = 0;
  s.captain = { kind: 'idle' };
  s.materials = 20;
  s.ammo.pistol1 = 12;
  s.workshop = {
    schemaVersion: 2,
    active: true,
    cols: 6,
    rows: 4,
    layout: {
      '0,3': { type: 'source', dir: 3 },
      '0,2': { type: 'belt', dir: 3 },
      '0,1': { type: 'loader', dir: 0, staff: 1, inProgress: false, progressMs: 0 },
      '1,1': { type: 'belt', dir: 0 },
      '2,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 0, inputBuffer: 0, inProgress: false, progressMs: 0 },
      '3,1': { type: 'belt', dir: 0 },
      '4,1': { type: 'bin', dir: 0 },
      // 第二座连通装料台（经输送带从原料架进料、经输送带汇入 (1,1)→(2,1) 加工台），staff = 1
      '3,3': { type: 'source', dir: 2 },
      '2,3': { type: 'belt', dir: 3 },
      '2,2': { type: 'loader', dir: 2, staff: 1, inProgress: false, progressMs: 0 },
      '1,2': { type: 'belt', dir: 3 },
    },
  };
  syncWorkshopStaffToBaseLine(s);

  const beforeSnap = getWorkshopStaffSnapshot(s);
  assert.equal(beforeSnap.runningPressIds.length, 0);
  assert.equal(beforeSnap.loaderStaff['0,1'], 1);
  assert.equal(beforeSnap.loaderStaff['2,2'], 1);
  assert.equal(beforeSnap.totalStaffAssigned, 2);
  assert.equal(beforeSnap.hiredUsedInWorkshop, 1);
  assert.equal(idleWorkers(s), 0);

  // 应能直接抽出唯一雇工至待命
  const pullRes = pullWorkerFromProduction(s);
  assert.equal(pullRes.ok, true, pullRes.ok ? '' : pullRes.reason);
  assert.equal(s.workshop.reservedIdleWorkers, 1);
  assert.equal(idleWorkers(s), 1);

  const afterPullSnap = getWorkshopStaffSnapshot(s);
  assert.equal(afterPullSnap.hiredUsedInWorkshop, 0);
  assert.equal(afterPullSnap.totalStaffAssigned, 1);
  assert.equal(afterPullSnap.idlePersons, 1);
  assert.equal(afterPullSnap.coreSoloLoaderId, '0,1');
  assert.equal(afterPullSnap.loaderStaff['0,1'], 1);
  assert.equal(afterPullSnap.loaderStaff['2,2'], 0);

  // 存档读档后待命人数与出征能力必须一致
  const reloaded = deserialize(serialize(s));
  assert.equal(reloaded.workshop.reservedIdleWorkers, 1);
  assert.equal(idleWorkers(reloaded), 1);

  const dispatchRes = dispatchExpedition(reloaded, MAP_TILE_IDS.tutorialWreck, [{ weapon: 'pistol', ammo: 12 }]);
  assert.equal(dispatchRes.ok, true, dispatchRes.ok ? '' : dispatchRes.reason);
  assert.equal(reloaded.deployed, 1);
  assert.equal(reloaded.workshop.reservedIdleWorkers, 0);
});

test('SD-8084068042 #4b: 技师独岗装料时收支抽屉显式显示「实际 1 人 · 覆盖 1 岗」', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workers = 0;
  s.deployed = 0;
  s.captain = { kind: 'idle' };
  assert.equal(setMachineStaff(s, '2,1', 0).ok, true);
  assert.equal(setMachineStaff(s, '0,1', 1).ok, true);

  const snap = getWorkshopStaffSnapshot(s);
  assert.equal(snap.coreSoloLoaderId, '0,1');
  assert.equal(snap.totalStaffAssigned, 1);
  assert.equal(snap.coveredSlots, 1);
  assert.equal(snap.overlapSlots, 0);

  const viewsSrc = readFileSync(new URL('../src/ui/v17Views.ts', import.meta.url), 'utf8');
  assert.match(viewsSrc, /snap\.overlapSlots > 0 \|\| snap\.coreSoloLoaderId/);
  assert.match(viewsSrc, /工坊 \$\{snap\.totalStaffAssigned\} 人 · \$\{snap\.coveredSlots\} 岗/);
  assert.match(viewsSrc, /核心技师 ×1 · 免薪/);
  assert.match(viewsSrc, /核心技师独岗装料/);
});

test('SD-8084068042 #2a: 东直达与南绕行汇入同一加工台时，单批只走东路仅标东口 1/3', () => {
  const s = newGame(10_000);
  s.learned.pistol1 = true;
  s.workers = 2;
  s.materials = 20;
  s.ammo.pistol1 = 12;
  s.workshop = {
    schemaVersion: 2,
    active: true,
    cols: 6,
    rows: 4,
    layout: {
      '0,3': { type: 'source', dir: 3 },
      '0,2': { type: 'belt', dir: 3 },
      '0,1': {
        type: 'loader',
        dir: 0,
        staff: 1,
        inProgress: true,
        inProgressRecipe: 'pistol1',
        progressMs: 100,
        targetPressId: '3,1',
      },
      // 分流器 (1,1) 朝东：东直达 (2,1)→(3,1)，南绕行 (1,2)→(2,2)→(3,2)→(3,1)
      '1,1': { type: 'splitter', dir: 0 },
      '2,1': { type: 'belt', dir: 0 },
      '1,2': { type: 'belt', dir: 0 },
      '2,2': { type: 'belt', dir: 0 },
      '3,2': { type: 'belt', dir: 3 },
      '3,1': { type: 'press', dir: 0, recipe: 'pistol1', staff: 1, inputBuffer: 0, inProgress: false, progressMs: 0 },
      '4,1': { type: 'belt', dir: 0 },
      '5,1': { type: 'bin', dir: 0 },
    },
  };

  const diag = diagnoseSplitterCell(s.workshop, '1,1', s);
  assert.ok(diag);
  const east = diag.outlets.find((o) => o.dir === 0);
  const south = diag.outlets.find((o) => o.dir === 1);
  assert.ok(east && south);
  assert.equal(east.feedingNow, true, '东直达口应标记为正在供料');
  assert.equal(south.feedingNow, false, '南绕行口未走本批，严禁误标供料');
  assert.equal(diag.feedingCount, 1, '单批供料计数必须为 1/3');
  assert.match(diag.summary, /本批供料 1\/3/);
});

test('SD-8084068042 #2b: 原料北口过料保持 1/3，原料箱消失或撤人且无其他在途批后清回 0/3', () => {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.workers = 1;
  s.materials = 20;
  s.ammo.pistol1 = 12;
  s.workshop.layout['0,2'] = { type: 'splitter', dir: 3 };
  s.workshop.layout['0,1']!.staff = 1;
  s.workshop.layout['0,1']!.inProgress = true;
  s.workshop.layout['0,1']!.inProgressRecipe = 'pistol1';
  s.workshop.layout['0,1']!.targetPressId = '2,1';
  s.workshop.layout['0,1']!.progressMs = 100;
  recordWorkshopRawTransit(s.workshop, '0,3', '0,1', s.clockMs);

  // 1) 在途过料时保持北口 1/3
  const diagActive = diagnoseSplitterCell(s.workshop, '0,2', s);
  assert.ok(diagActive);
  assert.equal(diagActive.outlets.find((o) => o.dir === 3)?.feedingNow, true);
  assert.equal(diagActive.feedingCount, 1);
  assert.match(diagActive.summary, /本批供料 1\/3/);

  // 2) 撤人且无待交货在途批后清回 0/3（即使 inProgress 字段尚未重置）
  s.workshop.layout['0,1']!.staff = 0;
  const diagUnstaffed = diagnoseSplitterCell(s.workshop, '0,2', s);
  assert.ok(diagUnstaffed);
  assert.equal(diagUnstaffed.outlets.find((o) => o.dir === 3)?.feedingNow, false);
  assert.equal(diagUnstaffed.feedingCount, 0);
  assert.match(diagUnstaffed.summary, /本批供料 0\/3/);

  // 3) 恢复在岗但原料箱消失（inProgress=false 且无 pendingDeliveryRecipe），也必须清回 0/3
  s.workshop.layout['0,1']!.staff = 1;
  s.workshop.layout['0,1']!.inProgress = false;
  s.workshop.layout['0,1']!.pendingDeliveryRecipe = null;
  const diagCleared = diagnoseSplitterCell(s.workshop, '0,2', s);
  assert.ok(diagCleared);
  assert.equal(diagCleared.outlets.find((o) => o.dir === 3)?.feedingNow, false);
  assert.equal(diagCleared.feedingCount, 0);
  assert.match(diagCleared.summary, /本批供料 0\/3/);
});
