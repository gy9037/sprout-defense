import { ECONOMY, MAP_TILE_IDS, RECIPES, WEAPONS, WORKBENCH } from '../core/config.ts';
import { isFirstAmmoTaskClaimable } from '../core/actions.ts';
import { getAmmoSellTierInfo } from '../core/market.ts';
import { evaluateProductionReadiness, evaluateSellableParts } from '../core/debtGuide.ts';
import { isTipSeen } from '../core/onboarding.ts';
import { idleWorkers, productionWorkers, type GameState } from '../core/state.ts';
import { createDefaultWorkshopGrid, diagnoseWorkshopGrid, getWorkshopStaffSnapshot, gridCapForLevel } from '../core/workshopGrid.ts';

interface Location {
  tab: string;
  room: string;
  selected: string | null;
  tile: string;
  dispatch: string | null;
  canDispatch?: boolean;
  crewChosen?: boolean;
  gun?: string;
  picker?: string | null;
  marketFilter?: 'all' | 'ammo_mat' | 'weapon_part' | 'bp';
}

interface Cue {
  target: string;
  phase: string;
  title: string;
  body: string;
  diagramHtml?: string;
  action?: 'first' | 'return';
  slot?: string;
  ready?: boolean;
}

// 新档使用随船设备，按物流方向逐格安装。只读蓝图，不向存档复制整条产线。
export const starterLine = Object.entries(createDefaultWorkshopGrid().layout);

const WIRING_DIAGRAM_HTML = `<div class="tour-diagram" data-k="tour-wiring-diagram" role="img" aria-label="产线示意：原料架、输送带、装料台、输送带、加工台、输送带、收货箱，每条输送带占 1 格且箭头指向下一格">
  <svg viewBox="0 0 288 76" width="100%" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <marker id="td-arr" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="5" markerHeight="5" orient="auto">
        <path d="M1 1L6 4L1 7" fill="none" stroke="#ffc879" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
      </marker>
    </defs>
    <!-- 7 real grid cells: 4 machines + 3 belts -->
    <g font-family="system-ui, sans-serif" text-anchor="middle">
      <rect x="2" y="8" width="38" height="38" rx="5" fill="#1e3a48" stroke="#6aa6c2" stroke-width="1.2"/>
      <text x="21" y="25" fill="#e8f5fa" font-size="9" font-weight="700">原料</text>
      <text x="21" y="37" fill="#9cc3d4" font-size="8">架</text>

      <rect x="43" y="11" width="32" height="32" rx="4" fill="#2b2f24" stroke="#d4aa5a" stroke-dasharray="3 2" stroke-width="1.1"/>
      <line x1="49" y1="27" x2="67" y2="27" stroke="#ffc879" stroke-width="2" marker-end="url(#td-arr)"/>
      <text x="59" y="55" fill="#ffd891" font-size="8">带·1格</text>

      <rect x="78" y="8" width="38" height="38" rx="5" fill="#1f3d35" stroke="#69c4a3" stroke-width="1.2"/>
      <text x="97" y="25" fill="#e8faf3" font-size="9" font-weight="700">装料</text>
      <text x="97" y="37" fill="#98d9c0" font-size="8">台</text>

      <rect x="119" y="11" width="32" height="32" rx="4" fill="#2b2f24" stroke="#d4aa5a" stroke-dasharray="3 2" stroke-width="1.1"/>
      <line x1="125" y1="27" x2="143" y2="27" stroke="#ffc879" stroke-width="2" marker-end="url(#td-arr)"/>
      <text x="135" y="55" fill="#ffd891" font-size="8">带·1格</text>

      <rect x="154" y="8" width="38" height="38" rx="5" fill="#3a2f22" stroke="#e2a656" stroke-width="1.2"/>
      <text x="173" y="25" fill="#fff4e0" font-size="9" font-weight="700">加工</text>
      <text x="173" y="37" fill="#e7c38a" font-size="8">台</text>

      <rect x="195" y="11" width="32" height="32" rx="4" fill="#2b2f24" stroke="#d4aa5a" stroke-dasharray="3 2" stroke-width="1.1"/>
      <line x1="201" y1="27" x2="219" y2="27" stroke="#ffc879" stroke-width="2" marker-end="url(#td-arr)"/>
      <text x="211" y="55" fill="#ffd891" font-size="8">带·1格</text>

      <rect x="230" y="8" width="38" height="38" rx="5" fill="#2d3448" stroke="#8aa8e2" stroke-width="1.2"/>
      <text x="249" y="25" fill="#edf2ff" font-size="9" font-weight="700">收货</text>
      <text x="249" y="37" fill="#adc0ea" font-size="8">箱</text>

      <text x="144" y="70" fill="#c8d9e0" font-size="8.5">每格放 1 台设备或 1 条带子 · 箭头须指向下一格 · 右键/R 旋转</text>
    </g>
  </svg>
</div>`;

