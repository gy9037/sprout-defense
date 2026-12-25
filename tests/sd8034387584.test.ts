import assert from 'node:assert/strict';
import test from 'node:test';
import { MAP_TILE_IDS } from '../src/core/config.ts';
import { evaluateDebtRecovery } from '../src/core/debtGuide.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import { newGame } from '../src/core/state.ts';
import { markTaskBoardSeen } from '../src/core/tasks.ts';
import { guideCue } from '../src/ui/guidedTour.ts';
import { createDefaultWorkshopGrid } from '../src/core/workshopGrid.ts';

function baseUi(overrides: Partial<Parameters<typeof guideCue>[1]> = {}): Parameters<typeof guideCue>[1] {
  return {
    tab: 'workshop',
    room: 'line',
    selected: null,
    tile: MAP_TILE_IDS.tutorialWreck,
    dispatch: null,
    ...overrides,
  };
}

test('Fix1: 首次发薪 0 金欠 4 提供真实代加工入口并提示工坊影响，停止留弹误导', () => {
  const s = newGame(1000);
  s.wageDebt = 4;
  s.money = 0;
  s.materials = 0;
  s.ammo.pistol1 = 0;
  s.captain = { kind: 'idle' };
  s.flags.seenTips = { tour_started: true, step1_first_batch: true };

  const dg = evaluateDebtRecovery(s);
  assert.equal(dg.hasDebt, true);
  assert.equal(dg.status, 'need_income');
  const contractAction = dg.actions.find((a) => a.id === 'contract-on');
  assert.ok(contractAction, '欠薪栏须暴露可执行代加工入口');
  assert.match(contractAction.hint, /暂离工坊/);
  assert.match(contractAction.hint, /影响/);

  // 欠薪期间引导不再推送「留弹」或自动买料
  const cue = guideCue(s, baseUi());
  assert.equal(cue, null);

  // 开启代加工后提示周期收益；到账 2 金 -> 部分还款；全额到账 -> 还清且无留弹提示
  s.captain = { kind: 'contract' };
  const dgActive = evaluateDebtRecovery(s);
  assert.ok(dgActive.passiveIncomeHint?.includes('30 秒'));
  assert.equal(dgActive.actions.find((a) => a.id === 'contract-on'), undefined);

  s.money = 2;
  const dgPartial = evaluateDebtRecovery(s);
  assert.equal(dgPartial.status, 'can_repay_partial');
  assert.equal(dgPartial.actions[0]?.label, '先还 2 金');
  assert.ok(dgPartial.passiveIncomeHint);

  s.money = 4;
  const dgFull = evaluateDebtRecovery(s);
  assert.equal(dgFull.status, 'can_repay_full');
  assert.equal(dgFull.canFullRepay, true);
  assert.equal(dgFull.actions[0]?.label, '立即还清 4 金');
  assert.equal(guideCue(s, baseUi()), null);

  s.money = 0;
  s.wageDebt = 0;
  assert.equal(evaluateDebtRecovery(s).hasDebt, false);
});

test('Fix1: 欠薪且 0 人时近海残骸配装窗不推荐被禁用招募按钮', () => {
  const s = newGame(1000);
  s.wageDebt = 10;
  s.money = 0;
  s.workers = 0;
  s.ammo.pistol1 = 24;
  s.pistols = 1;

  const cue = guideCue(
    s,
    baseUi({
      tab: 'region',
      dispatch: MAP_TILE_IDS.tutorialWreck,
      canDispatch: false,
      crewChosen: false,
    }),
  );
  assert.ok(cue);
  assert.match(cue.title, /先清零欠薪再招募/);
  assert.doesNotMatch(cue.body, /关闭配装窗后再招募/);
});

test('Fix2: 已投料在制但加工台无人时提示复员/补工而非等待完工', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid(true);
  const pressEntry = Object.entries(s.workshop.layout).find(([, c]) => c.type === 'press');
  assert.ok(pressEntry);
  const [, pressCell] = pressEntry;
  pressCell.staff = 0;
  pressCell.inProgress = { recipe: 'pistol1', elapsedMs: 5000, targetMs: 14000, startedAtMs: 0 };

  s.wageDebt = 4;
  s.money = 0;
  s.materials = 0;
  s.workers = 0;
  s.captain = { kind: 'idle' };

  const dg = evaluateDebtRecovery(s);
  const prodAction = dg.actions.find((a) => a.id === 'go-production');
  assert.ok(prodAction, '应返回生产间诊断动作');
  assert.match(prodAction.label, /复员|补工/);
  assert.doesNotMatch(prodAction.hint, /等待完工/);
});

test('Fix2: 区分设备零件「建议保留」与「不可售」且缺金可领 40 金时引导统一指向任务框', () => {
  const s = newGame(1000);
  s.wageDebt = 4;
  s.money = 0;
  s.materials = 0;
  s.deviceParts = 1;
  s.workbench.deployed = false;
  s.world.tutorialWreckClaimed = false;

  const dgSoft = evaluateDebtRecovery(s);
  const marketSoft = dgSoft.actions.find((a) => a.id === 'go-market');
  assert.ok(marketSoft, '未首探 1 个设备零件可手动出售，应暴露查看入口');
  assert.match(marketSoft.hint, /建议保留/);
  assert.match(marketSoft.hint, /不自动出售/);

  // 已首探且未部署 3 个零件 -> 硬保护不可售
  s.world.tutorialWreckClaimed = true;
  s.deviceParts = 3;
  const dgHard = evaluateDebtRecovery(s);
  assert.equal(dgHard.actions.find((a) => a.id === 'go-market'), undefined);

  // 缺金且 40 金奖励可领时，引导优先指向 open-tasks
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = false;
  s.workbench.researched = false;
  s.workbenchBlueprint = 1;
  s.money = 0;
  const cue = guideCue(s, baseUi({ room: 'workbench' }));
  assert.ok(cue);
  assert.equal(cue.target, '[data-act="open-tasks"]');
  assert.match(cue.title, /\+40 金/);
});

