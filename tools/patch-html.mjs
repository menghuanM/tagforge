import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// 默认生成正式桌面页面；允许显式传入源/目标，供 diff 检查或在临时目录试跑，
// 避免自检过程改动工作区里的生成文件。
const src = path.resolve(process.argv[2] || path.join(root, 'index.html'));
const out = path.resolve(process.argv[3] || path.join(root, 'desktop', 'www', 'index.html'));

let html = fs.readFileSync(src, 'utf8');
/* 统一成 LF 再打补丁：下面的 needle 全部是按 '\n' 写的，
   一旦根 index.html 被编辑器/备份还原保存成 CRLF，所有 replaceOnce 都会
   「not found」直接构建失败。这里先归一化，输出仍是 LF（与历史产物一致），
   输入本来就是 LF 时行为完全不变。 */
const hadCRLF = html.includes('\r\n');
if (hadCRLF) html = html.replace(/\r\n/g, '\n');

function replaceOnce(needle, replacement, label) {
  const first = html.indexOf(needle);
  if (first < 0) throw new Error(`[patch] not found: ${label}`);
  const second = html.indexOf(needle, first + 1);
  if (second >= 0) throw new Error(`[patch] not unique: ${label}`);
  html = html.slice(0, first) + replacement + html.slice(first + needle.length);
}

function replaceRegex(re, replacement, label) {
  const m = html.match(re);
  if (!m) throw new Error(`[patch] regex not found: ${label}`);
  html = html.replace(re, replacement);
}

/* 根 index.html 已经内建了原先需要打补丁的逻辑时，对应 needle 会消失，
   replaceOnce 会直接抛错导致整条构建链断掉。这类"已内建"的步骤用
   replaceIfPresent：命中就打补丁，未命中视为已内建并跳过（打印提示），
   这样既不会静默改错，也不会因为根文件领先于补丁而构建失败。 */
function replaceIfPresent(needle, replacement, label) {
  const first = html.indexOf(needle);
  if (first < 0) {
    console.log(`[patch] skip (already built-in): ${label}`);
    return;
  }
  const second = html.indexOf(needle, first + 1);
  if (second >= 0) throw new Error(`[patch] not unique: ${label}`);
  html = html.slice(0, first) + replacement + html.slice(first + needle.length);
}

// 1. desktop stylesheet
replaceOnce('</style>\n</head>', '</style>\n<link rel="stylesheet" href="desktop.css">\n</head>', 'stylesheet link');

// 1c. limit category browse to avoid rendering thousands of DOM nodes at once
replaceOnce(
  `  } else if(state.catKey){
    const c = TAG_CATS.find(x=>x.key===state.catKey);
    list = c ? c.tags : [];
    title = c ? c.label : '';
  } else {`,
  `  } else if(state.catKey){
    const c = TAG_CATS.find(x=>x.key===state.catKey);
    const all = c ? c.tags : [];
    list = all.slice(0, 150);
    title = c ? c.label : '';
    box.dataset.total = String(all.length);
  } else {`,
  'cat browse limit'
);

replaceOnce(
  `  const m = $('#catPopMeta');
  if(m) m.textContent = state.pendingCat
    ? '→ 加入「'+BLOCK_MAP[state.pendingCat].label+'」'
    : list.length+' 个 · 点选切换';`,
  `  const m = $('#catPopMeta');
  const total = +box.dataset.total || 0;
  if(m) m.textContent = state.pendingCat
    ? '→ 加入「'+BLOCK_MAP[state.pendingCat].label+'」'
    : (total > list.length ? '显示 '+list.length+'/'+total+' · 搜索可查全部' : list.length+' 个 · 点选切换');`,
  'cat pop meta'
);

// 2. version badge
replaceOnce('<span class="ver">0.9.2</span>', '<span class="ver">1.0.0</span>', 'version');

// 3. broken checkmark in category chips
replaceRegex(
  /\.cat-tag\.on::before\{content:\/\/\/✓\/\/\/;color:var\(--acc\);font-size:[\d.]+px;line-height:1\}/,
  '.cat-tag.on::before{content:"✓";color:var(--acc);font-size:10.5px;line-height:1}',
  'cat-tag checkmark'
);

