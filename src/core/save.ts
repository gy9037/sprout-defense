import { abortActiveBattle } from './expedition.ts';
import { createDefaultLoadoutPresets } from './loadout.ts';
import { SAVE_VERSION, newGame, type GameState } from './state.ts';
import { syncToReal } from './sim.ts';
import type { Report } from './report.ts';
import { localDayKey } from './market.ts';
import { createDefaultWorkshopGrid } from './workshopGrid.ts';
import { createInitialWorld, patchWorldResourcePoints } from './world.ts';

/** 最小键值存储接口；浏览器传 localStorage，测试传内存实现 */
export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 正式存档 */
export const SAVE_KEY = 'sprout-defense/save';
/** 验收测试存档，与正式存档分开（PRD 第 11 节） */
export const TEST_SAVE_KEY = 'sprout-defense/test-save';

export function serialize(s: GameState): string {
  return JSON.stringify(s);
}

export function deserialize(raw: string): GameState {
  const data = JSON.parse(raw) as Partial<GameState>;
  if (data.version !== SAVE_VERSION) {
    throw new Error(`存档版本不兼容：${String(data.version)}，当前 ${SAVE_VERSION}`);
  }
  // 兼容 M1/M2/M3/RC3 旧存档：补齐 RC4 新增高阶资源点与网格工坊默认值，不丢原有经营进度
  const world = data.world ?? createInitialWorld();
  patchWorldResourcePoints(world);

  const lines = (data.lines ?? []).map((l) => ({
    ...l,
    autoBuyMaterials: l.autoBuyMaterials ?? false,
    autoSellAmmo: l.autoSellAmmo ?? false,
    autoSellKeepRounds: l.autoSellKeepRounds ?? 24,
  }));

  const defaultWs = createDefaultWorkshopGrid(false);
  const workshop = data.workshop
    ? {
        ...defaultWs,
        ...data.workshop,
        layout: (() => {
          const raw = data.workshop.layout ?? defaultWs.layout;
          // 兼容 RC4/RC5 老存档：若布局中尚无「装料台」，平滑迁移为含装料台的默认两工序连通布局
          const hasLoader = Object.values(raw).some((c) => c && c.type === 'loader');
          const srcLayout = hasLoader ? raw : defaultWs.layout;
          return Object.fromEntries(
            Object.entries(srcLayout).map(([k, c]) => [
              k,
              (c.type === 'press' || c.type === 'loader') && c.staff === undefined ? { ...c, staff: 1 } : c,
            ]),
          );
        })(),
        history: Array.isArray(data.workshop.history) ? data.workshop.history : [],
      }
    : defaultWs;

  return {
    ...(data as GameState),
    lines,
    workshop,
    rifles: data.rifles ?? 0,
    workbenchBlueprint: data.workbenchBlueprint ?? 0,
    deviceParts: data.deviceParts ?? 0,
    gunParts: data.gunParts ?? 0,
    damagedTutorialAk47: data.damagedTutorialAk47 ?? 0,
    damagedWeapons: data.damagedWeapons ?? 0,
    workbench: data.workbench ?? {
      researched: false,
      deployed: false,
      firstRifleRepaired: false,
    },
    world,
    expedition: data.expedition ?? null,
    autoLoopExplore: data.autoLoopExplore ?? {},
    autoLoopStats: data.autoLoopStats ?? null,
    activeBattle: data.activeBattle ?? null,
    loadoutPresets:
      Array.isArray(data.loadoutPresets) && data.loadoutPresets.length > 0
        ? data.loadoutPresets
        : createDefaultLoadoutPresets(),
    dailySales: data.dailySales ?? {
      dayKey: localDayKey(data.lastRealMs ?? Date.now()),
      batchesSold: { pistol1: 0, rifle1: 0 },
    },
  };
}

export function save(kv: KV, s: GameState, key: string = SAVE_KEY): void {
  kv.setItem(key, serialize(s));
}

/**
 * 读档并与真实时间对账，随即写回，保证刷新或重复登录不会重复结算同一段时间。
 * 若上次离开时处于未结算的战斗中，按 PRD 第 07 节（A09）恢复开战前快照，不按战败或撤退结算，
 * 且不回滚更早的首探、整备或经营账本。
 */
export function loadAndSync(
  kv: KV,
  nowRealMs: number,
  key: string = SAVE_KEY,
): { state: GameState; report: Report; battleAbortedOnReload?: boolean } | null {
  const raw = kv.getItem(key);
  if (!raw) return null;
  const state = deserialize(raw);
  let battleAbortedOnReload = false;
  if (state.activeBattle && !state.activeBattle.settled) {
    abortActiveBattle(state);
    battleAbortedOnReload = true;
  }
  const report = syncToReal(state, nowRealMs);
  save(kv, state, key);
  return { state, report, battleAbortedOnReload };
}

export function register(kv: KV, nowRealMs: number, key: string = SAVE_KEY): GameState {
  const s = newGame(nowRealMs);
  // RC2：注册新档后，免费核心人力默认已在基础线就位，选定配方即可自动投产
  s.captain = { kind: 'line', lineId: 'base' };
  save(kv, s, key);
  return s;
}
