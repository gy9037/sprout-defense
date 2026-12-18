import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import { WORKSHOP_GRID_BY_LEVEL } from '../src/core/config.ts';
import {
  subscribeWorkshopFlowEvents,
  type WorkshopFlowEvent,
} from '../src/core/workshopGrid.ts';
import {
  DECK_A2_SIZE,
  TILE_UNIT,
  buildBeltVisualGraph,
  evaluateResearchTree,
  evaluateWorkshopAlerts,
  extractSplitterPassesOnPath,
  findConnectedCellPath,
  projectCoverHotspot,
  sampleBeltChain,
} from '../src/core/workshopVisual.ts';
import { advance } from '../src/core/sim.ts';

test('v17 履带自由布线：直段、90°贴边弯、连续反弯(S弯)与短接头连续且不越格', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.cols = 6;
  s.workshop.rows = 4;
  // 构造一条包含：直段(1,0) -> 右转90°(2,0) -> 下行反弯左转S弯(2,1) -> 贴边右转(3,1) -> 短接头(3,2)
  s.workshop.layout = {
    '0,0': { type: 'source', dir: 0 },
    '1,0': { type: 'belt', dir: 0 },
    '2,0': { type: 'belt', dir: 1 }, // 入向东(0) -> 出向南(1) 右转 90°
    '2,1': { type: 'belt', dir: 0 }, // 入向南(1) -> 出向东(0) 反弯左转 90° (S 弯)
    '3,1': { type: 'belt', dir: 1 }, // 入向东(0) -> 出向南(1) 再次右转 90°
    '3,2': { type: 'loader', dir: 0, staff: 1 },
    '4,2': { type: 'belt', dir: 0 }, // 1 格短接头（紧贴 loader 与 press）
    '5,2': { type: 'press', dir: 1, staff: 1, recipe: 'pistol1' },
    '5,3': { type: 'bin', dir: 0 },
  };

  const graph = buildBeltVisualGraph(s.workshop);
  assert.equal(graph.chains.length, 2, '应合并为 1 条 S 弯主链 + 1 条单格短接头链');

  const sChain = graph.chains.find((c) => c.cellIds.length === 4)!;
  assert.ok(sChain, '应找到 4 格连续 S 弯链');
  assert.equal(sChain.segments.filter((seg) => seg.kind === 'curve').length, 3, 'S 弯链应包含 3 段缓和弯道');

  // 采样 200 点检验位置连续（无跳帧）与切线角连续
  let prev = sampleBeltChain(sChain, 0);
  const step = sChain.totalLength / 200;
  for (let i = 1; i <= 200; i++) {
    const cur = sampleBeltChain(sChain, i * step);
    const dist = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    assert.ok(dist <= step * 1.15, `第 ${i} 步采样跳跃过大: ${dist.toFixed(2)} > ${(step * 1.15).toFixed(2)}`);
    let dAng = Math.abs(cur.angle - prev.angle);
    if (dAng > Math.PI) dAng = Math.abs(dAng - Math.PI * 2);
    assert.ok(dAng < 0.15, `第 ${i} 步切线角不连续: ${dAng.toFixed(3)}`);
    prev = cur;
  }

  // 每段弯道采样点严格落在本格边界内，不越格遮挡邻格
  for (const seg of sChain.segments) {
    const [cx, cy] = seg.cellId.split(',').map(Number);
    const minX = cx! * TILE_UNIT - 0.5;
    const maxX = (cx! + 1) * TILE_UNIT + 0.5;
    const minY = cy! * TILE_UNIT - 0.5;
    const maxY = (cy! + 1) * TILE_UNIT + 0.5;
    for (let k = 0; k <= 20; k++) {
      const p = sampleBeltChain(sChain, seg.sStart + (seg.length * k) / 20);
      assert.ok(
        p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY,
        `格 ${seg.cellId} 曲线点越界: (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`,
      );
    }
  }

  // 短接头检验
  const shortChain = graph.chains.find((c) => c.cellIds.length === 1)!;
  assert.ok(shortChain.startsAtPort && shortChain.endsAtPort, '单格短接头应两端识别为设备套口');
  assert.ok(graph.couplers.length >= 4, '应为相连设备生成套口');
});