// 4. workspace path
replaceOnce(
  `    <div class="path">
      <span data-icon="folder" style="width:12px;height:12px;opacity:.6"></span>
      ~/datasets/samples_2026_11 <i></i> 6 张
    </div>`,
  `    <div class="path" id="wsPath" title="打开数据目录">
      <span data-icon="folder" style="width:12px;height:12px;opacity:.6"></span>
      <span id="wsPathText">本地工作区</span> <i></i> <span id="wsCount">0 张</span>
    </div>`,
  'workspace path'
);

// 5. window buttons
replaceOnce('<button class="win-btn" title="最小化" data-icon="min"></button>', '<button class="win-btn" id="winMin" title="最小化" data-icon="min"></button>', 'min button');
replaceOnce('<button class="win-btn" title="最大化" data-icon="max"></button>', '<button class="win-btn" id="winMax" title="最大化" data-icon="max"></button>', 'max button');
replaceOnce('<button class="win-btn close" title="关闭" data-icon="close"></button>', '<button class="win-btn close" id="winClose" title="关闭" data-icon="close"></button>', 'close button');

// 6. status bar
replaceOnce(
  `  <footer class="statusbar">
    <span class="st"><i class="dot"></i>就绪</span>
    <span class="sep"></span>
    <span class="st">模型 <b id="sbModel">wd-swinv2-tagger-v3</b></span>
    <span class="sep"></span>
    <span class="st">VRAM <b>3.2</b>/12 GB</span>
    <span class="sep"></span>
    <span class="st">队列 <b id="sbQueue">1/6</b></span>
    <span class="st progress-st"><span class="mini-bar"><i id="sbBar"></i></span></span>
    <span class="grow"></span>
    <span class="st" id="sbHints"></span>
  </footer>`,
  `  <footer class="statusbar">
    <span class="st"><i class="dot"></i><b id="sbState">就绪</b></span>
    <span class="sep"></span>
    <span class="st">标签 <b id="sbTags">0</b></span>
    <span class="sep"></span>
    <span class="st">图片 <b id="sbImgs">0</b></span>
    <span class="sep"></span>
    <span class="st">队列 <b id="sbQueue">0/0</b></span>
    <span class="grow"></span>
    <span class="st" id="sbHints"></span>
  </footer>`,
  'status bar'
);

// 7. import button
replaceOnce(
  '<button class="icon-btn" title="导入" data-icon="plus"></button>',
  '<button class="icon-btn" id="importBtn" title="导入图片" data-icon="plus"></button>',
  'import button'
);

// 7b. rename image page
replaceOnce(
  '<button title="图片反推" data-page="wd" data-icon="image"></button>',
  '<button title="图片队列" data-page="wd" data-icon="image"></button>',
  'rail image title'
);

// 8. hide mock WD card
// 8. WD 反推卡片保持可见（真实推理已接通宿主）——原来这里会加 hidden，现已移除


// 8b. secondary subgroup bar inside category popover
replaceOnce(
  `            <div class="cat-pop-search">
              <span data-icon="search"></span>
              <input id="catQuery" placeholder="搜索中/英文标签…" autocomplete="off">
              <kbd>Esc</kbd>
            </div>
            <div class="cat-pop-body" id="catTags"></div>`,
  `            <div class="cat-pop-search">
              <span data-icon="search"></span>
              <input id="catQuery" placeholder="搜索中/英文标签…" autocomplete="off">
              <kbd>Esc</kbd>
            </div>
            <div class="subgroup-bar" id="subgroupBar"></div>
            <div class="cat-pop-body" id="catTags"></div>`,
  'subgroup bar'
);

