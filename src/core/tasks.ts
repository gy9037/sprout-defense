import { ECONOMY } from './config.ts';
import type { GameState } from './state.ts';
import { gridCapForLevel } from './workshopGrid.ts';

export type TaskStatus = 'pending' | 'active' | 'claimable' | 'done';

export interface TaskItem {
  id:
    | 'first_ammo'
    | 'first_sale'
    | 'wreck_blueprint'
    | 'bench_deploy'
    | 'repair_rifle'
    | 'first_expand'
    | 'first_outpost';
  title: string;
  desc: string;
  status: TaskStatus;
  rewardText?: string;
  rewardLabel?: string;
  rewardNoneText?: string;
  claimedRecordText?: string;
  ctaLabel?: string;
  ctaAct?: string;
}

export interface TaskBoardState {
  items: TaskItem[];
  signature: string;
  hasUnread: boolean;
  hasClaimable: boolean;
  nextActionable: TaskItem | null;
}

/**
 * 汇总真实任务链（仅回填存档中可证实的已完成目标，不伪造无历史记录的动作，不新增额外奖励）。
 */
export function evaluateTaskBoard(s: GameState): TaskBoardState {
  const firstPaid = Boolean(s.flags.firstAmmoTaskPaid);
  const firstCompleted = firstPaid || Boolean(s.flags.firstAmmoTaskCompleted);
  const firstClaimable = firstCompleted && !firstPaid;

  const soldAnyRecorded =
    Boolean(s.flags.taskFirstSaleDone) ||
    s.dailySales.batchesSold.pistol1 > 0 ||
    s.dailySales.batchesSold.rifle1 > 0;

  const hasBlueprintOrBeyond =
    Boolean(s.world.tutorialWreckClaimed) ||
    s.workbenchBlueprint > 0 ||
    s.workbench.researched ||
    s.workbench.deployed ||
    s.workbench.firstRifleRepaired;

  const benchDeployed = Boolean(s.workbench.researched && s.workbench.deployed);
  const rifleRepaired = Boolean(s.workbench.firstRifleRepaired);
  const wsCap = gridCapForLevel(s.mechanicLevel);
  const expanded = s.workshop.cols >= 8 && s.workshop.rows >= 4;
  const hasOutpost = Object.values(s.world.tiles).some(
    (t) => t.resourcePoint?.owner === 'player',
  );

  const doneMap: Record<TaskItem['id'], boolean> = {
    first_ammo: firstPaid,
    first_sale: soldAnyRecorded,
    wreck_blueprint: hasBlueprintOrBeyond,
    bench_deploy: benchDeployed,
    repair_rifle: rifleRepaired,
    first_expand: expanded,
    first_outpost: hasOutpost,
  };

  const order: TaskItem['id'][] = [
    'first_ammo',
    'first_sale',
    'wreck_blueprint',
    'bench_deploy',
    'repair_rifle',
    'first_expand',
    'first_outpost',
  ];
  const activeId = order.find((id) => !doneMap[id]) ?? null;

  const statusOf = (id: TaskItem['id']): TaskStatus => {
    if (id === 'first_ammo') {
      return firstPaid ? 'done' : firstClaimable ? 'claimable' : 'active';
    }
    if (doneMap[id]) return 'done';
    if (activeId === id) return 'active';
    return 'pending';
  };

  const items: TaskItem[] = [
    {
      id: 'first_ammo',
      title: firstPaid || firstClaimable
        ? `首批手枪弹完工（${ECONOMY.firstAmmoTaskTargetBatches}/${ECONOMY.firstAmmoTaskTargetBatches}）`
        : `生产 ${ECONOMY.firstAmmoTaskTargetBatches} 批一级手枪弹（${Math.min(ECONOMY.firstAmmoTaskTargetBatches, s.proficiency.pistol1)}/${ECONOMY.firstAmmoTaskTargetBatches}）`,
      desc: firstPaid
        ? '已手动领取启动资金（一次性奖励，不重复发放）。'
        : firstClaimable
          ? '首批手枪弹已完工，请点击右侧「领取」获取一次性启动资金（跳过引导、离线返回或刷新后仍可随时领取）。'
          : `每批消耗 2 份原料产出 12 发手枪弹，完成 ${ECONOMY.firstAmmoTaskTargetBatches} 批后可在此手动领取启动资金。`,
      status: statusOf('first_ammo'),
      rewardText: `+${ECONOMY.firstAmmoTaskReward} 金`,
      rewardLabel: `+${ECONOMY.firstAmmoTaskReward} 金`,
      claimedRecordText: firstPaid ? `已领记录：金币 +${ECONOMY.firstAmmoTaskReward}` : undefined,
      ctaLabel: firstPaid ? '已领取' : firstClaimable ? '领取' : '去生产间',
      ctaAct: firstPaid ? undefined : firstClaimable ? 'claim-first-ammo' : 'go-production',
    },
    {
      id: 'first_sale',
      title: '完成首笔售弹',
      desc: '在黑市手动出售整批弹药，或开启加工台自动卖弹并完成首笔交易。',
      status: statusOf('first_sale'),
      rewardNoneText: soldAnyRecorded ? '无额外任务奖励（交易时收入已到账）' : '无额外任务奖励',
      ctaLabel: soldAnyRecorded ? undefined : '去黑市卖弹',
      ctaAct: soldAnyRecorded ? undefined : 'go-market',
    },
    {
      id: 'wreck_blueprint',
      title: '带回整备台图纸',
      desc: '先在整备台查看所需图纸与金币缺口，再前往探索「近海漂浮残骸」搜寻带回。',
      status: statusOf('wreck_blueprint'),
      rewardNoneText: hasBlueprintOrBeyond ? '无额外任务奖励（打捞所得返航结算时已入库）' : '无额外任务奖励',
      ctaLabel: hasBlueprintOrBeyond ? undefined : s.expedition ? '查看航程' : '去整备台看缺口',
      ctaAct: hasBlueprintOrBeyond ? undefined : s.expedition ? 'go-voyage' : 'go-workbench',
    },
    {
      id: 'bench_deploy',
      title: '研究并部署整备台',
      desc: '使用图纸研究整备台，再消耗设备零件完成部署，机械师升至Ⅱ级并解锁免费扩舱。',
      status: statusOf('bench_deploy'),
      rewardNoneText: '无额外任务奖励',
      ctaLabel: benchDeployed ? undefined : '前往整备台',
      ctaAct: benchDeployed ? undefined : 'go-workbench',
    },
    {
      id: 'repair_rifle',
      title: '修复首把 AK-47',
      desc: '在整备台拆解多余损坏武器取得枪械零件，再修复待修 AK-47 入库。',
      status: statusOf('repair_rifle'),
      rewardNoneText: '无额外任务奖励',
      ctaLabel: rifleRepaired ? undefined : '前往整备台',
      ctaAct: rifleRepaired ? undefined : 'go-workbench',
    },
    {
      id: 'first_expand',
      title: '首次免费扩舱',
      desc: `机械师Ⅱ级可免费将生产间扩建至 ${Math.max(8, wsCap.cols)}×${Math.max(4, wsCap.rows)} 格，原设备与产线完整保留。`,
      status: statusOf('first_expand'),
      rewardNoneText: '无额外任务奖励',
      ctaLabel: expanded ? undefined : '去生产间扩舱',
      ctaAct: expanded ? undefined : 'go-production',
    },
    {
      id: 'first_outpost',
      title: '占领首个近海据点',
      desc: '前往探索挑战沿岸回收场等资源据点，占领后开启每分钟免费补给。',
      status: statusOf('first_outpost'),
      rewardNoneText: '无额外任务奖励',
      ctaLabel: hasOutpost ? undefined : '前往探索',
      ctaAct: hasOutpost ? undefined : 'go-salvage',
    },
  ];

  const signature = items.map((it) => `${it.id}:${it.status}`).join('|');
  const hasClaimable = items.some((it) => it.status === 'claimable');
  const hasUnread = s.flags.taskSeenSig !== signature;
  const nextActionable =
    items.find((it) => it.status === 'claimable') ??
    items.find((it) => it.status === 'active') ??
    null;

  return {
    items,
    signature,
    hasUnread,
    hasClaimable,
    nextActionable,
  };
}

