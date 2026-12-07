# 萌芽守卫（暂定）

项目 ID：sprout-defense
负责人：user
阶段：staging（尚未启用）· 首测开发中

## 目标

探索并开发一款养成与塔防结合的游戏。首测目标见 [首测 PRD v1.1](docs/previews/首测PRD.md)，以第 11 节验收矩阵 A01–A21 全部通过为终点。

## 技术方案

TypeScript + Vite + Phaser 3（战场）+ DOM（经营页），规则层为纯 TS 并以 Vitest 覆盖验收项。见 [DR-001](docs/decisions/DR-001-首测技术栈.md)。

## 当前任务

按 PRD 第 10 节里程碑推进（Issue 草稿见 [docs/issues-draft.md](docs/issues-draft.md)，GitHub 认证后建立正式 Issue）：

- M1 注册与仓库 — 进行中（分支 `feat/m1-warehouse`）
- M2 首探与整备
- M3 占领与持续产出
- M4 异常恢复与验收
