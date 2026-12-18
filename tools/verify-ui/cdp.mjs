/**
 * 无依赖 CDP 启动器（入库版）。
 *
 * 与旧 .tools/fix-verify/cdp.mjs 的差别，正好对应历史会话里“验证脚本本身成为新 bug 源、
 * 每次都要提权审批”的绕路点：
 *   1. 浏览器运行目录和临时 profile 全部建在系统临时目录（os.tmpdir()），不写工作区，
 *      因此不需要放宽到 danger-full-access；
 *   2. 浏览器路径自动探测（Edge x86/x64、Chrome），可用 TAGFORGE_BROWSER 覆盖，
 *      找不到时抛 BrowserMissing，由上层脚本输出 SKIP 而不是 FAIL；
 *   3. 截图写到临时目录，不再污染仓库。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const RUN_ROOT = path.join(os.tmpdir(), 'tagforge-verify');
export const sleep = ms => new Promise(r => setTimeout(r, ms));

const CANDIDATES = [
  process.env.TAGFORGE_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

/** 跑一个外部命令并收集 stdout；失败一律返回空串，收尾路径不允许抛错。 */
function run(bin, args) {
  return new Promise(res => {
    let out = '';
    try {
      const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      p.stdout.on('data', d => { out += d; });
      p.on('error', () => res(''));
      p.on('close', () => res(out));
    } catch { res(''); }
  });
}

const killTree = pid => (process.platform === 'win32'
  ? run('taskkill', ['/PID', String(pid), '/T', '/F'])
  : run('kill', ['-9', String(pid)]));

/**
 * 整机上是否还有 Edge/Chrome 进程（只看进程名，不查命令行，因此是毫秒级）。
 * 只用于「肯定没有残留」的快速判定，不能拿它做精确匹配——用户自己开的浏览器也算在里面，
 * 所以它只负责放行，不负责杀进程。
 */
async function anyBrowserRunning() {
  const [edge, chrome] = await Promise.all([
    run('tasklist', ['/FI', 'IMAGENAME eq msedge.exe', '/NH', '/FO', 'CSV']),
    run('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/NH', '/FO', 'CSV']),
  ]);
  return /msedge\.exe|chrome\.exe/i.test(edge) || /chrome\.exe/i.test(chrome);
}

/**
 * 按本次实例独有的标记（profile 路径 / 调试端口）找出浏览器进程并结束整棵树。
 *
 * 为什么不能只 taskkill proc.pid：Edge 启动器把浏览器交给子进程后自己就退出，
 * proc.pid 随即失效，taskkill 对空 PID 静默失败，无头浏览器就成批留在后台。
 * 2026-12-18 实测：一次会话里累计残留 23 个实例、213 个 msedge 进程、约 6.5 GB，
 * 任务管理器里看起来像“Edge 开了几十个窗口”。所以 close 里必须再扫一遍。
 *
 * @returns {Promise<boolean>} true = 已确认没有残留
 */
export async function sweepBrowser(profile, port, rounds = 3) {
  for (let i = 0; i < rounds; i++) {
    // 快路径：整机没有 Edge/Chrome 进程时不可能有本次实例的残留，直接收工。
    // tasklist 是原生 exe（约 100ms），比每轮都跑一次 PowerShell + CIM 全表扫描快一个量级。
    if (process.platform === 'win32' && !(await anyBrowserRunning())) return true;
    let pids = [];
    try {
      if (process.platform === 'win32') {
        const safe = String(profile).replace(/'/g, "''");
        const ps = `Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -and (($_.CommandLine).Contains('${safe}') -or ($_.CommandLine).Contains('--remote-debugging-port=${port}')) } | ForEach-Object { $_.ProcessId }`;
        const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]);
        pids = out.split(/\s+/).map(s => parseInt(s, 10)).filter(n => Number.isFinite(n) && n > 0);
      } else {
        const out = await run('pgrep', ['-f', String(profile)]);
        pids = out.split(/\s+/).map(s => parseInt(s, 10)).filter(n => Number.isFinite(n) && n > 0);
      }
    } catch {}
    pids = [...new Set(pids)].filter(pid => pid !== process.pid);
    if (!pids.length) return true;
    for (const pid of pids) await killTree(pid);
    await sleep(300);
  }
  return false;
}

