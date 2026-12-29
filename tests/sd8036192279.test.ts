import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { evaluateDebtRecovery } from '../src/core/debtGuide.ts';
import { newGame, type GameState } from '../src/core/state.ts';
import { guideCue } from '../src/ui/guidedTour.ts';
import { sellGunParts } from '../src/core/workbench.ts';
import { advance } from '../src/core/sim.ts';
import { createDefaultWorkshopGrid } from '../src/core/workshopGrid.ts';
import { MAP_TILE_IDS, RECIPES, WORKBENCH } from '../src/core/config.ts';

function baseUi(overrides: Record<string, unknown> = {}) {
  return {
    tab: 'workshop',
    room: 'deck',
    selected: null,
    tile: MAP_TILE_IDS.tutorialWreck,
    dispatch: null,
    ...overrides,
  };
}

function setStalledLine(): GameState {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.materials = 0;
  s.money = 0;
  s.wageDebt = 8;
  s.workers = 1;
  s.deployed = 0;
  s.captain.kind = 'normal';
  return s;
}

test('SD-8036192279-1a: 欠薪时余额恰好够还(4金/4欠/1图纸)先引导手动清偿，不误指研究；覆盖不足/恰够/超额/清偿后重开', () => {
  const s = newGame(1000);
  s.workbenchBlueprint = 1;
  s.workbench.researched = false;
  s.workbench.deployed = false;
  s.money = 4;
  s.wageDebt = 4;

  // 恰够：必须引导手动还款，不得指向研究按钮
  const exact = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.ok(exact);
  assert.equal(exact.target, '[data-act="repay-all"]');
  assert.notEqual(exact.target, '[data-act="wb-research"]');
  assert.equal(s.wageDebt, 4, '绝不替玩家自动代还');
  assert.equal(s.money, 4);

  // 超额：同样先手动清偿
  s.money = 10;
  s.wageDebt = 4;
  const surplus = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.ok(surplus);
  assert.equal(surplus.target, '[data-act="repay-all"]');

  // 不足（无可领奖励）：不得引导去研究花光资金
  s.money = 2;
  s.wageDebt = 4;
  s.flags.firstAmmoTaskCompleted = false;
  s.flags.firstAmmoTaskPaid = false;
  const insufficient = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.equal(insufficient, null);

  // 清偿后重开：重新评估研究缺口
  s.wageDebt = 0;
  s.money = 0;
  const afterClearShort = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.ok(afterClearShort);
  assert.equal(afterClearShort.target, '[data-act="go-deck"]');

  s.money = 4;
  const afterClearReady = guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }));
  assert.ok(afterClearReady);
  assert.equal(afterClearReady.target, '[data-act="wb-research"]');
});

test('SD-8036192279-1b: 无钱/无料/无弹/无可领奖励旧档，不把无法启动的生产间当作筹资出口', () => {
  const s = newGame(1000);
  s.workshop = createDefaultWorkshopGrid();
  s.workshop.active = true;
  s.wageDebt = 8;
  s.money = 0;
  s.materials = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.deviceParts = 0;
  s.gunParts = 0;
  s.damagedWeapons = 0;
  s.flags.firstAmmoTaskCompleted = false;
  s.flags.firstAmmoTaskPaid = false;
  // 确认产线完全空闲无在制批次
  for (const c of Object.values(s.workshop.layout)) {
    c.inProgress = false;
    c.pendingDeliveryRecipe = undefined;
    c.inputBuffer = 0;
  }

  const dg = evaluateDebtRecovery(s);
  assert.equal(
    dg.actions.find((a) => a.id === 'go-production'),
    undefined,
    '无法启动的生产间不能作为筹资出口',
  );
  assert.equal(dg.actions.find((a) => a.id === 'go-market'), undefined);
});

