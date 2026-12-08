# 萌芽守卫（暂定）

项目 ID：sprout-defense
负责人：user
阶段：staging（尚未启用）· 首测开发中

## 目标

探索并开发一款养成与塔防结合的游戏。首测目标见 [首测 PRD v1.1](docs/previews/首测PRD.md)，以第 11 节验收矩阵 A01–A21 全部通过为终点。

## 技术方案

TypeScript + Vite + Phaser 3（战场）+ DOM（经营页）。规则层为纯 TS，用 Node 内置 `node:test` 覆盖验收项；界面用 `scripts/smoke-m1.mjs` 做无头 Chrome 验收。见 [DR-001](docs/decisions/DR-001-首测技术栈.md)。

## 当前任务

按 PRD 第 10 节里程碑推进。M1 验收单为 GitHub #3，草稿 PR #4；远端推送、PR 更新和合并由跟进者／项目负责人处理。其余里程碑草稿见 [docs/issues-draft.md](docs/issues-draft.md)。

- **M1 注册与仓库**：分支 `feat/m1-warehouse`，版本 `0.1.0-m1 · 90a14ed`
  - AI 自测已通过：单元测试 36/36、typecheck、build、浏览器界面验收 11/11（A01 A02 A03 A13 A14 A15 A16 A17、调岗预览、存档分离、重开与刷新保档）
  - **等待用户体验**：试玩入口 [萌芽守卫-M1试玩.html](docs/previews/萌芽守卫-M1试玩.html)，步骤与记录表见 [M1 验收与试玩说明](docs/M1-验收与试玩.md)
  - 远端：验收单 #3、草稿 PR #4，后续提交由跟进者推送并更新；合并 main 需负责人确认
- M2 首探与整备：未开始，待 M1 用户体验通过
- M3 占领与持续产出：未开始
- M4 异常恢复与验收：未开始