export interface BuildGuideStep {
  id: string;
  cell: (typeof starterLine)[number][1];
  step: number;
  fix?: 'remove' | 'rotate';
  title: string;
  body: string;
}

/**
 * V0.1.9 (#49-8275655323): 已移除固定格位锁定与自动旋转，玩家可在任意空格自由布线。
 * 返回 undefined 表示不锁定格位、不代玩家放置或转向。
 */
export function nextBuild(_s: GameState): BuildGuideStep | undefined {
  return undefined;
}

// 只读取已完成的操作。到账和返航只解锁确认按钮，不替玩家确认。
export function guideCue(s: GameState, ui: Location): Cue | null {
  if (s.flags.guideSkipped || s.activeBattle) return null;
  const wreck = MAP_TILE_IDS.tutorialWreck;
  const phase1 = '01  /  生产';
  const phase2 = '02  /  经营';
  const phase3 = '03  /  搜救';
  const phase4 = '04  /  整备';
  const toRoom = (room: 'line' | 'workbench', phase: string): Cue | null => {
    const name = room === 'line' ? '生产间' : '回收整备台';
    if (ui.tab !== 'workshop') return { target: '[data-tab="workshop"]', phase, title: '点「工坊」', body: `返回工坊，前往${name}。` };
    if (ui.room === room) return null;
    if (ui.room !== 'deck') return { target: '[data-act="go-deck"]', phase, title: '返回工坊甲板', body: `从甲板进入${name}。` };
    return { target: `[data-deck-hot="${room}"]`, phase, title: `点击${name}`, body: room === 'line'
      ? nextBuild(s) ? '舱里还没有设备。点击舱门，用随船配发的设备和原料建第一条弹药线。' : '进舱看看原料怎样变成子弹。'
      : s.damagedTutorialAk47 > 0 || s.world.tutorialWreckClaimed
        ? '小队带回了图纸和损坏的武器。在这里把它们修成能用的装备。'
        : '进入回收整备台查看研究、部署或待修装备状态。' };
  };
  const rounds = ui.dispatch && ui.crewChosen !== undefined ? WEAPONS.pistol.defaultRounds : s.loadoutPresets.find(p => p.id === 'preset-pistol')?.ammo ?? WEAPONS.pistol.defaultRounds;
  const short = s.ammo.pistol1 < rounds;
  const presses = Object.entries(s.workshop.layout).filter(([, c]) => c.type === 'press');
  const pistolPresses = presses.filter(([, c]) => (c.recipe ?? 'pistol1') === 'pistol1');
  const stockPress = pistolPresses.find(([, c]) => !c.autoSellAmmo) ?? pistolPresses[0];
  const stockUpCue = (): Cue | null => {
    if (!short || !stockPress) return null;
    const route = toRoom('line', phase2);
    const [id, cell] = stockPress;
    const need = `出海要带 ${rounds} 发手枪弹，仓库有 ${s.ammo.pistol1} 发。`;
    if (route) return { ...route, body: need + '去生产间留出弹药。' };
    const target = `[data-ws-cell="${id}"]`;
    if (cell.autoSellAmmo) return ui.selected === id
      ? { target: `[data-press-auto-sell="${id}"]`, phase: phase2, title: '取消勾选「自动卖弹」', body: need + '保留自动买料，新做的子弹就会进仓库。' }
      : { target, phase: phase2, title: '点击加工台，先留弹', body: need + '这台正在卖掉新产的子弹。' };
    if (!cell.autoBuyMaterials && !cell.inProgress && !cell.inputBuffer && s.materials < RECIPES.pistol1.materialsPerBatch) {
      return ui.selected === id
        ? { target: `[data-press-auto-buy="${id}"]`, phase: phase2, title: '只勾选「缺料自动买料」',
            body: need + `缺料时每份花 ${ECONOMY.materialPrice} 金。先别开启自动卖弹。` }
        : { target, phase: phase2, title: '点击加工台，补充原料', body: need + '原料不足，先设置自动买料。' };
    }
    return { target, phase: phase2, title: '等手枪弹入库', body: need + '备足后再开自动卖弹，库存不会被卖掉。' };
  };
  const fundingCueForGap = (phase: string, title: string, goalText: string, hasSellableAmmo: boolean): Cue | null => {
    if (hasSellableAmmo) {
      const canSellRifle = s.ammo.rifle1 >= RECIPES.rifle1.roundsPerBatch;
      const canSellPistol = s.ammo.pistol1 >= RECIPES.pistol1.roundsPerBatch;
      const pTier = getAmmoSellTierInfo(s, 'pistol1');
      const rTier = getAmmoSellTierInfo(s, 'rifle1');
      const sellRecipe = canSellRifle && (!canSellPistol || rTier.unitPrice >= pTier.unitPrice)
        ? 'rifle1'
        : 'pistol1';
      const recipe = RECIPES[sellRecipe];
      const tierPrice = sellRecipe === 'rifle1' ? rTier.unitPrice : pTier.unitPrice;
      if (ui.tab === 'market') {
        if (ui.marketFilter && ui.marketFilter !== 'all' && ui.marketFilter !== 'ammo_mat') {
          return {
            target: '[data-mk-filter="ammo_mat"]',
            phase,
            title: '切到「弹药与原料」卖弹筹钱',
            body: `当前黑市分类未显示弹药。点击「弹药与原料」查看可售${recipe.name}（当前收购价 +${tierPrice} 金/批），筹够后再${goalText}。`,
          };
        }
        return {
          target: `[data-act="sell-ammo"][data-recipe="${sellRecipe}"]:not([data-batches]):not([data-keep])`,
          phase,
          title: `卖 1 批${recipe.name}筹钱`,
          body: `点击「卖 1 批」出售 ${recipe.roundsPerBatch} 发${recipe.name}（+${tierPrice} 金），筹够后再${goalText}。`,
        };
      }
      if (ui.tab === 'workshop' && ui.room === 'line' && ui.selected) {
        return {
          target: '[data-ws-pop-close="1"]',
          phase,
          title: '关闭机台详情去黑市',
          body: `${recipe.name}已够 1 批。先关闭机台详情，再去黑市卖弹筹钱并${goalText}。`,
        };
      }
      return { target: '[data-tab="market"]', phase, title, body: `可先去黑市卖弹筹钱，再${goalText}。` };
    }
    const prod = evaluateProductionReadiness(s);
    const canRestaffNow = getWorkshopStaffSnapshot(s).idlePersons > 0;
    if (prod.hasConnectedPress && (prod.needRestaffLoader || prod.needRestaffPress) && canRestaffNow) {
      const route = toRoom('line', phase);
      const body = prod.hasInProgressOrBuffer
        ? `已投料在制批次因机台无人在岗而停工。先回生产间复员/补工，再${goalText}。`
        : `装料台无人在岗，产线无法开工。先回生产间补工，再${goalText}。`;
      if (route) return { ...route, title, body };
      if (!prod.targetCellId) return null;
      if (ui.selected === prod.targetCellId) {
        return { target: '[data-ws-staff-delta="1"]', phase, title, body: `点击「＋」为该机台补充 1 名待命船员，再${goalText}。` };
      }
      return { target: `[data-ws-cell="${prod.targetCellId}"]`, phase, title, body };
    }
    if (prod.canProduce) {
      const route = toRoom('line', phase);
      const pressId = prod.targetCellId;
      const pressCell = pressId ? s.workshop.layout[pressId] : undefined;
      const needAutoBuy =
        Boolean(pressId && pressCell?.type === 'press') &&
        !prod.hasInProgressOrBuffer &&
        !pressCell!.autoBuyMaterials &&
        s.materials < RECIPES[pressCell!.recipe ?? 'pistol1'].materialsPerBatch &&
        s.money >=
          (RECIPES[pressCell!.recipe ?? 'pistol1'].materialsPerBatch - s.materials) *
            ECONOMY.materialPrice;
      if (needAutoBuy && pressId && pressCell) {
        const recipe = RECIPES[pressCell.recipe ?? 'pistol1'];
        const missing = recipe.materialsPerBatch - s.materials;
        const cost = missing * ECONOMY.materialPrice;
        const body = `当前原料 ${s.materials}/${recipe.materialsPerBatch}，现有 ${s.money} 金足够补购 ${missing} 份（${cost} 金）。勾选「缺料自动买料」开工产弹，完工卖弹后再${goalText}。`;
        if (route) return { ...route, title, body };
        return ui.selected === pressId
          ? { target: `[data-press-auto-buy="${pressId}"]`, phase, title: '勾选「缺料自动买料」', body }
          : { target: `[data-ws-cell="${pressId}"]`, phase, title: '点选加工台，开启买料', body };
      }
      const body = prod.hasInProgressOrBuffer && s.materials < prod.minMatCost
        ? `已投入原料的在制批次正在加工，等待完工成批后筹钱，再${goalText}。`
        : `先回生产间产弹筹钱，凑够后再${goalText}。`;
      if (route) return { ...route, title, body };
      return prod.targetCellId
        ? { target: `[data-ws-cell="${prod.targetCellId}"]`, phase, title, body }
        : null;
    }
    const partsAssess = evaluateSellableParts(s);
    if (partsAssess.hasAnySellable) {
      if (ui.tab === 'market') return null;
      return {
        target: '[data-tab="market"]',
        phase,
        title,
        body: `${partsAssess.hints.join('；')}。手动出售后再${goalText}（不会自动出售）。`,
      };
    }
    if (s.captain.kind !== 'contract') {
      const payPerMin = ECONOMY.contractPay * (60000 / ECONOMY.contractMs);
      const body = `当前无钱无料可开工。手动开启代加工每 ${ECONOMY.contractMs / 1000} 秒入账 ${ECONOMY.contractPay} 金（+${payPerMin}金/分），但核心技师将暂离工坊（无其他在岗人员时产线停工）；到账后再${goalText}。`;
      if (s.wageDebt > 0 || (ui.tab === 'workshop' && ui.room === 'workbench')) {
        return { target: '[data-act="contract-on"]', phase, title: `${title} · 可开启代加工`, body };
      }
      const route = toRoom('workbench', phase);
      if (route) return { ...route, title: `${title} · 可开启代加工`, body };
    }
    return null;
  };
  if (ui.dispatch) {
    if (ui.dispatch !== wreck || s.world.tutorialWreckClaimed) return null;
    if (ui.crewChosen === false && idleWorkers(s) > 0 && !short && s.pistols > 0) return { target: '[data-act="choose-crew"]', phase: phase3, title: '加入一名待命船员', body: '点「＋ 加入船员」。以后招到新人，也从这里加入小队。' };
    if (!ui.canDispatch) {
      if (!s.pistols) return { target: '[data-act="close-dispatch-modal"]', phase: phase3, title: '先补一把手枪', body: '关闭窗口，去黑市购买手枪。' };
      if (short) return { target: '[data-act="close-dispatch-modal"]', phase: phase3, title: '先回生产间备弹',
        body: `手枪配套需要 ${rounds} 发，仓库只有 ${s.ammo.pistol1} 发。先关闭配装窗，回工坊留弹，不会扣费。` };
      if (!idleWorkers(s)) return productionWorkers(s)
        ? { target: '[data-act="pull-worker"]', phase: phase3, title: '抽调一名船员', body: '目前没有待命船员。从产线抽调一人后再选配装。' }
        : s.wageDebt > 0
          ? { target: '[data-act="close-dispatch-modal"]', phase: phase3, title: '先清零欠薪再招募', body: '当前欠薪状态下禁止招募船员。请关闭配装窗，在顶部欠薪栏筹钱并手动还款清零后再招募。' }
          : { target: '[data-act="close-dispatch-modal"]', phase: phase3, title: '先准备一名船员', body: '没有待命船员。关闭配装窗后再招募。' };
      if (!ui.gun) return {target:'[data-gun="pistol"]',phase:phase3,title:'点选手枪',body:'左边是当前船员，右边是可用装备。以后点选其他船员，就能单独换枪。'};
      return {target:'[data-act="load-mag"]',phase:phase3,title:'装入一夹手枪弹',body:'点加号装入 12 发，减号卸下。出发前可以调整。'};
    }
    return { target: '[data-act="confirm-dispatch"]', phase: phase3, title: '核对配装，确认出征', body: '首次探索没有战斗。选好一名船员和手枪配套，确认后小队才会出发。' };
  }
  if (s.workbench.firstRifleRepaired) {
    const cap = gridCapForLevel(s.mechanicLevel);
    if (s.workshop.cols < cap.cols || s.workshop.rows < cap.rows) {
      const route = toRoom('line', '扩舱');
      return route ?? { target: '[data-ws-act="expand"]', phase: '05  /  扩舱', title: '点开扩舱预览',
        body: `${expansionReason(s.mechanicLevel)}，已满足扩舱条件。从 ${s.workshop.cols}×${s.workshop.rows} 扩至 ${cap.cols}×${cap.rows}，新增 ${cap.cols * cap.rows - s.workshop.cols * s.workshop.rows} 格。原产线留在原位。` };
    }
    if (!s.flags.postExpandTaskSeen) {
      return { target: '[data-act="open-tasks"]', phase: '05  /  任务', title: '打开任务框查看下一步',
        body: '点击上方「任务」按钮，查看下一步可执行的真实目标与直达入口；后续所有阶段目标均汇总在此。' };
    }
    return null;
  }
  if (s.expedition || (isTipSeen(s, 'tour_dispatched') && !isTipSeen(s, 'step3_safe_wreck') && s.world.tutorialWreckClaimed)) {
    if (s.expedition && s.expedition.targetTileId !== wreck) return null;
    if (s.expedition && ui.tab !== 'region') return { target: '[data-tab="region"]', phase: phase3, title: '查看搜救进度', body: '回到探索，查看小队还有多久返航。' };
    return { target: s.expedition ? '[data-k="expedition-active"]' : '[data-tab="region"]', phase: phase3, title: '等待搜救小队返航',
      body: s.expedition ? '倒计时结束后，船员自动归队。点击返航物资箱，逐件查看这次的收获。' : '已带回整备台图纸、零件和损坏的武器。下一步去甲板修复武器。',
      action: 'return', ready: s.world.tutorialWreckClaimed };
  }
  const hasBenchProgress =
    s.world.tutorialWreckClaimed ||
    s.workbenchBlueprint >= WORKBENCH.researchBlueprintCost ||
    s.workbench.researched ||
    s.workbench.deployed;
  if (hasBenchProgress) {
    // 欠薪时优先引导手动清偿，绝不引导研究/维修花光还款资金，也不替玩家自动代还。
    if (s.wageDebt > 0) {
      if (s.money >= s.wageDebt) {
        return {
          target: '[data-act="repay-all"]',
          phase: phase4,
          title: `先手动清偿欠薪 ${s.wageDebt} 金`,
          body: `当前欠薪 ${s.wageDebt} 金、余额 ${s.money} 金。先清偿欠薪再重新核对研究与维修缺口（不会自动代还）。`,
        };
      }
      if (isFirstAmmoTaskClaimable(s)) {
        return {
          target: '[data-act="open-tasks"]',
          phase: phase4,
          title: `领取首批奖励 +${ECONOMY.firstAmmoTaskReward} 金`,
          body: `当前欠薪 ${s.wageDebt} 金、余额 ${s.money} 金。先手动领取首批弹药奖励，再到顶部欠薪栏手动还款。`,
        };
      }
      return null;
    }
    const needDismantle =
      s.workbench.researched &&
      s.workbench.deployed &&
      s.gunParts < WORKBENCH.repairGunPartsCost &&
      s.damagedWeapons > 0;
    const needGold = !s.workbench.researched
      ? WORKBENCH.researchMoneyCost
      : s.workbench.deployed && !needDismantle
        ? WORKBENCH.repairMoneyCost
        : 0;
    const needParts = s.workbench.researched && !s.workbench.deployed && s.deviceParts < WORKBENCH.deployDevicePartsCost;
    const hasSellableAmmo =
      s.ammo.pistol1 >= RECIPES.pistol1.roundsPerBatch ||
      s.ammo.rifle1 >= RECIPES.rifle1.roundsPerBatch;
    // 已研究且已部署但尚未首探拿到 AK-47 时，必须直接沿探索指路近海漂浮残骸，避免在工坊和探索之间来回绕圈。
    if (s.workbench.researched && s.workbench.deployed && !s.damagedTutorialAk47 && !s.world.tutorialWreckClaimed && !s.workbench.firstRifleRepaired) {
      if (!s.workers) {
        if (s.money < ECONOMY.recruitFee) {
          return fundingCueForGap(
            phase3,
            `招募还差 ${ECONOMY.recruitFee - s.money} 金`,
            `招募船员（${ECONOMY.recruitFee} 金）并前往近海漂浮残骸`,
            hasSellableAmmo,
          );
        }
        return { target: '[data-act="recruit"]', phase: phase3, title: '招募一名船员', body: `整备台已就绪，但还未取回待修 AK-47。先招募船员（${ECONOMY.recruitFee} 金）再去近海漂浮残骸搜寻。` };
      }
      if (!s.pistols) return { target: '[data-tab="market"]', phase: phase3, title: '补充手枪', body: '去黑市买一把手枪，再到探索前往近海漂浮残骸取回武器。' };
      const stockCue = stockUpCue();
      if (stockCue) return stockCue;
      if (ui.tab !== 'region') return { target: '[data-tab="region"]', phase: phase3, title: '前往近海残骸取武器', body: '整备台已就绪，但还未取回待修 AK-47。打开探索前往近海漂浮残骸搜寻。' };
      if (ui.tile !== wreck || !isTipSeen(s, 'tour_wreck_selected')) return { target: `[data-act="select-tile"][data-tile="${wreck}"]`, phase: phase3, title: '点击近海漂浮残骸', body: '这里能取回待修 AK-47。点选地图上的残骸查看出征入口。' };
      return { target: '[data-act="open-dispatch-modal"]', phase: phase3, title: '点「出征」取回武器', body: '检查配装后确认出征，把待修 AK-47 带回整备台。' };
    }
    if (s.money < needGold) {
      if (isFirstAmmoTaskClaimable(s)) {
        return {
          target: '[data-act="open-tasks"]',
          phase: phase4,
          title: `领取首批奖励 +${ECONOMY.firstAmmoTaskReward} 金`,
          body: `还差 ${needGold - s.money} 金。先点上方「任务」手动领取首批弹药奖励，再回整备台继续。`,
        };
      }
      return fundingCueForGap(phase4, `还差 ${needGold - s.money} 金`, '回整备台继续', hasSellableAmmo);
    }
    if (needParts) {
      if (ui.tab === 'market') return null;
      const route = toRoom('workbench', phase4);
      if (route) return route;
      return { target: '.bench-order', phase: phase4, title: '缺少设备零件', body: '可以到黑市购买设备零件，再回到这里部署。' };
    }
    const route = toRoom('workbench', phase4);
    if (route) return route;
    if (!s.workbench.researched) return { target: '[data-act="wb-research"]', phase: phase4, title: '研究整备台', body: `用图纸和 ${WORKBENCH.researchMoneyCost} 金解锁设备。研究后还需要部署。` };
    if (!s.workbench.deployed) return { target: '[data-act="wb-deploy"]', phase: phase4, title: '部署整备台', body: `消耗 ${WORKBENCH.deployDevicePartsCost} 个设备零件，解锁拆解和维修。` };
    if (s.gunParts < WORKBENCH.repairGunPartsCost && s.damagedWeapons > 0) return { target: '[data-act="wb-dismantle-scrap"]', phase: phase4, title: '拆解待拆武器', body: '留下 AK-47。拆掉另一把损坏的武器，取出修枪用的零件。' };
    if (!s.damagedTutorialAk47) return null;
    return { target: '[data-act="wb-repair-ak47"]', phase: phase4, title: '修好第一把步枪', body: `花 ${WORKBENCH.repairMoneyCost} 金和 ${WORKBENCH.repairGunPartsCost} 个枪械零件修复 AK-47，之后就能给小队配装。` };
  }

  const intro = isTipSeen(s, 'tour_started') ? !isTipSeen(s, 'step1_first_batch') : !isTipSeen(s, 'step1_first_batch') && s.workers === 0 && !presses.some(([, c]) => c.autoBuyMaterials);
  if (intro) {
    const route = toRoom('line', phase1);
    if (route) return route;
    const diag = diagnoseWorkshopGrid(s.workshop);
    const doneBatches = Math.min(ECONOMY.firstAmmoTaskTargetBatches, s.proficiency.pistol1);
    if (s.flags.firstAmmoTaskCompleted && !s.flags.firstAmmoTaskPaid) return { target: '[data-act="open-tasks"]', phase: phase1, title: `首批完工 · 手动领取 +${ECONOMY.firstAmmoTaskReward} 金`,
      body: `已完成 ${ECONOMY.firstAmmoTaskTargetBatches}/${ECONOMY.firstAmmoTaskTargetBatches} 批手枪弹。点上方「任务」按钮手动领取启动资金（跳过引导、刷新或离线返回后仍可随时领取）。`, action: 'first', ready: true };
    if (s.flags.firstAmmoTaskPaid) return { target: '[data-act="guide-first"]', phase: phase1, title: `首批完工 · 奖励 +${ECONOMY.firstAmmoTaskReward} 金`,
      body: `启动资金已入账。点击顶部「金币」查看余额和来源。之后可靠卖弹挣钱。`, action: 'first', ready: true };
    if (!diag.ok) {
      return {
        target: '[data-k="ws-board"]',
        phase: phase1,
        title: '自由布线：原料架 → 装料台 → 加工台 → 收货箱',
        body: `点击任意空格选择设备，右键或按 R 旋转出口方向，用输送带连接各设备（输送带占 1 格且箭头须指向下一格）。当前连通状态：${diag.hint}`,
        diagramHtml: WIRING_DIAGRAM_HTML,
      };
    }
    const first = presses.find(([id]) => diag.connectedPressIds.includes(id)) ?? presses[0];
    if (!first) return { target: '[data-k="ws-board"]', phase: phase1, title: '先放置加工台', body: '点击空格放置加工台，并用输送带按箭头方向连接装料台与收货箱。', diagramHtml: WIRING_DIAGRAM_HTML };
    const press = `[data-ws-cell="${first[0]}"]`;
    return {
      target: ui.selected && s.workshop.layout[ui.selected]?.type === 'press' ? '[data-k="ws-cell-popover"]' : press,
      phase: phase1,
      title: `生产手枪弹 ${doneBatches}/${ECONOMY.firstAmmoTaskTargetBatches} 批`,
      body: `每批消耗 ${RECIPES.pistol1.materialsPerBatch} 份原料产 ${RECIPES.pistol1.roundsPerBatch} 发。完成 ${ECONOMY.firstAmmoTaskTargetBatches} 批后在「任务」手动领取 ${ECONOMY.firstAmmoTaskReward} 金。`,
      action: 'first',
      ready: false,
    };
  }
  // 欠薪期间优先引导筹钱与手动还款，停止推送「留弹」或「自动买料」引导。
  if (s.wageDebt > 0) return null;
  // 新手可能在第一批完工前就开启了直售。先留足配套所需弹药，避免引导玩家反复开启直售。
  const stockCue = stockUpCue();
  if (stockCue) return stockCue;
  if (!presses.some(([, c]) => c.autoBuyMaterials) && !isTipSeen(s, 'step2_cashflow_recruit') && (s.flags.mainlineStepReached ?? 0) < 3) {
    const route = toRoom('line', phase2);
    if (route) return route;
    const targetEntry = presses[0];
    if (targetEntry) {
      const [pid, pcell] = targetEntry;
      const pTarget = `[data-ws-cell="${pid}"]`;
      if (!pcell.autoBuyMaterials) {
        return ui.selected === pid
          ? { target: `[data-press-auto-buy="${pid}"]`, phase: phase2, title: '勾选「缺料自动买料」',
              body: `缺料自动补料：${ECONOMY.materialPrice} 金/料（4 金/组，不赊账；不改动自动卖弹）。与黑市手动买料一次性入库不同，这里仅在本台缺料开工时自动补购。` }
          : { target: pTarget, phase: phase2, title: '点选一台加工台开启自动买料',
              body: '点选任意加工台，勾选「缺料自动买料」（2 金/料，4 金/组，不赊账）。不改动自动卖弹开关。' };
      }
    }
  }
  if (!s.workers) {
    if (s.money < ECONOMY.recruitFee) {
      const hasSellableAmmo =
        s.ammo.pistol1 >= RECIPES.pistol1.roundsPerBatch ||
        s.ammo.rifle1 >= RECIPES.rifle1.roundsPerBatch;
      return fundingCueForGap(phase2, `招募还差 ${ECONOMY.recruitFee - s.money} 金`, `招募船员（${ECONOMY.recruitFee} 金）`, hasSellableAmmo);
    }
    return { target: '[data-act="recruit"]', phase: phase2, title: '招募一名船员', body: `招募花 ${ECONOMY.recruitFee} 金，每分钟还要付 ${ECONOMY.wagePerWorkerPerMinute} 金工资。先让他待命，准备出海。` };
  }
  if (!s.pistols) return { target: '[data-tab="market"]', phase:phase3, title:'补充手枪', body:'去黑市买一把手枪，再到探索出发。' };
  if (!s.workbench.researched && s.workbenchBlueprint < WORKBENCH.researchBlueprintCost && !s.world.tutorialWreckClaimed && !isTipSeen(s, 'tour_bench_gap_seen')) {
    const route = toRoom('workbench', phase3);
    if (route) return { ...route, title: '先去整备台查看缺口', body: `研究整备台需要 ${WORKBENCH.researchBlueprintCost} 张图纸与 ${WORKBENCH.researchMoneyCost} 金。先看清缺口，再去出海搜寻。` };
    return { target: '[data-act="go-wreck"]', phase: phase3, title: '缺整备台图纸 · 前往残骸', body: `当前图纸 ${s.workbenchBlueprint}/${WORKBENCH.researchBlueprintCost}，金币 ${s.money}/${WORKBENCH.researchMoneyCost}。点按钮前往近海漂浮残骸搜寻图纸。` };
  }
  if (ui.tab !== 'region') return { target: '[data-tab="region"]', phase: phase3, title: '打开探索', body: '去附近的残骸搜寻图纸。第一次出海不用战斗。' };
  if (ui.tile !== wreck || !isTipSeen(s, 'tour_wreck_selected')) return { target: `[data-act="select-tile"][data-tile="${wreck}"]`, phase: phase3, title: '点击近海漂浮残骸', body: '这里能找到整备台图纸。点选地图上的残骸，查看出征入口。' };
  return { target: '[data-act="open-dispatch-modal"]', phase: phase3, title: '点「出发探索」', body: '非战斗打捞无需武器或弹药，选择人数即可出发。' };
}

