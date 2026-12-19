// 验收用测试存档。只在「测试存档」模式使用，与正式存档分开保存（PRD 第 11 节）。
import { MAP_TILE_IDS, MINUTE_MS, TUTORIAL_WRECK_LOOT } from './config.ts';
import { newGame, type GameState } from './state.ts';
import { findTile } from './world.ts';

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

function readyForSalvageBattle(now: number): GameState {
  const s = base(now);
  s.money = 20;
  s.mechanicLevel = 2;
  s.workers = 2;
  s.pistols = 1;
  s.rifles = 1;
  s.ammo.pistol1 = 12;
  s.ammo.rifle1 = 12;
  s.learned.rifle1 = true;
  s.proficiency.pistol1 = 1;
  s.proficiency.rifle1 = 1;
  s.workbench.researched = true;
  s.workbench.deployed = true;
  s.workbench.firstRifleRepaired = true;
  s.world.tutorialWreckClaimed = true;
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
    id: 'A04',
    title: 'A04 招人、调岗、预览出发并正式派遣',
    guide:
      '余额 40 金、手枪 1、一级手枪弹 12 发、普通人力 0/3。①切到「区域图／备战」可见队长不可出征，待命不足无法出发；②切「招募／调度」招 1 人（余额 34、待命 1），若派上产线则待命 0 无法出发，调回待命后可出发；③选「近海漂浮残骸」查看出发前人数、装备、余弹与收支预览，点「正式派遣」：待命 0、出征 1，出发后快照锁定，点击增援或调回均被拒。',
    make(now) {
      const s = base(now);
      s.money = 40;
      s.ammo.pistol1 = 12;
      s.proficiency.pistol1 = 1;
      return s;
    },
  },
  {
    id: 'A05',
    title: 'A05 近海漂浮残骸首探、刷新与重访',
    guide:
      '1 名待命队员、手枪 1、一级手枪弹 12 发、余额 30 金。①在「区域图／备战」选「近海漂浮残骸」并正式派遣；②快进 10 秒完成首探：无战斗、无控制权、不扣普通点配额，固定入库图纸 1、设备零件 3、待修 AK-47 1、待拆损坏件 1、子弹原料 3；③刷新并再次派往近海漂浮残骸，快进 10 秒后不重复发奖。',
    make(now) {
      const s = base(now);
      s.money = 30;
      s.workers = 1;
      s.ammo.pistol1 = 12;
      s.proficiency.pistol1 = 1;
      return s;
    },
  },
  {
    id: 'A06',
    title: 'A06 整备台研究部署、拆一修一与首批步枪弹',
    guide:
      '首探完成态：余额 34、图纸 1、设备零件 3、待修 AK-47 1、待拆损坏件 1、原料 3、普通队员 1、手枪 1、手枪弹 12。①在「黑市／整备台」研究整备台（−4 金）、部署整备台（−3 设备零件，机械师升 Ⅱ 级上限 3→5）；②拆待拆损坏件得 2 枪械零件，修教学 AK-47（−2 枪械零件 −4 金）得完好 AK-47；③黑市买一级步枪弹配方（−8 金），在「仓库／制造」用首探 3 份原料造 12 发步枪弹（45 秒）；④补招第 2 人（−6 金），切「区域图／备战」为 2 名队员分别配手枪+12 弹与 AK-47+12 弹校验通过。',
    make(now) {
      const s = base(now);
      s.money = 34;
      s.workers = 1;
      s.ammo.pistol1 = 12;
      s.proficiency.pistol1 = 1;
      s.world.tutorialWreckClaimed = true;
      s.workbenchBlueprint = TUTORIAL_WRECK_LOOT.workbenchBlueprint;
      s.deviceParts = TUTORIAL_WRECK_LOOT.deviceParts;
      s.damagedTutorialAk47 = TUTORIAL_WRECK_LOOT.damagedTutorialAk47;
      s.damagedWeapons = TUTORIAL_WRECK_LOOT.damagedWeapons;
      s.materials = TUTORIAL_WRECK_LOOT.materials;
      return s;
    },
  },
  {
    id: 'A07',
    title: 'A07 战场单选、框选、右键指挥与编组',
    guide:
      '双人就绪（手枪+24、AK-47+36）。在「区域图／备战」选「沿岸回收场」→「正式派遣」进入 2.5D 战场。验证：左键单选/拖框多选、右键地面移动（绕开中央货棚）、右键敌人集火、Ctrl+1/2/3 保存或覆盖编组、单按 1/2/3 仅选中存活成员，战后编组清空。',
    make: (now) => {
      const s = readyForSalvageBattle(now);
      s.ammo.pistol1 = 24;
      s.ammo.rifle1 = 36;
      const pp = s.loadoutPresets.find((p) => p.id === 'preset-pistol');
      if (pp) pp.ammo = 24;
      const pr = s.loadoutPresets.find((p) => p.id === 'preset-rifle');
      if (pr) pr.ammo = 36;
      return s;
    },
  },
  {
    id: 'A08',
    title: 'A08 占领圈争夺、刷怪唯一触发与有残敌取胜',
    guide:
      '双人就绪，派往「沿岸回收场」进入战场。①首次进右侧占领圈触发 2 只近战怪，原地反复进出圈不刷第三波；②敌人进圈争夺或离圈时进度暂停并保留；③占领过半（50%）再刷 1 只怪（仅一次）；④仅我方在圈累计 20 秒达 100% 即刻胜利（无需清场）。',
    make: readyForSalvageBattle,
  },
  {
    id: 'A09',
    title: 'A09 战斗四种出口结算与中途退出复原',
    guide:
      '双人就绪，派往「沿岸回收场」进入战场。可分别验证：①胜利（回收阵亡装备与余弹、带回战利品、占领并升机械师 Ⅲ 级上限 7）；②请求撤退 8 秒倒计时（幸存者带回装备与余弹、阵亡者全损、保留战利品、不占点）；③战败（装备余弹与战利品全损、不占点）；④中途退出或直接刷新页面（恢复战前快照，不回滚首探与整备进度）。',
    make: readyForSalvageBattle,
  },
  {
    id: 'A10',
    title: 'A10 占领后每分钟自动产出 3 份原料',
    guide:
      '沿岸回收场已占领（机械师 Ⅲ 级、上限 7），原料 0、基础线设为一级步枪弹开工且队长在岗。快进 1 分钟：自动入仓 3 份子弹原料并立即开新批（消耗 3 份进入领料），无需战斗或手动领取；立即刷新不会重复发料。',
    make(now) {
      const s = readyForSalvageBattle(now);
      s.mechanicLevel = 3;
      const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)!;
      yard.resourcePoint!.owner = 'player';
      yard.resourcePoint!.captureProgress = 100;
      yard.resourcePoint!.lastYieldClockMs = 0;
      const line = s.lines[0]!;
      line.recipe = 'rifle1';
      line.active = true;
      s.captain = { kind: 'line', lineId: 'base' };
      return s;
    },
  },
  {
    id: 'A11',
    title: 'A11 普通探索点测试用分品级配额',
    guide:
      '1 名待命队员、手枪 1、手枪弹 12。在「区域图／备战」选「北礁漂浮点」（测试配额：普通 2 / 精良 1 / 稀有 0）。第 1 次派遣快进 8 秒：仅获 2 份子弹原料，测试配额仍 3/3；继续派遣依次扣完普通（2→1→0）与精良（1→0），已空品级不出道具，总剩余归零后该点关闭。',
    make(now) {
      const s = base(now);
      s.money = 30;
      s.workers = 1;
      s.ammo.pistol1 = 12;
      s.world.tutorialWreckClaimed = true;
      return s;
    },
  },
  {
    id: 'A12',
    title: 'A12 离线超过 8 小时、先收后付与账单',
    guide:
      '5 名待命队员、余额 0、队长在岗代加工（+4 金/分，每 30 秒 +2 金）、库存手枪弹 24 发（不自动算作金币）、沿岸回收场已占领（+3 料/分）。点「模拟离线 9 小时」：只按 8 小时（480 分钟）结算，同刻先收代加工收入 1920 金再付工资，新增原料 1440；立即刷新不重复记账或重复弹窗。',
    make(now) {
      const s = readyForSalvageBattle(now);
      s.mechanicLevel = 3;
      s.workers = 5;
      s.money = 0;
      s.ammo.pistol1 = 24;
      s.captain = { kind: 'contract' };
      const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)!;
      yard.resourcePoint!.owner = 'player';
      yard.resourcePoint!.captureProgress = 100;
      yard.resourcePoint!.lastYieldClockMs = 0;
      const line = s.lines[0]!;
      line.recipe = 'pistol1';
      line.active = true;
      return s;
    },
  },
  {
    id: 'A20',
    title: 'A20 战中跨工资时点、退出恢复与工资唯一归属',
    guide:
      '2 名待命队员、余额 3 金、无收入、距整分钟发薪仅 5 秒，双人配装就绪。①派往沿岸回收场进入战斗，等 5 秒跨过工资时点（实付 2、余额 1、欠薪 0、0 遣散）；②点「中途退出」恢复战前装备与余弹；③在下一工资时点前重进并完成战斗：同一区间只付 2 金、余额 1、欠薪 0，装备按正式战果结算，首探奖励不重发。',
    make(now) {
      const s = readyForSalvageBattle(now);
      s.money = 3;
      s.captain = { kind: 'idle' };
      s.clockMs = MINUTE_MS - 5_000;
      return s;
    },
  },
  {
    id: 'A21',
    title: 'A21 整分钟占点后离线 9 小时与刷新幂等',
    guide:
      '刚在整分钟边界正式占领沿岸回收场：余额 1000 金、2 名普通队员、原料 5 份、无其他订单。点「模拟离线 9 小时」：有效 480 分钟，资源点入库原料 +1440（总 1445），离线工资 960，余额 40、欠薪 0；再立即刷新页面，余额与原料不变且不弹出第二份离线账单。',
    make(now) {
      const s = readyForSalvageBattle(now);
      s.mechanicLevel = 3;
      s.workers = 2;
      s.money = 1000;
      s.materials = 5;
      s.captain = { kind: 'idle' };
      s.clockMs = 120_000;
      const yard = findTile(s.world, MAP_TILE_IDS.salvageYard)!;
      yard.resourcePoint!.owner = 'player';
      yard.resourcePoint!.captureProgress = 100;
      yard.resourcePoint!.lastYieldClockMs = 120_000;
      return s;
    },
  },
  {
    id: 'A18',
    title: 'A18 教学防误拆与防误卖保护',
    guide:
      '整备台已部署、余额 20、待修 AK-47 1、待拆损坏件 1、枪械零件 0。①尝试拆解或出售教学待修 AK-47，以及出售唯一待拆损坏件，均提示教学保护并拒绝，库存与余额不变；②拆解待拆损坏件得 2 枪械零件，再尝试出售枪械零件同样被保护拒绝；③修好 AK-47（−2 枪械零件 −4 金）解除保护后，若获得余料即可按 2 金/件正常出售。',
    make(now) {
      const s = base(now);
      s.money = 20;
      s.mechanicLevel = 2;
      s.workbench.researched = true;
      s.workbench.deployed = true;
      s.world.tutorialWreckClaimed = true;
      s.damagedTutorialAk47 = 1;
      s.damagedWeapons = 1;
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
      '甲批刚进「冲压」（需 8 秒），乙批在「装填」差 1 秒完成；队长＋1 名队员在线。约 1 秒后乙批显示「等待移交」，不占人。点「−」让队员转岗：甲批继续（队长）、乙批停在装填。甲批进入检测后，乙批移交到冲压，只移交一次。最终库存 24 发、熟练度 +2、原料不变。',
    make(now) {
      const s = base(now);
      s.workers = 1;
      s.money = 20;
      const line = s.lines[0]!;
      line.recipe = 'pistol1';
      line.staff = 1;
      line.stations[2] = { id: 1, recipe: 'pistol1', stage: 2, progress: 0, waitingHandoff: false };
      line.stations[1] = { id: 2, recipe: 'pistol1', stage: 1, progress: 7_000 * 100, waitingHandoff: false };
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
