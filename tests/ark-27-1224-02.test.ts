import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ECONOMY, MAP_TILE_IDS, TUTORIAL_WRECK_LOOT, WORKBENCH } from '../src/core/config.ts';
import { evaluateDebtRecovery } from '../src/core/debtGuide.ts';
import { lootRevealDelayMs, lootRevealRule } from '../src/core/lootReveal.ts';
import { markTipSeen } from '../src/core/onboarding.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { newGame } from '../src/core/state.ts';
import { evaluateTaskBoard, markTaskBoardSeen } from '../src/core/tasks.ts';
import { findTile } from '../src/core/world.ts';
import { guideCue } from '../src/ui/guidedTour.ts';

test('ARK-27-1224-02 ① 欠薪解法：0金、部分还款、全额还款与无可行途径均不推荐锁定招募或误导', () => {
  // 1) 无可行途径：0 金、0 料、0 弹、0 可领任务、0 可售零件
  const s = newGame(0);
  s.money = 0;
  s.wageDebt = 5;
  s.materials = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.captain = { kind: 'contract' };
  const noPath = evaluateDebtRecovery(s);
  assert.equal(noPath.hasDebt, true);
  assert.equal(noPath.debt, 5);
  assert.equal(noPath.money, 0);
  assert.equal(noPath.shortfall, 5);
  assert.equal(noPath.status, 'no_path');
  assert.equal(noPath.repayButtonLabel, '资金不足（差 5 金）');
  assert.equal(noPath.actions.length, 0);
  assert.match(noPath.summary, /欠薪 5 金.*现有 0 金.*差 5 金/);
  assert.match(noPath.summary, /新收入须手动还款/);

  // 2) 有可领任务奖励 → 优先给 open-tasks
  s.flags.firstAmmoTaskCompleted = true;
  const withTask = evaluateDebtRecovery(s);
  assert.equal(withTask.status, 'need_income');
  assert.equal(withTask.actions[0]?.id, 'open-tasks');

  // 3) 有部分现金 + 整批手枪弹 → 按钮绝不误写「一键还清」，给出部分偿还与卖弹去处
  s.flags.firstAmmoTaskPaid = true;
  s.money = 3;
  s.ammo.pistol1 = 12;
  const partial = evaluateDebtRecovery(s);
  assert.equal(partial.status, 'can_repay_partial');
  assert.equal(partial.repayMax, 3);
  assert.equal(partial.shortfall, 2);
  assert.equal(partial.repayButtonLabel, '偿还 3 金（仍欠 2 金）');
  assert.ok(!partial.repayButtonLabel.includes('一键还清'));
  assert.ok(partial.actions.some((a) => a.id === 'go-market'));

  // 4) 资金足够 → 一键还清
  s.money = 10;
  const full = evaluateDebtRecovery(s);
  assert.equal(full.canFullRepay, true);
  assert.equal(full.shortfall, 0);
  assert.equal(full.repayButtonLabel, '一键还清（5 金）');
  assert.deepEqual(full.actions.map((a) => a.id), ['repay-all']);

  // 5) 清零后无欠薪指引
  s.wageDebt = 0;
  const cleared = evaluateDebtRecovery(s);
  assert.equal(cleared.hasDebt, false);
  assert.equal(cleared.status, 'none');
});

test('ARK-27-1224-02 ② 先看缺口再探索：先去整备台看图纸与金币缺口，已有图纸/已探索/在途不强迫重探', () => {
  const s = newGame(0);
  s.workshop.active = true;
  s.flags.firstAmmoTaskPaid = true;
  markTipSeen(s, 'tour_started');
  markTipSeen(s, 'tour_inspected');
  markTipSeen(s, 'step1_first_batch');
  markTipSeen(s, 'step2_cashflow_recruit');
  s.workers = 1;
  s.ammo.pistol1 = 12;
  s.pistols = 1;
  s.money = 2;

  const baseUi = { tab: 'workshop', room: 'line', selected: null, tile: '', dispatch: null };
  assert.equal(guideCue(s, baseUi)?.target, '[data-act="go-deck"]');
  assert.equal(guideCue(s, { ...baseUi, room: 'deck' })?.target, '[data-deck-hot="workbench"]');
  const benchCue = guideCue(s, { ...baseUi, room: 'workbench' });
  assert.equal(benchCue?.target, '[data-act="go-wreck"]');
  assert.match(benchCue?.body ?? '', new RegExp(`图纸 0/${WORKBENCH.researchBlueprintCost}`));
  assert.match(benchCue?.body ?? '', new RegExp(`金币 2/${WORKBENCH.researchMoneyCost}`));

  // 看过缺口后去区域图残骸
  markTipSeen(s, 'tour_bench_gap_seen');
  assert.equal(guideCue(s, baseUi)?.target, '[data-tab="region"]');

  // 已有图纸则不再强迫重探
  const s2 = newGame(0);
  s2.workshop.active = true;
  s2.flags.firstAmmoTaskPaid = true;
  markTipSeen(s2, 'tour_started');
  markTipSeen(s2, 'tour_inspected');
  markTipSeen(s2, 'step1_first_batch');
  markTipSeen(s2, 'step2_cashflow_recruit');
  s2.workers = 1;
  s2.ammo.pistol1 = 12;
  s2.pistols = 1;
  s2.workbenchBlueprint = 1;
  assert.notEqual(guideCue(s2, { ...baseUi, room: 'workbench' })?.target, '[data-act="go-wreck"]');
});

