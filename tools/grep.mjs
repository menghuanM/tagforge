#!/usr/bin/env node
/**
 * tools/grep.mjs —— 源码检索入口（AI 与人都用这一条）
 *
 * 为什么不直接用 Select-String / rg：
 *   index.html(40 万字符) + desktop/www/index.html(生成物) + desktop/www/tagdata.js(76 万字符)
 *   一起被扫时，命中行会被生成物和产物淹没，历史会话因此反复整文件读 HTML。
 *   这里固定默认范围 = 手改源码，生成物/产物默认排除，需要时显式加开关。
 *
 * 用法：
 *   node tools/grep.mjs zhOf
 *   node tools/grep.mjs "setCustomZh" --ctx 3
 *   node tools/grep.mjs "genSampler" --generated     # 连生成页 index.html 一起搜
 *   node tools/grep.mjs "animaPayloadText" --data    # 连 data/*.json 一起搜
 *   node tools/grep.mjs "renderMgTags" --max 20
 * 参数：
 *   --ctx N       显示命中行前后各 N 行（默认 0）
 *   --generated   计入 desktop/www/index.html 与 tagdata.js（生成物）
 *   --data        计入 data/*.json
 *   --max N       最多输出 N 条命中（默认 80）
 *   --files       只列命中的文件名与条数
 * 退出码：0 有命中 / 1 无命中 / 2 参数错误
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ALWAYS_EXCLUDE_DIRS = new Set(['.git', '.tools', 'node_modules', 'bin', 'obj', 'dist', '__pycache__']);
const GENERATED = new Set(['desktop/www/index.html', 'desktop/www/tagdata.js']);

// 手改源码白名单：只有这些扩展名/位置进入默认扫描
const DEFAULT_EXT = new Set(['.mjs', '.js', '.css', '.cs', '.csproj', '.manifest', '.md', '.bat', '.html']);

function parseArgs(argv) {
  const out = { pattern: null, ctx: 0, generated: false, data: false, max: 80, filesOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ctx') out.ctx = Number(argv[++i] ?? 0) || 0;
    else if (a === '--max') out.max = Number(argv[++i] ?? 80) || 80;
    else if (a === '--generated') out.generated = true;
    else if (a === '--data') out.data = true;
    else if (a === '--files') out.filesOnly = true;
    else if (a.startsWith('--')) {
      console.error(`未知参数: ${a}`);
      process.exit(2);
    } else if (out.pattern === null) out.pattern = a;
  }
  if (!out.pattern) {
    console.error('用法: node tools/grep.mjs <pattern> [--ctx N] [--generated] [--data] [--max N] [--files]');
    process.exit(2);
  }
  return out;
}

function walk(dir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (ALWAYS_EXCLUDE_DIRS.has(e.name)) continue;
      walk(full, acc);
    } else if (e.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

const args = parseArgs(process.argv.slice(2));
let re;
try {
  re = new RegExp(args.pattern, 'i');
} catch {
  // 不是合法正则时按字面量处理
  re = new RegExp(args.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

const files = walk(ROOT, [])
  .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
  .filter((rel) => {
    if (!args.generated && GENERATED.has(rel)) return false;
    if (!args.data && rel.startsWith('data/')) return false;
    const ext = path.extname(rel).toLowerCase();
    if (ext === '.json') return args.data && rel.startsWith('data/');
    if (!DEFAULT_EXT.has(ext)) return false;
    return true;
  })
  .sort();

const hits = [];
const perFile = new Map();

for (const rel of files) {
  let text;
  try {
    text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch {
    continue;
  }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    perFile.set(rel, (perFile.get(rel) ?? 0) + 1);
    if (hits.length < args.max) {
      hits.push({ rel, line: i + 1, lines, idx: i });
    }
  }
}

if (args.filesOnly) {
  for (const [rel, n] of [...perFile.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`${String(n).padStart(5)}  ${rel}`);
  }
  console.log(`\n# 命中文件 ${perFile.size} 个，范围: ${args.generated ? '含生成物' : '仅手改源码'}${args.data ? ' + data/*.json' : ''}`);
  process.exit(perFile.size ? 0 : 1);
}

const shown = new Set();
for (const h of hits) {
  if (args.ctx > 0) {
    const from = Math.max(0, h.idx - args.ctx);
    const to = Math.min(h.lines.length - 1, h.idx + args.ctx);
    console.log(`--- ${h.rel}:${h.line} ---`);
    for (let i = from; i <= to; i++) {
      const mark = i === h.idx ? '>' : ' ';
      console.log(`${mark} ${String(i + 1).padStart(5)} | ${h.lines[i].slice(0, 240)}`);
    }
  } else {
    console.log(`${h.rel}:${h.line}: ${h.lines[h.idx].trim().slice(0, 240)}`);
  }
  shown.add(h.rel);
}

const totalHits = [...perFile.values()].reduce((a, b) => a + b, 0);
console.log(
  `\n# 命中 ${totalHits} 处 / ${perFile.size} 个文件，已显示 ${hits.length} 处（--max 调整上限）` +
    `；范围=${args.generated ? '含生成物' : '仅手改源码'}${args.data ? ' + data/*.json' : ''}`,
);
if (!args.generated) {
  console.log('# 提示：未搜索 desktop/www/index.html 与 tagdata.js（生成物）。需要时加 --generated。');
}
process.exit(totalHits ? 0 : 1);