test('SD-8036192279-1c: 可拆坏枪1把+枪件2个时，debtGuide与黑市实卖对齐，区分可售/建议保留/不可售', () => {
  const s = newGame(1000);
  s.wageDebt = 4;
  s.money = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  s.deviceParts = 0;
  s.workbench.researched = true;
  s.workbench.deployed = true;
  s.workbench.firstRifleRepaired = false;
  s.damagedTutorialAk47 = 1;
  s.damagedWeapons = 1;
  s.gunParts = 2;

  const dg = evaluateDebtRecovery(s);
  const market = dg.actions.find((a) => a.id === 'go-market');
  assert.ok(market, '有坏枪兜底时应识别出可卖枪件');
  assert.match(market.hint, /枪械零件 2 个可手动出售/);
  assert.match(market.hint, /建议保留/);
  assert.match(market.hint, /坏枪 1 把/);

  // 实卖验证：卖 1 个可得 2 金，剩余 1 个 + 1 把坏枪仍满足首修保护
  const sold = sellGunParts(s, 1);
  assert.equal(sold.ok, true);
  assert.equal(s.gunParts, 1);
  assert.equal(s.money, WORKBENCH.gunPartSellPrice);

  // 无坏枪且未首修时，剩余 2 个枪件全部硬保护不可售
  s.damagedWeapons = 0;
  s.gunParts = 2;
  const dgLocked = evaluateDebtRecovery(s);
  assert.equal(dgLocked.actions.find((a) => a.id === 'go-market'), undefined);
});

test('SD-8036192279-2: 装料台已扣料未送达时，按实际停工机台（装料台/加工台）引回复员且复员不重复扣料', () => {
  // 场景 A：装料台已扣料待送（pendingDeliveryRecipe），装料台无人、加工台有人 -> 必须提示装料台补工，不误报“等待完工”
  const sLoader = setStalledLine();
  const loaderId = Object.keys(sLoader.workshop.layout).find((id) => sLoader.workshop.layout[id]!.type === 'loader')!;
  const pressId = Object.keys(sLoader.workshop.layout).find((id) => sLoader.workshop.layout[id]!.type === 'press')!;
  sLoader.workshop.layout[loaderId]!.staff = 0;
  sLoader.workshop.layout[loaderId]!.inProgress = false;
  sLoader.workshop.layout[loaderId]!.pendingDeliveryRecipe = 'pistol1';
  sLoader.workshop.layout[pressId]!.staff = 1;
  sLoader.workers = 1;

  const dgLoader = evaluateDebtRecovery(sLoader);
  const actLoader = dgLoader.actions.find((a) => a.id === 'go-production');
  assert.ok(actLoader);
  assert.match(actLoader.label, /装料台/);
  assert.match(actLoader.hint, /装料台/);
  assert.doesNotMatch(actLoader.hint, /正在加工，等待完工/);

  // 场景 B：装料台已扣料在制/待送，加工台无人、装料台有人 -> 必须提示加工台补工
  const sPress = setStalledLine();
  sPress.workshop.layout[loaderId]!.staff = 1;
  sPress.workshop.layout[loaderId]!.pendingDeliveryRecipe = 'pistol1';
  sPress.workshop.layout[pressId]!.staff = 0;
  sPress.workers = 1;

  const dgPress = evaluateDebtRecovery(sPress);
  const actPress = dgPress.actions.find((a) => a.id === 'go-production');
  assert.ok(actPress);
  assert.match(actPress.label, /加工台/);
  assert.match(actPress.hint, /加工台/);

  // 场景 C：加工台已收到半成品（inputBuffer = 1）且加工台无人 -> 提示加工台补工；复员跑通产出 12 发且不额外扣料
  const sBuf = setStalledLine();
  sBuf.materials = 0;
  sBuf.ammo.pistol1 = 0;
  sBuf.workshop.layout[loaderId]!.staff = 1;
  sBuf.workshop.layout[pressId]!.staff = 0;
  sBuf.workshop.layout[pressId]!.inputBuffer = 1;
  const dgBuf = evaluateDebtRecovery(sBuf);
  const actBuf = dgBuf.actions.find((a) => a.id === 'go-production');
  assert.ok(actBuf);
  assert.match(actBuf.label, /加工台/);

  // 复员加工台并推进 25 秒：同批产出 12 发，原料保持 0（不二次扣料）
  sBuf.workshop.layout[pressId]!.staff = 1;
  const rep = advance(sBuf, 25_000);
  assert.equal(sBuf.materials, 0);
  assert.equal(rep.materialsUsed, 0);
  assert.equal(sBuf.ammo.pistol1, RECIPES.pistol1.roundsPerBatch);
});

