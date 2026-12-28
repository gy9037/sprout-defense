import type { IconSlot } from '../assets/icons.ts';
import type { GameState } from './state.ts';

export interface WarehouseItem {
  id: string;
  slot: IconSlot;
  name: string;
  qty: number;
  unit: string;
  desc: string;
  dataK?: string;
}

export interface WarehouseViewModel {
  allItems: WarehouseItem[];
  visibleItems: WarehouseItem[];
  positiveCount: number;
  activeItem: WarehouseItem | null;
  positiveOnly: boolean;
  isEmptyFiltered: boolean;
}

/**
 * 构建物资仓完整物品列表（复用仓库已有语义图标槽位，不改动任何经济/黑市逻辑）。
 * 注：正式逐物品图标将由项目经理确认后交付，当前阶段仅预留固定尺寸槽位并复用现有资源或占位 SVG。
 */
export function buildWarehouseItems(s: GameState): WarehouseItem[] {
  return [
    { id: 'materials', slot: 'materials', name: '子弹原料', qty: s.materials, unit: '份', desc: '生产手枪弹（2 料/批）与步枪弹（3 料/批）的基础原料；黑市价 2 金/份。' },
    { id: 'pistol1', slot: 'pistol_ammo', name: '一级手枪弹', qty: s.ammo.pistol1, unit: '发', desc: '适配手枪；1 批 = 12 发，当日独立阶梯收购（8 / 6 / 5 金/批）。' },
    { id: 'rifle1', slot: 'rifle_ammo', name: '一级步枪弹', qty: s.ammo.rifle1, unit: '发', desc: '适配 AK-47；1 批 = 12 发，当日独立阶梯收购（11 / 9 / 8 金/批）。' },
    { id: 'pistols', slot: 'pistol', name: '完好手枪', qty: s.pistols, unit: '把', desc: '基础副/主武器，黑市可购（12 金/把）。' },
    { id: 'rifles', slot: 'ak47', name: '完好 AK-47', qty: s.rifles, unit: '把', desc: '主力步枪，于回收整备台修复教学待修 AK-47 获得。' },
    { id: 'damaged-ak47', slot: 'damaged_weapon', name: '待修 AK-47', qty: s.damagedTutorialAk47, unit: '把', desc: '近海漂浮残骸固定获得；首修需 2 枪械零件 + 4 金，首修前受防误拆保护。', dataK: 'damaged-ak47' },
    { id: 'damaged-weapons', slot: 'damaged_weapon', name: '待拆损坏件', qty: s.damagedWeapons, unit: '件', desc: '可在回收整备台拆解为 2 个枪械零件。', dataK: 'damaged-weapons' },
    { id: 'blueprint', slot: 'blueprint', name: '整备台图纸', qty: s.workbenchBlueprint, unit: '张', desc: '用于研究回收整备台（图纸×1 + 4 金）。', dataK: 'blueprint' },
    { id: 'device-parts', slot: 'device_part', name: '设备零件', qty: s.deviceParts, unit: '个', desc: '用于部署回收整备台（需 3 个，不可替代枪械零件）。', dataK: 'device-parts' },
    { id: 'gun-parts', slot: 'gun_part', name: '枪械零件', qty: s.gunParts, unit: '个', desc: '拆解损坏武器获得，用于维修 AK-47 或在黑市出售（2 金/个）。', dataK: 'gun-parts' },
  ];
}

/**
 * 解析两处物资仓共用的正库存视图与安全选中回落逻辑。
 * - 默认且始终仅保留 qty > 0 的已持有物品，不再暴露未持有槽位；
 * - 若当前选中项消耗归零，则安全回落至 visibleItems[0]，空仓时返回 null；
 * - 新增正库存后自动恢复展示与选中。
 */
export function resolveWarehouseView(
  s: GameState,
  selectedSlot: string,
  _positiveOnly = true,
): WarehouseViewModel {
  const allItems = buildWarehouseItems(s);
  const visibleItems = allItems.filter((it) => it.qty > 0);
  const positiveCount = visibleItems.length;
  const activeItem =
    visibleItems.length > 0
      ? (visibleItems.find((it) => it.id === selectedSlot) ?? visibleItems[0]!)
      : null;

  return {
    allItems,
    visibleItems,
    positiveCount,
    activeItem,
    positiveOnly: true,
    isEmptyFiltered: visibleItems.length === 0,
  };
}

/**
 * 物资仓顶部摘要：严格排除所有 qty <= 0 的零库存项。
 * - 优先展示核心物资（原料、手枪弹、步枪弹）中的正库存项；
 * - 若三项核心物资均为 0 但仍持有其他物品，则显示「已持有 N 项」；
 * - 全部为零库存时返回「暂无持有物资」。
 */
export function formatWarehouseSummary(s: GameState): string {
  const parts: string[] = [];
  if (s.materials > 0) parts.push(`原料 ${s.materials}`);
  if (s.ammo.pistol1 > 0) parts.push(`手枪弹 ${s.ammo.pistol1}`);
  if (s.ammo.rifle1 > 0) parts.push(`步枪弹 ${s.ammo.rifle1}`);
  if (parts.length > 0) return parts.join(' · ');
  const positiveCount = resolveWarehouseView(s, '').positiveCount;
  return positiveCount > 0 ? `已持有 ${positiveCount} 项` : '暂无持有物资';
}

/**
 * 工坊甲板物资仓热区状态：严格排除 qty <= 0 的零库存项。
 */
export function formatDeckWarehouseStatus(s: GameState): string {
  const parts: string[] = [];
  const totalAmmo = s.ammo.pistol1 + s.ammo.rifle1;
  if (s.materials > 0) parts.push(`原料 ${s.materials}`);
  if (totalAmmo > 0) parts.push(`弹 ${totalAmmo}`);
  if (parts.length > 0) return parts.join(' · ');
  const positiveCount = resolveWarehouseView(s, '').positiveCount;
  return positiveCount > 0 ? `已持有 ${positiveCount} 项` : '暂无持有物资';
}