test('ARK-27-1224-02 ③ 任务框统一：7项真实目标链、旧档如实回填、红点已读持久化与可领奖励区分', () => {
  const s = newGame(0);
  const b0 = evaluateTaskBoard(s);
  assert.equal(b0.items.length, 7);
  // 初始工坊 6×4 未扩舱时，首次免费扩舱必须为 pending
  assert.equal(s.workshop.cols, 6);
  assert.equal(s.workshop.rows, 4);
  assert.equal(b0.items.find((i) => i.id === 'first_expand')?.status, 'pending');
  assert.equal(b0.hasUnread, true);
  assert.equal(b0.hasClaimable, false);
  // 只有首批弹药有奖励文案
  assert.equal(b0.items.filter((it) => Boolean(it.rewardText)).length, 1);
  assert.equal(b0.items[0]?.rewardText, `+${ECONOMY.firstAmmoTaskReward} 金`);

  // 打开任务框 → 红点清除，且重载后不再重复亮红点
  markTaskBoardSeen(s);
  assert.equal(evaluateTaskBoard(s).hasUnread, false);
  const reloaded = deserialize(serialize(s));
  assert.equal(evaluateTaskBoard(reloaded).hasUnread, false);

  // 首批完工 → 状态变化再次亮红点且 hasClaimable = true
  reloaded.flags.firstAmmoTaskCompleted = true;
  const bClaim = evaluateTaskBoard(reloaded);
  assert.equal(bClaim.hasUnread, true);
  assert.equal(bClaim.hasClaimable, true);
  assert.equal(bClaim.nextActionable?.id, 'first_ammo');

  // 打开任务框读过变更 → 红点清除，但 hasClaimable 仍为 true（未领奖励保持可区分）
  markTaskBoardSeen(reloaded);
  const bClaimRead = evaluateTaskBoard(reloaded);
  assert.equal(bClaimRead.hasUnread, false);
  assert.equal(bClaimRead.hasClaimable, true);

  // 如实回填：无历史售弹记录时不伪造完成；有真实占点则回填占点已完成
  const yard = findTile(reloaded.world, MAP_TILE_IDS.salvageYard);
  if (yard?.resourcePoint) yard.resourcePoint.owner = 'player';
  const bBackfill = evaluateTaskBoard(reloaded);
  assert.equal(bBackfill.items.find((i) => i.id === 'first_sale')?.status, 'pending');
  assert.equal(bBackfill.items.find((i) => i.id === 'first_outpost')?.status, 'done');
  assert.equal(bBackfill.items.find((i) => i.id === 'first_expand')?.status, 'pending');

  // 扩舱至 8×4 后，首次免费扩舱变为 done
  reloaded.workshop.cols = 8;
  reloaded.workshop.rows = 4;
  assert.equal(
    evaluateTaskBoard(reloaded).items.find((i) => i.id === 'first_expand')?.status,
    'done',
  );
});

test('ARK-27-1224-02 ④ 返航搜箱按稀有度延迟、放大镜扫视揭示前隐藏、统一独立原料图标与 V0.1.1 版本同源', () => {
  // 1) 稀有度时长严格分层（低稀有快、高稀有慢）
  assert.ok(lootRevealDelayMs('materials') < lootRevealDelayMs('deviceParts'));
  assert.ok(lootRevealDelayMs('deviceParts') < lootRevealDelayMs('damagedWeapons'));
  assert.ok(lootRevealDelayMs('damagedWeapons') < lootRevealDelayMs('damagedTutorialAk47'));
  assert.ok(lootRevealDelayMs('damagedTutorialAk47') < lootRevealDelayMs('workbenchBlueprint'));
  assert.equal(lootRevealRule('materials').rarity, 'common');
  assert.equal(lootRevealRule('workbenchBlueprint').rarity, 'epic');
  assert.ok(TUTORIAL_WRECK_LOOT.materials! > 0);

  // 2) 搜箱动画、揭示前隐藏与快速清点入口
  const firstVoyageSrc = readFileSync('src/ui/firstVoyage.ts', 'utf8');
  assert.match(firstVoyageSrc, /loot-magnifier/);
  assert.match(firstVoyageSrc, /data-scanning=/);
  assert.match(firstVoyageSrc, /data-act="fast-case"/);
  assert.match(firstVoyageSrc, /loot-hidden-q/);

  // 3) 独立彩色原料图标槽位 & 五处统一使用 materials 槽位
  const iconsSrc = readFileSync('src/assets/icons.ts', 'utf8');
  assert.match(iconsSrc, /materials:\s*\n?\s*'<rect x="3" y="9"/);
  const mainSrc = readFileSync('src/main.ts', 'utf8');
  const v17Src = readFileSync('src/ui/v17Views.ts', 'utf8');
  const warehouseSrc = readFileSync('src/core/warehouse.ts', 'utf8');
  assert.match(warehouseSrc, /id: 'materials', slot: 'materials'/);
  assert.match(mainSrc, /renderIcon\('materials', '子弹原料'/);
  assert.match(v17Src, /renderIcon\('materials', '子弹原料'/);

  // 4) package.json 版本与构建水印同源为 V0.1.1 / 0.1.1
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  assert.equal(pkg.version, '0.1.6');
  const viteSrc = readFileSync('vite.config.ts', 'utf8');
  assert.match(viteSrc, /return `V\$\{version\}/);
  assert.doesNotMatch(viteSrc, /-rc9|-rc8/);
});
