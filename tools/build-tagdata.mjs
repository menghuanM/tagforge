import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const readJSON = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));

const taglib = readJSON('data/taglib.json');
const danbooru = readJSON('data/danbooru.json');
const history = readJSON('data/history.json');
const zhExtra = fs.existsSync(path.join(root, 'data/zh_extra.json'))
  ? readJSON('data/zh_extra.json')
  : { phrases: {}, words: {} };

/* ---------- 分类映射：旧库 16 组 -> UI 的 15 个 key ---------- */
const groupToKey = {
  '人物': 'char',
  '服饰': 'cloth',
  '表情动作': 'exp',
  '画面': 'frame',
  '环境': 'env',
  '场景': 'scene',
  '物品': 'item',
  '镜头': 'cam',
  '汉服': 'hanfu',
  '魔法系': 'magic',
  '视角和光': 'light',
  'NSFW': 'rating',
  'NSFW（WeiLin专属）': 'rating',
  '负面': 'negative',
  'Lora': 'lora',
  '起手': 'quality'
};

const cats = {};          // key -> 标签数组（扁平，兼容现有逻辑）
const subgroups = {};     // key -> [{name, tags:[[n,zh],...]}]  二级分组
const dict = [];          // 主库标签（全部进自动补全）
const dictSeen = new Set();

function addDict(n, zh, cat) {
  if (!n || dictSeen.has(n)) return;
  dictSeen.add(n);
  dict.push([n, zh || '', cat || 'general']);
}

for (const g of taglib.groups) {
  const key = groupToKey[g.name];
  if (!key) continue;
  if (!cats[key]) cats[key] = [];
  if (!subgroups[key]) subgroups[key] = [];

  // 浏览分类和起手模板不代表语义类型；具体槽位由统一解析器决定。
  const cat = 'general';
  for (const sub of g.subgroups) {
    const subTags = [];
    for (const t of sub.tags) {
      const n = t.n;
      if (!n) continue;
      if (!cats[key].includes(n)) cats[key].push(n);
      subTags.push([n, t.zh || '']);
      addDict(n, t.zh, cat);
    }
    subgroups[key].push({ name: sub.name, tags: subTags });
  }
}

/* ---------- Danbooru：按热度排序，作为补充词典 ---------- */
const extra = danbooru
  .filter((d) => d.n && !dictSeen.has(d.n))
  .sort((a, b) => b.hot - a.hot)
  .map((d) => [d.n, d.zh || '', 'general']);

/* ---------- 提示词常用短语补译：进主词典（可补全、可搜索） ---------- */
let filled = 0;
for (const [rawName, zh] of Object.entries(zhExtra.phrases || {})) {
  const name = rawName.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name) continue;
  const existing = dict.find((d) => d[0] === name);
  if (existing) {
    if (!existing[1]) { existing[1] = zh; filled++; }
    continue;
  }
  addDict(name, zh, 'general');
}

/* ---------- 分词表：整条短语 + 单词，供运行时组合兜底 ---------- */
const zhWords = {};
for (const [rawName, zh] of Object.entries(zhExtra.phrases || {})) {
  const name = rawName.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (name && zh) zhWords[name] = zh;
}
for (const [rawWord, zh] of Object.entries(zhExtra.words || {})) {
  const word = rawWord.toLowerCase().trim();
  if (word && zh && !zhWords[word]) zhWords[word] = zh;
}

/* ---------- 历史：取最近的 40 条，压缩为 [prompt, ts(ms)] ---------- */
const hist = history.slice(0, 40).map((h) => [h.prompt, h.ts * 1000]);

const payload = {
  v: 4,
  cats,
  subgroups,
  dict,
  extra,
  zhWords,
  history: hist
};

const out = path.join(root, 'desktop', 'www', 'tagdata.js');
fs.writeFileSync(out, 'window.TF_TAGDATA = ' + JSON.stringify(payload) + ';\n', 'utf8');

const totalCats = Object.values(cats).reduce((a, b) => a + b.length, 0);
console.log('tagdata.js', (fs.statSync(out).size / 1024).toFixed(0) + ' KB');
console.log('  cats:', Object.keys(cats).length, 'keys,', totalCats, 'tags');
console.log('  dict:', dict.length, ' entries, extra:', extra.length, ' history:', hist.length);
console.log('  zhWords:', Object.keys(zhWords).length, '(补充空译', filled, '条)');
for (const [k, v] of Object.entries(cats)) console.log('   ', k, v.length);
