import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import { serialize, deserialize } from '../src/core/save.ts';
import { ECONOMY } from '../src/core/config.ts';
import { claimFirstAmmoTask } from '../src/core/actions.ts';
import { evaluateTaskBoard, markTaskBoardSeen, partitionTaskItems } from '../src/core/tasks.ts';
import { buildWarehouseItems, resolveWarehouseView } from '../src/core/warehouse.ts';

function zeroAllWarehouseStock(s: ReturnType<typeof newGame>) {
  s.materials = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.pistols = 0;
  s.rifles = 0;
  s.damagedTutorialAk47 = 0;
  s.damagedWeapons = 0;
  s.workbenchBlueprint = 0;
  s.deviceParts = 0;
  s.gunParts = 0;
}

test('#102 warehouse: default shows all 10 items with distinct semantic icon slots', () => {
  const s = newGame(10_000);
  const vm = resolveWarehouseView(s, 'materials', false);
  assert.equal(vm.allItems.length, 10);
  assert.equal(vm.visibleItems.length, 10);
  assert.equal(vm.isEmptyFiltered, false);
  assert.equal(vm.activeItem?.id, 'materials');

  const byId = new Map(buildWarehouseItems(s).map((it) => [it.id, it]));
  assert.equal(byId.get('blueprint')?.slot, 'blueprint');
  assert.equal(byId.get('device-parts')?.slot, 'device_part');
  assert.equal(byId.get('gun-parts')?.slot, 'gun_part');
  assert.equal(byId.get('materials')?.slot, 'materials');
  assert.equal(byId.get('pistol1')?.slot, 'pistol_ammo');
  assert.equal(byId.get('rifle1')?.slot, 'rifle_ammo');
});

test('#102 warehouse: positive filter, selected fallback on depletion, empty state & recovery', () => {
  const s = newGame(10_000);
  zeroAllWarehouseStock(s);
  s.materials = 6;
  s.gunParts = 2;

  // 正库存筛选仅显示 materials 和 gun-parts
  const filtered = resolveWarehouseView(s, 'gun-parts', true);
  assert.equal(filtered.positiveCount, 2);
  assert.deepEqual(filtered.visibleItems.map((i) => i.id), ['materials', 'gun-parts']);
  assert.equal(filtered.activeItem?.id, 'gun-parts');
  assert.equal(filtered.isEmptyFiltered, false);

  // 选中项归零 -> 安全回落到剩余正库存项 materials
  s.gunParts = 0;
  const afterDeplete = resolveWarehouseView(s, 'gun-parts', true);
  assert.equal(afterDeplete.positiveCount, 1);
  assert.deepEqual(afterDeplete.visibleItems.map((i) => i.id), ['materials']);
  assert.equal(afterDeplete.activeItem?.id, 'materials');

  // 全部归零 -> 进入空仓筛选态，无崩溃且 activeItem=null
  s.materials = 0;
  const emptyFiltered = resolveWarehouseView(s, 'materials', true);
  assert.equal(emptyFiltered.positiveCount, 0);
  assert.equal(emptyFiltered.visibleItems.length, 0);
  assert.equal(emptyFiltered.activeItem, null);
  assert.equal(emptyFiltered.isEmptyFiltered, true);

  // 切回全部 -> 恢复 10 项展示与选中
  const restoredAll = resolveWarehouseView(s, 'materials', false);
  assert.equal(restoredAll.visibleItems.length, 10);
  assert.equal(restoredAll.activeItem?.id, 'materials');
  assert.equal(restoredAll.isEmptyFiltered, false);

  // 新增正库存 -> 在正库存筛选下即时同步恢复
  s.ammo.pistol1 = 12;
  const recovered = resolveWarehouseView(s, 'materials', true);
  assert.equal(recovered.positiveCount, 1);
  assert.deepEqual(recovered.visibleItems.map((i) => i.id), ['pistol1']);
  assert.equal(recovered.activeItem?.id, 'pistol1');
  assert.equal(recovered.isEmptyFiltered, false);
});

test('#49 tasks: claimable stays visible in activeItems; moves to doneItems only after claim', () => {
  const s = newGame(10_000);
  const startGold = s.money;

  // 未完工：activeItems 包含全部 7 项，doneItems 为空
  let board = evaluateTaskBoard(s);
  let part = partitionTaskItems(board.items);
  assert.equal(part.activeItems.length, 7);
  assert.equal(part.doneItems.length, 0);

  // 已完工待领（claimable）：仍必须留在 activeItems，绝不能折叠进 doneItems
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = false;
  board = evaluateTaskBoard(s);
  part = partitionTaskItems(board.items);
  const firstClaimable = part.activeItems.find((i) => i.id === 'first_ammo');
  assert.ok(firstClaimable, '待领任务必须保持可见');
  assert.equal(firstClaimable.status, 'claimable');
  assert.equal(part.doneItems.length, 0);

  // 领取后才移至底部 doneItems，并仅发放一次奖励
  const r1 = claimFirstAmmoTask(s);
  assert.equal(r1.ok, true);
  assert.equal(s.money, startGold + ECONOMY.firstAmmoTaskReward);

  board = evaluateTaskBoard(s);
  part = partitionTaskItems(board.items);
  assert.equal(part.activeItems.some((i) => i.id === 'first_ammo'), false);
  assert.deepEqual(part.doneItems.map((i) => i.id), ['first_ammo']);

  // 防重复领奖
  const r2 = claimFirstAmmoTask(s);
  assert.equal(r2.ok, false);
  assert.equal(s.money, startGold + ECONOMY.firstAmmoTaskReward);

  // 读档重开后分组一致，且无法二次领奖
  markTaskBoardSeen(s);
  const reloaded = deserialize(serialize(s));
  const boardAfter = evaluateTaskBoard(reloaded);
  const partAfter = partitionTaskItems(boardAfter.items);
  assert.deepEqual(partAfter.doneItems.map((i) => i.id), ['first_ammo']);
  assert.equal(boardAfter.hasUnread, false);

  const r3 = claimFirstAmmoTask(reloaded);
  assert.equal(r3.ok, false);
  assert.equal(reloaded.money, startGold + ECONOMY.firstAmmoTaskReward);
});
