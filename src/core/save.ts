import { abortActiveBattle } from './expedition.ts';
import { createDefaultLoadoutPresets } from './loadout.ts';
import { SAVE_VERSION, newGame, type GameState } from './state.ts';
import { syncToReal } from './sim.ts';
import type { Report } from './report.ts';
import { localDayKey } from './market.ts';
import { MAP_TILE_IDS, RECIPES, type RecipeId } from './config.ts';
import { BELT_RAW_QUEUE_CAP, PRESS_BUFFER_CAP, WORKSHOP_SCHEMA_VERSION, cloneStructuralLayout, createDefaultWorkshopGrid, diagnoseWorkshopGrid, type RawBeltQueueItem } from './workshopGrid.ts';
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
  let refundedLegacyMaterials = 0;
  const workshop = data.workshop
    ? (() => {
        const rawWs = data.workshop as typeof data.workshop & {
          semiFinished?: Partial<Record<RecipeId, number>>;
        };
        const rawLayout = rawWs.layout ?? defaultWs.layout;
        const hasLoader = Object.values(rawLayout).some((c) => c && c.type === 'loader');
        // 仅当 schemaVersion !== 2 且布局中无 loader（RC4/RC5 老存档）时迁为默认两工序布局；
        // PR #14 预览档（缺 schemaVersion 但已有 loader）与 schemaVersion === 2 存档（即使清空全部 loader）均严格保留原布局。
        const needsSchemaV2Migration =
          rawWs.schemaVersion !== WORKSHOP_SCHEMA_VERSION && !hasLoader;
        const srcLayout = needsSchemaV2Migration ? defaultWs.layout : rawLayout;
        const legacyAuto = {
          autoBuyMaterials: Boolean(rawWs.autoBuyMaterials),
          autoSellAmmo: Boolean(rawWs.autoSellAmmo),
          autoSellKeepRounds: Math.max(0, Math.floor(rawWs.autoSellKeepRounds ?? 24)),
        };

        const nextLayout = Object.fromEntries(
          Object.entries(srcLayout).map(([k, c]) => {
            if (c.type === 'press') {
              // RC7-fix1 #22：RC5 直升替换默认格时强制继承旧全局配置；RC6 升级仅对缺省字段一次性继承，新档显式 false 严格保留
              const inheritBuy = needsSchemaV2Migration || c.autoBuyMaterials === undefined;
              const inheritSell = needsSchemaV2Migration || c.autoSellAmmo === undefined;
              const inheritKeep = needsSchemaV2Migration || c.autoSellKeepRounds === undefined;
              return [
                k,
                {
                  ...c,
                  staff: c.staff === undefined ? 1 : c.staff,
                  inputBuffer: Math.max(0, Math.min(PRESS_BUFFER_CAP, Math.floor(c.inputBuffer ?? 0))),
                  autoBuyMaterials: inheritBuy ? legacyAuto.autoBuyMaterials : Boolean(c.autoBuyMaterials),
                  autoSellAmmo: inheritSell ? legacyAuto.autoSellAmmo : Boolean(c.autoSellAmmo),
                  autoSellKeepRounds: Math.max(
                    0,
                    Math.floor(inheritKeep ? legacyAuto.autoSellKeepRounds : (c.autoSellKeepRounds ?? 24)),
                  ),
                },
              ];
            }
            if (c.type === 'loader') {
              return [k, c.staff === undefined ? { ...c, staff: 1 } : { ...c }];
            }
            return [k, { ...c }];
          }),
        );

        // SD-8172837597 (#91)：旧存档缺省 rawQueues 时安全初始化为空对象，完整保留所有既有 inProgress/WIP 批次
        const restoredQueues: Record<string, RawBeltQueueItem[]> = {};
        let maxSeq = typeof rawWs.rawQueueSeq === 'number' && Number.isFinite(rawWs.rawQueueSeq)
          ? Math.max(0, Math.floor(rawWs.rawQueueSeq))
          : 0;
        if (rawWs.rawQueues && typeof rawWs.rawQueues === 'object') {
          for (const [k, arr] of Object.entries(rawWs.rawQueues)) {
            if (!Array.isArray(arr) || arr.length === 0) continue;
            const kept: RawBeltQueueItem[] = [];
            for (const it of arr) {
              if (!it || typeof it !== 'object') continue;
              const seq = typeof it.seq === 'number' && Number.isFinite(it.seq) ? Math.max(1, Math.floor(it.seq)) : (maxSeq + 1);
              if (seq > maxSeq) maxSeq = seq;
              const enqueuedAtMs = typeof it.enqueuedAtMs === 'number' && Number.isFinite(it.enqueuedAtMs) ? Math.max(0, it.enqueuedAtMs) : 0;
              const progress =
                typeof it.progress === 'number' && Number.isFinite(it.progress)
                  ? Math.max(0, Math.min(1, it.progress))
                  : undefined;
              if (kept.length < BELT_RAW_QUEUE_CAP) {
                kept.push({ seq, enqueuedAtMs, qty: 1, ...(progress !== undefined ? { progress } : {}) });
              } else {
                refundedLegacyMaterials += 1;
              }
            }
            if (kept.length > 0) restoredQueues[k] = kept;
          }
        }
        const restoredRr: Record<string, number> = {};
        if (rawWs.rawFeedRrIndex && typeof rawWs.rawFeedRrIndex === 'object') {
          for (const [k, v] of Object.entries(rawWs.rawFeedRrIndex)) {
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
              restoredRr[k] = Math.floor(v);
            }
          }
        }
        const restoredFeedNext: Record<string, number> = {};
        if (rawWs.rawFeedNextMs && typeof rawWs.rawFeedNextMs === 'object') {
          for (const [k, v] of Object.entries(rawWs.rawFeedNextMs)) {
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
              restoredFeedNext[k] = v;
            }
          }
        }

        const nextWs = {
          ...defaultWs,
          ...rawWs,
          schemaVersion: WORKSHOP_SCHEMA_VERSION,
          layout: nextLayout,
          history: Array.isArray(rawWs.history)
            ? rawWs.history.map((h) => cloneStructuralLayout(h ?? {}, legacyAuto))
            : [],
          rawQueues: restoredQueues,
          rawQueueSeq: maxSeq,
          rawFeedRrIndex: restoredRr,
          rawFeedNextMs: restoredFeedNext,
        };
        delete (nextWs as { semiFinished?: unknown }).semiFinished;

        const diag = diagnoseWorkshopGrid(nextWs);

        // 兼容 PR #15 预览档迁移 1：将旧全局 semiFinished 逐批迁入对应配方加工台 inputBuffer（超上限退还原料），并删除旧字段确保幂等
        const legacySemi = rawWs.semiFinished;
        if (legacySemi && typeof legacySemi === 'object') {
          for (const rec of ['pistol1', 'rifle1'] as const) {
            let count = Math.max(0, Math.floor(legacySemi[rec] ?? 0));
            if (count <= 0) continue;
            // 优先分配给已连通的同配方加工台，其次任意同配方加工台
            const pressIds = [
              ...diag.connectedPressIds,
              ...Object.keys(nextLayout).filter(
                (id) => nextLayout[id]?.type === 'press' && !diag.connectedPressIds.includes(id),
              ),
            ].filter((id) => (nextLayout[id]?.recipe ?? 'pistol1') === rec);
            for (const pid of pressIds) {
              if (count <= 0) break;
              const pc = nextLayout[pid]!;
              const cur = Math.max(0, Math.floor(pc.inputBuffer ?? 0));
              const room = Math.max(0, PRESS_BUFFER_CAP - cur);
              const give = Math.min(room, count);
              if (give > 0) {
                pc.inputBuffer = cur + give;
                count -= give;
              }
            }
            if (count > 0) {
              refundedLegacyMaterials += count * RECIPES[rec].materialsPerBatch;
            }
          }
        }

        // 兼容 PR #15 预览档迁移 2：若 loader.inProgress 为真但缺失 inProgressRecipe，按其旧 recipe 或可达下游加工台配方推导
        for (const [lid, cell] of Object.entries(nextLayout)) {
          if (cell.type !== 'loader' || !cell.inProgress || cell.inProgressRecipe) continue;
          const legacyRec = cell.recipe;
          if (legacyRec === 'pistol1' || legacyRec === 'rifle1') {
            cell.inProgressRecipe = legacyRec;
            delete cell.recipe;
            continue;
          }
          const reachable = diag.loaderToPresses[lid] ?? [];
          const inferred = reachable
            .map((pid) => nextLayout[pid]?.recipe)
            .find((r): r is RecipeId => r === 'pistol1' || r === 'rifle1');
          cell.inProgressRecipe = inferred ?? 'pistol1';
        }

        return nextWs;
      })()
    : defaultWs;

  return {
    ...(data as GameState),
    materials: (data.materials ?? 0) + refundedLegacyMaterials,
    lines,
    workshop,
    flags: {
      firstAmmoTaskCompleted: Boolean(data.flags?.firstAmmoTaskPaid) || Boolean(data.flags?.firstAmmoTaskCompleted),
      firstAmmoTaskPaid: Boolean(data.flags?.firstAmmoTaskPaid),
      guideSkipped: Boolean(data.flags?.guideSkipped),
      seenTips: data.flags?.seenTips && typeof data.flags.seenTips === 'object' ? { ...data.flags.seenTips } : {},
      ...(typeof data.flags?.mainlineStepReached === 'number' && Number.isFinite(data.flags.mainlineStepReached)
        ? { mainlineStepReached: Math.max(0, Math.floor(data.flags.mainlineStepReached)) }
        : {}),
      ...(typeof data.flags?.taskSeenSig === 'string' ? { taskSeenSig: data.flags.taskSeenSig } : {}),
      ...(data.flags?.taskBoxOpenedOnce ? { taskBoxOpenedOnce: true } : {}),
      ...(data.flags?.postExpandTaskSeen ? { postExpandTaskSeen: true } : {}),
      ...(data.flags?.taskFirstSaleDone ? { taskFirstSaleDone: true } : {}),
    },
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
    expedition: data.expedition
      ? {
          ...data.expedition,
          targetName:
            data.expedition.targetTileId === MAP_TILE_IDS.tutorialWreck || data.expedition.targetName === '教学残骸'
              ? '近海漂浮残骸'
              : data.expedition.targetName,
        }
      : null,
    autoLoopExplore: data.autoLoopExplore ?? {},
    autoLoopStats: data.autoLoopStats ?? null,
    activeBattle: data.activeBattle
      ? {
          ...data.activeBattle,
          targetName:
            data.activeBattle.targetTileId === MAP_TILE_IDS.tutorialWreck || data.activeBattle.targetName === '教学残骸'
              ? '近海漂浮残骸'
              : data.activeBattle.targetName,
        }
      : null,
    loadoutPresets:
      Array.isArray(data.loadoutPresets) && data.loadoutPresets.length > 0
        ? data.loadoutPresets
        : createDefaultLoadoutPresets(),
    recentCashLedger: Array.isArray(data.recentCashLedger) ? data.recentCashLedger : [],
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
