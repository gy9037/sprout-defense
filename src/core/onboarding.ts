import { MAP_TILE_IDS } from './config.ts';
import type { GameState } from './state.ts';
import { gridCapForLevel } from './workshopGrid.ts';

export type OnboardingTipId =
  | 'tour_build'
  | 'tour_started'
  | 'tour_inspected'
  | 'tour_bench_gap_seen'
  | 'tour_wreck_selected'
  | 'tour_dispatched'
  | 'step1_first_batch'
  | 'step2_cashflow_recruit'
  | 'step3_safe_wreck'
  | 'step4_workbench_ak47'
  | 'step5_battle_deploy'
  | 'step6_jam_splitter'
  | 'step6_expand_door';

export interface OnboardingTip {
  id: OnboardingTipId;
  stepTag: string;
  title: string;
  body: string;
  ctaLabel?: string;
  ctaAct?: string;
}

export interface OnboardingEvaluation {
  activeTip: OnboardingTip | null;
  pulseTargets: Set<string>;
}

export function isTipSeen(s: GameState, id: OnboardingTipId): boolean {
  return Boolean(s.flags.seenTips?.[id]);
}

export function markTipSeen(s: GameState, id: OnboardingTipId): void {
  if (!s.flags.seenTips) s.flags.seenTips = {};
  s.flags.seenTips[id] = true;
}

export function skipOnboardingGuide(s: GameState): void {
  s.flags.guideSkipped = true;
}

export function resumeOnboardingGuide(s: GameState): void {
  s.flags.guideSkipped = false;
}

/**
 * RC9 非阻断式轻引导评估器（纯函数，不修改状态）：
 * - 严禁全屏锁死；仅输出当前唯一推荐脉冲目标与单次触发的副官轻气泡
 * - 若玩家已点击「跳过引导」，返回空提示与空脉冲集合
 */
