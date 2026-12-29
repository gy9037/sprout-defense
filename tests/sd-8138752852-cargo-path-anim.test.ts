import assert from 'node:assert/strict';
import test from 'node:test';
import { newGame } from '../src/core/state.ts';
import { advance } from '../src/core/sim.ts';
import { deserialize, serialize } from '../src/core/save.ts';
import {
  BELT_RAW_QUEUE_CAP,
  getTotalQueuedRawMaterials,
  setMachineStaff,
  setPressRecipe,
  subscribeWorkshopFlowEvents,
  type WorkshopFlowEvent,
} from '../src/core/workshopGrid.ts';
import {
  RAW_CRATE_RECEIVE_MS,
  RAW_CRATE_SPAWN_MS,
  WorkshopCargoTracker,
  buildCellPathSegments,
  sampleCellPathPoint,
} from '../src/core/workshopVisual.ts';

function makeBaseLine(mats = 20) {
  const s = newGame(10_000);
  s.workshop.active = true;
  s.learned.pistol1 = true;
  s.learned.rifle1 = true;
  s.workers = 6;
  s.deployed = 0;
  s.captain = { kind: 'idle' };
  s.materials = mats;
  s.money = 0;
  s.ammo.pistol1 = 0;
  s.ammo.rifle1 = 0;
  return s;
}

function totalRawInLedger(s: ReturnType<typeof makeBaseLine>): number {
  let inUse = 0;
  for (const c of Object.values(s.workshop.layout)) {
    if (c.type === 'loader' && (c.inProgress || c.pendingDeliveryRecipe)) {
      const rec = c.inProgressRecipe ?? c.pendingDeliveryRecipe ?? 'pistol1';
      inUse += rec === 'rifle1' ? 3 : 2;
    }
    if (c.type === 'press') {
      const rec = c.inProgressRecipe ?? c.recipe ?? 'pistol1';
      const per = rec === 'rifle1' ? 3 : 2;
      inUse += (c.inputBuffer ?? 0) * per;
      if (c.inProgress) inUse += per;
    }
  }
  const producedBatches = Math.round(s.ammo.pistol1 / 12) + Math.round(s.ammo.rifle1 / 12);
  // 简化手枪弹每批2料；若含步枪弹由调用方单独核算
  return s.materials + getTotalQueuedRawMaterials(s.workshop) + inUse + producedBatches * 2;
}

function assertRawParityWithQueues(
  s: ReturnType<typeof makeBaseLine>,
  tracker: WorkshopCargoTracker,
  label: string,
): void {
  const rawParcels = tracker.getParcels().filter((p) => p.kind === 'raw');
  const expected: Array<{ pathKey: string; seq: number }> = [];
  const queues = s.workshop.rawQueues ?? {};
  for (const pk of Object.keys(queues).sort()) {
    for (const it of queues[pk] ?? []) {
      expected.push({ pathKey: pk, seq: it.seq });
    }
  }
  assert.equal(
    rawParcels.length,
    expected.length,
    `${label}: rawParcels 数量必须与 #91 rawQueues 严格 1:1 一致`,
  );
  for (let i = 0; i < expected.length; i++) {
    assert.equal(rawParcels[i]!.pathKey, expected[i]!.pathKey, `${label}: 路径键顺序必须严格一致`);
    assert.equal(rawParcels[i]!.seq, expected[i]!.seq, `${label}: FIFO seq 顺序必须严格一致`);
  }
  // 验证同路径内进度严格单调不交叉（队头 >= 队尾）
  const byPath = new Map<string, number[]>();
  for (const p of rawParcels) {
    const arr = byPath.get(p.pathKey ?? '') ?? [];
    arr.push(p.progress);
    byPath.set(p.pathKey ?? '', arr);
  }
  for (const [pk, progs] of byPath.entries()) {
    for (let i = 1; i < progs.length; i++) {
      assert.ok(
        progs[i - 1]! >= progs[i]!,
        `${label} [${pk}]: FIFO 顺序逆转 ${progs[i - 1]} < ${progs[i]}`,
      );
    }
  }
}