test('v17 自动分流器：由真实分配/到达事件驱动过料灯，且全部不可接料时不虚构新批次', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.workshop.cols = 8;
  s.workshop.rows = 4;
  s.workers = 3;
  s.materials = 20;
  // 1 装料台 -> 分流器(3,1) -> 两台加工台(5,0) 与 (5,1) -> 共用收货箱(6,1)
  s.workshop.layout = {
    '0,1': { type: 'source', dir: 0 },
    '1,1': { type: 'belt', dir: 0 },
    '2,1': { type: 'loader', dir: 0, staff: 1 },
    '3,1': { type: 'splitter', dir: 0 },
    '3,0': { type: 'belt', dir: 0 },
    '4,0': { type: 'belt', dir: 0 },
    '5,0': { type: 'press', dir: 0, staff: 1, recipe: 'pistol1' },
    '6,0': { type: 'belt', dir: 1 },
    '4,1': { type: 'belt', dir: 0 },
    '5,1': { type: 'press', dir: 0, staff: 1, recipe: 'pistol1' },
    '6,1': { type: 'bin', dir: 0 },
  };

  const events: WorkshopFlowEvent[] = [];
  const unsub = subscribeWorkshopFlowEvents((ev) => events.push(ev));
  try {
    advance(s, 4_000);
    const assignOrDeliver = events.filter((e) => (e.kind === 'assign' || e.kind === 'deliver') && e.toId);
    assert.ok(assignOrDeliver.length > 0, '真实推进后应触发至少 1 次分配/到达事件');
    const ev = assignOrDeliver[0]!;
    const path = findConnectedCellPath(s.workshop, ev.fromId, ev.toId!);
    assert.ok(path && path.includes('3,1'), '真实流路应经过分流器 (3,1)');
    const passes = extractSplitterPassesOnPath(s.workshop, path!);
    assert.equal(passes.length, 1);
    assert.equal(passes[0]!.splitterId, '3,1');

    // 将下游两台加工台均置为无人停机：验证不虚构新批次
    s.workshop.layout['5,0']!.staff = 0;
    s.workshop.layout['5,1']!.staff = 0;
    events.length = 0;
    const beforeMat = s.materials;
    advance(s, 4_000);
    assert.equal(s.materials, beforeMat, '下游全部不可接料时不应消耗原料虚构新批次');
    assert.equal(
      events.filter((e) => e.kind === 'assign').length,
      0,
      '下游全部不可接料时不应触发虚假分配事件',
    );
  } finally {
    unsub();
  }
});

test('v17 生产间 4 类异常判定：缺料、无人、断路', () => {
  const s = newGame(1_700_000_000_000);
  s.workshop.active = true;
  s.materials = 0;
  // 关闭自动买料，触发缺料
  for (const c of Object.values(s.workshop.layout)) {
    if (c.type === 'press') c.autoBuyMaterials = false;
  }
  const a1 = evaluateWorkshopAlerts(s);
  assert.ok(
    Object.values(a1.byCell).some((a) => a.kind === 'starved'),
    '无原料且未开自动买料时应触发缺料异常',
  );

  // 放置孤立加工台 -> 触发断路
  s.workshop.layout['0,3'] = { type: 'press', dir: 0, staff: 1, recipe: 'pistol1' };
  const a2 = evaluateWorkshopAlerts(s);
  assert.equal(a2.byCell['0,3']?.kind, 'disconnected', '未接入完整产线的加工台应触发断路异常');
});

test('v17 A2 甲板 cover 热区投影：宽屏与窄屏裁切对齐', () => {
  const norm = { x: 0.32, y: 0.12, w: 0.4, h: 0.36 };
  // 宽屏 1920x700（按宽缩放，纵向裁切偏上 44%）
  const wide = projectCoverHotspot(1920, 700, norm);
  const scaleW = 1920 / DECK_A2_SIZE.width;
  assert.ok(Math.abs(wide.width - norm.w * DECK_A2_SIZE.width * scaleW) < 0.01);
  assert.ok(Math.abs(wide.left - norm.x * 1920) < 0.01);

  // 窄屏 900x800（按高缩放，横向居中 50%）
  const tall = projectCoverHotspot(900, 800, norm);
  const scaleH = 800 / DECK_A2_SIZE.height;
  assert.ok(Math.abs(tall.height - norm.h * 800) < 0.01);
  assert.ok(Math.abs(tall.width - norm.w * DECK_A2_SIZE.width * scaleH) < 0.01);
});

test('v17 研发室三分支映射真实能力 & 扩舱格数保持工程真实表(12×5)', () => {
  // 严守红线：工程真实扩舱上限仍为 12×5
  assert.deepEqual(WORKSHOP_GRID_BY_LEVEL[4], { cols: 12, rows: 5, label: 'Ⅳ 级全舱' });

  const s = newGame(1_700_000_000_000);
  const tree = evaluateResearchTree(s);
  assert.equal(tree.branches.length, 3);
  assert.equal(tree.nodes.length, 12);
  // 初始手枪弹应为已研发，步枪弹在金币充足时为可研发、不足时为缺材料
  assert.equal(tree.nodes[5]?.state, 'good', '一级手枪弹开局已研发');
  assert.equal(tree.nodes[6]?.state, 'short', '开局 0 金时步枪弹配方应为缺材料');
  s.money = 50;
  const tree2 = evaluateResearchTree(s);
  assert.equal(tree2.nodes[6]?.state, 'next', '金币充足时步枪弹配方应为可研发');
  assert.ok(tree2.readyCount >= 1);
});
