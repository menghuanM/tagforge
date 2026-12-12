#!/usr/bin/env node
/**
 * Danbooru 词表抓取模板 —— 产出可直接被 TagForge「导入 Danbooru」吃下的文件
 *
 * 用法：
 *   node tools/fetch-danbooru.mjs --limit 20000 --out data/danbooru-20261210.json
 *   node tools/fetch-danbooru.mjs --tags 1girl,solo,long_hair --out my-tags.json
 *
 * 说明：
 * - 走 Danbooru 官方 JSON 接口 /tags.json，公开只读，无需登录
 * - 抓的是「按帖子数降序」的前 N 条，和你现有 data/danbooru.json 口径一致
 * - 中文留空：导入后可以用编辑器里的「翻译」功能批量补，或喂给 zh_extra
 * - 严格限速，默认 1 秒一次请求，一次 1000 条，N 条大约 N/1000 秒
 *
 * 注意：Danbooru 对匿名请求有速率限制，请勿加速或并发；不要抓敏感分类以外的
 * 非法内容。本脚本只负责把公开 JSON 转成 TagForge 的导入格式。
 */

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const limit = Math.max(1, parseInt(getArg('limit', '5000'), 10));
const pageSize = Math.min(1000, Math.max(1, parseInt(getArg('page', '1000'), 10)));
const out = getArg('out', 'danbooru.json');
const base = getArg('base', 'https://danbooru.donmai.us');
const onlyTags = getArg('tags', '');
const minPosts = parseInt(getArg('min-posts', '0'), 10);
const delayMs = Math.max(500, parseInt(getArg('delay', '1000'), 10));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(page) {
  if (onlyTags) {
    // 指定标签：逐个查详情
    const url = `${base}/tags.json?search[name]=${encodeURIComponent(onlyTags.split(',')[page])}&limit=1`;
    const res = await fetch(url, { headers: { 'User-Agent': 'TagForge/1.0 (lexicon import)' } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.json();
  }
  const url = `${base}/tags.json?search[order]=count&search[hide_empty]=yes&limit=${pageSize}&page=${page}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'TagForge/1.0 (lexicon import)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function toRows(list) {
  return list
    .filter((t) => t && t.name && Number.isFinite(t.post_count))
    .filter((t) => t.post_count >= minPosts)
    .map((t) => ({ n: String(t.name), zh: '', hot: Number(t.post_count) || 0 }));
}

const all = [];
let page = 1;

if (onlyTags) {
  const names = onlyTags.split(',').map((s) => s.trim()).filter(Boolean);
  for (const name of names) {
    try {
      const url = `${base}/tags.json?search[name]=${encodeURIComponent(name)}&limit=1`;
      const res = await fetch(url, { headers: { 'User-Agent': 'TagForge/1.0 (lexicon import)' } });
      if (!res.ok) { console.error(`  skip ${name}: HTTP ${res.status}`); continue; }
      const list = await res.json();
      const rows = toRows(list);
      all.push(...rows);
      console.log(`  ${name} → ${rows.length ? rows[0].hot + ' posts' : 'not found'}`);
    } catch (e) {
      console.error(`  skip ${name}: ${e.message}`);
    }
    await sleep(delayMs);
  }
} else {
  while (all.length < limit) {
    console.log(`fetch page ${page} … (${all.length}/${limit})`);
    let list;
    try {
      list = await fetchPage(page);
    } catch (e) {
      console.error(`  ${e.message}; retrying once after 3s`);
      await sleep(3000);
      try { list = await fetchPage(page); } catch (e2) { console.error('  giving up:', e2.message); break; }
    }
    if (!Array.isArray(list) || !list.length) { console.log('  no more results'); break; }
    const rows = toRows(list);
    all.push(...rows);
    if (list.length < pageSize) { console.log('  reached the end'); break; }
    page++;
    await sleep(delayMs);
  }
}

// 去重 + 按热度排序
const seen = new Set();
const tags = all
  .filter((r) => { if (seen.has(r.n)) return false; seen.add(r.n); return true; })
  .sort((a, b) => b.hot - a.hot)
  .slice(0, limit);

const payload = {
  format: 'tagforge.danbooru',
  v: 1,
  createdAt: new Date().toISOString(),
  source: 'danbooru-api',
  count: tags.length,
  tags
};

const target = path.resolve(out);
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, JSON.stringify(payload), 'utf8');

console.log('');
console.log(`wrote ${target}`);
console.log(`  ${tags.length} tags · ${(fs.statSync(target).size / 1024 / 1024).toFixed(2)} MB`);
console.log('  next: TagForge → 词库管理 → 导入 Danbooru → 选择这个文件');
