import { ECONOMY, RECIPES, TUTORIAL_WRECK_LOOT as loot, WORKBENCH as wb } from '../core/config.ts';
import { type GameState } from '../core/state.ts';
import { getWorkshopStaffSnapshot } from '../core/workshopGrid.ts';
import * as act from '../core/actions.ts';
import { renderIcon, renderV18LootIcon, type IconSlot } from '../assets/icons.ts';
import { lootRevealRule } from '../core/lootReveal.ts';
import { isFirstAmmoTaskClaimable } from '../core/actions.ts';
import { evaluateProductionReadiness, evaluateSellableParts } from '../core/debtGuide.ts';

import type { Salvage } from '../core/report.ts';
import { WORKSHOP_ART } from '../assets/scenes.ts';

type Stock = [IconSlot,string, number, number];
function stocks(rows: Stock[]) {
  return `<div class="stock-tiles">${rows.map(([icon,label,have,cost])=> {
    const ok = have >= cost;
    return `<div class="stock-tile${ok ? ' is-ok' : ' is-short'}" title="${label} ${have}/${cost}">${renderV18LootIcon(icon,label,46)}<div class="bench-item-caption"><b>${label}</b><span class="${ok?'ok':'warn'}">${have}/${cost}${ok?' ✓':''}</span></div></div>`;
  }).join('')}</div>`;
}

const manifest: [keyof Salvage, IconSlot,string][] = [
  ['materials','materials','子弹原料'],['deviceParts','device_part','设备零件'],['gunParts','gun_part','枪械零件'],
  ['damagedWeapons','damaged_weapon','待拆损坏武器'],['damagedTutorialAk47','ak47','待修 AK-47'],['workbenchBlueprint','blueprint','整备台图纸']
];
export function cargoKeys(cargo: Salvage): (keyof Salvage)[] {
  return manifest.filter(([key]) => cargo[key]).map(([key]) => key);
}
export function cargoView(cargo:Salvage, opened:number, first:boolean, battle=false) {
  const items = manifest.filter(([key])=>cargo[key]);
  if (!items.length) return '<p>本次没有额外物资。</p>';
  const done = opened>=items.length;
  const activeKey = opened >= 0 && opened < items.length ? items[opened]![0] : null;
  const activeRule = activeKey ? lootRevealRule(activeKey) : null;
  return `<div class="cargo" data-count="${items.length}" data-keys="${items.map(([k]) => k).join(',')}">
    <div class="cargo-head"><b>${first?'近海漂浮残骸':battle?'战场回收':'海上搜救'}</b><span>${opened<0?'封存完好':done?'已清点入库':`清点中　${opened} / ${items.length}`}</span></div>
    ${opened<0 ? `<button class="case-lid" data-act="open-case"><img alt="" src="${WORKSHOP_ART.machineBin}"><strong>打开返航物资箱</strong><small>逐格查看小队带回的物资</small></button>`
    : `<div class="cargo-grid">${items.map(([key,icon,name],i)=>{
      const rule = lootRevealRule(key);
      if (i < opened) {
        return `<div class="found ${key} rarity-${rule.rarity}" data-found="${key}" data-rarity="${rule.rarity}" title="${name} ×${cargo[key]}（${rule.label}）">${renderV18LootIcon(icon,name,56)}<div class="cargo-caption"><b>${name}</b><span>×${cargo[key]}</span></div></div>`;
      }
      if (i === opened) {
        return `<div class="scanning rarity-${activeRule?.rarity ?? 'common'}" data-scanning="${key}" data-delay="${rule.delayMs}" aria-label="放大镜清点中"><span class="loot-hidden-q">？</span><span class="loot-magnifier" aria-hidden="true"><svg class="loot-mag-svg" viewBox="0 0 36 36" width="34" height="34"><circle cx="15" cy="15" r="8" fill="rgba(180,255,223,0.16)" stroke="#b4ffdf" stroke-width="2.4"/><path d="M21 21L30 30" stroke="#ffd88d" stroke-width="3.2" stroke-linecap="round"/></svg></span></div>`;
      }
      return `<div class="unopened">？</div>`;
    }).join('')}</div>
      ${!done?'<button data-act="fast-case">快速清点</button>':''}`}
    ${done&&!battle ? `<p>${first?'船员和装备已归队。用图纸研究整备台，再用零件部署。':'物资已入库，可以在工坊查看。'}</p>
    <button class="btn-primary" data-act="${first?'guide-return':'close-cargo'}">${first?'回甲板找整备台':'返回航程'}</button>`:''}
  </div>`;
}
export function cargoModal(opened:number,cargo?:Salvage) {
  return `<div class="modal receipt-modal"><div class="voyage-receipt cargo-modal" data-receipt="${cargo?'find':'wreck'}" role="dialog" aria-label="返航物资箱">
    ${cargoView(cargo??loot,opened,!cargo)}</div></div>`;
}

