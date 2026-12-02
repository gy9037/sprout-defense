<!-- generated from core + overrides; do not edit directly -->
Workspace Version: 0.3.1
Standard Version: v1.0
Standard Source: https://github.com/gy9037/project-collaboration-standards
Standard Snapshot: .standards/v1.0/STANDARD.md
Core Digest: sha256:7428f40e02ba87a057a229e4c4c456402ef0e4da6bc8dd815ca93b594cc9ab7b
Overrides Digest: sha256:14dbb333be43185aafd33a424b20b3ef336eb38b59999998a2cd9bf8c55e6177
Generator: 0.1.0

# Workspace Rules
# 通用 Agent 规则

## 开始与恢复

1. 会话打开只读项目 AGENTS.md 和 runtime 状态；任务开始时读 PROJECT.md、当前 Issue/PR，并检查分支、提交与工作区状态；首次接手读锁定规范。
2. 规则或来源冲突时，对照证据处理分类事实源；无法确认的关键取舍交用户判断。
3. 进入执行前检查可验收目标、范围、约束、依赖验证或计划、阻塞负责人和首批任务。

## 执行与验证

- 需要追踪的工作建立 Issue；不明确时按标准任务处理。
- 一个 Issue 一个短期分支；分支执行、验证、commit、push、PR；main 只接收用户确认的 PR。
- 每个可验证单元验证，失败返回执行；明确记录未验证内容。
- 关键区域、高风险、验证不足或用户要求时安排独立审查。
- 并行前检查依赖与修改范围；同一 Issue 只有一个主要负责人；重叠任务优先顺序执行。
- 合并前同步最新 main；解决冲突后重新验证。
- 提交前检查 diff、敏感信息和无关文件；已验证阶段及时 commit，重要恢复点 push。

## 权限

可直接读项目、管理 Issue、建分支、修改、测试、commit、push 任务分支、创建 PR、维护项目文档。

合并 main、生产部署、重要删除、账号/密钥/权限修改、重大依赖升级、实际费用、对外正式发布或发送，需要用户确认。

## 交接

切换执行者、模型、暂停或额度临近限制时，在当前 Issue 写进度、完成/未完成、关键改动、风险、下一步和 commit/PR。

复杂交接才建立 docs/handoff；意外中断按 commit、Issue、PR 和分支状态恢复。

## 决策与边界

重要决定按规范建立 Decision Record；反馈与规范升级按规范处理。

凭据、密钥、Cookie、私钥不得写入 Git；大文件按外部资料规则记录位置和版本。

# Project Overrides
# Project Overrides

无。