test('SD-8138752852 #22-1: 短带连续 3 批常速采样 — 出箱/移动/收箱全阶段可追溯且与 rawQueues/库存账本严格一致', () => {
  const s = makeBaseLine(20);
  const initialLedger = totalRawInLedger(s);
  const tracker = new WorkshopCargoTracker();
  const events: WorkshopFlowEvent[] = [];
  let wallNow = 1000;
  let sawSpawn = false;
  let sawTravel = false;
  let sawReceive = false;
  let maxJump = 0;
  const lastProgressByKey = new Map<string, number>();

  const unsub = subscribeWorkshopFlowEvents((ev) => {
    events.push(ev);
    tracker.onFlowEvent(s.workshop, ev, wallNow);
  });

  try {
    // 50ms 常速采样推进直到至少完成 3 批（~24s）
    for (let step = 0; step < 520; step++) {
      advance(s, 50);
      wallNow += 50;
      tracker.sync(s, 50, wallNow);
      assertRawParityWithQueues(s, tracker, `short@${(step + 1) * 50}ms`);
      assert.equal(totalRawInLedger(s), initialLedger, '物料守恒：绝无漏扣或双扣');

      for (const p of tracker.getParcels().filter((x) => x.kind === 'raw')) {
        if (p.phase === 'spawn') sawSpawn = true;
        if (p.phase === 'travel') sawTravel = true;
        const prev = lastProgressByKey.get(p.id);
        if (prev !== undefined) {
          const jump = Math.abs(p.progress - prev);
          if (jump > maxJump) maxJump = jump;
          assert.ok(jump < 0.25, `原料箱不得瞬移: ${p.id} delta=${jump}`);
        }
        lastProgressByKey.set(p.id, p.progress);
      }
      if (tracker.getCargoEffects().some((e) => e.phase === 'receive')) {
        sawReceive = true;
      }
      if (s.ammo.pistol1 >= 36) break;
    }

    assert.ok(s.ammo.pistol1 >= 36, `至少完成 3 批，实际 ${s.ammo.pistol1} 发`);
    assert.ok(sawSpawn, '必须观察到 spawn 出箱阶段');
    assert.ok(sawTravel, '必须观察到 travel 在带移动阶段');
    assert.ok(sawReceive, '必须观察到 receive 收箱过渡阶段');
    assert.ok(events.some((e) => e.kind === 'raw-enqueue'), '必须派发真实 raw-enqueue 事件');
    assert.ok(events.some((e) => e.kind === 'raw-claim'), '必须派发真实 raw-claim 事件');
    assert.ok(maxJump < 0.15, `常速 50ms 采样最大单帧位移应平滑，实际 ${maxJump.toFixed(4)}`);

    // 确认短收箱过渡在 RAW_CRATE_RECEIVE_MS 后正常消隐，且补播全程动画到期后同样清零不残留鬼影
    wallNow += RAW_CRATE_RECEIVE_MS + 50;
    tracker.sync(s, RAW_CRATE_RECEIVE_MS + 50, wallNow);
    assert.equal(
      tracker.getCargoEffects().filter((e) => e.id.startsWith('rawrecv:')).length,
      0,
      '短收箱效果到期后必须清零',
    );
    wallNow += 2000;
    tracker.sync(s, 2000, wallNow);
    assert.equal(tracker.getCargoEffects().length, 0, '全部过渡效果（含空带补播全程）到期后必须清零');
  } finally {
    unsub();
  }
});