export function benchOrder(s: GameState) {
  const research = !s.workbench.researched;
  const deploy = !research && !s.workbench.deployed;
  const dismantle = !research && !deploy && s.gunParts < wb.repairGunPartsCost && s.damagedWeapons > 0;
  const rows: Stock[] = research ? [['blueprint','整备台图纸',s.workbenchBlueprint,wb.researchBlueprintCost],['coin','金币',s.money,wb.researchMoneyCost]]
    : deploy ? [['device_part','设备零件',s.deviceParts,wb.deployDevicePartsCost]]
    : dismantle ? [['damaged_weapon','可拆损坏武器',s.damagedWeapons,1]]
    : [['ak47','待修 AK-47',s.damagedTutorialAk47,1],['gun_part','枪械零件',s.gunParts,wb.repairGunPartsCost],['coin','金币',s.money,wb.repairMoneyCost]];
  const [action,title,detail,blocked] = research ? ['wb-research','研究整备台','读懂残骸中找到的图纸，解锁整备台的建造方法。',act.researchWorkbenchBlock(s)]
    : deploy ? ['wb-deploy','部署整备台','装好设备才能拆枪、修枪。完成后升至机械师Ⅱ级，可免费扩舱。',act.deployWorkbenchBlock(s)]
    : dismantle ? ['wb-dismantle-scrap','拆解损坏武器',`保留待修的 AK-47。拆掉另一把损坏武器，回收 ${wb.dismantleGunPartsYield} 个枪械零件。`,act.dismantleWeaponBlock(s,'damaged_weapon')]
    : ['wb-repair-ak47','修复 AK-47','将损坏的 AK-47 修成可出征的步枪。出征还需要步枪弹。',act.repairTutorialRifleBlock(s)];
  const missingBlueprint = research && s.workbenchBlueprint < wb.researchBlueprintCost && !s.expedition && !s.world.tutorialWreckClaimed;
  const missingWeapon = !research && !deploy && !dismantle && !s.damagedTutorialAk47 && !s.workbench.firstRifleRepaired && !s.expedition && !s.world.tutorialWreckClaimed;
  const needGoldCost = research ? wb.researchMoneyCost : !deploy && !dismantle ? wb.repairMoneyCost : 0;
  const missingGold = needGoldCost > 0 && s.money < needGoldCost;
  const gapActions: string[] = [];
  let gapHint = '';
  if (missingBlueprint) {
    gapActions.push('<button class="btn-primary" data-act="go-wreck">去探索找图纸</button>');
  } else if (missingWeapon) {
    gapActions.push('<button class="btn-primary" data-act="go-wreck">前往近海漂浮残骸取武器</button>');
  } else if (missingGold) {
    if (isFirstAmmoTaskClaimable(s)) {
      gapActions.push(`<button class="btn-primary" data-act="open-tasks">领取任务 +${ECONOMY.firstAmmoTaskReward} 金</button>`);
    } else if (s.ammo.pistol1 >= RECIPES.pistol1.roundsPerBatch || s.ammo.rifle1 >= RECIPES.rifle1.roundsPerBatch) {
      gapActions.push('<button class="btn-primary" data-act="go-market">去黑市卖弹筹钱</button>');
    } else {
      const prod = evaluateProductionReadiness(s);
      const partsAssess = evaluateSellableParts(s);
      const targetAttr = prod.targetCellId ? ` data-target-cell="${prod.targetCellId}"` : '';
      if (prod.hasConnectedPress && (prod.needRestaffLoader || prod.needRestaffPress) && getWorkshopStaffSnapshot(s).idlePersons > 0) {
        gapActions.push(`<button class="btn-primary" data-act="go-production"${targetAttr}>去生产间复员/补工</button>`);
        gapHint = prod.hasInProgressOrBuffer
          ? '已投料在制批次因机台无人在岗而停工，恢复人手后可继续产出（不重复扣料）。'
          : '装料台无人在岗，产线无法开工，请前往生产间为缺人机台补工。';
      } else if (prod.canProduce) {
        gapActions.push(`<button class="btn-subtle" data-act="go-production"${targetAttr}>${prod.hasInProgressOrBuffer && s.materials < prod.minMatCost ? '查看在制批次' : '去生产间产弹筹钱'}</button>`);
      } else {
        if (partsAssess.hasAnySellable) {
          gapActions.push(`<button class="btn-subtle" data-act="go-market">${partsAssess.label}</button>`);
          gapHint = partsAssess.hints.join('；');
        }
        if (s.captain.kind !== 'contract') {
          const payPerMin = ECONOMY.contractPay * (60000 / ECONOMY.contractMs);
          gapActions.push(`<button class="btn-primary" data-act="contract-on">开启代加工 +${payPerMin}金/分</button>`);
          const contractHint = `当前无钱无料可开工。手动开启代加工后每 ${ECONOMY.contractMs / 1000} 秒入账 ${ECONOMY.contractPay} 金，但核心技师将暂离工坊（无其他在岗人员时产线停工）；到账后自动重新评估研究条件。`;
          gapHint = gapHint ? `${gapHint}。${contractHint}` : contractHint;
        } else if (!gapHint) {
          gapHint = `代加工进行中（核心技师已暂离工坊），每 ${ECONOMY.contractMs / 1000} 秒入账 ${ECONOMY.contractPay} 金，到账后可继续研究。`;
        }
      }
    }
  }
  return `<div class="bench-order">
    <div class="voyage-kicker">回收整备台　/　${research ? '01 研究' : deploy ? '02 部署' : dismantle ? '03 拆解' : '04 修复'}</div>
    <h2>${title}</h2><p>${detail}</p>${stocks(rows)}
    ${blocked ? `<p class="warn">${blocked}</p>` : ''}
    ${gapHint ? `<p class="muted" style="font-size:12px;margin:4px 0 8px">${gapHint}</p>` : ''}
    <div class="row" style="gap:8px;flex-wrap:wrap">
      ${missingBlueprint ? gapActions.join('') : `<button class="btn-primary" data-act="${action}" ${blocked ? 'disabled' : ''}>${title}</button>${gapActions.join('')}`}
    </div>
  </div>`;
}

