import Phaser from 'phaser';
import { BATTLE_ASSETS, battleBgForTile } from '../assets/battle.ts';
import {
  commandAttackEnemy,
  commandMove,
  recallControlGroup,
  saveControlGroup,
  selectUnit,
  selectUnitsInBox,
  stepBattle,
  type BattleState,
  type ControlGroupSlot,
} from '../core/battle.ts';
import { BATTLE } from '../core/config.ts';

const TILE_PX = 40;
const CANVAS_W = BATTLE.gridW * TILE_PX; // 960
const CANVAS_H = BATTLE.gridH * TILE_PX; // 480

export interface BattleViewCallbacks {
  getBattle: () => BattleState | null;
  onUpdateHud: () => void;
  onBattleEnded: () => void;
}

class SalvageYardScene extends Phaser.Scene {
  private cb: BattleViewCallbacks;
  private gfx!: Phaser.GameObjects.Graphics;
  private overlayGfx!: Phaser.GameObjects.Graphics;
  private unitSprites = new Map<string, Phaser.GameObjects.Image>();
  private unitLabels = new Map<string, Phaser.GameObjects.Text>();
  private enemySprites = new Map<string, Phaser.GameObjects.Image>();
  private missPopTexts = new Map<number, Phaser.GameObjects.Text>();
  private nestLabel!: Phaser.GameObjects.Text;
  private phaseBanner!: Phaser.GameObjects.Text;
  private dragStart: { x: number; y: number } | null = null;
  private dragCurrent: { x: number; y: number } | null = null;
  private hudAccMs = 0;
  private notifiedEnd = false;

  constructor(cb: BattleViewCallbacks) {
    super('SalvageYardScene');
    this.cb = cb;
  }

  preload(): void {
    this.load.image('bg-yard', battleBgForTile(this.cb.getBattle()?.targetTileId ?? ''));
    this.load.image('unit-pistol', BATTLE_ASSETS.unitPistol);
    this.load.image('unit-rifle', BATTLE_ASSETS.unitRifle);
    this.load.image('enemy-mutant', BATTLE_ASSETS.enemyMutant);
    this.load.image('prop-shed', BATTLE_ASSETS.propCargoShed);
    this.load.image('prop-beacon', BATTLE_ASSETS.propCaptureBeacon);
  }

