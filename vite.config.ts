import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

/** 版本号：package 版本 + 构建所用源码提交；工作区有未提交改动时加 +dirty */
function buildId(): string {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  try {
    const hash = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
    const dirty = execSync('git status --porcelain -- src index.html vite.config.ts package.json', {
      encoding: 'utf8',
    }).trim();
    return `${version}-m1 · ${hash}${dirty ? '+dirty' : ''}`;
  } catch {
    return `${version}-m1`;
  }
}

export default defineConfig({
  base: './',
  define: { __BUILD_ID__: JSON.stringify(buildId()) },
});