/** 打开任务框时调用：记录已读签名，避免刷新后重复亮红点。 */
export function markTaskBoardSeen(s: GameState): void {
  const board = evaluateTaskBoard(s);
  s.flags.taskSeenSig = board.signature;
  s.flags.taskBoxOpenedOnce = true;
  if (s.workbench.firstRifleRepaired) {
    const cap = gridCapForLevel(s.mechanicLevel);
    if (s.workshop.cols >= cap.cols && s.workshop.rows >= cap.rows) {
      s.flags.postExpandTaskSeen = true;
    }
  }
}

/** 将任务按「待领/进行中/待解锁（始终可见）」与「已完成/已领取（置底灰显默认折叠）」分组。 */
export function partitionTaskItems(items: TaskItem[]): {
  activeItems: TaskItem[];
  doneItems: TaskItem[];
} {
  const activeItems: TaskItem[] = [];
  const doneItems: TaskItem[] = [];
  for (const it of items) {
    if (it.status === 'done') {
      doneItems.push(it);
    } else {
      activeItems.push(it);
    }
  }
  const rank: Record<TaskStatus, number> = { claimable: 0, active: 1, pending: 2, done: 3 };
  activeItems.sort((a, b) => rank[a.status] - rank[b.status]);
  return { activeItems, doneItems };
}

/** 汇总已完成分组中的已领奖励记录文本（仅基于存档既有领取标记，不伪造新奖励）。 */
export function formatClaimedRewardSummary(items: TaskItem[]): string {
  return items
    .map((it) => it.claimedRecordText)
    .filter((v): v is string => Boolean(v))
    .join(' · ');
}

export const TASK_ACTION_GUARD_MS = 550;

/** 领奖后短防误触窗口：避免原位连点误触发因条目折叠上移的同行跳转按钮。 */
export function isTaskRowActionGuarded(guardUntilMs: number, nowMs: number): boolean {
  return guardUntilMs > 0 && nowMs < guardUntilMs;
}