test('SD-8138752852 #22-2: 转角长路径按实际像素长度等速推进（严格慢于短带），且中心线采样有效', () => {
  // 短带：0,3 -> 0,2 -> 0,1（2 格步长）
  const shortS = makeBaseLine(10);
  // 转角长带：0,3 -> 1,3 -> 2,3 -> 2,2 -> 2,1 -> 1,1 -> 0,1（6 格步长）
  const longS = makeBaseLine(10);
  longS.workshop.layout['0,3'] = { type: 'source', dir: 0 };
  longS.workshop.layout['0,2'] = undefined as never;
  delete longS.workshop.layout['0,2'];
  longS.workshop.layout['1,3'] = { type: 'belt', dir: 0 };
  longS.workshop.layout['2,3'] = { type: 'belt', dir: 3 };
  longS.workshop.layout['2,2'] = { type: 'belt', dir: 3 };
  longS.workshop.layout['2,1'] = { type: 'belt', dir: 2 };
  longS.workshop.layout['1,1'] = { type: 'belt', dir: 2 };
  // 确保加工台在 2,0 不受干扰，简单测试 raw 路径
  delete longS.workshop.layout['1,1'];
  longS.workshop.layout['2,1'] = { type: 'belt', dir: 2 };
  longS.workshop.layout['1,1'] = { type: 'belt', dir: 2 };
  longS.workshop.layout['0,1'] = { type: 'loader', dir: 0, staff: 1 };
  // 把默认下游加工台保持连通（仅测 rawPath）
  longS.workshop.layout['2,1'] = { type: 'belt', dir: 2 };
  // 简化 4 步 L 型转角路径：0,3 -> 0,2 -> 1,2 -> 1,1 -> 0,1
  const cornerS = makeBaseLine(10);
  cornerS.workshop.layout['0,2'] = { type: 'belt', dir: 0 };
  cornerS.workshop.layout['1,2'] = { type: 'belt', dir: 3 };
  cornerS.workshop.layout['1,1'] = { type: 'belt', dir: 2 };
  // 原 2,1 加工台移开避免干扰 1,1
  delete cornerS.workshop.layout['2,1'];
  cornerS.workshop.layout['0,0'] = { type: 'belt', dir: 0 };
  cornerS.workshop.layout['1,0'] = { type: 'belt', dir: 0 };
  cornerS.workshop.layout['2,0'] = { type: 'press', dir: 0, recipe: 'pistol1', staff: 1 };
  cornerS.workshop.layout['3,0'] = { type: 'belt', dir: 0 };
  cornerS.workshop.layout['4,0'] = { type: 'bin', dir: 0 };
  cornerS.workshop.layout['0,1'] = { type: 'loader', dir: 3, staff: 1 };

  const shortPath = ['0,3', '0,2', '0,1'];
  const cornerPath = ['0,3', '0,2', '1,2', '1,1', '0,1'];
  const shortLen = buildCellPathSegments(shortPath, shortS.workshop).totalLength;
  const cornerLen = buildCellPathSegments(cornerPath, cornerS.workshop).totalLength;
  assert.ok(cornerLen > shortLen * 1.5, `转角路径长度 (${cornerLen}) 应显著大于短带 (${shortLen})`);

  const shortTracker = new WorkshopCargoTracker();
  const cornerTracker = new WorkshopCargoTracker();
  const unsub1 = subscribeWorkshopFlowEvents((ev) => shortTracker.onFlowEvent(shortS.workshop, ev, 1000));
  advance(shortS, 50);
  unsub1();
  const unsub2 = subscribeWorkshopFlowEvents((ev) => cornerTracker.onFlowEvent(cornerS.workshop, ev, 1000));
  advance(cornerS, 50);
  unsub2();

  // 各自按 50ms 常速步进 10 帧（500ms）
  for (let i = 0; i < 10; i++) {
    shortTracker.sync(shortS, 50, 1050 + i * 50);
    cornerTracker.sync(cornerS, 50, 1050 + i * 50);
  }
  const sHead = shortTracker.getParcels().filter((p) => p.kind === 'raw')[0];
  const cHead = cornerTracker.getParcels().filter((p) => p.kind === 'raw')[0];
  assert.ok(sHead && cHead, '短带与转角均应存在队头原料箱');
  assert.ok(
    sHead.progress > cHead.progress,
    `按实际路径长度等速推进时，500ms 后短带进度 (${sHead.progress.toFixed(3)}) 应大于转角 (${cHead.progress.toFixed(3)})`,
  );
  // 采样转角弯道中点，确保位置与切线角有限有效
  const midPt = sampleCellPathPoint(cHead.path, 0.5, cornerS.workshop);
  assert.ok(midPt && Number.isFinite(midPt.x) && Number.isFinite(midPt.y) && Number.isFinite(midPt.angle));
});

test('SD-8138752852 #22-3: 分流器与满员高速线（3装3加）连续 3 批严密对账无鬼影', () => {
  const s = makeBaseLine(30);
  // 在 (0,2) 放入朝北分流器
  s.workshop.layout['0,2'] = { type: 'splitter', dir: 3 };
  // 满员高速线：3 人装料 + 3 人加工
  assert.equal(setMachineStaff(s, '0,1', 3).ok, true);
  assert.equal(setMachineStaff(s, '2,1', 3).ok, true);
  const initialLedger = totalRawInLedger(s);
  const tracker = new WorkshopCargoTracker();
  let wallNow = 2000;
  const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wallNow));
  try {
    for (let step = 0; step < 300; step++) {
      advance(s, 50);
      wallNow += 50;
      tracker.sync(s, 50, wallNow);
      assertRawParityWithQueues(s, tracker, `fast@${(step + 1) * 50}ms`);
      assert.equal(totalRawInLedger(s), initialLedger);
      if (s.ammo.pistol1 >= 36) break;
    }
    assert.ok(s.ammo.pistol1 >= 36, `满员高速线应快速完成 >=3 批，实际 ${s.ammo.pistol1}`);
  } finally {
    unsub();
  }
});

