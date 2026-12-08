// 验收用测试存档。只在「测试存档」模式使用，与正式存档分开保存（PRD 第 11 节）。
import { MINUTE_MS } from './config.ts';
import { newGame, type GameState } from './state.ts';

export interface Preset {
  id: string;
  title: string;
  /** 玩家照做的步骤与预期 */
  guide: string;
  make(nowRealMs: number): GameState;
}

/** 让下一次工资结算在 3 秒后发生，方便观察 */
function nearMinute(s: GameState): void {
  s.clockMs = 10 * MINUTE_MS - 3_000;
}

function base(now: number): GameState {
  const s = newGame(now);
  s.flags.firstAmmoTaskPaid = true;
  s.materials = 0;
  return s;
}

export const PRESETS: readonly Preset[] = [
  {
    id: 'A02',
    title: 'A02 调人、断料与同线并行',
    guide:
      '队长和 1 名队员都在基础线，原料 4 份、手枪弹开工。①看到两个批次分处不同工位；②点「队长回到待命」和「−」撤人，对应工位显示缺人暂停、进度条不动；③再派回，进度从原处继续；④两批入库后显示缺料，库存 24 发、原料 0。',
    make(now) {
      const s = base(now);
      s.materials = 4;
      s.workers = 1;
      const line = s.lines[0]!;
      line.recipe = 'pistol1';
      line.active = true;
      line.staff = 1;
      s.captain = { kind: 'line', lineId: 'base' };
      return s;
    },
  },
  {
    id: 'A03',
    title: 'A03 第 25 批升高级工',
    guide:
      '手枪弹已累计 24 批、原料 2 份，队长在基础线开工。约 25 秒后入库：熟练度表显示 25 批「高级工」，出现「开设一级手枪弹专用线（0/1）」。开一条后按钮消失；专用线只能做手枪弹；基础线仍可切换步枪弹（已赠送步枪配方）。再点测试工具「手枪弹设为 300 批」，可开到 5 条。',
    make(now) {
      const s = base(now);
      s.materials = 2;
      s.proficiency.pistol1 = 24;
      s.learned.rifle1 = true;
      const line = s.lines[0]!;
      line.recipe = 'pistol1';
      line.active = true;
      s.captain = { kind: 'line', lineId: 'base' };
      return s;
    },
  },
  {
    id: 'A13',
    title: 'A13 欠薪与主动还款',
    guide:
      '10 名待命队员、余额 6 金、库存 24 发手枪弹，3 秒后发工资：应付 10、实付 6、欠薪 4，遣散 4 人。到黑市卖弹得到新收入，欠薪不变。到招募页还 2 → 仍欠 2 且禁招；再还 2 → 欠 0，可按名额和费用招募。',
    make(now) {
      const s = base(now);
      s.mechanicLevel = 4;
      s.workers = 10;
      s.money = 6;
      s.ammo.pistol1 = 24;
      nearMinute(s);
      return s;
    },
  },
  {
    id: 'A14',
    title: 'A14 零资产恢复',
    guide:
      '无钱、无料、无枪、无普通队员、无欠薪。招募页点「开始代加工」，14 单（7 分钟）后得 28 金，库存弹药不增加。然后黑市买手枪 12、买一批手枪弹 10，招募 1 人 6，余额正好 0。',
    make(now) {
      const s = base(now);
      s.pistols = 0;
      return s;
    },
  },
  {
    id: 'A15',
    title: 'A15 买料自制与倒卖',
    guide:
      '余额 6 金。黑市买 2 份原料（−4，余额 2），队长在基础线开工做一批手枪弹：库存 +12、金币仍为 2（自用不算收入）。卖出一批 +8，余额 10（毛利 8−4＝4）。再买一批成品 −10、卖出 +8，余额 8，亏 2，无法套利。',
    make(now) {
      const s = base(now);
      s.money = 6;
      s.lines[0]!.recipe = 'pistol1';
      return s;
    },
  },
  {
    id: 'A16',
    title: 'A16 等待移交',
    guide:
      '甲批刚进「检测」（需 6 秒），乙批在「冲压」差 1 秒完成；队长＋1 名队员在线。约 1 秒后乙批显示「等待移交」，不占人。点「−」让队员转岗：甲批继续（队长）、乙批停在冲压。甲批进入入库后，乙批移交到检测，只移交一次。最终库存 24 发、熟练度 +2、原料不变。',
    make(now) {
      const s = base(now);
      s.workers = 1;
      s.money = 20; // 足够付测试期间工资，避免遣散干扰观察
      const line = s.lines[0]!;
      line.recipe = 'pistol1';
      line.staff = 1;
      line.stations[3] = { id: 1, recipe: 'pistol1', stage: 3, progress: 0, waitingHandoff: false };
      line.stations[2] = { id: 2, recipe: 'pistol1', stage: 2, progress: 7_000 * 100, waitingHandoff: false };
      s.nextBatchId = 3;
      s.captain = { kind: 'line', lineId: 'base' };
      return s;
    },
  },
  {
    id: 'A17',
    title: 'A17 遣散顺序',
    guide:
      '2 待命＋1 制造（基础线在做手枪弹，队长待命）、余额 3 金、无收入，3 秒后第一次发工资：余额 0、无人遣散。点测试工具「＋1 金」，第二分钟应付 3、实付 1、欠 2，遣散 2 名待命，保留制造 1 人。第三分钟应付 1、欠薪累计 3，遣散制造，在制批次显示缺人暂停，队长仍为待命。',
    make(now) {
      const s = base(now);
      s.workers = 3;
      s.money = 3;
      s.materials = 20;
      const line = s.lines[0]!;
      line.recipe = 'pistol1';
      line.active = true;
      line.staff = 1;
      nearMinute(s);
      return s;
    },
  },
];

export function findPreset(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}