// 9. insert prompt-source card
replaceOnce(
  `          <button class="icon-btn" title="全屏查看" data-icon="expand"></button>
        </div>
      </section>

    </aside>`,
  `          <button class="icon-btn" title="全屏查看" data-icon="expand"></button>
        </div>
      </section>

      <section class="src-card" id="srcCard">
        <div class="card-head">
          <span class="t"><span data-icon="scan"></span>提示词来源</span>
          <span class="badge-soft" id="srcBadge" style="border-style:dashed">未检测</span>
          <span class="sec-meta" id="srcMeta"></span>
          <span style="flex:1"></span>
          <button class="tool" id="loadSrcBtn" data-icon="download">载入</button>
        </div>
        <div class="src-body">
          <textarea id="srcText" spellcheck="false" readonly placeholder="导入图片后，这里会显示 PNG / JPEG 内嵌的提示词…"></textarea>
        </div>
        <div class="sec-foot">
          <span class="lbl">来源 <b id="srcType">—</b></span>
          <span class="grow"></span>
          <button class="btn sm ghost" id="copySrcBtn">复制</button>
        </div>
      </section>
    </aside>`,
  'prompt source card'
);

// 10. default image id
replaceOnce("imgId:'i1', editors:{}", 'imgId:null, editors:{}', 'default image id');

// 11. drop mock image dataset
replaceRegex(/const IMAGES = \[[\s\S]*?\n\];\nIMAGES\.forEach\(img=>\{[\s\S]*?\n\}\);\n/, 'const IMAGES = [];\n', 'mock images');

// 12. parseInto writes into current editor
replaceOnce("  state.editors['paste'] = arr;", '  state.editors[editorKey()] = arr;', 'parseInto editor');

// 13. editor() —— 已在根 index.html 统一为惰性空数组初始化（含无图/无 key 保护），此处不再补丁

// 14. preview —— 根 index.html 的 renderPreview() 已内建空图保护与 img.url 真实图片渲染，此处不再补丁

// 15. renderFrameSize —— 根 index.html 已内建无图/无容器保护与比例兜底，此处不再补丁

// 16. candidate guards —— 已内建在根 index.html 的 visibleCands / renderCands 中（含空态与类别列），此处不再二次替换


// 17. queue thumbnails
replaceIfPresent(
  '      <div class="art">${art(img.art,img.id)}</div>',
  '      <div class="art">${img.url?`<img src="${img.url}" alt="">`:art(img.art,img.id)}</div>',
  'queue thumb'
);

// 18. empty state copy for image page
replaceIfPresent(
  "'在下方输入标签，或点右侧「反推当前」用 WD 模型识别'",
  "'在下方输入标签，或从图片中读取内嵌提示词'",
  'empty state copy'
);

// 19. wd hints —— 根 index.html 的 WD 页提示已改为「发送到编辑」语义，此处不再覆盖

// 20. drop space-to-tagger shortcut
replaceOnce(
  "    if(e.code==='Space'){ e.preventDefault(); if(state.page==='wd') $('#runBtn').click(); }\n",
  '',
  'space shortcut'
);

// 20b. desktop: no fake seeded history
replaceOnce(
  '  if(!state.history.length) seedHistory();',
  '  if(!state.history.length && !window.chrome?.webview) seedHistory();',
  'seed history'
);

// 21. copy through bridge —— WD 页已移除提示词复制，copyText() 由 copyPositive() 等使用

// 22/23. save & export —— WD 页编辑底栏（#saveBtn/#exportBtn）已移除，保存仍通过 Ctrl+S / 编辑页完成

// 24. selectImage guard
replaceOnce(
  `function selectImage(id){
  if(state.running) return;`,
  `function selectImage(id){
  if(state.running) return;
  if(!IMAGES.some(i=>i.id===id)) return;`,
  'selectImage guard'
);

// 25. initial badge —— 统一由 renderPreview() 写入「未反推/已反推」，不再改静态文案

// 26. desktop script + embedded tag library data
replaceOnce(
  '</script>\n</body>',
  '</script>\n<script src="tagdata.js"></script>\n<script src="desktop.js"></script>\n</body>',
  'desktop script'
);

fs.writeFileSync(out, html, 'utf8');
console.log('patched ->', out, html.length, 'bytes');
