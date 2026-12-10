// 把 vite build 产物（dist/）内联为一个自包含 HTML，双击即可在浏览器打开，无需安装或终端。
// 用法：npm run build:standalone（先构建，再写出 docs/previews/末世方舟-M1试玩.html）
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2] ?? 'docs/previews/末世方舟-M1试玩.html';
const dist = 'dist';
const read = (rel) => readFileSync(join(dist, rel), 'utf8');
let html = read('index.html');

const scriptRe = /<script type="module" crossorigin src="\.\/(assets\/[^"]+\.js)"><\/script>\s*/;
const m = html.match(scriptRe);
if (!m) throw new Error('dist/index.html 中未找到构建脚本');
const js = read(m[1]);
html = html.replace(scriptRe, '');

html = html.replace(/<link rel="stylesheet" crossorigin href="\.\/(assets\/[^"]+\.css)">/, (_, f) => `<style>\n${read(f)}\n</style>`);

// 内联模块脚本放在 body 末尾；转义 </script 防止提前闭合
html = html.replace('</body>', () => `<script type="module">\n${js.replaceAll('</script', '<\\/script')}\n</script>\n</body>`);

if (/(src|href)="\.\/assets/.test(html)) throw new Error('仍有外部资源引用');
writeFileSync(out, html);
if (!process.argv[2]) {
  // 原离线地址仍能读取按文件地址隔离的旧存档。
  writeFileSync('docs/previews/萌芽守卫-M1试玩.html', html);
}
console.log(`已写出 ${out}（${(html.length / 1024).toFixed(1)} KB）`);
