import { SAVE_VERSION, newGame, type GameState } from './state.ts';
import { syncToReal } from './sim.ts';
import type { Report } from './report.ts';

/** 最小键值存储接口；浏览器传 localStorage，测试传内存实现 */
export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const SAVE_KEY = 'sprout-defense/save';

export function serialize(s: GameState): string {
  return JSON.stringify(s);
}

export function deserialize(raw: string): GameState {
  const data = JSON.parse(raw) as Partial<GameState>;
  if (data.version !== SAVE_VERSION) {
    throw new Error(`存档版本不兼容：${String(data.version)}，当前 ${SAVE_VERSION}`);
  }
  return data as GameState;
}

export function save(kv: KV, s: GameState): void {
  kv.setItem(SAVE_KEY, serialize(s));
}

/**
 * 读档并与真实时间对账，随即写回，保证刷新或重复登录不会重复结算同一段时间。
 * 无存档时返回 null，由界面引导注册。
 */
export function loadAndSync(kv: KV, nowRealMs: number): { state: GameState; report: Report } | null {
  const raw = kv.getItem(SAVE_KEY);
  if (!raw) return null;
  const state = deserialize(raw);
  const report = syncToReal(state, nowRealMs);
  save(kv, state);
  return { state, report };
}

export function register(kv: KV, nowRealMs: number): GameState {
  const s = newGame(nowRealMs);
  save(kv, s);
  return s;
}
