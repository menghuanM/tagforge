import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import vm from 'node:vm';
import { findBrowser, sweepBrowser } from './cdp.mjs';

// 中文翻译回归：桌面页（带 tagdata.js）里解析真实提示词，检查每个 chip 的中文行。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workDir = path.join(os.tmpdir(), 'tagforge-verify', 'zh');
fs.mkdirSync(workDir, { recursive: true });
const browser = findBrowser();
const port = 9340;
const target = path.join(root, 'desktop', 'www', 'index.html');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function browserChecks() {
  const checks = [];
  const check = (name, cond) => {
    checks.push({ name, passed: !!cond });
    if (!cond) throw new Error('FAIL: ' + name);
  };
  const zhText = el => (el.querySelector('.zh')?.textContent || '').trim();
  const chipOf = name => [...document.querySelectorAll('#tagCanvas .chip')]
    .find(el => el.querySelector('.nm')?.textContent === name);
  let error = '';
  try {
    const prompt = [
      'extremely detailed', 'intricate details', 'detailed background', 'purple hair',
      'ping inner hair', 'curled up', 'layering in water', 'beautifully detailed eyes',
      'watery eyes', 'crying', 'clenched teeth', 'white dress', 'frills', 'top-down view',
      'partially submerged', 'vibrant colors', 'high contrast', 'amazing quality', 'head focus',
      'shiny', 'two-tone socks', 'year 2025', 'score_7', 'masterpiece'
    ].join(', ');

    state.page = 'tag';
    state.editors['paste'] = [];
    state.selected.clear();
    parseInto(prompt);
    renderGroups();

    const chips = [...document.querySelectorAll('#tagCanvas .chip')];
    check('chips rendered', chips.length >= 20);
    check('no em-dash placeholders', !chips.some(c => zhText(c) === '—'));

    const expect = {
      'extremely detailed': '极其细致',
      'intricate details': '繁复细节',
      'detailed background': '细致背景',
      'watery eyes': '湿润的眼睛',
      'vibrant colors': '鲜艳色彩',
      'top-down view': '俯视视角',
      'partially submerged': '部分浸没',
      'amazing quality': '惊艳画质',
      'head focus': '头部特写',
      'layering in water': '水中叠影',
      'white dress': '白色连衣裙',
      'purple hair': '紫色头发',
      'clenched teeth': '咬紧牙关',
      'two-tone socks': '双色袜子',
      'high contrast': '高对比度',
      'frills': '褶边',
      'shiny': '闪亮'
    };
    for (const [name, zh] of Object.entries(expect)) {
      const el = chipOf(name);
      check('chip exists: ' + name, !!el);
      if (el) check(name + ' → ' + zh, zhText(el) === zh);
    }

    const yearChip = chipOf('year 2025');
    check('year 2025 → 2025 年', yearChip && zhText(yearChip) === '2025 年');

    // 首个提示词的整体中文覆盖率
    const covered = chips.filter(c => zhText(c)).length;
    check('coverage >= 95% (' + covered + '/' + chips.length + ')', covered / chips.length >= 0.95);

    // 真正无译的（画师/LoRA）不再出现「—」，而是整行不显示
    state.editors['paste'] = [];
    parseInto('fuzichoco, <lora:fuzichoco face XL-v1:1>, extremely detailed');
    renderGroups();
    const fz = chipOf('fuzichoco');
    check('artist chip has no zh line', fz && !fz.querySelector('.zh'));
    const lora = chipOf('<lora:fuzichoco face XL-v1>');
    check('lora chip has no zh line', lora && !lora.querySelector('.zh'));
    const detailed = chipOf('extremely detailed');
    check('translated chip still shows zh', detailed && zhText(detailed) === '极其细致');

    // 中文搜索能命中组合译名
    state.qEdit = '极其';
    renderGroups();
    check('chinese search matches composed zh', !!chipOf('extremely detailed'));
    state.qEdit = '';
    renderGroups();

    // 词典条目也带上了新短语（自动补全可用）
    const hit = DICT.find(d => d.n === 'extremely detailed');
    check('phrase in autocomplete dict', hit && hit.zh === '极其细致');

  } catch (ex) {
    error = (ex && (ex.stack || ex.message)) || String(ex);
  }
  return { checks, error };
}

async function withBrowser(fn) {
  const profile = path.join(workDir, 'edge-' + Date.now());
  const proc = spawn(browser, [
    '--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking',
    '--allow-file-access-from-files', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`, 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  try {
    let version = null;
    for (let i = 0; i < 60 && !version; i++) {
      try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(250); }
    }
    if (!version) throw new Error('Edge remote debugging did not start');
    const created = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    const ws = new WebSocket(created.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    let id = 0;
    const pending = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const mid = ++id;
      pending.set(mid, { resolve, reject });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 880, deviceScaleFactor: 1, mobile: false });
    const out = await fn({ send });
    ws.close();
    return out;
  } finally {
    try { proc.kill(); } catch {}
    // 启动器 PID 常常早已退出，必须按 profile/调试端口再扫一遍；
    // 扫完立即删掉本次 profile，否则每次运行都在 %TEMP% 留几十上百 MB。
    await sweepBrowser(profile, port);
    try { await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 0 }); } catch {}
  }
}

const html = fs.readFileSync(target, 'utf8');
for (const [, script] of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
  new vm.Script(script, { filename: target });
}
for (const file of ['desktop.js', 'tagdata.js']) {
  new vm.Script(fs.readFileSync(path.join(root, 'desktop', 'www', file), 'utf8'), { filename: file });
}
console.log('SYNTAX OK');

const out = await withBrowser(async ({ send }) => {
  await send('Page.navigate', { url: pathToFileURL(target).href });
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    await sleep(120);
    try {
      const r = await send('Runtime.evaluate', { expression: 'document.readyState + "|" + (typeof composeZh) + "|" + Object.keys((window.TF_TAGDATA||{}).zhWords||{}).length', returnByValue: true });
      ready = /^complete\|function\|[1-9]/.test(String(r.result.value));
    } catch {}
  }
  if (!ready) throw new Error('page did not finish initialising (tagdata missing?)');
  const r = await send('Runtime.evaluate', { expression: `(${browserChecks.toString()})()`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
  return r.result.value;
});

fs.writeFileSync(path.join(workDir, 'result.json'), JSON.stringify(out, null, 2));
const failed = out.checks.filter(c => !c.passed);
if (out.error) console.error(out.error);
console.log(`checks: ${out.checks.length}, failed: ${failed.length}`);
for (const c of failed) console.log('  ✗', c.name);
assert.equal(out.error, '', 'browser checks threw');
assert.ok(out.checks.length > 20 && failed.length === 0);
console.log('ZH: all translation checks passed');
