import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch, sleep, ROOT } from './cdp.mjs';

// 桌面生成的页面带完整 tagdata.js。这里验证真实内置词库上的「清空译名保存 → 重载」，
// 包括卡片、解析、候选、分类浮层、导出，而不只是根页面里的内嵌小词典。
const p = await launch({
  port: 9481,
  width: 1440,
  height: 900,
  file: path.join(ROOT, 'desktop', 'www', 'index.html')
});
const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(detail)));
};
const ev = x => p.evalJs(x);
try {
  // 页面初始化分阶段完成：词库、译名表、宿主钩子不是同一帧就绪。
  // 固定 sleep 在高负载下会读到半初始化状态（曾出现“单独跑 8/8、连着跑 7/8”），所以等条件而不是等时间。
  await p.waitFor(`window.TF_TAGDATA && (TF_TAGDATA.dict||[]).length>1000 && (TF_TAGDATA.cats?Object.keys(TF_TAGDATA.cats).length:0)>0
    && typeof zhOf==='function' && typeof libRowZh==='function' && typeof dictZhOf==='function'
    && typeof parsePrompt==='function' && typeof loadZhClear==='function' && typeof loadTranslate==='function'
    && typeof window.saveImages==='function' && typeof window.saveEditors==='function'`, 20000, '桌面页词库与译名函数就绪');
  // 再等一轮“稳定”，避免词库/译名表在首帧之后还被异步补写。
  await p.waitStable(`[TAG_CATS.length, (TF_TAGDATA.dict||[]).length, (localStorage.getItem('tagforge.zhClear')||'').length].join('|')`, 3, 150, 20000);
  const setup = JSON.parse(await ev(`JSON.stringify({
    initialized:typeof ZH_CLEAR==='object' && typeof loadZhClear==='function',
    data:{dict:(window.TF_TAGDATA&&TF_TAGDATA.dict||[]).length, cats:(window.TF_TAGDATA&&TF_TAGDATA.cats?Object.keys(TF_TAGDATA.cats).length:0)},
    saves:{images:typeof window.saveImages,editors:typeof window.saveEditors},
    host:!!(window.TF && TF.isDesktop)
  })`));
  check('desktop page loads full embedded tag database', setup.initialized && setup.data.dict > 1000 && setup.data.cats > 0, setup);
  check('desktop page exposes immediate image/editor persistence hooks', setup.saves.images === 'function' && setup.saves.editors === 'function', setup);

  const found = JSON.parse(await ev(`JSON.stringify((() => {
    // 选一条在真实词库里已有中文的标签，且它在站内其它展示路径也会被读到。
    for(const c of TAG_CATS){
      if(!c.tags) continue;
      for(let i=0;i<c.tags.length;i++){
        const raw=c.tags[i], zh=zhOf({n:raw});
        if(zh && normalizeTagName(raw)===raw.toLowerCase().replace(/_/g,' ')){
          return {cat:c.key,i,raw,n:normalizeTagName(raw),zh};
        }
      }
    }
    return null;
  })())`));
  check('find a real built-in translated library tag', found && found.zh, found);
  const { cat, i, raw, n, zh } = found;
  const before = JSON.parse(await ev(`JSON.stringify((() => {
    const t={n:${JSON.stringify(raw)}};
    return {of:zhOf(t),zhLib:libRowZh(${JSON.stringify(raw)},(DMAP[${JSON.stringify(n)}]||{}).zh||''),
      dict:dictZhOf(DICT.find(d=>normalizeTagName(d.n)===${JSON.stringify(n)}) || {}),
      reply:parsePrompt(${JSON.stringify(n)})[0]};
  })())`));
  check('real built-in translation is visible in each path before clearing', before.of===zh && before.zhLib===zh && before.dict===zh && before.reply.zh===zh, before);

  const cleared = JSON.parse(await ev(`JSON.stringify((() => {
    state.mgCat=${JSON.stringify(cat)}; renderMgCats(); renderMgTags();
    const card=document.querySelector('#mgTags .lib-item[data-i="' + ${i} + '"]');
    if(card) card.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    const dlg=document.getElementById('libEditMask');
    if(!dlg) return {error:'edit dialog did not open',cat,i,raw};
    const prefilled=dlg.querySelector('#libEdZh').value;
    dlg.querySelector('#libEdZh').value='';
    dlg.querySelector('#libEdSave').click();
    const row=[...document.querySelectorAll('#mgTags .lib-item')].find(x=>x.querySelector('.nm').textContent===${JSON.stringify(raw)});
    const t={n:${JSON.stringify(n)}};
    const inEditor=editor('paste'); const existing=inEditor.find(x=>normalizeTagName(x.n)===${JSON.stringify(n)});
    const add=parsePrompt(${JSON.stringify(n)})[0];
    addTag(add);
    const chip=[...document.querySelectorAll('#tagCanvas .chip')].find(x=>x.querySelector('.nm').textContent===${JSON.stringify(n)});
    openCatPop(${JSON.stringify(cat)});
    const catBtn=document.querySelector('#catTags .cat-tag[data-n="' + CSS.escape(${JSON.stringify(raw)}) + '"]');
    const catHasZh=catBtn ? !!catBtn.querySelector('i') : null;
    closeCatPop();
    return {prefilled,open:!!document.getElementById('libEditMask'),afterZh:zhOf(t),afterLib:libRowZh(${JSON.stringify(raw)},(DMAP[${JSON.stringify(n)}]||{}).zh||''),
      clearedFlag:ZH_CLEAR.has(${JSON.stringify(n)}),rowHasZh:!!(row&&row.querySelector('.zh')),rowTitle:row&&row.title,
      custom:CUSTOM_ZH.get(${JSON.stringify(n)})||'',ai:AI_ZH.has(${JSON.stringify(n)}),dmap:(DMAP[${JSON.stringify(n)}]||{}).zh,
      parsedZh:add.zh,dict:dictZhOf(DICT.find(d=>normalizeTagName(d.n)===${JSON.stringify(n)}) || {}),
      chipHasZh:!!(chip&&chip.querySelector('.zh')),catHasZh,
      stored:JSON.parse(localStorage.getItem('tagforge.zhClear')||'[]').includes(${JSON.stringify(n)})
    };
  })())`));
  check('real built-in translation clears in dialog, card, parsed tag, chip, category popover and store', !cleared.error && cleared.prefilled===zh && cleared.open===false && cleared.afterZh==='' && cleared.afterLib==='' && cleared.clearedFlag && !cleared.rowHasZh && !cleared.custom && !cleared.ai && cleared.dmap==='' && cleared.parsedZh==='' && cleared.dict==='' && !cleared.chipHasZh && cleared.catHasZh===false && cleared.stored, cleared);

  const exports = JSON.parse(await ev(`JSON.stringify((() => {
    const n=${JSON.stringify(n)}; const lib=buildTaglibExport('all').groups.flatMap(g=>g.tags).find(t=>normalizeTagName(t.n)===n);
    return {libRow:lib||null,dan:buildDanbooruExport('all').tags.find(t=>t.n===n)||null,
      our:ourTranslations().has(n),all:libAllVirtualRows().find(r=>r.n===n)||null};
  })())`));
  check('cleared built-in translation has no Chinese or illegal source in exports', exports.libRow && !exports.libRow.zh && exports.dan && !exports.dan.zh && !exports.our, exports);
  const fallbackRaw = JSON.parse(await ev(`JSON.stringify((() => {
    const c=TAG_CATS.find(c=>c.key==='char');
    return (c && c.tags || []).find(raw=>normalizeTagName(raw)!==${JSON.stringify(n)} && zhOf({n:raw}) && !ZH_CLEAR.has(normalizeTagName(raw))) || '';
  })())`));
  const fallback = await ev(`(() => { const t=parsePrompt(${JSON.stringify(fallbackRaw)})[0]; return JSON.stringify({tag:${JSON.stringify(fallbackRaw)},zh:zhOf(t),parsed:t.zh}); })()`);
  check('other non-cleared built-in translations remain intact', fallbackRaw.length>0 && JSON.parse(fallback).zh.length>0, fallback);

  await p.send('Page.reload', { ignoreCache: true });
  await sleep(850);
  const reloaded = JSON.parse(await ev(`JSON.stringify((() => {
    const n=${JSON.stringify(n)}, raw=${JSON.stringify(raw)}, t={n}; state.mgCat=${JSON.stringify(cat)}; renderMgCats(); renderMgTags();
    const row=[...document.querySelectorAll('#mgTags .lib-item')].find(x=>x.querySelector('.nm').textContent===raw);
    return {loaded:ZH_CLEAR.has(n),of:zhOf(t),lib:libRowZh(raw,(DMAP[n]||{}).zh||''),rowHasZh:!!(row&&row.querySelector('.zh')),stored:JSON.parse(localStorage.getItem('tagforge.zhClear')||'[]').includes(n),reply:parsePrompt(n)[0].zh};
  })())`));
  check('real built-in cleared translation stays blank after full desktop page reload', reloaded.loaded && reloaded.of==='' && reloaded.lib==='' && !reloaded.rowHasZh && reloaded.stored && reloaded.reply==='', reloaded);

  assert.equal(p.errors.length, 0, 'page errors: ' + p.errors.join('\\n'));
  console.log('PAGE ERRORS: none');
} catch (e) {
  console.error('SCRIPT ERROR', e.stack || e);
  process.exitCode = 1;
} finally {
  const failed = checks.filter(c => !c.ok);
  console.log('SUMMARY ' + (checks.length-failed.length) + '/' + checks.length + ' passed');
  await p.close();
  if (failed.length) process.exitCode = 1;
}
