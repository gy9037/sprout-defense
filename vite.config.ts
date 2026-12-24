import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

/** 影响游戏产物的源码路径；只改文档的提交不改变版本号，重建结果逐字节一致 */
const SOURCE = 'src index.html vite.config.ts package.json package-lock.json';

/** 版本号：package 版本（V0.1.1）+ 最近一次修改源码的提交；源码有未提交改动时加 +dirty */
function buildId(): string {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  try {
    const hash = execSync(`git log -1 --format=%h -- ${SOURCE}`, { encoding: 'utf8' }).trim();
    const dirty = execSync(`git status --porcelain -- ${SOURCE}`, { encoding: 'utf8' }).trim();
    return `V${version} · ${hash}${dirty ? '+dirty' : ''}`;
  } catch {
    return `V${version}`;
  }
}

export default defineConfig({
  base: process.env.VITE_BASE_PATH || './',
  define: { __BUILD_ID__: JSON.stringify(buildId()) },
  build: {
    // 确保 src/assets/ 静态导入贴图（PNG/JPG）在 build 与 build:standalone 中均内联，不留外部引用
    assetsInlineLimit: 10 * 1024 * 1024,
  },
});