test('SD-8138752852 #22-4: 停线/拆带/转向/切配方边界 — 零空播、零鬼影、零重复扣料且读档一致', () => {
  // A) 停线（撤人）
  {
    const s = makeBaseLine(12);
    const ledger = totalRawInLedger(s);
    const tracker = new WorkshopCargoTracker();
    let wall = 1000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wall));
    try {
      advance(s, 100);
      wall += 100;
      tracker.sync(s, 100, wall);
      assertRawParityWithQueues(s, tracker, 'before-stop');
      assert.equal(setMachineStaff(s, '0,1', 0).ok, true);
      tracker.sync(s, 50, wall + 50);
      assertRawParityWithQueues(s, tracker, 'after-stop');
      assert.equal(totalRawInLedger(s), ledger);
    } finally {
      unsub();
    }
  }

  // B) 拆带（删除 0,2）：触发 raw-refund，原料箱与收箱特效立刻归零，物料全额退还
  {
    const s = makeBaseLine(12);
    const ledger = totalRawInLedger(s);
    const tracker = new WorkshopCargoTracker();
    let wall = 1000;
    let refunds = 0;
    const unsub = subscribeWorkshopFlowEvents((ev) => {
      if (ev.kind === 'raw-refund') refunds += 1;
      tracker.onFlowEvent(s.workshop, ev, wall);
    });
    try {
      advance(s, 100);
      wall += 100;
      tracker.sync(s, 100, wall);
      const qBefore = getTotalQueuedRawMaterials(s.workshop);
      assert.ok(qBefore > 0 && qBefore <= BELT_RAW_QUEUE_CAP);

      delete s.workshop.layout['0,2'];
      advance(s, 1);
      wall += 1;
      tracker.sync(s, 1, wall);
      assert.ok(refunds >= 1, '拆带必须派发 raw-refund');
      assert.equal(getTotalQueuedRawMaterials(s.workshop), 0);
      assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, 0, '拆带后零鬼影');
      assert.equal(tracker.getCargoEffects().length, 0, '拆带后零收箱空播');
      assert.equal(totalRawInLedger(s), ledger, '拆带后物料 100% 守恒');
    } finally {
      unsub();
    }
  }

  // C) 转向（将 0,2 朝向改离 0,1）：触发 raw-refund，物料全额退还且零鬼影
  {
    const s = makeBaseLine(12);
    const ledger = totalRawInLedger(s);
    const tracker = new WorkshopCargoTracker();
    let wall = 1000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wall));
    try {
      advance(s, 100);
      wall += 100;
      tracker.sync(s, 100, wall);
      assert.ok(getTotalQueuedRawMaterials(s.workshop) > 0);
      s.workshop.layout['0,2']!.dir = 0; // 改为朝东，断开至 0,1
      advance(s, 1);
      wall += 1;
      tracker.sync(s, 1, wall);
      assert.equal(getTotalQueuedRawMaterials(s.workshop), 0);
      assert.equal(tracker.getParcels().filter((p) => p.kind === 'raw').length, 0, '转向断路后零鬼影');
      assert.equal(tracker.getCargoEffects().length, 0);
      assert.equal(totalRawInLedger(s), ledger, '转向后物料 100% 守恒');
    } finally {
      unsub();
    }
  }

  // D) 切配方 + 读档恢复一致
  {
    const s = makeBaseLine(12);
    const tracker = new WorkshopCargoTracker();
    let wall = 1000;
    const unsub = subscribeWorkshopFlowEvents((ev) => tracker.onFlowEvent(s.workshop, ev, wall));
    try {
      advance(s, RAW_CRATE_SPAWN_MS + 200);
      wall += RAW_CRATE_SPAWN_MS + 200;
      tracker.sync(s, RAW_CRATE_SPAWN_MS + 200, wall);
      const res = setPressRecipe(s, '2,1', 'rifle1');
      assert.equal(res.ok, true);
      tracker.sync(s, 0, wall);
      assertRawParityWithQueues(s, tracker, 'after-recipe-switch');

      // 读档后新追踪器直接还原 rawQueues 数量与 seq 顺序，零空播
      const reloaded = deserialize(serialize(s));
      const rTracker = new WorkshopCargoTracker();
      rTracker.sync(reloaded, 0, wall);
      assertRawParityWithQueues(reloaded, rTracker, 'after-reload');
      assert.equal(rTracker.getCargoEffects().length, 0, '读档不得残留收箱特效');
    } finally {
      unsub();
    }
  }
});
