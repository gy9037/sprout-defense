// M1 验收项自动化测试：A01 A02 A03 A13 A14 A15 A16 A17（PRD v1.1 第 11 节）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newGame, type GameState } from '../src/core/state.ts';
import { advance, syncToReal } from '../src/core/sim.ts';
import * as act from '../src/core/actions.ts';
import { stationStatuses, lineStartBlock, tierOf } from '../src/core/production.ts';
import { OFFLINE_CAP_MS } from '../src/core/config.ts';

const S = 1000;
const MIN = 60 * S;

function captainMakesPistol(s: GameState): void {
  assert.deepEqual(act.assignCaptain(s, { kind: 'line', lineId: 'base' }), { ok: true });
  assert.deepEqual(act.setLineRecipe(s, 'base', 'pistol1'), { ok: true });
  assert.deepEqual(act.setLineActive(s, 'base', true), { ok: true });
}

test('A01 新档注册，队长一人完成首批', () => {
  const s = newGame(0);
  assert.equal(s.materials, 6);
  assert.equal(s.pistols, 1);
  assert.equal(s.learned.pistol1, true);
  assert.equal(s.learned.rifle1, false);
  assert.equal(s.money, 0);
  assert.equal(s.workers, 0);
  assert.equal(act.workerCap(s), 5);

  captainMakesPistol(s);
  advance(s, 29.9 * S);
  assert.equal(s.ammo.pistol1, 0, '30 秒前不得入库');
  const r = advance(s, 0.1 * S);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.materials, 2); // 第 1 批完工瞬间第 2 批已启动扣料
  assert.equal(s.proficiency.pistol1, 1);
  assert.equal(s.money, 0);
  assert.equal(r.income, 0);
  assert.equal(s.flags.firstAmmoTaskCompleted, false);
  // 跑完剩余 2 批（共 3 批）后才解锁首批任务金
  advance(s, 60 * S);
  assert.equal(s.ammo.pistol1, 36);
  assert.equal(s.materials, 0);
  assert.equal(s.proficiency.pistol1, 3);
  assert.equal(s.flags.firstAmmoTaskCompleted, true);
  assert.equal(act.claimFirstAmmoTask(s).ok, true);
  assert.equal(s.money, 40);

  // 再买料做一批：任务金不重发
  act.buyMaterials(s, 2);
  advance(s, 30 * S);
  assert.equal(s.ammo.pistol1, 48);
  assert.equal(s.money, 36);
  assert.equal(s.proficiency.pistol1, 4);
});

test('A02 调人暂停保留进度；断料只阻止新批；1 人不能并行', () => {
  const s = newGame(0);
  s.materials = 2; // 本用例验证断料仅阻止新批
  captainMakesPistol(s);
  advance(s, 10 * S); // 领料 4s 完成，装填 6/8s
  assert.equal(s.materials, 0, '启动即扣料');
  const b = s.lines[0]!.stations[1]!;
  assert.ok(b);
  act.assignCaptain(s, { kind: 'idle' });
  assert.deepEqual(stationStatuses(s, s.lines[0]!)[1], 'no-staff');
  advance(s, 60 * S);
  assert.equal(s.lines[0]!.stations[1]!.progress, 6 * S * 100, '暂停保留进度');
  act.assignCaptain(s, { kind: 'line', lineId: 'base' });
  assert.equal(lineStartBlock(s, s.lines[0]!), 'no-staff', '唯一一人在做该批');
  advance(s, 20 * S);
  assert.equal(s.ammo.pistol1, 12, '已扣料批次能做完，且只入库一次');
  assert.equal(lineStartBlock(s, s.lines[0]!), 'no-material');
  advance(s, 60 * S);
  assert.equal(s.ammo.pistol1, 12);
  assert.equal(s.materials, 0);
});

