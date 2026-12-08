// 测试存档按其操作说明推进后，结果应与验收预期一致（只用玩家可用的动作）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPreset } from '../src/core/presets.ts';
import { advance } from '../src/core/sim.ts';
import * as act from '../src/core/actions.ts';
import { stationStatuses, lineStartBlock, tierOf } from '../src/core/production.ts';

const S = 1000;
const make = (id: string) => findPreset(id)!.make(0);

test('预设 A02：两批分处不同工位；撤人暂停保留；断料停开新批', () => {
  const s = make('A02');
  advance(s, 4.1 * S);
  assert.equal(s.lines[0]!.stations.filter(Boolean).length, 2);
  assert.equal(s.materials, 0);
  act.assignCaptain(s, { kind: 'idle' });
  act.setLineStaff(s, 'base', 0);
  const snapshot = JSON.stringify(s.lines[0]!.stations);
  advance(s, 30 * S);
  assert.equal(JSON.stringify(s.lines[0]!.stations), snapshot, '无人时进度不变');
  act.assignCaptain(s, { kind: 'line', lineId: 'base' });
  act.setLineStaff(s, 'base', 1);
  advance(s, 60 * S);
  assert.equal(s.ammo.pistol1, 24);
  assert.equal(lineStartBlock(s, s.lines[0]!), 'no-material');
});

test('预设 A03：第 25 批升高级工，开 1 条专用线；300 批可开 5 条', () => {
  const s = make('A03');
  advance(s, 25 * S);
  assert.equal(s.proficiency.pistol1, 25);
  assert.equal(tierOf(25).name, '高级工');
  assert.equal(act.openApprenticeLine(s, 'pistol1').ok, true);
  assert.equal(act.openApprenticeLine(s, 'pistol1').ok, false);
  assert.equal(act.openApprenticeLine(s, 'rifle1').ok, false);
  assert.equal(act.setLineRecipe(s, 'base', 'rifle1').ok, true);
  s.proficiency.pistol1 = 300;
  for (let i = 0; i < 4; i++) assert.equal(act.openApprenticeLine(s, 'pistol1').ok, true);
  assert.equal(act.openApprenticeLine(s, 'pistol1').ok, false);
});

test('预设 A13：实付 6 欠 4；卖弹不还欠；还 2 仍禁招；还清可招', () => {
  const s = make('A13');
  const r = advance(s, 3 * S);
  assert.equal(r.wagesDue, 10);
  assert.equal(r.wagesPaid, 6);
  assert.equal(s.wageDebt, 4);
  assert.equal(s.workers, 6);
  act.sellAmmoBatch(s, 'pistol1');
  act.sellAmmoBatch(s, 'pistol1');
  assert.equal(s.money, 16);
  assert.equal(s.wageDebt, 4);
  act.repayDebt(s, 2);
  assert.match(act.recruitBlock(s)!, /欠薪/);
  act.repayDebt(s, 2);
  assert.equal(s.wageDebt, 0);
  assert.equal(act.recruit(s).ok, true);
  assert.equal(s.money, 6);
});

test('预设 A14：代加工 7 分钟 28 金，恰好买枪、弹、招人', () => {
  const s = make('A14');
  act.assignCaptain(s, { kind: 'contract' });
  advance(s, 7 * 60 * S);
  assert.equal(s.money, 28);
  assert.equal(s.ammo.pistol1, 0);
  assert.equal(act.buyPistol(s).ok, true);
  assert.equal(act.buyAmmoBatch(s, 'pistol1').ok, true);
  act.assignCaptain(s, { kind: 'idle' });
  assert.equal(act.recruit(s).ok, true);
  assert.equal(s.money, 0);
});

test('预设 A15：买料自制毛利 4，买成品倒卖亏 2', () => {
  const s = make('A15');
  act.buyMaterials(s, 2);
  act.assignCaptain(s, { kind: 'line', lineId: 'base' });
  act.setLineActive(s, 'base', true);
  advance(s, 30 * S);
  assert.equal(s.money, 2);
  assert.equal(s.ammo.pistol1, 12);
  act.sellAmmoBatch(s, 'pistol1');
  assert.equal(s.money, 10);
  assert.equal(act.buyAmmoBatch(s, 'pistol1').ok, true);
  assert.equal(act.sellAmmoBatch(s, 'pistol1').ok, true);
  assert.equal(s.money, 8);
});

test('预设 A16：等待移交不占人，转岗后只移交一次', () => {
  const s = make('A16');
  const line = s.lines[0]!;
  advance(s, 1.1 * S);
  assert.deepEqual(stationStatuses(s, line), ['empty', 'waiting-handoff', 'working', 'empty', 'empty']);
  act.setLineStaff(s, 'base', 0);
  advance(s, 5 * S);
  assert.equal(line.stations[1]?.waitingHandoff, true, '甲批未离开冲压前，乙批一直等待');
  advance(s, 2.1 * S);
  assert.equal(line.stations[2]?.id, 2, '下游腾空后乙批移交到冲压');
  assert.equal(line.stations[3]?.id, 1);
  assert.equal(line.stations[1], null);
  advance(s, 60 * S);
  assert.equal(s.ammo.pistol1, 24);
  assert.equal(s.proficiency.pistol1, 2);
  assert.equal(s.materials, 0);
});

test('预设 A17：先待命后制造，队长不变', () => {
  const s = make('A17');
  advance(s, 3 * S);
  assert.equal(s.money, 0);
  assert.equal(s.workers, 3);
  s.money += 1; // 测试工具「＋1 金」
  advance(s, 60 * S);
  assert.equal(s.wageDebt, 2);
  assert.equal(s.workers, 1);
  assert.equal(s.lines[0]!.staff, 1);
  const r = advance(s, 60 * S);
  assert.equal(r.wagesDue, 1);
  assert.equal(s.wageDebt, 3);
  assert.equal(s.workers, 0);
  assert.equal(s.lines[0]!.staff, 0);
  assert.deepEqual(s.captain, { kind: 'idle' });
});