  create(): void {
    this.input.mouse?.disableContextMenu();

    // 2.5D 战场背景
    this.add
      .image(CANVAS_W / 2, CANVAS_H / 2, 'bg-yard')
      .setDisplaySize(CANVAS_W, CANVAS_H)
      .setDepth(0);

    // 地面图层（部署区、占领圈、阴影、选中圈）
    this.gfx = this.add.graphics().setDepth(5);
    // 顶层叠加（血条、弹道、框选矩形）
    this.overlayGfx = this.add.graphics().setDepth(1000);

    // 中央不可通行货棚障碍
    const s = BATTLE.shed;
    const shedCx = ((s.x1 + s.x2) / 2) * TILE_PX;
    const shedCy = ((s.y1 + s.y2) / 2) * TILE_PX;
    const shedW = (s.x2 - s.x1) * TILE_PX;
    const shedH = (s.y2 - s.y1) * TILE_PX;
    this.add
      .image(shedCx, shedCy, 'prop-shed')
      .setDisplaySize(shedW + 16, shedH + 22)
      .setDepth(s.y2 * TILE_PX);

    // 右侧占领信标
    const c = BATTLE.captureCircle;
    this.add
      .image(c.x * TILE_PX, c.y * TILE_PX, 'prop-beacon')
      .setOrigin(0.5, 0.82)
      .setDisplaySize(54, 60)
      .setDepth(c.y * TILE_PX);

    this.add
      .text(2.6 * TILE_PX, 1.3 * TILE_PX, '部署区', {
        fontSize: '12px',
        color: '#d9a441',
        backgroundColor: 'rgba(20,22,19,0.72)',
        padding: { x: 4, y: 2 },
      })
      .setOrigin(0.5)
      .setDepth(900);

    this.add
      .text(c.x * TILE_PX, (c.y - c.radius - 0.35) * TILE_PX, '占领圈（累计 20 秒即胜）', {
        fontSize: '12px',
        color: '#7fb069',
        backgroundColor: 'rgba(20,22,19,0.75)',
        padding: { x: 5, y: 2 },
      })
      .setOrigin(0.5)
      .setDepth(900);

    const np = BATTLE.reinforcementPoint;
    this.nestLabel = this.add
      .text(np.x * TILE_PX - 68, (np.y - 1.35) * TILE_PX, '巢穴增援口 · 剩余增援：1 只', {
        fontSize: '11px',
        color: '#f2a27d',
        backgroundColor: 'rgba(30,16,14,0.85)',
        padding: { x: 5, y: 2 },
      })
      .setOrigin(0.5)
      .setDepth(920);

    this.phaseBanner = this.add
      .text(CANVAS_W / 2, 22, '战前部署暂停中 · 右键部署区调整站位 · 点击上方「开始行动」开战', {
        fontSize: '13px',
        color: '#f5d27a',
        backgroundColor: 'rgba(20,22,19,0.88)',
        padding: { x: 10, y: 4 },
      })
      .setOrigin(0.5)
      .setDepth(980);

    // 键鼠交互：左键单选/拖框多选；右键地面移动/右键敌人集火
    this.input.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
      const b = this.cb.getBattle();
      if (!b || b.outcome) return;
      if (pointer.rightButtonDown()) {
        this.handleRightClick(b, pointer.x, pointer.y);
      } else if (pointer.leftButtonDown()) {
        this.dragStart = { x: pointer.x, y: pointer.y };
        this.dragCurrent = { x: pointer.x, y: pointer.y };
      }
    });

    this.input.on('pointermove', (pointer: Phaser.Input.Pointer) => {
      if (this.dragStart && pointer.leftButtonDown()) {
        this.dragCurrent = { x: pointer.x, y: pointer.y };
      }
    });

    this.input.on('pointerup', (pointer: Phaser.Input.Pointer) => {
      const b = this.cb.getBattle();
      if (!b || !this.dragStart) {
        this.dragStart = null;
        this.dragCurrent = null;
        return;
      }
      const start = this.dragStart;
      this.dragStart = null;
      this.dragCurrent = null;
      if (b.outcome) return;

      const distPx = Math.hypot(pointer.x - start.x, pointer.y - start.y);
      if (distPx < 8) {
        let hitId: string | null = null;
        let bestD = 40;
        for (const u of b.units) {
          if (!u.alive) continue;
          const d = Math.min(
            Math.hypot(u.x * TILE_PX - pointer.x, u.y * TILE_PX - pointer.y),
            Math.hypot(u.x * TILE_PX - pointer.x, u.y * TILE_PX - 20 - pointer.y),
          );
          if (d < bestD) {
            bestD = d;
            hitId = u.id;
          }
        }
        if (hitId) selectUnit(b, hitId);
        else b.selectedIds = [];
      } else {
        selectUnitsInBox(b, start.x / TILE_PX, start.y / TILE_PX, pointer.x / TILE_PX, pointer.y / TILE_PX);
      }
      this.cb.onUpdateHud();
    });

    this.syncVisuals();
  }

  private handleRightClick(b: BattleState, px: number, py: number): void {
    let hitEnemyId: string | null = null;
    let bestD = 42;
    for (const e of b.enemies) {
      if (!e.alive) continue;
      const d = Math.min(
        Math.hypot(e.x * TILE_PX - px, e.y * TILE_PX - py),
        Math.hypot(e.x * TILE_PX - px, e.y * TILE_PX - 18 - py),
      );
      if (d < bestD) {
        bestD = d;
        hitEnemyId = e.id;
      }
    }
    if (b.phase === 'deploy') {
      commandMove(b, px / TILE_PX, py / TILE_PX);
    } else if (hitEnemyId) {
      commandAttackEnemy(b, hitEnemyId);
    } else {
      commandMove(b, px / TILE_PX, py / TILE_PX);
    }
    this.cb.onUpdateHud();
  }

  update(_time: number, delta: number): void {
    const b = this.cb.getBattle();
    if (!b) return;
    const dt = Math.min(delta, 80);
    if (!b.outcome) {
      stepBattle(b, dt);
    }
    this.syncVisuals();

    this.hudAccMs += dt;
    if (b.outcome && !this.notifiedEnd) {
      this.notifiedEnd = true;
      this.cb.onBattleEnded();
    } else if (this.hudAccMs >= 150) {
      this.hudAccMs = 0;
      this.cb.onUpdateHud();
    }
  }

  private syncVisuals(): void {
    const b = this.cb.getBattle();
    if (!b) return;

    this.gfx.clear();
    this.overlayGfx.clear();

    // 部署区轮廓（战前部署阶段高亮提示可右键调位）
    const dz = BATTLE.deployZone;
    const isDeploy = b.phase === 'deploy';
    this.gfx.lineStyle(isDeploy ? 2.5 : 1.5, 0xd9a441, isDeploy ? 0.92 : 0.45);
    this.gfx.fillStyle(0xd9a441, isDeploy ? 0.16 : 0.07);
    this.gfx.fillRect(dz.x1 * TILE_PX, dz.y1 * TILE_PX, (dz.x2 - dz.x1) * TILE_PX, (dz.y2 - dz.y1) * TILE_PX);
    this.gfx.strokeRect(dz.x1 * TILE_PX, dz.y1 * TILE_PX, (dz.x2 - dz.x1) * TILE_PX, (dz.y2 - dz.y1) * TILE_PX);
    this.phaseBanner.setVisible(isDeploy);

    // 右侧巢穴增援口标识与剩余增援提示
    const np = BATTLE.reinforcementPoint;
    const hasReinf = b.reinforcementsRemaining > 0;
    this.gfx.fillStyle(hasReinf ? 0xd64933 : 0x555852, hasReinf ? 0.3 : 0.18);
    this.gfx.lineStyle(2.5, hasReinf ? 0xe07a5f : 0x777a72, 0.95);
    this.gfx.fillCircle(np.x * TILE_PX, np.y * TILE_PX, 22);
    this.gfx.strokeCircle(np.x * TILE_PX, np.y * TILE_PX, 22);
    this.nestLabel.setText(
      hasReinf
        ? `巢穴增援口 · 剩余增援：${b.reinforcementsRemaining} 只（50%出现）`
        : '巢穴增援口 · 剩余增援：0 只（无更多增援）',
    );
    this.nestLabel.setColor(hasReinf ? '#f2a27d' : '#9aa096');

    // 占领圈状态颜色
    const c = BATTLE.captureCircle;
    const circleColor =
      b.captureStatus === 'capturing'
        ? 0x7fb069
        : b.captureStatus === 'contested'
          ? 0xe07a5f
          : b.captureStatus === 'enemy-only'
            ? 0xd64933
            : 0x9a9a8e;
    this.gfx.fillStyle(circleColor, b.captureStatus === 'capturing' ? 0.2 : 0.12);
    this.gfx.lineStyle(3, circleColor, 0.9);
    this.gfx.fillCircle(c.x * TILE_PX, c.y * TILE_PX, c.radius * TILE_PX);
    this.gfx.strokeCircle(c.x * TILE_PX, c.y * TILE_PX, c.radius * TILE_PX);

    // 我方单位
    for (const u of b.units) {
      let sp = this.unitSprites.get(u.id);
      let lbl = this.unitLabels.get(u.id);
      const texKey = u.activeWeapon === 'ak47' ? 'unit-rifle' : 'unit-pistol';
      if (!sp) {
        sp = this.add.image(u.x * TILE_PX, u.y * TILE_PX, texKey).setOrigin(0.5, 0.85);
        this.unitSprites.set(u.id, sp);
        lbl = this.add
          .text(u.x * TILE_PX, u.y * TILE_PX - 58, '', {
            fontSize: '11px',
            color: '#e6e4dc',
            backgroundColor: 'rgba(18,20,17,0.78)',
            padding: { x: 3, y: 1 },
          })
          .setOrigin(0.5)
          .setDepth(950);
        this.unitLabels.set(u.id, lbl);
      }
      if (sp.texture.key !== texKey) sp.setTexture(texKey);
      const px = u.x * TILE_PX;
      const py = u.y * TILE_PX;
      sp.setPosition(px, py).setDepth(py);
      const h = 54;
      const ratio = sp.width / Math.max(1, sp.height);
      sp.setDisplaySize(h * ratio, h);

      if (!u.alive) {
        sp.setAlpha(0.32).setAngle(80);
        lbl!.setVisible(false);
        continue;
      }

      sp.setAlpha(1).setAngle(0);
      const selected = b.selectedIds.includes(u.id);
      // 阴影与选中光圈
      this.gfx.fillStyle(0x000000, 0.35);
      this.gfx.fillEllipse(px, py + 2, 28, 12);
      if (selected) {
        this.gfx.lineStyle(2.5, 0xd9a441, 1);
        this.gfx.strokeEllipse(px, py + 2, 36, 16);
        // RC8 战术可视化：选中单位显示武器射程圈（手枪 5.5 格 vs AK-47 7.2 格）
        const rangePx = BATTLE.weapons[u.activeWeapon].range * TILE_PX;
        const rangeColor = u.activeWeapon === 'ak47' ? 0x86b3d1 : 0xf6c16a;
        this.gfx.lineStyle(2, rangeColor, 0.58);
        this.gfx.fillStyle(rangeColor, 0.06);
        this.gfx.fillCircle(px, py, rangePx);
        this.gfx.strokeCircle(px, py, rangePx);
      }

      // 移动目标标记
      if (u.moveTarget) {
        this.overlayGfx.lineStyle(1.5, 0x7fb069, 0.7);
        this.overlayGfx.strokeCircle(u.moveTarget.x * TILE_PX, u.moveTarget.y * TILE_PX, 6);
      }

      // 血条与弹量文字
      const hpRatio = Math.max(0, u.hp / u.maxHp);
      this.overlayGfx.fillStyle(0x111111, 0.85);
      this.overlayGfx.fillRect(px - 18, py - 56, 36, 5);
      this.overlayGfx.fillStyle(hpRatio > 0.4 ? 0x7fb069 : 0xe07a5f, 1);
      this.overlayGfx.fillRect(px - 18, py - 56, 36 * hpRatio, 5);

      const ammoNow = u.activeWeapon === u.primaryWeapon ? u.ammo : u.backupPistolAmmo;
      const wTag = u.activeWeapon === 'ak47' ? 'AK' : '手枪';
      const isMoving = b.phase === 'active' && (u.isMoving || u.moveTarget !== null);
      const lowAmmo = ammoNow <= 6;
      const moveTag = isMoving ? ' 移55%' : '';
      const ammoTag = ammoNow === 0 ? ' 空弹' : lowAmmo ? ' 弹紧' : '';
      lbl!
        .setVisible(true)
        .setPosition(px, py - 66)
        .setColor(ammoNow === 0 ? '#ff7b6b' : lowAmmo ? '#f6c16a' : isMoving ? '#f2c094' : '#e6e4dc')
        .setText(`#${u.squadIndex + 1} ${wTag}:${ammoNow}${ammoTag}${moveTag}`);
    }

    // 变异怪敌人
    for (const e of b.enemies) {
      let sp = this.enemySprites.get(e.id);
      if (!sp) {
        sp = this.add.image(e.x * TILE_PX, e.y * TILE_PX, 'enemy-mutant').setOrigin(0.5, 0.82);
        this.enemySprites.set(e.id, sp);
      }
      const px = e.x * TILE_PX;
      const py = e.y * TILE_PX;
      sp.setPosition(px, py).setDepth(py);
      const h = 46;
      const ratio = sp.width / Math.max(1, sp.height);
      sp.setDisplaySize(h * ratio, h);

      if (!e.alive) {
        sp.setVisible(false);
        continue;
      }
      sp.setVisible(true);
      // 战前部署阶段或未惊动守军绘制清晰警戒范围圈，便于玩家规划绕棚路线
      if (isDeploy || !e.alerted) {
        this.gfx.lineStyle(1.5, 0xe07a5f, isDeploy ? 0.42 : 0.22);
        this.gfx.fillStyle(0xe07a5f, isDeploy ? 0.06 : 0.03);
        this.gfx.fillCircle(px, py, BATTLE.mutantAggroRadius * TILE_PX);
        this.gfx.strokeCircle(px, py, BATTLE.mutantAggroRadius * TILE_PX);
      }
      this.gfx.fillStyle(0x000000, 0.35);
      this.gfx.fillEllipse(px, py + 2, 30, 12);

      const hpRatio = Math.max(0, e.hp / e.maxHp);
      this.overlayGfx.fillStyle(0x111111, 0.85);
      this.overlayGfx.fillRect(px - 18, py - 48, 36, 5);
      this.overlayGfx.fillStyle(0xe07a5f, 1);
      this.overlayGfx.fillRect(px - 18, py - 48, 36 * hpRatio, 5);
    }

    // 弹道反馈（命中亮金、未命中偏灰虚化）
    for (const sh of b.shots) {
      const color = sh.hit ? (sh.weapon === 'ak47' ? 0xf4d35e : 0xffe8a3) : 0x9aa096;
      const alpha = sh.hit ? 0.9 : 0.45;
      this.overlayGfx.lineStyle(sh.hit ? 2 : 1.5, color, alpha);
      this.overlayGfx.lineBetween(sh.fromX * TILE_PX, sh.fromY * TILE_PX - 24, sh.toX * TILE_PX, sh.toY * TILE_PX - 20);
    }

    // 未命中轻量飘字反馈
    const activeMissIds = new Set<number>();
    for (const mp of b.missPops ?? []) {
      activeMissIds.add(mp.id);
      let txt = this.missPopTexts.get(mp.id);
      const progress = 1 - Math.max(0, mp.ttlMs) / Math.max(1, mp.maxTtlMs);
      const px = mp.x * TILE_PX;
      const py = mp.y * TILE_PX - 56 - progress * 18;
      if (!txt) {
        txt = this.add
          .text(px, py, '未命中', {
            fontSize: '11px',
            color: '#f2c094',
            backgroundColor: 'rgba(20,22,19,0.72)',
            padding: { x: 3, y: 1 },
          })
          .setOrigin(0.5)
          .setDepth(1050);
        this.missPopTexts.set(mp.id, txt);
      }
      txt.setPosition(px, py).setAlpha(Math.max(0.15, 1 - progress * 0.85));
    }
    for (const [id, txt] of this.missPopTexts.entries()) {
      if (!activeMissIds.has(id)) {
        txt.destroy();
        this.missPopTexts.delete(id);
      }
    }

    // 左键拖框多选矩形
    if (this.dragStart && this.dragCurrent) {
      const rx = Math.min(this.dragStart.x, this.dragCurrent.x);
      const ry = Math.min(this.dragStart.y, this.dragCurrent.y);
      const rw = Math.abs(this.dragCurrent.x - this.dragStart.x);
      const rh = Math.abs(this.dragCurrent.y - this.dragStart.y);
      this.overlayGfx.fillStyle(0xd9a441, 0.16);
      this.overlayGfx.lineStyle(1.5, 0xd9a441, 0.95);
      this.overlayGfx.fillRect(rx, ry, rw, rh);
      this.overlayGfx.strokeRect(rx, ry, rw, rh);
    }
  }
}

export class BattleView {
  private game: Phaser.Game;
  private cb: BattleViewCallbacks;
  private onKeyDown: (e: KeyboardEvent) => void;

  constructor(container: HTMLElement, cb: BattleViewCallbacks) {
    this.cb = cb;
    const scene = new SalvageYardScene(cb);
    this.game = new Phaser.Game({
      type: Phaser.CANVAS,
      width: CANVAS_W,
      height: CANVAS_H,
      parent: container,
      backgroundColor: '#1b1d1a',
      scene: [scene],
      scale: {
        mode: Phaser.Scale.FIT,
        autoCenter: Phaser.Scale.CENTER_HORIZONTALLY,
      },
    });

    this.onKeyDown = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return;
      const b = this.cb.getBattle();
      if (!b || b.outcome) return;
      if (e.key === '1' || e.key === '2' || e.key === '3') {
        const slot = Number(e.key) as ControlGroupSlot;
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          saveControlGroup(b, slot);
        } else {
          recallControlGroup(b, slot);
        }
        this.cb.onUpdateHud();
      }
    };
    window.addEventListener('keydown', this.onKeyDown);
  }

  destroy(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    this.game.destroy(true);
  }
}