test('A02 同线两人可让两个批次在不同工位并行', () => {
  const s = newGame(0);
  s.materials = 2;
  s.money = 100;
  act.buyMaterials(s, 2);
  act.recruit(s);
  captainMakesPistol(s);
  act.setLineStaff(s, 'base', 1);
  advance(s, 4 * S); // 批1 领料完成→装填；同 tick 批2 尚未开始
  advance(s, 0.1 * S);
  const occupied = s.lines[0]!.stations.filter(Boolean).length;
  assert.equal(occupied, 2, '两人时第二批进入领料工位');
  assert.equal(s.materials, 0);
});

test('A03 第 25 批升高级工并开放专用线；他方配方不共享；300 批 +5', () => {
  const s = newGame(0);
  s.proficiency.pistol1 = 24;
  assert.equal(act.openApprenticeLine(s, 'pistol1').ok, false);
  s.materials = 2;
  captainMakesPistol(s);
  advance(s, 30 * S / 1.2); // 中级工 +20%：25 秒
  assert.equal(s.proficiency.pistol1, 25);
  assert.equal(tierOf(25).name, '高级工');
  assert.equal(act.openApprenticeLine(s, 'pistol1').ok, true);
  assert.equal(act.openApprenticeLine(s, 'pistol1').ok, false, '只开放 +1');
  assert.equal(act.openApprenticeLine(s, 'rifle1').ok, false, '步枪不共享');
  const app = s.lines[1]!;
  assert.equal(act.setLineRecipe(s, app.id, 'rifle1').ok, false, '专用线不可改配方');

  s.proficiency.pistol1 = 300;
  for (let i = 0; i < 4; i++) assert.equal(act.openApprenticeLine(s, 'pistol1').ok, true);
  assert.equal(act.openApprenticeLine(s, 'pistol1').ok, false);
  s.learned.rifle1 = true;
  assert.equal(act.setLineRecipe(s, 'base', 'rifle1').ok, true, '队长基础线仍通用');
});

test('A13 欠薪、新收入不自动还、部分偿还仍禁招、清零后可招', () => {
  const s = newGame(0);
  s.mechanicLevel = 4;
  s.workers = 10;
  s.money = 6;
  advance(s, 1 * MIN);
  assert.equal(s.money, 0);
  assert.equal(s.wageDebt, 4);
  assert.equal(s.workers, 6, '负担不起的 4 人被遣散，欠薪不抹');
  s.workers = 0; // 隔离后续工资
  s.money = 20; // 新收入
  assert.equal(s.wageDebt, 4, '新收入不自动还欠薪');
  assert.match(act.recruitBlock(s)!, /欠薪/);
  assert.equal(act.repayDebt(s, 2).ok, true);
  assert.equal(s.wageDebt, 2);
  assert.equal(act.recruit(s).ok, false);
  assert.equal(act.repayDebt(s, 2).ok, true);
  assert.equal(s.wageDebt, 0);
  assert.equal(act.recruit(s).ok, true);
  assert.equal(s.money, 10);
});

test('A14 零资产代加工 14 单 = 28 金，恰好够枪、弹、招募', () => {
  const s = newGame(0);
  s.materials = 0;
  s.pistols = 0;
  act.assignCaptain(s, { kind: 'contract' });
  advance(s, 7 * MIN);
  assert.equal(s.money, 28);
  assert.equal(s.ammo.pistol1, 0, '代加工不产自有成品');
  assert.equal(s.materials, 0);
  assert.equal(act.buyPistol(s).ok, true);
  assert.equal(act.buyAmmoBatch(s, 'pistol1').ok, true);
  assert.equal(act.recruit(s).ok, true);
  assert.equal(s.money, 0);
});

test('A15 买料自制出售毛利 4；自用不增金币；买成品倒卖亏损', () => {
  const s = newGame(0);
  s.materials = 0;
  s.flags.firstAmmoTaskPaid = true;
  s.money = 4;
  act.buyMaterials(s, 2);
  captainMakesPistol(s);
  advance(s, 30 * S);
  assert.equal(s.money, 0, '自用：金币不增');
  assert.equal(s.ammo.pistol1, 12);
  act.sellAmmoBatch(s, 'pistol1');
  assert.equal(s.money, 8, '8 − 2×2 = 4 毛利');
  s.money = 10;
  act.buyAmmoBatch(s, 'pistol1');
  act.sellAmmoBatch(s, 'pistol1');
  assert.equal(s.money, 8, '买 10 卖 8，不能套利');
});

