import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import { serialize, deserialize } from '../src/core/save.ts';
import { ECONOMY } from '../src/core/config.ts';
import { claimFirstAmmoTask } from '../src/core/actions.ts';
import { evaluateTaskBoard, markTaskBoardSeen, partitionTaskItems } from '../src/core/tasks.ts';
import { buildWarehouseItems, formatDeckWarehouseStatus, formatWarehouseSummary, resolveWarehouseView } from '../src/core/warehouse.ts';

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

test('#102 warehouse: catalog keeps 10 semantic icon slots; default view lists only positive-stock items', () => {
  const s = newGame(10_000);
  const byId = new Map(buildWarehouseItems(s).map((it) => [it.id, it]));
  assert.equal(byId.size, 10);
  assert.equal(byId.get('blueprint')?.slot, 'blueprint');
  assert.equal(byId.get('device-parts')?.slot, 'device_part');
  assert.equal(byId.get('gun-parts')?.slot, 'gun_part');
  assert.equal(byId.get('materials')?.slot, 'materials');
  assert.equal(byId.get('pistol1')?.slot, 'pistol_ammo');
  assert.equal(byId.get('rifle1')?.slot, 'rifle_ammo');

  const vm = resolveWarehouseView(s, 'materials');
  assert.equal(vm.allItems.length, 10);
  assert.equal(vm.positiveOnly, true);
  assert.ok(vm.visibleItems.length > 0 && vm.visibleItems.every((it) => it.qty > 0));
  assert.equal(vm.visibleItems.length, vm.positiveCount);
  assert.equal(vm.isEmptyFiltered, false);
  assert.equal(vm.activeItem?.id, 'materials');

  // 即使传入历史参数 false，也始终仅列正库存持有物
  const forcedPositive = resolveWarehouseView(s, 'materials', false);
  assert.equal(forcedPositive.positiveOnly, true);
  assert.deepEqual(
    forcedPositive.visibleItems.map((i) => i.id),
    vm.visibleItems.map((i) => i.id),
  );
});

test('#102 warehouse: depletion fallback, empty state, restock recovery & save reload', () => {
  const s = newGame(10_000);
  zeroAllWarehouseStock(s);
  s.materials = 6;
  s.gunParts = 2;

  // 仅显示正库存持有物 materials 和 gun-parts
  const owned = resolveWarehouseView(s, 'gun-parts');
  assert.equal(owned.positiveCount, 2);
  assert.deepEqual(owned.visibleItems.map((i) => i.id), ['materials', 'gun-parts']);
  assert.equal(owned.activeItem?.id, 'gun-parts');
  assert.equal(owned.isEmptyFiltered, false);

  // 选中项归零 -> 从列表移除并安全回落到剩余持有物 materials
  s.gunParts = 0;
  const afterDeplete = resolveWarehouseView(s, 'gun-parts');
  assert.equal(afterDeplete.positiveCount, 1);
  assert.deepEqual(afterDeplete.visibleItems.map((i) => i.id), ['materials']);
  assert.equal(afterDeplete.activeItem?.id, 'materials');

  // 全部归零 -> 进入空仓态，无崩溃且 activeItem=null
  s.materials = 0;
  const emptyView = resolveWarehouseView(s, 'materials');
  assert.equal(emptyView.positiveCount, 0);
  assert.equal(emptyView.visibleItems.length, 0);
  assert.equal(emptyView.activeItem, null);
  assert.equal(emptyView.isEmptyFiltered, true);

  // 再次入库 -> 即时重新出现并自动可选中
  s.ammo.pistol1 = 12;
  const recovered = resolveWarehouseView(s, 'materials');
  assert.equal(recovered.positiveCount, 1);
  assert.deepEqual(recovered.visibleItems.map((i) => i.id), ['pistol1']);
  assert.equal(recovered.activeItem?.id, 'pistol1');
  assert.equal(recovered.isEmptyFiltered, false);

  // 存档读档后仍仅列出存档内实际持有物
  s.materials = 4;
  const reloaded = deserialize(serialize(s));
  const afterReload = resolveWarehouseView(reloaded, 'rifle1');
  assert.equal(afterReload.positiveCount, 2);
  assert.deepEqual(afterReload.visibleItems.map((i) => i.id), ['materials', 'pistol1']);
  assert.equal(afterReload.activeItem?.id, 'materials');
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

test('#102 warehouse: top summary & deck status strictly exclude zero-stock items across 4 states', () => {
  const s = newGame(10_000);
  zeroAllWarehouseStock(s);

  // 1. 混合（零库存 + 正库存）：仅保留正库存项
  s.materials = 6;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  assert.equal(formatWarehouseSummary(s), '原料 6');
  assert.equal(formatDeckWarehouseStatus(s), '原料 6');

  s.materials = 0;
  s.ammo.rifle1 = 12;
  assert.equal(formatWarehouseSummary(s), '步枪弹 12');
  assert.equal(formatDeckWarehouseStatus(s), '弹 12');

  // 2. 全部归零：不含任何零库存项，明确表达空仓
  zeroAllWarehouseStock(s);
  assert.equal(formatWarehouseSummary(s), '暂无持有物资');
  assert.equal(formatDeckWarehouseStatus(s), '暂无持有物资');
  assert.equal(/\b0\b/.test(formatWarehouseSummary(s)), false);
  assert.equal(/\b0\b/.test(formatDeckWarehouseStatus(s)), false);

  // 3. 耗尽归零（含仅余非弹药/非原料持有物回退）
  s.gunParts = 2;
  assert.equal(formatWarehouseSummary(s), '已持有 1 项');
  assert.equal(formatDeckWarehouseStatus(s), '已持有 1 项');
  s.gunParts = 0;
  assert.equal(formatWarehouseSummary(s), '暂无持有物资');
  assert.equal(formatDeckWarehouseStatus(s), '暂无持有物资');

  // 4. 补货恢复：重新出现对应正库存项
  s.materials = 4;
  s.ammo.pistol1 = 12;
  assert.equal(formatWarehouseSummary(s), '原料 4 · 手枪弹 12');
  assert.equal(formatDeckWarehouseStatus(s), '原料 4 · 弹 12');
});