/**
 * 清掉 RUN_ROOT 里超期的 profile 目录（默认 24 小时）。
 * 失败/被中断的验证会留下整个 profile（单个几十 MB 到上百 MB），
 * 不清就会在 %TEMP% 里越堆越大。仅删本工具自己的 run-* 与 <workDir>/edge-* 目录。
 *
 * 为什么是异步 + 预算 + 不重试（2026-12-18 实测教训）：
 * 残留累计到 49 个目录、约 2.1 万个小文件时，同步 fs.rmSync + maxRetries 会在被
 * 杀毒/索引短暂占用的文件上反复重试，Node 单线程整条命令几分钟不返回，
 * 表现为「命令一直完成不了」。改为异步递归删除、不重试（占用就跳过，留着下次清）、
 * 总预算默认 3 秒，超预算立即收工，绝不阻塞验证启动。
 *
 * @returns {Promise<{removed:number, kept:number, skipped:number}>}
 */
export async function pruneStaleProfiles(maxAgeMs = 24 * 3600 * 1000, budgetMs = 3000) {
  const result = { removed: 0, kept: 0, skipped: 0 };
  const deadline = Date.now() + budgetMs;
  const now = Date.now();
  const targets = [];
  let entries = [];
  try { entries = await fs.promises.readdir(RUN_ROOT, { withFileTypes: true }); } catch { return result; }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const full = path.join(RUN_ROOT, e.name);
    const m = /^run-(\d+)-/.exec(e.name);
    if (m) { targets.push({ full, ts: Number(m[1]) }); continue; }
    // 子目录里的 edge-*（verify-zh.mjs 用 workDir/edge-<ts> 存 profile）
    try {
      for (const s of await fs.promises.readdir(full, { withFileTypes: true })) {
        const sm = /^edge-(\d+)$/.exec(s.name);
        if (s.isDirectory() && sm) targets.push({ full: path.join(full, s.name), ts: Number(sm[1]) });
      }
    } catch {}
  }

  for (const t of targets) {
    if (!Number.isFinite(t.ts) || now - t.ts < maxAgeMs) { result.kept++; continue; }
    if (Date.now() > deadline) { result.skipped++; continue; }
    try {
      await fs.promises.rm(t.full, { recursive: true, force: true, maxRetries: 0 });
      result.removed++;
    } catch {
      // 被占用就跳过，不留任何重试等待
      result.skipped++;
    }
  }
  return result;
}

export class BrowserMissing extends Error {
  constructor() {
    super('未找到 Edge/Chrome，可用 TAGFORGE_BROWSER 指定可执行文件路径');
    this.name = 'BrowserMissing';
  }
}

export function findBrowser() {
  for (const p of CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  throw new BrowserMissing();
}

/**
 * 挑一个 CDP 调试端口：从 base 开始往上试，能被 /json/version 响应的说明有残留浏览器在占用。
 * 不用 net.listen 探测——在这个沙箱里监听本地端口不会回调，会把 launch 卡死。
 */
async function pickPort(base = 9421, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const p = base + i;
    try {
      const r = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(400) });
      if (r.ok) continue;
      return p;
    } catch {
      return p;
    }
  }
  throw new Error('找不到空闲的调试端口');
}