test('A16 等待移交不占人；下游腾空只移交一次', () => {
  const s = newGame(0);
  s.money = 100;
  s.flags.firstAmmoTaskPaid = true;
  s.materials = 0;
  act.recruit(s);
  act.setLineRecipe(s, 'base', 'pistol1');
  const line = s.lines[0]!;
  // 手工布置：甲批在检测（3），乙批在冲压（2）差 0.1 秒完成
  line.stations[3] = { id: 1, recipe: 'pistol1', stage: 3, progress: 0, waitingHandoff: false };
  line.stations[2] = { id: 2, recipe: 'pistol1', stage: 2, progress: 7.9 * S * 100, waitingHandoff: false };
  s.nextBatchId = 3;
  act.assignCaptain(s, { kind: 'line', lineId: 'base' });
  act.setLineStaff(s, 'base', 1);
  advance(s, 0.2 * S);
  assert.equal(line.stations[2]!.waitingHandoff, true);
  assert.deepEqual(stationStatuses(s, line), ['empty', 'empty', 'waiting-handoff', 'working', 'empty']);
  // 乙批工作人员转岗；甲批仍有队长
  act.setLineStaff(s, 'base', 0);
  advance(s, 5.7 * S); // 甲批检测还差 0.1 秒
  assert.equal(line.stations[2]?.waitingHandoff, true, '下游未腾空前一直等待');
  assert.equal(line.stations[3]?.id, 1);
  advance(s, 0.1 * S); // 甲批检测完成进入入库，同一时刻乙批移交
  assert.equal(line.stations[3]?.id, 2, '下游腾空后乙批移交');
  assert.equal(line.stations[3]?.progress, 0, '移交后从 0 计时，不带走等待时间');
  assert.equal(line.stations[4]?.id, 1);
  assert.equal(line.stations[2], null);
  advance(s, 60 * S);
  assert.equal(s.ammo.pistol1, 24, '两批各入库一次');
  assert.equal(s.proficiency.pistol1, 2);
  assert.equal(s.materials, 0, '不重复扣料');
});

test('A17 遣散顺序：先待命后制造，队长不变', () => {
  const s = newGame(0);
  s.workers = 3;
  s.lines[0]!.staff = 1;
  s.money = 3;
  advance(s, 1 * MIN);
  assert.equal(s.money, 0);
  assert.equal(s.workers, 3);
  s.money = 1;
  advance(s, 1 * MIN);
  assert.equal(s.wageDebt, 2);
  assert.equal(s.workers, 1);
  assert.equal(s.lines[0]!.staff, 1, '保留制造 1 人');
  const r = advance(s, 1 * MIN);
  assert.equal(r.wagesDue, 1);
  assert.equal(s.wageDebt, 3);
  assert.equal(s.workers, 0);
  assert.equal(s.lines[0]!.staff, 0);
  assert.deepEqual(s.captain, { kind: 'idle' });
});

test('离线：最多 8 小时，重复同步不重复记账（A12/A21 规则层前置）', () => {
  const s = newGame(0);
  s.workers = 2;
  s.captain = { kind: 'contract' };
  s.money = 1000;
  const r = syncToReal(s, 9 * 60 * MIN);
  assert.equal(r.elapsedMs, OFFLINE_CAP_MS);
  assert.equal(r.wagesPaid, 960);
  assert.equal(s.money, 1000 + 480 * 4 - 960);
  const again = syncToReal(s, 9 * 60 * MIN);
  assert.equal(again.elapsedMs, 0);
  assert.equal(s.money, 1000 + 480 * 4 - 960);
});
