/* ============================================================
   TagForge desktop bridge
   只在 WebView2 宿主中生效；直接用浏览器打开时保持原型行为。
   ============================================================ */
(() => {
  'use strict';

  const wv = window.chrome?.webview;
  const isDesktop = !!wv;
  document.body.dataset.desktop = isDesktop ? '1' : '0';

  const TF = window.TF = {
    isDesktop,
    version: '1.1.2',
    dataDir: '',
    importImages: null,
    exportPrompt: null,
    about: null,
    settings: null
  };

  /* ---------------- bridge ---------------- */
  const pending = new Map();
  let seq = 0;

  const post = (obj) => {
    try { wv?.postMessage(obj); } catch (e) { /* ignore */ }
  };

  const call = (cmd, data = {}, timeout = 60000) => new Promise((resolve) => {
    if (!isDesktop) return resolve(null);
    const id = ++seq;
    // 拿到宿主回执后清掉这个超时定时器：原实现不管有没有回执都留着定时器，
    // 一分钟内的每次调用都会挂一个空转的 timer（图片导入、翻译等场景会很密集）。
    const timer = setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); resolve(null); }
    }, timeout);
    pending.set(id, (res) => { clearTimeout(timer); resolve(res); });
    post({ cmd, id, ...data });
  });

  wv?.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object') return;

    if (d.cmd === 'wd.download') {
      try { window.wdDownloadEvent && window.wdDownloadEvent(d); } catch (e) { /* ignore */ }
      return;
    }

    if (d.cmd === 'wd.infer') {
      try { window.wdInferEvent && window.wdInferEvent(d); } catch (e) { /* ignore */ }
      return;
    }

    if (d.cmd === 'reply' && pending.has(d.id)) {
      const resolve = pending.get(d.id);
      pending.delete(d.id);
      resolve(d);
      return;
    }

    if (d.cmd === 'win.state') {
      setMaxState(!!d.maximized);
      return;
    }

    if (d.cmd === 'app.info') {
      TF.dataDir = d.dataDir || '';
      TF.version = d.version || TF.version;
      const v = document.getElementById('aboutVer');
      if (v) v.textContent = 'v' + TF.version;
      return;
    }

    /* 拖放导入（由宿主窗口接收 Windows 拖放后转交） */
    if (d.cmd === 'drop.hover') {
      setDropHover(!!d.on);
      return;
    }

    if (d.cmd === 'drop.reject') {
      setDropHover(false);
      toast('只能拖入图片文件、图片文件夹或网页图片', 'warn');
      return;
    }

    if (d.cmd === 'drop.import') {
      setDropHover(false);
      const items = Array.isArray(d.items) ? d.items : [];
      const errs = Array.isArray(d.errors) ? d.errors : [];
      const added = ingestImported(items);

      if (added.length) {
        const dup = items.length - added.length;
        let msg = `已拖入 ${added.length} 张图片`;
        msg += added.some((x) => x.remote) ? '（网络图已保存到 images）' : '（本地原图不复制）';
        if (dup > 0) msg += `，${dup} 张已在队列中`;
        toast(msg);
        if (errs.length) {
          setTimeout(() => toast(`${errs.length} 项未导入：${errs[0].reason || '未知原因'}`, 'warn'), 600);
        }
      } else if (errs.length) {
        toast(`导入失败：${errs[0].reason || '未知原因'}`, 'warn');
      } else {
        toast('这些图片已经在队列里了');
      }
    }
  });

  const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="width:100%;height:100%">${ICONS[name] || ''}</svg>`;

  /* ---------------- 窗口按钮 ---------------- */
  const ICON_MAX = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="width:15px;height:15px;max-width:15px"><rect x="5.5" y="5.5" width="13" height="13" rx="1.6"/></svg>';
  const ICON_RESTORE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="width:15px;height:15px;max-width:15px"><rect x="7.5" y="7.5" width="10.5" height="10.5" rx="1.4"/><path d="M9.8 7.5V5.8h8.4v8.4h-1.7"/></svg>';

  function setMaxState(max) {
    document.body.classList.toggle('tf-max', max);
    const b = document.getElementById('winMax');
    if (!b) return;
    b.innerHTML = max ? ICON_RESTORE : ICON_MAX;
    b.title = max ? '还原' : '最大化';
    b.dataset.painted = '1';
  }

  if (isDesktop) {
    document.getElementById('winMin')?.addEventListener('click', () => post({ cmd: 'win', action: 'min' }));
    document.getElementById('winMax')?.addEventListener('click', () => post({ cmd: 'win', action: 'toggle' }));
    document.getElementById('winClose')?.addEventListener('click', () => post({ cmd: 'win', action: 'close' }));

    /* 标题栏拖动 + 双击最大化 */
    const titlebar = document.querySelector('.titlebar');
    let lastDown = 0;
    titlebar?.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, input, select, textarea, a, .menubar, .path')) return;

      const now = Date.now();
      if (now - lastDown < 320) {
        lastDown = 0;
        post({ cmd: 'win', action: 'toggle' });
        return;
      }
      lastDown = now;
      post({ cmd: 'drag' });
    });

    /* 边缘缩放热区（窗口无边框，交给原生拖拽循环） */
    const dirs = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
    for (const dir of dirs) {
      const el = document.createElement('div');
      el.className = 'tf-rz ' + dir;
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        post({ cmd: 'resize', dir });
      });
      document.body.appendChild(el);
    }
  }

  /* ---------------- 剪贴板 ---------------- */
  if (isDesktop) {
    const originalCopy = window.copyText;

    window.copyText = (text) => {
      const value = text == null ? '' : String(text);
      return call('clip.write', { text: value }).then((r) => {
        if (!r || !r.ok) {
          try { return originalCopy(value); } catch (e) { /* ignore */ }
        }
        return undefined;
      });
    };

    // 供页面内的输入框右键「粘贴」使用：走宿主剪贴板，避开 WebView2 的读权限限制
    TF.readClipboard = () => call('clip.read', {}, 8000)
      .then((r) => (r && r.ok ? (r.text ?? '') : null));

    // 在线翻译：请求由宿主发出，绕开 file:// 的 CORS 限制
    TF.translate = (payload) => call('ai.translate', payload, 95000);

    // 免费机器翻译（MyMemory / Google，无需 API Key）：同样走宿主转发
    TF.freeTranslate = (payload) => call('ai.freeTranslate', payload, 30000);

    // 词库导出 / 备份：走宿主「另存为」，扩展名决定筛选器（.json / .csv）
    TF.saveText = (name, text) => call('file.save', { name, text }, 30000)
      .then((r) => !!(r && r.ok));

    // 词库导入：让宿主弹出「打开文件」，把内容读回来交给页面解析
    TF.pickTextFile = (filter) => call('file.pick', filter ? { filter } : {}, 60000)
      .then((r) => {
        if (!r || !r.ok) return null;
        if (r.cancelled) return null;
        return { name: r.name || '', text: r.text || '' };
      });

    window.pasteFromClipboard = async () => {
      const panel = document.getElementById('pastePanel');
      if (panel) panel.classList.remove('collapsed');

      const r = await call('clip.read');
      const txt = r && r.ok ? (r.text || '') : '';
      if (!txt.trim()) {
        toast('剪贴板里没有文本', 'warn');
        return;
      }

      const ta = document.getElementById('pasteInput');
      if (ta) { ta.value = txt; ta.focus(); }
      parseInto(txt);
    };

    const pasteBtn = document.getElementById('pasteClip');
    if (pasteBtn) pasteBtn.onclick = window.pasteFromClipboard;
  }

  /* ---------------- 本地持久化 ---------------- */
  const IMG_KEY = 'tagforge.images.v1';
  const ED_KEY = 'tagforge.editors.v1';
  const THEME_KEY = 'tagforge.theme';

  function saveImages() {
    try {
      const data = IMAGES.map((i) => ({
        id: i.id,
        name: i.name,
        w: i.w,
        h: i.h,
        url: i.url,
        thumb: i.thumb || '',
        prompt: i.prompt || '',
        negative: i.negative || '',
        source: i.source || '',
        status: i.status || 'pending'
      }));
      localStorage.setItem(IMG_KEY, JSON.stringify(data));
    } catch (e) { /* ignore */ }
  }

  function loadImages() {
    try {
      const raw = localStorage.getItem(IMG_KEY);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return;
      for (const it of arr) {
        if (!it || !it.id || !it.url) continue;
        if (IMAGES.some((x) => x.id === it.id)) continue;
        IMAGES.push({
          id: it.id,
          name: it.name || 'image',
          w: it.w || 0,
          h: it.h || 0,
          url: it.url,
          thumb: it.thumb || '',
          prompt: it.prompt || '',
          negative: it.negative || '',
          source: it.source || '',
          status: it.status || 'pending'
        });
      }
    } catch (e) { /* ignore */ }
  }

  let edTimer = null;
  function saveEditors() {
    try {
      localStorage.setItem(ED_KEY, JSON.stringify(state.editors));
      const st = document.getElementById('sbState');
      if (st) {
        st.textContent = '已保存';
        clearTimeout(saveEditors._t);
        saveEditors._t = setTimeout(() => { st.textContent = '就绪'; }, 1400);
      }
    } catch (e) { /* ignore */ }
  }
  function scheduleSaveEditors() {
    clearTimeout(edTimer);
    edTimer = setTimeout(saveEditors, 350);
  }
  function loadEditors() {
    try {
      const raw = localStorage.getItem(ED_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return;
      for (const k of Object.keys(obj)) {
        if (Array.isArray(obj[k])) state.editors[k] = obj[k];
      }
    } catch (e) { /* ignore */ }
  }

  window.saveImages = saveImages;
  // 词库管理 / 队列删除等操作在根页面里立即落盘，不能只等 beforeunload。
  window.saveEditors = saveEditors;

  /* ---------------- 图片导入 ---------------- */
  /** 把宿主返回的图片元数据并入队列；有新增就跳到 WD 反推页并选中第一张。 */
  function ingestImported(items) {
    const added = [];

    for (const it of (Array.isArray(items) ? items : [])) {
      if (!it || !it.id) continue;
      if (IMAGES.some((x) => x.id === it.id)) continue;
      const rec = {
        id: it.id,
        name: it.name || 'image',
        w: it.w || 0,
        h: it.h || 0,
        url: it.url,
        thumb: it.thumb || '',
        prompt: it.prompt || '',
        negative: it.negative || '',
        source: it.source || '',
        origin: it.origin || '',
        remote: !!it.remote,
        status: 'pending'
      };
      IMAGES.push(rec);
      added.push(rec);
    }

    if (!added.length) {
      renderQueue();
      return added;
    }

    saveImages();

    const first = added[0];
    if (!state.imgId) state.imgId = first.id;
    setPage('wd');
    selectImage(first.id);

    renderQueue();
    renderSrc();
    updateStatusbar();
    return added;
  }

  /* ---------------- 拖放导入提示 ---------------- */
  function dropMask() {
    let el = document.getElementById('tfDropMask');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'tfDropMask';
    el.innerHTML = '<div class="tf-drop-card">'
      + '<div class="tf-drop-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="width:100%;height:100%"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/></svg></div>'
      + '<b>松手即可导入</b>'
      + '<span>本地图片不复制原图，只缓存缩略图；网页图片会保存到 images 目录</span>'
      + '<span class="dim">导入后自动跳转到 WD 反推页</span>'
      + '</div>';
    document.body.appendChild(el);
    return el;
  }

  function setDropHover(on) {
    dropMask().classList.toggle('on', !!on);
  }

  TF.setDropHover = setDropHover;
  TF.ingestImported = ingestImported;

  /* ---------------- 拖放导入（网页 DOM 事件 → 宿主） ---------------- */
  // Chromium 才是真正的拖放目标：页面里拿到 dataTransfer.files 后交给宿主，
  // 由宿主的 CoreWebView2File.Path 取本地绝对路径（页面侧拿不到路径）。
  // 网页图片拖入时 dataTransfer.types 未必包含 Files（可能只有 text/html / text/uri-list），
  // 这三类都当作"外部拖放"，必须拦默认行为，否则光标显示禁止图案。
  const DROP_DRAG_TYPES = ['Files', 'text/uri-list', 'text/html'];
  const hasFiles = (e) => {
    if (!e.dataTransfer) return false;
    const types = Array.from(e.dataTransfer.types || []);
    return types.some((t) => DROP_DRAG_TYPES.includes(t));
  };
  let dropDepth = 0;

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dropDepth++;
    setDropHover(true);
  });

  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();   // 不拦默认行为时光标会显示禁止图案
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    setDropHover(true);
  });

  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dropDepth = Math.max(0, dropDepth - 1);
    if (!dropDepth) setDropHover(false);
  });

  window.addEventListener('drop', (e) => {
    const dt = e.dataTransfer;
    if (!dt) return;

    const types = Array.from(dt.types || []);
    const files = Array.from(dt.files || []);
    const urls = draggedImageUrls(dt);

    // 页内标签 chip 排序、纯文字拖拽等与导入无关的拖放交给页面自己处理
    if (!files.length && !urls.length && !types.includes('text/uri-list')) return;

    e.preventDefault();
    e.stopPropagation();
    dropDepth = 0;
    setDropHover(false);
    if (!isDesktop) return;

    const payload = { cmd: 'drop.web', urls, names: files.map((f) => f.name) };

    (async () => {
      // 1) 本地文件：附加对象能拿到真实路径，最省事（不复制原件，只记路径）
      if (files.length) {
        try {
          wv.postMessageWithAdditionalObjects(payload, files);
          return;
        } catch (err) {
          clientLog('drop 附加对象失败: ' + ((err && err.message) || err));
        }
      }

      // 2) 浏览器拖出的图片通常是虚拟文件，宿主取不到路径：读内容转 base64 交宿主落盘
      const blobs = await readDropBlobs(files);
      if (blobs.length) {
        post({ ...payload, blobs });
        return;
      }

      // 3) 只剩网络地址时按地址下载保存
      if (urls.length) {
        post(payload);
        return;
      }

      clientLog('drop 无可用数据 types=' + types.join(',') + ' files=' + files.length);
      toast('这次拖入没有识别到图片，请改用「导入图片」按钮', 'warn');
    })();
  });

  const clientLog = (text) => {
    try { post({ cmd: 'log.client', text: String(text).slice(0, 500) }); } catch (err) { /* ignore */ }
  };

  /** 虚拟 File 转 base64（最多 8 张、单张 30MB），供宿主在拿不到路径时落盘。 */
  async function readDropBlobs(files) {
    const out = [];
    for (const f of files) {
      if (out.length >= 8) break;
      const type = String(f.type || '').toLowerCase();
      if (type && !type.startsWith('image/')) continue;
      if (!f.size || f.size > 30 * 1024 * 1024) continue;
      try {
        const buf = await f.arrayBuffer();
        out.push({ name: f.name || 'drop-image', type, data: toBase64(buf) });
      } catch (err) {
        clientLog('drop 读取文件失败: ' + ((err && err.message) || err));
      }
    }
    return out;
  }

  function toBase64(buf) {
    const bytes = new Uint8Array(buf);
    const chunk = 0x8000;
    let raw = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      raw += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(raw);
  }

  /** 从拖放数据里挑出网络图片地址（浏览器拖图带 text/html 片段或 uri-list）。 */
  function draggedImageUrls(dt) {
    const out = [];
    const add = (raw) => {
      if (!raw) return;
      const s = String(raw).trim().replace(/^["'<]+|["'>]+$/g, '');
      if (!/^https?:\/\//i.test(s)) return;
      if (out.some((x) => x.toLowerCase() === s.toLowerCase())) return;
      if (out.length < 20) out.push(s);
    };

    try {
      const html = dt.getData('text/html') || '';
      const re = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
      let m;
      while ((m = re.exec(html)) !== null) add(m[1]);
      (dt.getData('text/uri-list') || '').split(/\r?\n/).forEach(add);
      if (!out.length) (dt.getData('text/plain') || '').split(/\r?\n/).forEach(add);
    } catch (err) { /* 忽略无法解析的拖放格式 */ }
    return out;
  }

  async function importImages() {
    if (!isDesktop) {
      toast('图片导入仅在桌面版可用', 'warn');
      return;
    }

    const r = await call('images.pick');
    if (!r) { toast('没有拿到文件选择结果', 'warn'); return; }
    const items = Array.isArray(r.items) ? r.items : [];
    if (!items.length) return;

    const added = ingestImported(items);

    if (added.length) {
      toast(`已导入 ${added.length} 张图片`);
      if (added[0].prompt) setTimeout(() => toast('已读取图片内嵌提示词，可点「载入」解析'), 420);
    } else {
      toast('这些图片已经在队列里了');
    }
  }

  async function exportPrompt() {
    const text = state.page === 'tag' ? buildPrompt('paste') : buildPrompt(state.imgId);
    if (!text) { toast('还没有可导出的提示词', 'warn'); return; }

    const base = state.page === 'tag'
      ? 'tagforge_prompt.txt'
      : ((curImg()?.name || 'image').replace(/\.[^.]+$/, '') + '_prompt.txt');

    const r = await call('file.save', { name: base, text });
    if (r && r.ok) toast('已导出到 ' + (r.path || '文件'));
    else if (r) toast('已取消导出', 'warn');
  }

  TF.importImages = importImages;
  TF.exportPrompt = exportPrompt;
  window.tfImportImages = importImages;
  window.tfExportPrompt = exportPrompt;

  /* ---------------- 提示词来源卡片 ---------------- */
  function renderSrc() {
    const ta = document.getElementById('srcText');
    if (!ta) return;

    const img = curImg();
    const badge = document.getElementById('srcBadge');
    const type = document.getElementById('srcType');
    const meta = document.getElementById('srcMeta');

    if (!img) {
      ta.value = '';
      ta.placeholder = '导入图片后，这里会显示 PNG / JPEG 内嵌的提示词…';
      if (badge) { badge.textContent = '未检测'; badge.classList.add('pending'); }
      if (type) type.textContent = '—';
      if (meta) meta.textContent = '';
      return;
    }

    const prompt = (img.prompt || '').trim();
    ta.value = prompt;
    ta.placeholder = '这张图片没有内嵌提示词，可直接在左侧编辑标签。';
    if (type) type.textContent = img.source || (prompt ? 'text' : '—');
    if (meta) meta.textContent = prompt ? prompt.length + ' 字符' : '';
    if (badge) {
      badge.textContent = prompt ? '已检测' : '未检测';
      badge.classList.toggle('pending', !prompt);
    }
  }

  document.getElementById('loadSrcBtn')?.addEventListener('click', () => {
    const img = curImg();
    const prompt = img && (img.prompt || '').trim();
    if (!prompt) { toast('这张图片没有内嵌提示词', 'warn'); return; }

    const locked = editor().filter((t) => t.locked);
    parseInto(prompt);
    const ed = editor();
    if (locked.length) {
      const names = new Set(ed.map((t) => t.n));
      state.editors[state.imgId] = locked.filter((t) => !names.has(t.n)).concat(ed);
      renderGroups();
    }
    toast('已载入提示词到标签区');
  });

  document.getElementById('copySrcBtn')?.addEventListener('click', () => {
    const img = curImg();
    const prompt = img && (img.prompt || '').trim();
    if (!prompt) { toast('没有可复制的提示词', 'warn'); return; }
    copyText(prompt);
    toast('已复制内嵌提示词');
  });

  document.getElementById('importBtn')?.addEventListener('click', importImages);

  /* ---------------- WD 反推：模型目录 / 扫描 / 下载 / 推理 ---------------- */
  if (isDesktop) {
    TF.wdScanModels = (opts = {}) => call('wd.scanModels', opts, 60000);
    TF.wdPickModelDir = () => call('wd.pickModelDir', {}, 180000);
    TF.wdDownloadModel = (o) => call('wd.downloadModel', o, 3600000);
    TF.wdCancelDownload = () => call('wd.cancelDownload', {}, 8000);
    // 注意：图片 id 必须改名 imgId，避免覆盖 call() 里的请求 id（覆盖后宿主无法解析消息）
    TF.wdInfer = (o = {}) => call('wd.infer', { url: o.url, model: o.model, imgId: o.id }, 600000);
    TF.wdInferBatch = (o = {}) => call('wd.inferBatch', { model: o.model, images: o.images }, 24 * 3600 * 1000);
    TF.wdCancelInfer = () => call('wd.cancelInfer', {}, 8000);
    TF.wdSetModel = (model) => call('wd.setModel', { model }, 8000);
    // 推理设备档位（cpu / cuda）：切 cuda 时宿主检测 provider DLL 与 CUDA，不通过回 ok:false + issues
    TF.wdSetDevice = (device) => call('wd.device', { device }, 30000);
    // 模型预热开关：只有 '1' / true 时宿主才在启动后后台预加载
    TF.wdSetPreload = (on) => call('wd.preload', { on: (on === true || on === '1') ? '1' : '0' }, 15000);
    // 模型缓存开关：'1' = 反推后会话常驻内存；'0' = 反推完成后立即释放模型
    TF.wdSetKeepModel = (on) => call('wd.keepModel', { on: (on === true || on === '1') ? '1' : '0' }, 15000);
    // 只读探针：查询缓存开关与两个引擎是否仍持有会话（用于核验缓存行为）
    TF.wdCacheState = () => call('wd.cacheState', {}, 15000);
    // tag 缓存：推理结果落独立文件（不写原图），按图片 id 读写
    TF.tagCacheAll = () => call('wd.cacheAll', {}, 60000);
    TF.tagCacheGet = (key) => call('wd.cacheGet', { key }, 15000);
    TF.tagCacheDel = (key) => call('wd.cacheDel', { key }, 15000);

    // desktop.js 在内联脚本之后加载：桥接就绪后重新初始化一次 WD 面板
    setTimeout(() => {
      try { if (typeof window.initWd === 'function') window.initWd(); } catch (e) { /* ignore */ }
      try { if (typeof window.initWdDevice === 'function') window.initWdDevice(); } catch (e) { /* ignore */ }
      try { if (typeof window.initWdPreload === 'function') window.initWdPreload(); } catch (e) { /* ignore */ }
      try { if (typeof window.initWdKeepModel === 'function') window.initWdKeepModel(); } catch (e) { /* ignore */ }
    }, 0);
  }

  /* ---------------- 状态栏 / 工作区 ---------------- */
  function updateStatusbar() {
    const tags = editor('paste').length;
    const t = document.getElementById('sbTags');
    if (t) t.textContent = tags;
    const im = document.getElementById('sbImgs');
    if (im) im.textContent = IMAGES.length;
    const wc = document.getElementById('wsCount');
    if (wc) wc.textContent = IMAGES.length + ' 张';
    const q = document.getElementById('sbQueue');
    if (q) q.textContent = (state.imgId ? Math.max(1, IMAGES.findIndex((i) => i.id === state.imgId) + 1) : 0) + '/' + IMAGES.length;
  }

  /* ---------------- 队列空状态 ---------------- */
  const originalRenderQueue = window.renderQueue;
  window.renderQueue = function () {
    const result = originalRenderQueue.apply(this, arguments);
    const box = document.getElementById('qList');
    if (box) {
      if (!IMAGES.length) {
        box.classList.add('is-empty');
        box.innerHTML = `<div class="q-empty">
          <div class="ico">${icon('image')}</div>
          <div><b>图片队列是空的</b><br>导入本地图片，读取内嵌提示词<br>再按标签整理</div>
          <button class="btn sm" id="qEmptyImport">导入图片</button>
        </div>`;
        const btn = document.getElementById('qEmptyImport');
        if (btn) btn.onclick = importImages;
      } else {
        box.classList.remove('is-empty');
      }
    }
    return result;
  };

  /* ---------------- 旧 tag 库接入 ----------------
     数据来自 weilin-comfyui-tools 的 SQLite，已在构建时转成 tagdata.js。
     合并策略：分类标签去重追加；词典只补“原原型里没有”的条目；
     DICT 只留主库 3700 条供自动补全（12000 条全塞进去会拖慢每次输入）。 */
  const TD = window.TF_TAGDATA;

  function migrateStoredHistory() {
    const saved = (Array.isArray(state.history) ? state.history : []).filter((record) => record && typeof record === 'object');
    state.history = saved.map((record) => {
      const tags = normalizeStoredTags(Array.isArray(record.tags) ? record.tags : []);
      return { ...record, tags, count: tags.length, sig: historySignature(tags) };
    });

    const importKey = 'tagforge.history.imported.v2';
    let imported = false;
    try { imported = localStorage.getItem(importKey) === '1'; } catch (e) { /* ignore */ }
    if (imported || !TD || !Array.isArray(TD.history) || !TD.history.length) return;

    // 完整解析原始提示词；保留 kind、manualSlot 和零／负权重等字段。
    const source = TD.history.map((row, index) => {
      if (!Array.isArray(row)) return null;
      const [prompt, ts] = row;
      const text = String(prompt == null ? '' : prompt).trim();
      if (!text) return null;
      const tags = normalizeStoredTags(parsePrompt(text));
      if (!tags.length) return null;
      const timestamp = Number(ts);
      return {
        index,
        prefix: 'old' + ts + '_',
        legacySig: text.replace(/\s+/g, ' ').slice(0, 240),
        ts: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Date.now(),
        tags,
        sig: historySignature(tags)
      };
    }).filter(Boolean);

    // v1 已写入的 old<时间戳>_<序号> 要从原文修复，不能因旧标记而跳过。
    const matched = new Set();
    const repaired = state.history.map((record, index) => {
      const candidates = source.filter((entry) => String(record.id || '').startsWith(entry.prefix));
      if (!candidates.length) return record;
      const entry = candidates.find((candidate) => candidate.sig === record.sig)
        || candidates.find((candidate) => !matched.has(candidate.index) && candidate.legacySig === saved[index].sig)
        || candidates.find((candidate) => !matched.has(candidate.index))
        || candidates[0];
      matched.add(entry.index);
      return { ...record, tags: entry.tags, count: entry.tags.length, sig: entry.sig };
    });

    const existing = new Set(repaired.map((record) => record.sig));
    const additions = [];
    source.slice().sort((a, b) => b.ts - a.ts).forEach((entry) => {
      if (existing.has(entry.sig)) return;
      existing.add(entry.sig);
      additions.push({
        id: entry.prefix + 'v2_' + entry.index,
        ts: entry.ts,
        kind: '导入',
        tags: entry.tags,
        count: entry.tags.length,
        sig: entry.sig
      });
    });

    // 保留已有用户历史，只用剩余容量接入新记录；产品上限仍为 20 条。
    const available = Math.max(0, 20 - repaired.length);
    state.history = repaired.concat(additions.slice(0, available)).sort((a, b) => b.ts - a.ts).slice(0, 20);
    try {
      // 先持久化完整历史，再落迁移标记；存储失败时下次启动仍可重试。
      localStorage.setItem(HIST_KEY, JSON.stringify(state.history));
      localStorage.setItem(importKey, '1');
    } catch (e) { /* ignore */ }
  }

  function installTagLibrary() {
    if (!TD) return;

    // 1) 分类栏：按 key 合并到现有 TAG_CATS（保留原型自带标签）
    const catByKey = {};
    TAG_CATS.forEach((c) => { catByKey[c.key] = c; });
    let added = 0;

    Object.keys(TD.cats || {}).forEach((key) => {
      const c = catByKey[key];
      if (!c) return;
      const known = new Set(c.tags);
      (TD.cats[key] || []).forEach((raw) => {
        const n = normalizeLibraryEntry(raw);
        if (known.has(n)) return;
        known.add(n);
        c.tags.push(n);
        added++;
      });
    });

    // 2) 主库用于补全，补充库用于查询；合并同名记录时保留已有可信类型。
    (TD.dict || []).forEach(([n, zh, cat]) => registerTag(n, zh, cat));
    (TD.extra || []).forEach(([n, zh, cat]) => registerTag(n, zh, cat, false));

    // 历史在词典安装和编辑器加载后统一迁移，确保分类、解析与签名使用同一版本。

    // 分类栏出现新标签时重新渲染一次
    if (added) {
      try { persistCats(); } catch (e) { /* ignore */ }
    }
    return added;
  }

  /* ---------------- 二级分组 ---------------- */
  const SUBGROUPS = Object.fromEntries(Object.entries((TD && TD.subgroups) || {}).map(([key, groups]) => [key,
    groups.map(group => ({ ...group, tags: group.tags.map(([n, zh]) => [normalizeLibraryEntry(n), zh]) }))
  ]));
  let currentSub = null; // 当前选中的子分组索引；null = 全部

  function renderSubgroupBar() {
    const bar = document.getElementById('subgroupBar');
    if (!bar) return;

    const key = state.catKey;
    const subs = key ? (SUBGROUPS[key] || []) : [];

    if (!subs.length || (document.getElementById('catQuery') || {}).value) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }

    bar.hidden = false;
    bar.innerHTML = subs.map((s, i) =>
      `<button data-i="${i}" class="${i === currentSub ? 'on' : ''}">${esc(s.name)}<b>${s.tags.length}</b></button>`
    ).join('');

    bar.querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        const i = +b.dataset.i;
        currentSub = currentSub === i ? null : i;
        renderSubgroupBar();
        renderCatTags('');
      };
    });
  }

  // 包装 openCatPop：打开时重置子分组选择并渲染分组条
  const originalOpenCatPop = window.openCatPop;
  window.openCatPop = function () {
    currentSub = null;
    const r = originalOpenCatPop.apply(this, arguments);
    renderSubgroupBar();
    return r;
  };

  // 包装 renderCatTags：选中子分组时只渲染该组标签
  const originalRenderCatTags = window.renderCatTags;
  window.renderCatTags = function (qraw) {
    const q = (qraw || '').trim().toLowerCase();
    const subs = state.catKey ? (SUBGROUPS[state.catKey] || []) : [];

    // 有搜索词或没有选中子分组：走原型逻辑
    if (q || currentSub == null || !subs[currentSub]) {
      return originalRenderCatTags.apply(this, arguments);
    }

    const box = document.getElementById('catTags');
    if (!box) return originalRenderCatTags.apply(this, arguments);

    const sub = subs[currentSub];
    const names = new Set(editor('paste').map((t) => t.n));
    box.innerHTML = sub.tags.map(([n, zh]) =>
      `<button class="cat-tag${names.has(n) ? ' on' : ''}" data-n="${esc(n)}" title="${esc(n)}">${esc(n)}${zh ? `<i>${esc(zh)}</i>` : ''}</button>`
    ).join('');
    box.querySelectorAll('.cat-tag').forEach((b) => { b.onclick = () => pickCatTag(b.dataset.n); });

    const t = document.getElementById('catPopTitle');
    if (t) t.textContent = (state.catKey ? ((TAG_CATS.find((c) => c.key === state.catKey) || {}).label || '') + ' · ' : '') + sub.name;
    const m = document.getElementById('catPopMeta');
    if (m) m.textContent = sub.tags.length + ' 个 · 点选切换';

    return undefined;
  };

  // 搜索框输入时隐藏分组条
  const catQuery = document.getElementById('catQuery');
  if (catQuery) catQuery.addEventListener('input', () => renderSubgroupBar());

  /* ---------------- 渲染钩子 ---------------- */
  const originalRenderPreview = window.renderPreview;
  window.renderPreview = function () {
    const result = originalRenderPreview.apply(this, arguments);
    const body = document.getElementById('previewBody');
    const img = curImg();
    let hint = document.getElementById('pvEmpty');

    if (body) {
      if (!img) {
        if (!hint) {
          hint = document.createElement('div');
          hint.id = 'pvEmpty';
          hint.className = 'pv-empty';
          hint.innerHTML = `<div class="ico">${icon('image')}</div><div>还没有图片<br><span>点左侧「导入图片」开始</span></div>`;
          body.appendChild(hint);
        }
      } else if (hint) {
        hint.remove();
      }
    }

    return result;
  };

  const originalRenderGroups = window.renderGroups;
  window.renderGroups = function () {
    const result = originalRenderGroups.apply(this, arguments);
    scheduleSaveEditors();
    updateStatusbar();
    return result;
  };

  const originalRenderAll = window.renderAll;
  window.renderAll = function () {
    const result = originalRenderAll.apply(this, arguments);
    renderSrc();
    updateStatusbar();
    return result;
  };

  const originalSetPage = window.setPage;
  window.setPage = function () {
    const result = originalSetPage.apply(this, arguments);
    renderSrc();
    updateStatusbar();
    return result;
  };

  /* ---------------- 主题记忆 ---------------- */
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved && document.documentElement.dataset.theme !== saved) {
      document.getElementById('themeBtn')?.click();
    }
  } catch (e) { /* ignore */ }

  document.getElementById('themeBtn')?.addEventListener('click', () => {
    try { localStorage.setItem(THEME_KEY, document.documentElement.dataset.theme); } catch (e) { /* ignore */ }
  });

  /* ---------------- 菜单 ---------------- */
  const menus = [
    {
      label: '文件',
      items: [
        { t: '导入图片…', k: 'Ctrl+O', ico: 'image', fn: importImages },
        { t: '导出提示词…', k: 'Ctrl+E', ico: 'download', fn: exportPrompt },
        { sep: true },
        { t: '打开数据目录', ico: 'folder', fn: () => post({ cmd: 'shell.openData' }) },
        { t: '打开图片缓存', ico: 'image', fn: () => post({ cmd: 'shell.openImages' }) },
        { sep: true },
        { t: '退出', k: 'Alt+F4', ico: 'close', fn: () => post({ cmd: 'win', action: 'close' }) }
      ]
    },
    {
      label: '编辑',
      items: [
        { t: '撤销', k: 'Ctrl+Z', ico: 'undo', fn: () => doUndo() },
        { t: '重做', k: 'Ctrl+Shift+Z', ico: 'redo', fn: () => doRedo() },
        { sep: true },
        { t: '复制提示词', k: 'Ctrl+Enter', ico: 'copy', fn: () => (state.page === 'tag' ? copyPositive() : copyPositive()) },
        { t: '清空标签', ico: 'trash', fn: () => document.getElementById(state.page === 'tag' ? 'tClearBtn' : 'clearTags')?.click() }
      ]
    },
    {
      label: '视图',
      items: [
        { t: '切换主题', ico: 'moon', fn: () => document.getElementById('themeBtn')?.click() },
        { t: '显示空槽位', ico: 'eye', fn: () => document.getElementById('emptyToggle')?.click() },
        { t: '折叠全部', ico: 'layers', fn: () => document.getElementById(state.page === 'tag' ? 'tCollapseAll' : 'collapseAll')?.click() },
        { sep: true },
        { t: '收起 / 展开侧栏', ico: 'chevron-right', fn: () => document.getElementById('sideToggle')?.click() }
      ]
    },
    {
      label: '批处理',
      items: [
        { t: '批量导入图片…', ico: 'layers', fn: importImages },
        { t: '批量导出提示词', ico: 'download', fn: () => toast('批量导出将在下一版本提供', 'warn') }
      ]
    },
    {
      label: '词库',
      items: [
        { t: '词库管理', ico: 'book', fn: () => openMgPop() },
        { t: '载入示例提示词', ico: 'spark', fn: () => loadSample() }
      ]
    },
    {
      label: '帮助',
      items: [
        { t: '快捷键', k: 'F1', ico: 'cpu', fn: () => TF.settings && TF.settings('keys') },
        { t: '关于 TagForge', ico: 'spark', fn: () => TF.about && TF.about() }
      ]
    }
  ];

  let openMenuEl = null;

  function closeMenu() {
    if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; }
  }

  function openMenu(btn, def) {
    closeMenu();
    const el = document.createElement('div');
    el.className = 'tf-menu';
    el.innerHTML = def.items.map((it, idx) => it.sep
      ? '<div class="tf-sep"></div>'
      : `<button class="tf-mi" data-i="${idx}"><span class="i">${it.ico ? icon(it.ico) : ''}</span><span>${it.t}</span>${it.k ? `<span class="k">${it.k}</span>` : ''}</button>`
    ).join('');

    document.body.appendChild(el);

    const r = btn.getBoundingClientRect();
    const width = el.offsetWidth;
    const left = Math.min(Math.max(6, r.left), window.innerWidth - width - 6);
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(r.bottom + 4) + 'px';

    el.querySelectorAll('.tf-mi').forEach((b) => {
      b.addEventListener('click', () => {
        const it = def.items[+b.dataset.i];
        closeMenu();
        if (it && it.fn) setTimeout(it.fn, 0);
      });
    });

    openMenuEl = el;
  }

  const menubarButtons = [...document.querySelectorAll('.menubar button')];
  menubarButtons.forEach((btn, i) => {
    const def = menus[i];
    if (!def) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (openMenuEl && openMenuEl.dataset.owner === String(i)) { closeMenu(); return; }
      openMenu(btn, def);
      if (openMenuEl) openMenuEl.dataset.owner = String(i);
    });
  });

  document.addEventListener('mousedown', (e) => {
    if (!openMenuEl) return;
    if (e.target.closest('.tf-menu') || e.target.closest('.menubar')) return;
    closeMenu();
  });

  /* ---------------- 模态框 ---------------- */
  function showModal(html, cls, onClose) {
    const mask = document.createElement('div');
    mask.className = 'tf-mask';
    mask.innerHTML = `<div class="tf-modal${cls ? ' ' + cls : ''}">${html}</div>`;
    document.body.appendChild(mask);

    const close = () => {
      // 先跑清理钩子再摘 mask：内联的翻译表单就在 mask 子树里，
      // 顺序反了会连节点一起被移除（表现为关闭设置后翻译表单丢失）。
      if (typeof onClose === 'function') { try { onClose(); } catch (err) { console.error(err); } }
      mask.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };

    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(); });
    mask.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
    document.addEventListener('keydown', onKey);
    return mask;
  }

  function showAbout() {
    const dir = TF.dataDir || '—';
    showModal(`
      <div class="m-head">
        <b>关于 TagForge</b>
        <span class="grow"></span>
        <button class="icon-btn" data-close title="关闭">${icon('close')}</button>
      </div>
      <div class="m-body">
        <div class="tf-about">
          <span class="mark">${icon('spark')}</span>
          <div>
            <div class="t">TagForge</div>
            <div class="s" id="aboutVer">v${TF.version} · Windows x64</div>
          </div>
        </div>
        <div class="tf-rows">
          <div class="tf-row"><span class="lab">运行时</span><span class="val">.NET 8 · WebView2</span></div>
          <div class="tf-row"><span class="lab">数据目录</span><span class="val">${esc(dir)}</span></div>
          <div class="tf-row"><span class="lab">隐私</span><span class="val" style="font-family:var(--font);font-size:11.5px">全部本地运行，不联网、不上传</span></div>
        </div>
      </div>
      <div class="m-foot">
        <span class="grow"></span>
        <button class="btn sm" data-close>关闭</button>
      </div>
    `);
  }

  /* ---------------- 翻译表单永久内联 ----------------
     翻译设置没有独立弹窗：表单模板在根 index.html 的 #trPanelTpl 里（唯一一份），
     每次打开设置时克隆进「翻译」分区，控件 id / trCfg 读写 / bindTrForm / saveTranslate /
     applyTrEngineUI 都还是同一套，不再有搬来搬去的二级窗口。 */
  function trFormHtml() {
    const tpl = document.getElementById('trPanelTpl');
    return tpl ? tpl.innerHTML : '';
  }

  /* 设置分区表：新增一个设置分区只需往这里加一项
     { key, label, icon?, aliases?, render(), bind() }，
     侧栏入口与右侧内容容器都会自动生成：
       - key     ：分区标识，同时写进 [data-pane]，也用于外部指定初始分区
       - aliases ：可选，外部用旧参数/别名打开设置时命中的别名
       - render(): 返回该分区的行内容（字符串）；返回空内容的分区既不出入口也不出容器，
                   因此不会渲染出空白分类页
       - bind()  ：该分区内控件的绑定，参数为 (paneEl, maskEl)
     分区顺序 = 数组顺序。 */
  const SETTINGS_SECTIONS = [
    {
      key: 'general',
      label: '通常',
      icon: 'sliders',
      aliases: ['appearance', 'theme', 'cache', 'dir', 'keys', 'shortcut'],
      render: () => {
        const dark = document.documentElement.dataset.theme !== 'light';
        return `
          <div class="tf-rows">
            <div class="tf-row">
              <span class="lab">外观</span>
              <span class="tf-seg" id="setTheme">
                <button type="button" data-theme="dark" class="${dark ? 'on' : ''}">深色</button>
                <button type="button" data-theme="light" class="${dark ? '' : 'on'}">浅色</button>
              </span>
            </div>
            <div class="tf-row"><span class="lab">数据目录</span><span class="val">${esc(TF.dataDir || '—')}</span></div>
            <button type="button" class="btn sm ghost tf-indent-btn" id="setOpenDir">打开数据目录</button>
            <div class="tf-row"><span class="lab">图片缓存</span><span class="val">${IMAGES.length} 张</span></div>
          </div>
          <div class="tf-sep tf-sep-block"></div>
          <div class="tf-group">快捷键</div>
          <div class="tf-keys">
            <div class="r"><kbd>Ctrl</kbd><kbd>V</kbd><span class="grow"></span><span>画布粘贴并解析</span></div>
            <div class="r"><kbd>Ctrl</kbd><kbd>Enter</kbd><span class="grow"></span><span>复制提示词</span></div>
            <div class="r"><kbd>Ctrl</kbd><kbd>O</kbd><span class="grow"></span><span>导入图片</span></div>
            <div class="r"><kbd>Ctrl</kbd><kbd>Z</kbd><span class="grow"></span><span>撤销</span></div>
            <div class="r"><kbd>Del</kbd><span class="grow"></span><span>删除选中标签</span></div>
          </div>`;
      },
      bind: (pane) => {
        pane.querySelectorAll('#setTheme button').forEach((b) => {
          b.addEventListener('click', () => {
            const want = b.dataset.theme;
            if ((document.documentElement.dataset.theme === 'light') !== (want === 'light')) {
              document.getElementById('themeBtn')?.click();
            }
            pane.querySelectorAll('#setTheme button').forEach((x) => x.classList.toggle('on', x === b));
          });
        });

        pane.querySelector('#setOpenDir')?.addEventListener('click', () => post({ cmd: 'shell.openData' }));
      }
    },
    {
      key: 'translate',
      label: '翻译',
      icon: 'globe',
      aliases: ['tr', 'ai', 'online'],
      /* 「翻译」分区：直接渲染模板克隆出来的唯一一份表单，不再搬节点、不再跳二级窗口 */
      render: () => `<div class="tf-tr-host">${trFormHtml()}</div>`,
      bind: (pane) => {
        if (typeof bindTrForm === 'function') bindTrForm(pane);
        if (typeof syncTrForm === 'function') syncTrForm(pane);
        if (typeof paintIcons === 'function') paintIcons(pane);
      }
    }
  ];

  function resolveSettingsTab(tab, sections) {
    const fallback = sections.length ? sections[0].key : null;
    if (!tab) return fallback;
    const t = String(tab);
    const hit = sections.find((s) => s.key === t || (Array.isArray(s.aliases) && s.aliases.includes(t)));
    return hit ? hit.key : fallback;
  }

  function showSettings(tab) {
    // 只有 render() 有内容的分区才会进入渲染列表（空分类不出现入口）
    const sections = SETTINGS_SECTIONS
      .map((s) => ({ ...s, body: typeof s.render === 'function' ? String(s.render() || '') : '' }))
      .filter((s) => s.body.trim());
    if (!sections.length) return;

    const active = resolveSettingsTab(tab, sections);

    // 设置已经开着时再次调用（例如翻译未配置时从根源码跳过来）：直接切分区，
    // 不再叠第二层设置弹窗，否则会出现两层遮罩抢同一个翻译分区。
    if (document.querySelector('.tf-mask .tf-set')) {
      if (typeof window.__tfSetTab === 'function') window.__tfSetTab(active);
      return;
    }

    const mask = showModal(`
      <div class="m-head">
        <b>设置</b>
        <span class="grow"></span>
        <button class="icon-btn" data-close title="关闭">${icon('close')}</button>
      </div>
      <div class="tf-set">
        <nav class="tf-set-nav" id="setNav" role="tablist" aria-orientation="vertical" aria-label="设置分类">
          ${sections.map((s) => `
          <button type="button" role="tab" class="tf-set-tab${s.key === active ? ' on' : ''}" data-pane="${s.key}"
            aria-selected="${s.key === active}" tabindex="${s.key === active ? '0' : '-1'}">
            ${s.icon ? `<span class="i">${icon(s.icon)}</span>` : ''}<span class="t">${esc(s.label)}</span>
          </button>`).join('')}
        </nav>
        <div class="tf-set-body" id="setBody">
          ${sections.map((s) => `
          <section class="tf-pane${s.key === active ? ' on' : ''}" data-pane="${s.key}" role="tabpanel" aria-label="${esc(s.label)}">
            ${s.body}
          </section>`).join('')}
        </div>
      </div>
      <div class="m-foot">
        <span class="grow"></span>
        <button class="btn sm" id="setDone">完成</button>
      </div>
    `, 'tf-set-modal', () => {
      // 关闭设置：撤掉给外部用的切页钩子（表单随 mask 一起销毁，没有需要归还的节点）
      window.__tfSetTab = null;
    });

    const tabs = [...mask.querySelectorAll('.tf-set-tab')];
    const panes = [...mask.querySelectorAll('.tf-pane')];

    const select = (key, focus) => {
      tabs.forEach((b) => {
        const on = b.dataset.pane === key;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
        if (on && focus) b.focus();
      });
      panes.forEach((p) => p.classList.toggle('on', p.dataset.pane === key));
    };

    // 供外部重复调用 showSettings('translate') 切分区（设置已开着时不再叠第二层 mask）
    window.__tfSetTab = (key) => select(key, false);

    tabs.forEach((b, i) => {
      b.addEventListener('click', () => select(b.dataset.pane, false));
      // 方向键在分类之间移动；导航里只有按钮，不会和输入框抢键
      b.addEventListener('keydown', (e) => {
        const k = e.key;
        if (k !== 'ArrowDown' && k !== 'ArrowUp' && k !== 'Home' && k !== 'End') return;
        e.preventDefault();
        const n = tabs.length;
        const next = k === 'Home' ? 0
          : k === 'End' ? n - 1
            : (i + (k === 'ArrowDown' ? 1 : n - 1) + n) % n;
        select(tabs[next].dataset.pane, true);
      });
    });

    // 各分区自己的控件绑定：容器常驻，切换只改显隐，因此绑定只做一次
    sections.forEach((s) => {
      const pane = panes.find((p) => p.dataset.pane === s.key);
      if (pane && typeof s.bind === 'function') s.bind(pane, mask);
    });

    /* 完成 = 保存并关闭：翻译分区不再有单独的「保存」按钮。
       先读表单写入 trCfg 并持久化，再触发头部关闭按钮走 showModal 的正规关闭流程。 */
    const doneBtn = mask.querySelector('#setDone');
    if (doneBtn) doneBtn.onclick = () => {
      const trPane = panes.find((p) => p.dataset.pane === 'translate');
      if (trPane && trPane.querySelector('#trEngine')) {
        if (typeof trReadForm === 'function') trReadForm(trPane);
        if (typeof saveTranslate === 'function') saveTranslate();
        if (typeof toast === 'function') toast('设置已保存');
      }
      const closeBtn = mask.querySelector('.m-head [data-close]');
      if (closeBtn) closeBtn.click();
      else mask.remove();
    };
  }

  TF.about = showAbout;
  TF.settings = showSettings;

  /* ---------------- 其它入口 ---------------- */
  document.getElementById('wsPath')?.addEventListener('click', () => post({ cmd: 'shell.openData' }));

  document.querySelectorAll('.rail button').forEach((b) => {
    if (b.dataset.page) return;
    const title = b.title || '';
    if (title === '标签库') b.addEventListener('click', () => openMgPop());
    else if (title === '批处理') b.addEventListener('click', () => toast('批处理：一次导入多张图片并批量整理（即将上线）', 'warn'));
    // 设置按钮的 onclick 现在由根源码绑到 openTranslateSettings（唯一入口），
    // 这里必须用 onclick= 覆盖成设置弹窗，而不是 addEventListener 追加，否则点一次会连开两个窗口。
    else if (title === '设置') b.onclick = () => showSettings();
  });

  document.querySelectorAll('.titlebar .icon-btn').forEach((b) => {
    if (b.id === 'themeBtn') return;
    if ((b.title || '') === '设置') b.onclick = () => showSettings();
  });

  /* ---------------- 快捷键 ---------------- */
  document.addEventListener('keydown', (e) => {
    const inField = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      importImages();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      exportPrompt();
    } else if (e.key === 'F1') {
      e.preventDefault();
      showSettings();
    } else if (!inField && e.key === 'Escape') {
      closeMenu();
    }
  });

  window.addEventListener('beforeunload', () => {
    saveEditors();
    saveImages();
  });

  /* ---------------- 启动 ---------------- */
  loadEditors();
  loadImages();
  if (!state.imgId && IMAGES.length) state.imgId = IMAGES[0].id;

  // tag 缓存预热：宿主按图片 id 落盘，点图直接用，不再反推
  if (isDesktop && window.TF && typeof window.TF.tagCacheAll === 'function') {
    loadTagCache().then(() => {
      if (!state.imgId) return null;
      return restoreTagCache(state.imgId);
    }).then((hit) => {
      if (!hit) return;
      try { window.renderAll && window.renderAll(); } catch (e) { /* ignore */ }
      updateStatusbar();
    }).catch(() => { /* ignore */ });
  }

  // 旧 tag 库合并（分类 / 词典 / 历史），必须在原型 init 之后
  let libAdded = 0;
  try { libAdded = installTagLibrary() || 0; } catch (e) { /* ignore */ }

  for (const key of Object.keys(state.editors)) state.editors[key] = normalizeStoredTags(state.editors[key]);
  // 迁移结果立即保存，避免依赖渲染的延时保存或正常关闭窗口。
  saveEditors();
  migrateStoredHistory();
  persist();
  renderHist();

  // 分类数量变化只刷新管理面板计数，不重建分类栏（避免重复绑定事件）
  if (libAdded) {
    try { renderMgCats(); } catch (e) { /* ignore */ }
  }
  renderQueue();
  renderGroups();
  renderSrc();
  updateStatusbar();

  if (state.page === 'wd') {
    renderPreview();
    renderFrameSize();
    renderCands();
  }

  if (isDesktop) setMaxState(false);
})();
