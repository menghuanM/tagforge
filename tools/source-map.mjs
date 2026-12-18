#!/usr/bin/env node
/**
 * 生成 docs/SOURCE-MAP.md：index.html 的源码导航。
 *
 * 存在原因：index.html 是 40 万字符的单文件，历史会话用 PowerShell 的
 * Get-Content / Select-String 反复整文件读取 331 + 320 次，上下文被压两轮，
 * 大部分时间花在“从大段输出里找函数”上。有了这份索引，定位成本从整文件读取
 * 变成一次 grep + 一次区间读。
 *
 * 用法：
 *   node tools/source-map.mjs          # 重新生成 docs/SOURCE-MAP.md
 *   node tools/source-map.mjs --check  # 只校验索引是否过期（过期返回 1）
 *
 * 只读 index.html，不解析 DOM、不执行页面脚本。
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'index.html');
const target = path.join(root, 'docs', 'SOURCE-MAP.md');
const checkOnly = process.argv.includes('--check');

const lines = fs.readFileSync(source, 'utf8').split(/\r?\n/);

const fnRe = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;
const arrowRe = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
const constRe = /^\s*(?:const|let|var)\s+([A-Z][A-Z0-9_]{2,})\s*=/;
const idAttrRe = /\bid\s*=\s*"([^"]+)"/g;

const functions = [];
const constants = [];
const sectionRe = /^\s*<!--\s*([=#-]{3,})\s*(.+?)\s*([=#-]{3,})?\s*-->/;
const sections = [];
const domIds = new Set();

lines.forEach((line, i) => {
  const n = i + 1;
  let m;
  if ((m = line.match(fnRe)) || (m = line.match(arrowRe))) {
    functions.push({ name: m[1], line: n });
  }
  if ((m = line.match(constRe))) {
    constants.push({ name: m[1], line: n });
  }
  if ((m = line.match(sectionRe))) {
    sections.push({ title: m[2], line: n });
  }
  let idm;
  idAttrRe.lastIndex = 0;
  while ((idm = idAttrRe.exec(line))) domIds.add(idm[1]);
});

const md = [];
md.push('# TagForge 源码导航');
md.push('');
md.push('由 `node tools/source-map.mjs` 从根 `index.html` 生成，不要手改本文件。');
md.push('');
md.push(`- 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`);
md.push(`- 源码：\`index.html\`，共 ${lines.length} 行、${fs.statSync(source).size} 字节`);
md.push(`- 函数/箭头函数 ${functions.length} 个，全大写常量 ${constants.length} 个，DOM id ${domIds.size} 个`);
md.push('');
md.push('## 用法');
md.push('');
md.push('1. 先在本文件里按名字检索（`grep` 或编辑器的搜索），拿到行号。');
md.push('2. 用 read 工具按行区间读，例如只读 `offset=3200 limit=120`，不要整文件读取。');
md.push('3. 需要确认调用关系时用 grep 搜函数名，而不是把整个文件打印到终端。');
md.push('');
md.push('## 文件区块');
md.push('');
if (sections.length) {
  md.push('| 行 | 区块 |');
  md.push('|---|---|');
  for (const s of sections) md.push(`| ${s.line} | ${s.title} |`);
} else {
  md.push('_源码里没有可识别的分节注释。_');
}
md.push('');
for (const [title, list] of [['函数索引', functions], ['全大写常量', constants]]) {
  md.push(`## ${title}`);
  md.push('');
  md.push('| 名称 | 行 |');
  md.push('|---|---|');
  for (const item of list) md.push(`| \`${item.name}\` | ${item.line} |`);
  md.push('');
}
md.push('## DOM id');
md.push('');
md.push([...domIds].sort().map(id => `\`${id}\``).join('、') || '_无_');
md.push('');

const content = md.join('\n');

if (checkOnly) {
  const old = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const same = old.includes(`共 ${lines.length} 行`) && old.includes(`函数/箭头函数 ${functions.length} 个`);
  if (!same) {
    console.error('SOURCE-MAP 已过期：请运行 node tools/source-map.mjs');
    process.exit(1);
  }
  console.log('SOURCE-MAP 是最新的');
  process.exit(0);
}

fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, content, 'utf8');
console.log(`已写入 ${path.relative(root, target)}：${lines.length} 行源码，${functions.length} 个函数，${domIds.size} 个 DOM id`);