test('SD-8036192279-3: 未首探旧档（有图纸待研究）走通研究→部署→区域图取武器→返航→修枪全链路', () => {
  const wreck = MAP_TILE_IDS.tutorialWreck;
  const s = newGame(1000);
  s.workbenchBlueprint = 1;
  s.deviceParts = 3;
  s.workbench.researched = false;
  s.workbench.deployed = false;
  s.workbench.firstRifleRepaired = false;
  s.world.tutorialWreckClaimed = false;
  s.damagedTutorialAk47 = 0;
  s.workers = 1;
  s.pistols = 1;
  s.ammo.pistol1 = 12;
  s.money = 50;

  // 甲板不误报已带回
  const deck = guideCue(s, baseUi({ tab: 'workshop', room: 'deck' }));
  assert.ok(deck);
  assert.doesNotMatch(deck.body, /已带回/);

  // 研究 -> 部署
  assert.equal(guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }))?.target, '[data-act="wb-research"]');
  s.workbench.researched = true;
  assert.equal(guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }))?.target, '[data-act="wb-deploy"]');
  s.workbench.deployed = true;

  // 部署完成立即指去区域图，并在区域图持续指向残骸
  assert.equal(guideCue(s, baseUi({ tab: 'workshop', room: 'workbench' }))?.target, '[data-tab="region"]');
  assert.match(guideCue(s, baseUi({ tab: 'region', tile: 'home' }))?.target ?? '', /data-act="select-tile"/);
  s.flags.seenTips = { ...s.flags.seenTips, tour_wreck_selected: true };
  assert.equal(guideCue(s, baseUi({ tab: 'region', tile: wreck }))?.target, '[data-act="open-dispatch-modal"]');
});

test('SD-8036192279-4: 离线首屏明细折叠栏包含交易与产销明细且默认收起', () => {
  const src = readFileSync('src/main.ts', 'utf8');
  const start = src.indexOf('function billDetails');
  const end = src.indexOf('function offlineView', start);
  assert.ok(start > 0 && end > start);
  const block = src.slice(start, end);

  const detailsIdx = block.indexOf('<details class="off-more">');
  const detailsOpenIdx = block.indexOf('<details class="off-more" open');
  assert.ok(detailsIdx > 0, '必须存在 off-more 折叠栏');
  assert.equal(detailsOpenIdx, -1, 'off-more 默认不得带 open 属性');
  assert.ok(block.indexOf('off-ammo-summary') > 0 && block.indexOf('off-ammo-summary') < detailsIdx, '#21 分弹种产销摘要须在双卡下常显');
  assert.ok(block.indexOf('金币收支明细') > detailsIdx, '金币收支明细须在折叠栏内');
  assert.ok(block.indexOf('off-alerts') < detailsIdx, '必要警示（欠薪/冻结）须保留在折叠栏外首屏');
  assert.equal(block.indexOf('余额变动'), -1, '#21 已删去单独的余额变动整行');
  assert.equal(block.indexOf('off-balance-line'), -1, '#21 不再渲染 off-balance-line');
  const viewEnd = src.indexOf('// ---------- 事件 ----------', end);
  const viewBlock = src.slice(end, viewEnd > end ? viewEnd : end + 1500);
  assert.ok(viewBlock.includes('金币收支') && viewBlock.includes('data-k="off-net-gold"'), '#21 左卡须为金币收支');
  assert.ok(viewBlock.includes('弹药产量') && viewBlock.includes('data-k="off-ammo-total"'), '#21 右卡须为弹药产量');
});