export function expansionReason(level: number) {
  return ['', '初始舱', '部署整备台升至Ⅱ级', '占领沿岸回收场升至Ⅲ级', '再占领灯塔或油轮升至Ⅳ级'][level] ?? '';
}

export function guideHtml(cue: Cue): string {
  return `<div class="tour-shade" aria-hidden="true" hidden></div>
  <aside class="tour" data-k="coachmark" aria-label="新手引导">
    <div><span>${cue.phase}</span><button data-act="guide-skip">跳过引导</button></div>
    <strong>${cue.title}</strong>${cue.diagramHtml ?? ''}<p>${cue.body}</p>
  </aside>`;
}

let lastTarget = '';
export function placeGuide(root: HTMLElement, cue: Cue | null): void {
  const card = root.querySelector<HTMLElement>('.tour');
  if (!cue || !card) { lastTarget = ''; return; }
  const shade = root.querySelector<HTMLElement>('.tour-shade')!;
  const hide = () => { card.hidden = true; shade.hidden = true; };
  let target = root.querySelector<HTMLElement>(cue.target);
  if (!target) { hide(); return; }
  // D1: 若存在打开的模态窗（如任务抽屉、确认窗等），且引导目标不在模态窗内，则隐藏引导以免遮挡操作
  const openModal = root.querySelector<HTMLElement>('.modal');
  if (openModal && !openModal.contains(target)) { hide(); return; }
  let panel = target.closest<HTMLElement>('.sortie, .bench-order, .v17-popover, [data-panel="dispatch-card"]');
  // D2: 若打开了机台配置浮层（.v17-popover），且引导目标不在该浮层内，则高亮关闭按钮引导玩家先关闭浮层继续
  const openPop = root.querySelector<HTMLElement>('.v17-popover');
  if (openPop && !panel?.matches('.v17-popover')) {
    const closeBtn = openPop.querySelector<HTMLElement>('[data-ws-pop-close="1"]');
    if (!closeBtn) { hide(); return; }
    target = closeBtn;
    panel = openPop;
  }
  target.classList.add('tour-target');
  const focus = panel ?? target;
  const bottom = innerHeight - 52;
  let clipTop = 8;
  let clipBottom = bottom;
  for (let anc = focus.parentElement; anc && anc !== document.body; anc = anc.parentElement) {
    const oy = getComputedStyle(anc).overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
      const ar = anc.getBoundingClientRect();
      clipTop = Math.max(clipTop, ar.top + 4);
      clipBottom = Math.min(clipBottom, ar.bottom - 4);
    }
  }
  let rect = focus.getBoundingClientRect();
  if (cue.target !== lastTarget && (rect.bottom > clipBottom || rect.top < clipTop)) {
    focus.scrollIntoView({ block: 'center', behavior: 'instant' });
    rect = focus.getBoundingClientRect();
  }
  lastTarget = cue.target;
  card.hidden = rect.bottom < 0 || rect.top > bottom;
  shade.hidden = card.hidden;
  if (card.hidden) return;
  Object.assign(shade.style, { left: `${rect.left - 6}px`, top: `${rect.top - 6}px`,
    width: `${rect.width + 12}px`, height: `${rect.height + 12}px` });
  if (cue.slot && target.matches(".v17-slot.empty")) {
    target.dataset.install = cue.title;
    target.setAttribute('aria-label', cue.title);
  }
  if (panel?.matches('.sortie, .bench-order') && Math.max(rect.left, innerWidth-rect.right) < 360) {
    card.hidden = true; // 紧凑窗口内使用配装窗自带的分步说明
    return;
  }
  const w = card.offsetWidth, h = card.offsetHeight, gap = 16;
  const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
  const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x));
  let x = cx - w / 2, y = cy - h / 2;
  if (rect.right + w + gap < innerWidth - 10) {
    x = rect.right + gap;
    card.dataset.side = 'right';
  } else if (rect.left > w + gap + 10) {
    x = rect.left - gap - w;
    card.dataset.side = 'left';
  } else if (rect.bottom + h + gap < bottom) {
    y = rect.bottom + gap;
    card.dataset.side = 'below';
  } else {
    y = rect.top - gap - h;
    card.dataset.side = 'above';
  }
  x = clamp(x, 10, innerWidth - w - 10);
  y = clamp(y, 8, bottom - h);
  card.style.left = `${x}px`;
  card.style.top = `${y}px`;
  card.style.setProperty('--ax', `${clamp(cx - x, 16, w - 16)}px`);
  card.style.setProperty('--ay', `${clamp(cy - y, 16, h - 16)}px`);
}
