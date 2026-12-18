import assert from 'node:assert/strict';
import path from 'node:path';
import { launch, ROOT } from './cdp.mjs';

// 免费机翻回归：MyMemory 额度用尽（429 / 200 警告文案）时必须自动回退到另一个引擎，
// 全部引擎都不可用时只提示、不抛异常、不写入脏译名；同时确认 MyMemory 邮箱选项已进入设置模板。
const p = await launch({
  port: 9491,
  width: 1360,
  height: 860,
  file: path.join(ROOT, 'desktop', 'www', 'index.html')
});
const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(detail)));
};
const ev = x => p.evalJs(x);
try {
  await p.waitFor(`typeof trFreeAny==='function' && typeof trFreeRequest==='function'
    && typeof translateTags==='function' && typeof saveTranslate==='function'
    && typeof FREE_TR==='object' && !!document.getElementById('trPanelTpl')`, 20000, '翻译函数与设置模板就绪');

  // 1) MyMemory 回 200 但 translatedText 是额度警告：必须识别为失败并回退 Google。
  const fallback = await ev(`(async () => {
    const orig = window.fetch;
    window.__trFetchOrig = orig;
    window.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('mymemory')) return new Response(JSON.stringify({
        responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY. NEXT AVAILABLE IN 24 HOURS' },
        responseStatus: 429
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (u.includes('googleapis')) return new Response(JSON.stringify([[['长头发', 'long hair', null, null, 10]]]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      return orig(url, opts);
    };
    trCfg.engine = 'free'; trCfg.enabled = true; trCfg.freeProvider = 'mymemory';
    const rows = await trFreeAny(['long hair']);
    return { rows, provider: trCfg.freeProvider };
  })()`);
  check('MyMemory quota warning falls back to Google and yields Chinese', fallback.rows.length === 1 && fallback.rows[0].zh === '长头发' && fallback.provider === 'google', fallback);

  // 2) 两个免费引擎都 429：批量翻译返回 0、不抛异常，也不会写入缓存。
  const allDead = await ev(`(async () => {
    window.fetch = async (url) => {
      const u = String(url);
      if (u.includes('mymemory') || u.includes('googleapis')) return new Response('quota exceeded', { status: 429 });
      return window.__trFetchOrig(url);
    };
    trCfg.engine = 'free'; trCfg.enabled = true; trCfg.freeProvider = 'mymemory';
    let err = '', done = -1;
    try { done = await translateTags(['zzz verify tag']); } catch (e) { err = e.message || String(e); }
    return { done, err, cached: AI_ZH.has('zzz verify tag') };
  })()`);
  check('all free engines down: translateTags stops quietly without dirty cache', allDead.done === 0 && allDead.err === '' && allDead.cached === false, allDead);

  // 3) 设置模板包含 MyMemory 邮箱输入；保存后写入 localStorage 的配置里。
  const mail = await ev(`(() => {
    const tplHas = document.getElementById('trPanelTpl').innerHTML.includes('trFreeEmail');
    trCfg.freeEmail = 'verify@example.com';
    saveTranslate();
    const stored = JSON.parse(localStorage.getItem('tagforge.translate') || '{}');
    return { tplHas, stored: (stored.cfg || {}).freeEmail };
  })()`);
  check('MyMemory email field exists in settings template and persists', mail.tplHas && mail.stored === 'verify@example.com', mail);

  // 4) 邮箱只对 MyMemory 生效：请求 URL 上必须带 de 参数。
  const urlHasEmail = await ev(`(async () => {
    let seen = '';
    window.fetch = async (url) => {
      seen = String(url);
      return new Response(JSON.stringify({ responseData: { translatedText: '眼睛' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    trCfg.freeEmail = 'verify@example.com';
    await trFreeRequest(['eyes'], 'mymemory');
    return { seen };
  })()`);
  check('MyMemory request carries the optional email (de parameter)', /[?&]de=verify%40example\.com/.test(urlHasEmail.seen), urlHasEmail);

  // 5) 设置弹窗：翻译分区没有单独的「保存」按钮；底部「完成」负责保存并关闭。
  const doneFlow = await ev(`(async () => {
    trCfg.engine = 'free'; trCfg.freeProvider = 'mymemory'; trCfg.freeEmail = '';
    if (typeof TF.settings !== 'function') return { error: 'TF.settings missing' };
    TF.settings('translate');
    await new Promise(r => setTimeout(r, 80));
    const mask = document.querySelector('.tf-mask');
    if (!mask) return { error: 'settings mask did not open' };
    const pane = mask.querySelector('.tf-pane[data-pane="translate"]');
    if (!pane) return { error: 'translate pane missing' };
    const hasTrSave = !!pane.querySelector('#trSave') || !!mask.querySelector('#trSave');
    const hasDone = !!mask.querySelector('#setDone');
    const mailEl = pane.querySelector('#trFreeEmail');
    const provEl = pane.querySelector('#trFreeProvider');
    if (mailEl) mailEl.value = 'done@example.com';
    if (provEl) provEl.value = 'google';
    const done = mask.querySelector('#setDone');
    if (done) done.click();
    await new Promise(r => setTimeout(r, 60));
    const stillOpen = !!document.querySelector('.tf-mask');
    const stored = JSON.parse(localStorage.getItem('tagforge.translate') || '{}');
    const cfg = stored.cfg || {};
    return { hasTrSave, hasDone, stillOpen, storedMail: cfg.freeEmail, storedProv: cfg.freeProvider, cfgMail: trCfg.freeEmail };
  })()`);
  check('translate pane has no separate save; Done saves and closes', !doneFlow.error && doneFlow.hasTrSave === false && doneFlow.hasDone === true && doneFlow.stillOpen === false && doneFlow.storedMail === 'done@example.com' && doneFlow.storedProv === 'google' && doneFlow.cfgMail === 'done@example.com', doneFlow);

  const reopened = await ev(`(async () => {
    TF.settings('translate');
    await new Promise(r => setTimeout(r, 80));
    const mask = document.querySelector('.tf-mask');
    const pane = mask && mask.querySelector('.tf-pane[data-pane="translate"]');
    const out = {
      mail: pane ? pane.querySelector('#trFreeEmail').value : null,
      prov: pane ? pane.querySelector('#trFreeProvider').value : null,
      hasTrSave: !!(pane && pane.querySelector('#trSave')),
      hasDone: !!(mask && mask.querySelector('#setDone'))
    };
    const x = mask && mask.querySelector('.m-head [data-close]');
    if (x) x.click();
    return out;
  })()`);
  check('reopened settings show saved email/provider and still no old save button', reopened.mail === 'done@example.com' && reopened.prov === 'google' && reopened.hasTrSave === false && reopened.hasDone === true, reopened);

  await ev(`(() => { if(window.__trFetchOrig) window.fetch = window.__trFetchOrig; localStorage.removeItem('tagforge.translate'); return true; })()`);
  assert.equal(p.errors.length, 0, 'page errors: ' + p.errors.join('\n'));
  console.log('PAGE ERRORS: none');
} catch (e) {
  console.error('SCRIPT ERROR', e.stack || e);
  process.exitCode = 1;
} finally {
  const failed = checks.filter(c => !c.ok);
  console.log('SUMMARY ' + (checks.length - failed.length) + '/' + checks.length + ' passed');
  await p.close();
  if (failed.length) process.exitCode = 1;
}
