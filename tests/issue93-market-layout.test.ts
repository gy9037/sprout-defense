import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const styleCss = readFileSync('src/ui/style.css', 'utf8');
const mainTs = readFileSync('src/main.ts', 'utf8');

function extractRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`);
  const match = css.match(re);
  assert.ok(match, `未找到样式规则 ${selector}`);
  return match[1] ?? '';
}

test('Issue #93: 黑市分类标签 .mk-cat 与档位标签 .tier-badge 防拆字且不压缩', () => {
  const catRule = extractRuleBody(styleCss, '.mk-cat');
  assert.match(catRule, /white-space:\s*nowrap/);
  assert.match(catRule, /flex-shrink:\s*0/);
  assert.match(catRule, /word-break:\s*keep-all/);

  const tierRule = extractRuleBody(styleCss, '.tier-badge');
  assert.match(tierRule, /white-space:\s*nowrap/);
  assert.match(tierRule, /flex-shrink:\s*0/);
  assert.match(tierRule, /word-break:\s*keep-all/);
});

test('Issue #93: 黑市商品行使用弹性换行布局与固定图标槽位防止挤压和越界', () => {
  const rowRule = extractRuleBody(styleCss, '.mk-row');
  assert.match(rowRule, /display:\s*flex/);
  assert.match(rowRule, /flex-wrap:\s*wrap/);

  const slotRule = extractRuleBody(styleCss, '.mk-icon-slot');
  assert.match(slotRule, /width:\s*28px/);
  assert.match(slotRule, /height:\s*28px/);
  assert.match(slotRule, /overflow:\s*hidden/);
  assert.match(slotRule, /flex:\s*0\s+0\s+28px/);

  const slotIconRule = extractRuleBody(styleCss, '.mk-icon-slot .slot-icon');
  assert.match(slotIconRule, /object-fit:\s*contain/);
  assert.match(slotIconRule, /max-width:\s*100%/);
  assert.match(slotIconRule, /max-height:\s*100%/);

  const opsRule = extractRuleBody(styleCss, '.mk-ops');
  assert.match(opsRule, /flex-wrap:\s*wrap/);
  assert.match(opsRule, /max-width:\s*100%/);
});

test('Issue #93: 黑市商品行模板包含固定图标槽位且保留既有成交与留弹按钮属性', () => {
  assert.match(mainTs, /<span class="mk-icon-slot">\$\{it\.icon\}<\/span>/);
  assert.match(mainTs, /<div class="mk-item-head"><b>\$\{esc\(it\.name\)\}<\/b> <span class="mk-cat \$\{it\.badgeCls\}">\$\{it\.badge\}<\/span><\/div>/);
  assert.match(mainTs, /<div class="mk-price muted">\$\{it\.priceText\}<\/div>/);
  // 确认留弹与阶梯价按钮结构未改动
  assert.match(mainTs, /data-act="sell-ammo" data-recipe="pistol1" data-keep="24"/);
  assert.match(mainTs, /data-act="sell-ammo" data-recipe="rifle1" data-keep="24"/);
});