test('Fix3: 未首探旧档沿高亮完整走通取武器（研究/部署→区域图残骸→配装→在途→返航→整备台修枪），不往返绕圈或误报已带回', () => {
  const wreck = '2,2';
  const s = newGame(1000);
  s.workbench.researched = true;
  s.workbench.deployed = true;
  s.workbench.firstRifleRepaired = false;
  s.world.tutorialWreckClaimed = false;
  s.damagedTutorialAk47 = 0;
  s.workers = 1;
  s.pistols = 1;
  s.ammo.pistol1 = 12;
  s.money = 50;
  s.flags.seenTips = { tour_dispatched: true };

  // 甲板刷新不应误报已带回武器
  const deckBefore = guideCue(s, baseUi({ tab: 'workshop', room: 'deck' }));
  assert.ok(deckBefore);
  assert.doesNotMatch(deckBefore.body, /已带回/);
  assert.equal(deckBefore.target, '[data-tab="region"]');

  // 整备台 -> 点击区域图
  const c1 = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.ok(c1);
  assert.equal(c1.target, '[data-tab="region"]');
  assert.doesNotMatch(c1.body, /已带回/);
  assert.notEqual(c1.target, '[data-act="wb-repair-ak47"]');

  // 进入区域图 -> 持续指向近海漂浮残骸（不得回跳工坊）
  const c2 = guideCue(s, baseUi({ tab: 'region', tile: 'home' }));
  assert.ok(c2);
  assert.match(c2.target, /data-act="select-tile"/);
  assert.notEqual(c2.target, '[data-tab="workshop"]');

  // 选中残骸 -> 指向出征
  s.flags.seenTips.tour_wreck_selected = true;
  const c3 = guideCue(s, baseUi({ tab: 'region', tile: wreck }));
  assert.ok(c3);
  assert.equal(c3.target, '[data-act="open-dispatch-modal"]');

  // 打开配装窗 -> 确认出征
  const c4 = guideCue(s, baseUi({ tab: 'region', tile: wreck, dispatch: wreck, crewChosen: true, canDispatch: true, gun: 'pistol' }));
  assert.ok(c4);
  assert.equal(c4.target, '[data-act="confirm-dispatch"]');

  // 模拟在途刷新 -> 反映在途状态
  s.expedition = {
    id: 'exp-1',
    targetTileId: wreck,
    startedAt: 1000,
    durationMs: 10_000,
    remainingMs: 5_000,
    crewCount: 1,
    ammoLoaded: { pistol1: 12, rifle1: 0 },
    weapons: { pistol: 1, rifle: 0 },
    kind: 'tutorial_wreck',
  } as any;
  const c5 = guideCue(s, baseUi({ tab: 'region', tile: wreck }));
  assert.ok(c5);
  assert.equal(c5.target, '[data-k="expedition-active"]');
  assert.doesNotMatch(c5.body, /已带回/);

  // 返航入库（拿到 AK-47、坏枪、图纸）-> 回整备台拆解并修复
  s.expedition = null;
  s.world.tutorialWreckClaimed = true;
  s.damagedTutorialAk47 = 1;
  s.damagedWeapons = 1;
  s.gunParts = 0;
  s.flags.seenTips.step3_safe_wreck = true;
  const c6 = guideCue(s, baseUi({ tab: 'region', tile: wreck }));
  assert.ok(c6);
  assert.equal(c6.target, '[data-tab="workshop"]');
  const c7 = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.ok(c7);
  assert.equal(c7.target, '[data-act="wb-dismantle-scrap"]');
  s.damagedWeapons = 0;
  s.gunParts = 2;
  const c8 = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.ok(c8);
  assert.equal(c8.target, '[data-act="wb-repair-ak47"]');
});

test('Fix4: 先领 40 金再扩舱后立即刷新仍保留下一目标引导，实际打开后不再重复', () => {
  const s = newGame(1000);
  s.flags.firstAmmoTaskCompleted = true;
  s.flags.firstAmmoTaskPaid = true;
  // 扩舱前打开任务框领奖 -> 仅置 taskBoxOpenedOnce，不置 postExpandTaskSeen
  markTaskBoardSeen(s);
  assert.equal(s.flags.taskBoxOpenedOnce, true);
  assert.equal(s.flags.postExpandTaskSeen, undefined);

  // 完成修枪并扩舱至 8×4
  s.mechanicLevel = 2;
  s.workbench.researched = true;
  s.workbench.deployed = true;
  s.workbench.firstRifleRepaired = true;
  s.workshop.cols = 8;
  s.workshop.rows = 4;

  // 模拟立即刷新/冷启序列化反序列化
  const reloaded = deserialize(serialize(s));
  assert.ok(reloaded);
  const cueAfterReload = guideCue(reloaded, baseUi());
  assert.ok(cueAfterReload);
  assert.equal(cueAfterReload.target, '[data-act="open-tasks"]');

  // 玩家真正打开任务框查看下一目标 -> 持久化 postExpandTaskSeen
  markTaskBoardSeen(reloaded);
  assert.equal(reloaded.flags.postExpandTaskSeen, true);
  const reloaded2 = deserialize(serialize(reloaded));
  assert.ok(reloaded2);
  assert.equal(guideCue(reloaded2, baseUi()), null);
});