export type Slip = 'gold' | 'research' | 'deploy' | 'scrap' | 'rifle' | 'expand';
export function resultSlip(s: GameState, id: Slip, extra = '') {
  const entries: Record<Slip, [IconSlot,string,string[],string]> = {
    gold: ['pistol_ammo', '第一批手枪弹已完成', [`首批生产任务奖励　+${ECONOMY.firstAmmoTaskReward} 金（仅一次）`, `当前金币余额　${s.money} 金`, `每批产出 ${RECIPES.pistol1.roundsPerBatch} 发　·　现在库存 ${s.ammo.pistol1} 发`, '金币显示在顶部。卖弹收入和买料开支可在底栏「收支 / 日志」查看。'], '返回生产间'],
    research: ['workbench','整备台研究完成',[`图纸 −${wb.researchBlueprintCost}　·　金币 −${wb.researchMoneyCost}`,'建造方法已解锁。现在可以用设备零件部署整备台。'],'查看部署用料'],
    deploy: ['workbench','整备台已部署',[`设备零件 −${wb.deployDevicePartsCost}　·　已解锁拆解与修复`,'机械师升至Ⅱ级，可雇人数从 5 增至 8，生产间可免费扩至 8×4。'],'查看维修准备'],
    scrap: ['ak47','拆解完成',[`损坏武器 −1　·　枪械零件 +${wb.dismantleGunPartsYield}`,`现在有 ${s.gunParts} 个枪械零件，待修 AK-47 已保留。`],'查看修复用料'],
    rifle: ['ak47','AK-47 已修复入库',[`枪械零件 −${wb.repairGunPartsCost}　·　金币 −${wb.repairMoneyCost}`,`完好 AK-47 +1　·　库存 ${s.rifles} 把`,'武器可在出征时配装。机械师Ⅱ级已解锁生产间扩舱。'],'去生产间查看扩舱'],
    expand: ['workbench','生产间扩舱完成',[extra,'原有设备和输送带保留原位，新仓位可以继续布线。下一步，查看主线任务并组队夺取近海据点。'],'查看主线任务']
  };
  const [icon,title,rows,cta] = entries[id];
  return `<div class="modal receipt-modal"><div role="dialog" aria-label="${title}" class="voyage-receipt" data-receipt="${id}">
    <div class="voyage-kicker">方舟记录　/　工坊</div>
    <h2>${renderIcon(icon,title,36)} ${title}</h2>
    ${rows.map(row=>`<p>${row}</p>`).join('')}
    <button class="btn-primary" data-act="receipt-close">${cta}</button>
  </div></div>`;
}