export async function launch({ file = path.join(ROOT, 'index.html'), width = 1440, height = 900, port = 9421, extra = [] } = {}) {
  const browser = findBrowser();
  // 固定端口会在上一个浏览器没退干净时把新实例的 CDP 顶掉：脚本以为连上了自己刚启动的页面，
  // 实际连的是残留进程里的旧页面（旧 localStorage 全部带进来），表现为“单跑通过、连跑乱失败”。
  // 因此改用一个空闲端口，并在 close 时结束整棵进程树。
  port = await pickPort(port || 9421);
  fs.mkdirSync(RUN_ROOT, { recursive: true });
  // 后台清理，不阻塞启动：删目录再慢也不影响本次验证
  pruneStaleProfiles().catch(() => {});
  const dir = path.join(RUN_ROOT, `run-${Date.now()}-${port}`);
  fs.mkdirSync(dir, { recursive: true });
  const profile = path.join(dir, 'profile');
  const proc = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--allow-file-access-from-files', '--window-size=' + width + ',' + height,
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, ...extra, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let ws = null;
  const close = async () => {
    // 先让浏览器自己优雅退出（CDP Browser.close）。实测这一步能让整棵浏览器进程树正常消失，
    // 后面的扫描退化成「确认」而不是靠 taskkill 逐轮追杀——close 从 25s 降到 2s 以内。
    try { await Promise.race([send('Browser.close'), sleep(1500)]); } catch {}
    try { ws && ws.close(); } catch {}
    // Windows 上 proc.kill() 只结束启动器进程，渲染/网络子进程会继续活着并占着磁盘里的 profile；
    // 结束整棵树，避免下一个套件读到残留状态。
    try {
      // 用异步 spawn 而不是 spawnSync：同步版在这个沙箱里会让 node 直接异常退出。
      if (proc.pid) await killTree(proc.pid);
    } catch {}
    // 启动器 PID 可能早已失效，必须按 profile / 调试端口再扫一遍，否则整批无头浏览器会留在后台。
    await sweepBrowser(profile, port);
    await sleep(100);
    // profile 删除：异步 + 3 秒预算，删不动就留给下次 prune（同步 rmSync 会在被占用时长时间不返回）
    try {
      const rm = fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 0 }).catch(() => {});
      await Promise.race([rm, sleep(3000)]);
    } catch {}
  };
  let version = null;
  for (let i = 0; i < 120 && !version; i++) { try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(250); } }
  if (!version) {
    try { if (proc.pid) await killTree(proc.pid); } catch {}
    await sweepBrowser(profile, port);
    throw new Error('browser did not start');
  }
  const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  let id = 0; const pending = new Map();
  const errors = [];
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const x = pending.get(m.id); pending.delete(m.id); m.error ? x.reject(new Error(JSON.stringify(m.error))) : x.resolve(m.result); return; }
    if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails || {}; errors.push(String(d.exception?.description || d.text)); }
  });
  const send = (method, params = {}) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: mid, method, params })); });
  const evalJs = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'none', buttons: 0, clickCount: 0, ...extra });
  const click = async (x, y, extra = {}) => {
    await mouse('mouseMoved', x, y);
    await mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1, ...extra });
    await mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1, ...extra });
  };
  const rightClick = async (x, y) => {
    await mouse('mouseMoved', x, y);
    await mouse('mousePressed', x, y, { button: 'right', buttons: 2, clickCount: 1 });
    await mouse('mouseReleased', x, y, { button: 'right', buttons: 0, clickCount: 1 });
  };
  const wheel = (x, y, deltaY, extra = {}) => mouse('mouseWheel', x, y, { deltaX: 0, deltaY, ...extra });
  const key = async (key, code, keyCode, extra = {}) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, ...extra });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, ...extra });
  };
  const shot = async name => { const s = await send('Page.captureScreenshot', { format: 'png' }); const out = path.join(dir, name); fs.writeFileSync(out, Buffer.from(s.data, 'base64')); return out; };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: 'file:///' + file.replace(/\\/g, '/') });
  for (let i = 0; i < 120; i++) { await sleep(100); try { if (await evalJs('document.readyState') === 'complete') break; } catch {} }
  await sleep(600);
  /**
   * 轮询等待页面条件成立，替代固定 sleep。
   * 历史问题：机器负载高时固定 sleep 不够，断言读到半初始化状态，
   * 表现为“单独跑通过、连着跑失败”，于是又去改脚本、重跑整轮。用 waitFor 描述条件而不是猜时长。
   */
  const waitFor = async (expr, timeout = 8000, label = expr, interval = 100) => {
    const until = Date.now() + timeout;
    let lastErr = null;
    while (Date.now() < until) {
      try { if (await evalJs(expr)) return true; } catch (e) { lastErr = e; }
      await sleep(interval);
    }
    throw new Error(`waitFor 超时（${timeout}ms）：${label}${lastErr ? ' / 最后错误: ' + lastErr.message : ''}`);
  };
  /**
   * 等页面“稳定”：expr 连续 times 次求值相同才算就绪。
   * 页面初始化里有晚于首帧的异步步骤（词库/storage/分类重建），固定 sleep 会撞上它把刚做的
   * 操作覆盖掉；判断稳定比猜时长可靠。
   */
  const waitStable = async (expr, times = 3, interval = 150, timeout = 15000) => {
    const until = Date.now() + timeout;
    let last = null, same = 0;
    while (Date.now() < until) {
      let cur = null;
      try { cur = JSON.stringify(await evalJs(expr)); } catch {}
      if (cur !== null && cur === last) { if (++same >= times - 1) return cur; } else { same = 0; last = cur; }
      await sleep(interval);
    }
    throw new Error(`waitStable 超时（${timeout}ms）：${expr}`);
  };
  return { send, evalJs, mouse, click, rightClick, wheel, key, shot, errors, close, dir, ws, file, waitFor, waitStable };
}