export function evaluateOnboarding(
  s: GameState,
  opts: {
    activeTab: string;
    inProductionBay?: boolean;
    marketSubTab?: string;
    isWorkshopJammed?: boolean;
  },
): OnboardingEvaluation {
  const pulseTargets = new Set<string>();
  if (s.flags.guideSkipped) {
    return { activeTip: null, pulseTargets };
  }

  const wsCap = gridCapForLevel(s.mechanicLevel);
  const canExpand = s.workshop.cols < wsCap.cols || s.workshop.rows < wsCap.rows;
  const anyAutoBuy = Object.values(s.workshop.layout).some(
    (c) => c.type === 'press' && Boolean(c.autoBuyMaterials),
  );
  const reachedStep3 =
    (typeof s.flags.mainlineStepReached === 'number' && s.flags.mainlineStepReached >= 3) ||
    Boolean(s.expedition) ||
    Boolean(s.activeBattle) ||
    Boolean(s.world.tutorialWreckClaimed) ||
    Boolean(s.workbench.firstRifleRepaired);

  const inProductionBay = opts.activeTab === 'production' && (opts.inProductionBay ?? true);
  const onDeck = opts.activeTab === 'deck' || (opts.activeTab === 'production' && opts.inProductionBay === false);

  // Step 6 事件触发优先级最高（仅在条件达成瞬间触发一次）
  if (canExpand && !isTipSeen(s, 'step6_expand_door')) {
    if (inProductionBay) {
      pulseTargets.add('ws-expand-door');
    } else if (onDeck) {
      pulseTargets.add('deck-hot-line');
    } else {
      pulseTargets.add('tab-production');
    }
    return {
      activeTip: {
        id: 'step6_expand_door',
        stepTag: '舱段解锁',
        title: `可扩建至 ${wsCap.cols}×${wsCap.rows} 舱段`,
        body: inProductionBay
          ? `机械师已达当前扩舱条件，点击上方高亮的「扩舱至 ${wsCap.cols}×${wsCap.rows}」按钮即可免费扩充至 ${wsCap.cols * wsCap.rows} 格仓位（原布局与库存完整保留）。`
          : onDeck
            ? `机械师已达当前扩舱条件，请先点击甲板高亮的「生产间」入口进入，再点顶部「扩舱至 ${wsCap.cols}×${wsCap.rows}」按钮免费扩充至 ${wsCap.cols * wsCap.rows} 格仓位。`
            : `机械师已达当前扩舱条件，请前往「生产间」并点击顶部「扩舱至 ${wsCap.cols}×${wsCap.rows}」按钮免费扩充至 ${wsCap.cols * wsCap.rows} 格仓位。`,
        ctaLabel: inProductionBay ? undefined : '进入生产间扩舱',
        ctaAct: inProductionBay ? undefined : 'go-production',
      },
      pulseTargets,
    };
  }

  if (s.flags.firstAmmoTaskPaid && s.workers > 0 && opts.isWorkshopJammed && !isTipSeen(s, 'step6_jam_splitter')) {
    if (opts.activeTab === 'production') {
      pulseTargets.add('ws-pick-splitter');
    }
    return {
      activeTip: {
        id: 'step6_jam_splitter',
        stepTag: '产线调优',
        title: '装料产能富余，可加 1:3 分流器',
        body: '装料台产出快于单台加工台时会出现堵料；在下方组件栏选「分流器」可 1 进 2 出均衡供料。',
      },
      pulseTargets,
    };
  }

  // Step 5：首次进入 2.5D 战场部署态（由战场 HUD 渲染 3 图标战术卡）
  if (s.activeBattle && s.activeBattle.phase === 'deploy' && !isTipSeen(s, 'step5_battle_deploy')) {
    pulseTargets.add('battle-start');
    return {
      activeTip: {
        id: 'step5_battle_deploy',
        stepTag: '战术教学',
        title: '战前部署：左选 / 右移集火 / 站定高命中',
        body: '左键选人或拖框多选，右键调整部署站位与集火目标；站定命中远高于移动射击，就位后点「开始行动」。',
      },
      pulseTargets,
    };
  }

  // Step 1：进工坊 0~9 秒，默认产线自动生产首批弹药；完工后仅产生可领任务，需手动领取 40 金
  if (!s.flags.firstAmmoTaskPaid) {
    const claimable = Boolean(s.flags.firstAmmoTaskCompleted);
    if (claimable) {
      pulseTargets.add('nav-tasks');
    } else if (opts.activeTab === 'production') {
      pulseTargets.add('ws-board-default');
    } else {
      pulseTargets.add('tab-production');
    }
    return {
      activeTip: isTipSeen(s, 'step1_first_batch') && !claimable
        ? null
        : {
            id: 'step1_first_batch',
            stepTag: '引导 1/4',
            title: claimable ? '首批手枪弹已完工，请手动领取 40 金' : `自由布线生产 3 批手枪弹（${Math.min(3, s.proficiency.pistol1)}/3）`,
            body: claimable
              ? '首批 3 批手枪弹已完工入库。请点击上方「任务」按钮手动领取 +40 金启动资金（跳过引导、离线返回或刷新后仍可随时领取）。'
              : '点击任意空格选择设备，右键或按 R 旋转出口方向，用输送带连接「原料架 → 装料台 → 加工台 → 收货箱」。每批 2 料产 12 发，完成 3 批后在「任务」手动领取 40 金。',
            ctaLabel: claimable ? '打开任务领取' : opts.activeTab === 'production' ? undefined : '回工坊查看',
            ctaAct: claimable ? 'open-tasks' : opts.activeTab === 'production' ? undefined : 'go-production',
          },
      pulseTargets,
    };
  }

  // Step 2：领到 40 金后，逐项勾选单台加工台的真实自动买卖选项（绝不强推一键全开）并招募第 1 名雇佣工
  if (!reachedStep3 && (!anyAutoBuy || s.workers === 0)) {
    if (!anyAutoBuy) {
      if (opts.activeTab === 'production') pulseTargets.add('ws-board-default');
      else pulseTargets.add('tab-production');
    }
    if (s.workers === 0) {
      pulseTargets.add('recruit');
    }
    return {
      activeTip: isTipSeen(s, 'step2_cashflow_recruit')
        ? null
        : {
            id: 'step2_cashflow_recruit',
            stepTag: '引导 2/4',
            title: '为加工台开启「缺料自动买料」',
            body: '点选一台加工台勾选「缺料自动买料」（2 金/料，4 金/组，不赊账；不动自动卖弹开关）。区别：黑市买料是手动一次性入库，工坊自动买料仅在本台缺料开工时自动补购。再花 6 金招募 1 名雇佣工（每分钟工资 1 金）。',
          },
      pulseTargets,
    };
  }

  // Step 3：招到第 1 名雇工后，去探索安全首探「近海漂浮残骸」
  // 若已有小队在途或正在交战，严禁再弹「催出发」副官气泡或出发脉冲，保持与主线在途状态一致
  if (!s.world.tutorialWreckClaimed) {
    if (s.expedition || s.activeBattle) {
      return { activeTip: null, pulseTargets };
    }
    if (opts.activeTab !== 'region') {
      pulseTargets.add('tab-region');
    } else {
      pulseTargets.add(`tile-${MAP_TILE_IDS.tutorialWreck}`);
    }
    return {
      activeTip: isTipSeen(s, 'step3_safe_wreck')
        ? null
        : {
            id: 'step3_safe_wreck',
            stepTag: '引导 3/4',
            title: '安全首探「近海漂浮残骸」',
            body: '前往探索选中近海漂浮残骸并出发（无战斗、10 秒必返），带回整备台图纸与待修 AK-47。',
            ctaLabel: opts.activeTab === 'region' ? undefined : '前往残骸',
            ctaAct: opts.activeTab === 'region' ? undefined : 'go-wreck',
          },
      pulseTargets,
    };
  }

  // Step 4：拿到图纸后，去黑市/整备台完成 研究 → 部署 → 拆一修一
  if (!s.workbench.firstRifleRepaired) {
    if (opts.activeTab !== 'market') {
      pulseTargets.add('tab-market');
    } else if (opts.marketSubTab !== 'workbench') {
      pulseTargets.add('mk-sub-workbench');
    } else if (!s.workbench.researched) {
      pulseTargets.add('wb-research');
    } else if (!s.workbench.deployed) {
      pulseTargets.add('wb-deploy');
    } else if (s.gunParts < 2 && s.damagedWeapons > 0) {
      pulseTargets.add('wb-dismantle-scrap');
    } else {
      pulseTargets.add('wb-repair-ak47');
    }
    return {
      activeTip: isTipSeen(s, 'step4_workbench_ak47')
        ? null
        : {
            id: 'step4_workbench_ak47',
            stepTag: '引导 4/4',
            title: '整备台拆一修一，造出首把 AK-47',
            body: '按横向进度条依次点「研究 → 部署（升Ⅱ级）→ 拆损坏件 → 修复 AK-47」，随后即可武装小队攻占沿岸回收场。',
            ctaLabel: opts.activeTab === 'market' && opts.marketSubTab === 'workbench' ? undefined : '去整备台',
            ctaAct: opts.activeTab === 'market' && opts.marketSubTab === 'workbench' ? undefined : 'go-workbench',
          },
      pulseTargets,
    };
  }

  return { activeTip: null, pulseTargets };
}
