# 美术资源槽位说明（`src/assets/`）

本目录用于承接《末世方舟》的定制美术贴图与精灵资产。

- 槽位注册文件：`src/assets/icons.ts`
- 已预留图标槽位：
  - 区域图地标：`ark`（方舟）、`tutorial_wreck`（教学残骸）、`resource_point`（沿岸回收场）、`explore_spot`（普通探索点）、`fog`（迷雾航道）
  - 设施与装备：`warehouse`（仓库）、`workbench`（回收整备台）、`pistol`（手枪）、`ak47`（AK-47）、`damaged_weapon`（损坏武器）
- 接入方式：将 PNG / WebP / SVG 放入本目录并在 `src/assets/icons.ts` 中静态 `import` 后赋值给 `ICON_ASSETS` 对应键。`vite.config.ts` 已开启大体积内联阈值，可同时兼容 `npm run build` 与 `npm run build:standalone` 单文件打包；槽位为空时自动回退为内置 SVG 几何图标。
