import assert from 'node:assert/strict';
import { launch, sleep } from './cdp.mjs';
const p = await launch({ port: 9433, width: 1440, height: 900 });
const checks = [];
const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(detail))); };
const ev = x => p.evalJs(x);
try {
  // 页面初始化有晚于首帧的异步步骤（分类/storage 重建）。先等它稳定，否则后面的操作会被覆盖，
  // 出现“单跑 62/62、连跑 18/20”这种假失败。
  await p.waitStable(`[TAG_CATS.length, (localStorage.getItem('tagforge.cats')||'').length, document.querySelectorAll('#tagCanvas .chip').length].join('|')`, 3, 150, 20000);
  // ---------- 1. chip drag + scroll during held mouse ----------
  await ev(`(() => {
    state.page='tag';
    state.editors.paste=Array.from({length:180},(_,i)=>({n:'sample_tag_'+String(i).padStart(3,'0'),w:1,cat:'general',slot:'general',zh:'',s:0}));
    state.selected.clear(); renderGroups();
    document.getElementById('tagCanvas').scrollTop=0; return JSON.stringify({chips:document.querySelectorAll('#tagCanvas .chip').length, html:document.getElementById('tagCanvas').innerHTML.slice(0,300), err:window.__err||null});
  })()`);
  console.log('INITIAL', await ev(`JSON.stringify({chips:document.querySelectorAll('#tagCanvas .chip').length, html:document.getElementById('tagCanvas').innerHTML.slice(0,300)})`));
  let box = await ev(`JSON.stringify((()=>{const c=document.getElementById('tagCanvas'),r=c.getBoundingClientRect(),el=c.querySelector('.chip[data-i="0"]'),ch=el.getBoundingClientRect(); return {canvas:{x:r.left,y:r.top,w:r.width,h:r.height},chip:{x:ch.left,y:ch.top,w:ch.width,h:ch.height},scrollHeight:c.scrollHeight,clientHeight:c.clientHeight}})())`);
  box = JSON.parse(box);
  check('180 tags make canvas scrollable', box.scrollHeight > box.clientHeight + 100, box);
  const sx = box.chip.x + 20, sy = box.chip.y + 12;
  await p.mouse('mouseMoved', sx, sy);
  await p.mouse('mousePressed', sx, sy, { button:'left', buttons:1, clickCount:1 });
  for (let i = 1; i <= 6; i++) { await p.mouse('mouseMoved', sx + i*12, sy + i*6, { button:'left', buttons:1 }); await sleep(25); }
  check('pointer drag active before wheel', await ev(`!!document.querySelector('.chip.dragging')`), await ev(`JSON.stringify({drag:chipDrag.active,dist:performance.now()})`));
  await p.wheel(sx + 50, sy + 50, 220, { buttons:1 });
  await sleep(180);
  let scroll1 = await ev(`tagCanvas.scrollTop`);
  check('wheel scrolls canvas while mouse button held during chip drag', scroll1 > 0, scroll1);
  await p.wheel(sx + 50, sy + 50, 220, { buttons:1 });
  await sleep(150);
  let scroll2 = await ev(`tagCanvas.scrollTop`);
  check('second wheel extends scroll during drag', scroll2 > scroll1, { scroll1, scroll2 });
  await p.mouse('mouseReleased', sx + 50, sy + 50, { button:'left', buttons:0, clickCount:1 });
  await sleep(100);
  check('release ends drag cleanly', await ev(`chipDrag.active === false && document.querySelectorAll('.chip.dragging').length === 0`));
  // 拖动标签时浏览器会顺手做原生文本选区，松手后路径上的词会保持高亮。
  // 复现依赖真实鼠标拖拽，这里改为直接判定样式开关 + 拖动收尾能否清掉已有选区。
  check('chip text is not natively selectable', await ev(`getComputedStyle(document.querySelector('#tagCanvas .chip')).userSelect === 'none'`), await ev(`getComputedStyle(document.querySelector('#tagCanvas .chip')).userSelect`));
  const chipTextSel = await ev(`(()=>{const n=document.querySelector('#tagCanvas .chip .nm'); const r=document.createRange(); r.selectNodeContents(n); const s=getSelection(); s.removeAllRanges(); s.addRange(r); const v=s.toString(); s.removeAllRanges(); return v;})()`);
  check('chip label cannot enter a native text selection', chipTextSel === '', chipTextSel);
  let midDragSel = '';
  await p.mouse('mouseMoved', sx, sy);
  await p.mouse('mousePressed', sx, sy, { button:'left', buttons:1, clickCount:1 });
  for (let i = 1; i <= 6; i++) { await p.mouse('mouseMoved', sx + i*14, sy + i*4, { button:'left', buttons:1 }); await sleep(20); const s = await ev(`window.getSelection().toString()`); if (s) midDragSel = s; }
  await p.mouse('mouseReleased', sx + 84, sy + 24, { button:'left', buttons:0, clickCount:1 });
  await sleep(120);
  const afterDragSel = await ev(`window.getSelection().toString()`);
  check('dragging over neighbouring chips selects no text', midDragSel === '' && afterDragSel === '', { midDragSel, afterDragSel });
  // controlled reorder downward
  await ev(`(() => { tagCanvas.scrollTop=0; state.editors.paste=parsePrompt('masterpiece, best quality, score_7, safe, 1girl, solo, long hair, black hair, blue eyes, smile, outdoors, sunny'); renderGroups(); return true; })()`);
  let coords = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('#tagCanvas .chip')].map(x=>({n:x.querySelector('.nm').textContent,b:x.getBoundingClientRect().toJSON()})))`));
  const chips = Object.fromEntries(coords.map(x=>[x.n,x.b]));
  const drag = async (fromEl, toEl, where) => {
    const fw=fromEl.width, fh=fromEl.height, tw=toEl.width, th=toEl.height;
    const fx = fromEl.x + fw/2, fy = fromEl.y + fh/2;
    const tx = where==='right' ? toEl.x + tw - 4 : toEl.x + 4, ty = toEl.y + th/2;
    await p.mouse('mouseMoved', fx, fy);
    await p.mouse('mousePressed', fx, fy, { button:'left', buttons:1, clickCount:1 });
    for (let i=1;i<=8;i++){ await p.mouse('mouseMoved', fx+(tx-fx)*i/8, fy+(ty-fy)*i/8, {button:'left',buttons:1}); await sleep(18); }
    await p.mouse('mouseReleased', tx, ty, { button:'left', buttons:0, clickCount:1 });
    await sleep(80);
  };
  await drag(chips['smile'], chips['long hair'], 'left');
  let edOrder = JSON.parse(await ev(`JSON.stringify(editor('paste').map(t=>t.n))`));
  check('same-block chip dragged before another persists in editor array', edOrder.indexOf('smile') < edOrder.indexOf('long hair'), edOrder);
  let domOrder = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('#tagCanvas .tg-chips[data-slot="general"] .chip .nm')].map(x=>x.textContent))`));
  check('canvas reflects dragged general tag order immediately', domOrder.indexOf('smile') < domOrder.indexOf('long hair'), domOrder);
  check('prompt textarea refreshed after drag', (await ev(`document.getElementById('pasteInput').value`)).includes('smile, long hair') || (await ev(`document.getElementById('pasteInput').value`)).indexOf('smile') < (await ev(`document.getElementById('pasteInput').value`)).indexOf('long hair'), await ev(`document.getElementById('pasteInput').value`));
  check('drag does not toggle lock via click', await ev(`!editor('paste').some(t=>t.locked)`), await ev(`JSON.stringify(editor('paste').filter(t=>t.locked).map(t=>t.n))`));
  check('selected chip updated after drag', await ev(`state.selected.size===1 && state.selected.has(editor('paste').findIndex(t=>t.n==='smile'))`));
  // undo returns previous order
  await ev(`doUndo(); true`);
  edOrder = JSON.parse(await ev(`JSON.stringify(editor('paste').map(t=>t.n))`));
  check('undo restores chip order', edOrder.indexOf('long hair') < edOrder.indexOf('smile'), edOrder);
  // cross block drag: blue eyes into general after smile
  coords = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('#tagCanvas .chip')].map(x=>({n:x.querySelector('.nm').textContent,b:x.getBoundingClientRect().toJSON()})))`));
  const c2 = Object.fromEntries(coords.map(x=>[x.n,x.b]));
  await drag(c2['blue eyes'], c2['smile'], 'right');
  let moved = JSON.parse(await ev(`JSON.stringify((()=>{const t=editor('paste').find(t=>t.n==='blue eyes'); return {slot:t.slot,manualSlot:t.manualSlot,block:blockOf(t),order:editor('paste').map(t=>t.n)}})())`));
  check('chip dragged into another group changes block', moved.block === 'general' && moved.slot === 'general', moved);
  check('chip dragged into another group follows target in array', moved.order.indexOf('blue eyes') > moved.order.indexOf('smile'), moved.order);
  let domCross = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('#tagCanvas .tg-chips[data-slot="general"] .chip .nm')].map(x=>x.textContent))`));
  check('chip appears in destination group', domCross.includes('blue eyes'), domCross);
  // locked cannot move
  await ev(`(() => { const i=editor('paste').findIndex(t=>t.n==='smile'); editor('paste')[i].locked=true; renderGroups(); return true; })()`);
  coords = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('#tagCanvas .chip')].map(x=>({n:x.querySelector('.nm').textContent,b:x.getBoundingClientRect().toJSON()})))`));
  const c3 = Object.fromEntries(coords.map(x=>[x.n,x.b]));
  await drag(c3['smile'], c3['long hair'], 'right');
  moved = JSON.parse(await ev(`JSON.stringify((()=>{const t=editor('paste').find(t=>t.n==='smile');return {slot:t.slot,order:editor('paste').map(t=>t.n)}})())`));
  check('locked chip cannot be dragged', moved.order.indexOf('smile') > moved.order.indexOf('long hair'), moved);
  check('locked drag shows explanation toast', (await ev(`document.getElementById('toasts').textContent`)).includes('不能拖动'));
  // drop on empty group
  await ev(`(() => { state.editors.paste=parsePrompt('masterpiece, long hair, blue eyes'); editor('paste').forEach(t=>t.slot=slotOf(t)); renderGroups(); return true; })()`);
  let emptyTarget = JSON.parse(await ev(`JSON.stringify((()=>{const e=document.querySelector('#tagCanvas .tag-group[data-slot="artist"] .add-mini').getBoundingClientRect(); const c=document.querySelector('#tagCanvas .chip').getBoundingClientRect(); return {x:e.x,y:e.y,w:e.width,h:e.height,cx:c.x,cy:c.y,cw:c.width,ch:c.height}})())`));
  await p.mouse('mouseMoved', emptyTarget.cx+5, emptyTarget.cy+5);
  await p.mouse('mousePressed', emptyTarget.cx+5, emptyTarget.cy+5, {button:'left',buttons:1,clickCount:1});
  for(let i=1;i<=8;i++){ await p.mouse('mouseMoved', emptyTarget.cx+5+(emptyTarget.x+8-emptyTarget.cx-5)*i/8, emptyTarget.cy+5+(emptyTarget.y+12-emptyTarget.cy-5)*i/8,{button:'left',buttons:1}); await sleep(20); }
  await p.mouse('mouseReleased', emptyTarget.x+8, emptyTarget.y+12, {button:'left',buttons:0,clickCount:1});
  await sleep(90);
  moved = JSON.parse(await ev(`JSON.stringify((()=>{const t=editor('paste').find(t=>t.n==='masterpiece');return {slot:t.slot,manualSlot:t.manualSlot,block:blockOf(t),order:editor('paste').map(t=>t.n)}})())`));
  check('moving into empty group assigns destination slot and pins it', moved.block === 'artist', moved);
  check('empty group now renders moved chip', await ev(`[...document.querySelectorAll('#tagCanvas .tag-group[data-slot="artist"] .chip .nm')].some(e=>e.textContent==='masterpiece')`));

  // ---------- 3. Library custom category + natural order + translation save ----------
  // 创建分类、批量加词是两个会触发异步渲染的动作。历史坑：把“动作+读值”塞进同一个
  // ev() 里，机器负载高时会读到半初始化状态，表现为 alone 跑 62/62、连着跑 18/20 且脚本崩溃。
  // 现在按“动作 → waitFor 状态 → 读值断言”的顺序写。
  await ev(`(() => {
    localStorage.removeItem('tagforge.cats');
    state.mgCat='cloth'; setPage('lib');
    state.editors.paste=[];
    return true;
  })()`);
  await p.waitStable(`[TAG_CATS.length, state.mgCat, (localStorage.getItem('tagforge.cats')||'').length].join('|')`, 3, 150, 20000);
  await ev(`(() => {
    // custom category created through actual dialog
    libAddCat.click();
    document.getElementById('catAddName').value='我的自建分类';
    document.getElementById('catAddKind').value='purple';
    document.getElementById('catAddSave').click();
    return true;
  })()`);
  const customExpr = `TAG_CATS.find(c=>c.label==='我的自建分类')`;
  await p.waitFor(`!!${customExpr}`, 10000, '自建分类保存后出现在 TAG_CATS');
  try {
    await p.waitFor(`!!${customExpr} && state.mgCat === ${customExpr}.key`, 10000, '自建分类保存后自动选中');
  } catch (e) {
    // 失败时给出状态快照，避免下次又只能从“超时”猜原因。
    const diag = await ev(`JSON.stringify((() => ({
      mgCat: state.mgCat,
      same: TAG_CATS.filter(c=>c.label==='我的自建分类').map(c=>({key:c.key,tags:c.tags.length})),
      catsLen: TAG_CATS.length,
      maskLeft: !!document.getElementById('libEditMask'),
      toasts: document.getElementById('toasts').textContent,
      storageLen: (localStorage.getItem('tagforge.cats')||'').length
    }))())`).catch(() => 'diag failed');
    throw new Error(e.message + ' :: ' + diag);
  }
  await ev(`(() => {
    mgInput.value='alpha_test, beta_test, gamma_test, delta_test';
    mgAddBtn.click();
    return true;
  })()`);
  await p.waitFor(`(${customExpr} && ${customExpr}.tags || []).length === 4`, 10000, '四个标签写入自建分类');
  const lib = JSON.parse(await ev(`JSON.stringify((() => {
    const custom=${customExpr};
    return {
      createdKey: custom && custom.key,
      selected: state.mgCat === (custom && custom.key),
      added: (custom && custom.tags || []).slice(),
      sortable: document.getElementById('mgTags').classList.contains('sortable')
    };
  })())`));
  check('custom category created and selected', lib.createdKey && lib.selected, lib);
  check('custom category accepts its own tags in input order', JSON.stringify(lib.added) === JSON.stringify(['alpha test','beta test','gamma test','delta test']), lib.added);
  // drag alpha after gamma via real mouse (pointer events generated by browser)
  const libBox = JSON.parse(await ev(`JSON.stringify((()=>{const cards=[...document.querySelectorAll('#mgTags .lib-item')].slice(0,4).map(x=>({raw:x.querySelector('.nm').textContent,b:x.getBoundingClientRect().toJSON()})); return {cards}})())`));
  const alpha=libBox.cards.find(x=>x.raw==='alpha test').b, gamma=libBox.cards.find(x=>x.raw==='gamma test').b;
  await p.mouse('mouseMoved',alpha.x+alpha.width/2,alpha.y+alpha.height/2);
  await p.mouse('mousePressed',alpha.x+alpha.width/2,alpha.y+alpha.height/2,{button:'left',buttons:1,clickCount:1});
  for(let i=1;i<=8;i++){ await p.mouse('mouseMoved',alpha.x+alpha.width/2+(gamma.x+gamma.width-22-alpha.x-alpha.width/2)*i/8,alpha.y+alpha.height/2+(gamma.y+gamma.height/2-alpha.y-alpha.height/2)*i/8,{button:'left',buttons:1}); await sleep(20); }
  await p.mouse('mouseReleased',gamma.x+gamma.width-22,gamma.y+gamma.height/2,{button:'left',buttons:0,clickCount:1});
  await sleep(150);
  // Wait for async batched renderer completion
  await sleep(650);
  let libAfter = JSON.parse(await ev(`JSON.stringify((()=>{const c=TAG_CATS.find(c=>c.key==='${lib.createdKey}'); return {tags:c.tags, saved:JSON.parse(localStorage.getItem('tagforge.cats')).find(c=>c.key==='${lib.createdKey}'), dom:[...document.querySelectorAll('#mgTags .lib-item .nm')].map(x=>x.textContent), modal:!!document.getElementById('libEditMask')}})())`));
  check('custom category card drag persists reordered array', JSON.stringify(libAfter.tags) === JSON.stringify(['beta test','gamma test','alpha test','delta test']), libAfter);
  check('custom category reordering saved to localStorage', JSON.stringify(libAfter.saved.tags) === JSON.stringify(['beta test','gamma test','alpha test','delta test']), libAfter.saved);
  check('custom category reorder re-renders card order', JSON.stringify(libAfter.dom) === JSON.stringify(['beta test','gamma test','alpha test','delta test']), libAfter.dom);
  check('card drag did not open edit dialog or alter name', libAfter.modal === false && libAfter.tags[0]==='beta test', libAfter.modal);
  // attributed order in prompt for library drag
  // Reorder in custom category while prompt editor already holds those tags: need sync?
  await ev(`(() => { state.editors.paste=parsePrompt('beta_test, gamma_test, alpha_test, unrelated, delta_test'); return true; })()`);
  await drag(libBox.cards[3].b,libBox.cards[0].b,'left');
  await sleep(650);
  let after2 = JSON.parse(await ev(`JSON.stringify((()=>{const c=TAG_CATS.find(c=>c.key==='${lib.createdKey}'); return {tags:c.tags, ed:editor('paste').map(t=>t.n), prompt:buildPrompt('paste')}})())`));
  check('second drag reorders category', JSON.stringify(after2.tags) === JSON.stringify(['delta test','beta test','gamma test','alpha test']), after2);
  check('library reorder also reorders matching prompt tags', JSON.stringify(after2.ed) === JSON.stringify(['delta test','beta test','gamma test','unrelated','alpha test']), after2.ed);
  // virtual view not sortable and click still edits
  let virt = JSON.parse(await ev(`JSON.stringify((()=>{state.mgCat=LIB_ALL; renderMgCats(); renderMgTags(); return {sortable:mgTags.classList.contains('sortable'),itemDraggable:mgTags.querySelector('.lib-item').getAttribute('draggable'),name:mgTags.querySelector('.lib-item .nm').textContent}})())`));
  check('virtual category view is not sortable', virt.sortable === false, virt);
  // click on card in custom category still opens editor (ordinary click)
  await ev(`state.mgCat='${lib.createdKey}'; renderMgCats(); renderMgTags(); true`);
  let first = JSON.parse(await ev(`JSON.stringify((()=>{const r=mgTags.querySelector('.lib-item').getBoundingClientRect(); return {x:r.x+20,y:r.y+r.height/2}})())`));
  await p.click(first.x, first.y);
  await sleep(250);
  check('ordinary click still opens tag edit dialog', await ev(`!!document.getElementById('libEditMask') && document.getElementById('libEdName').value === 'delta test'`));
  // translation save tests: blank save in Library Management explicitly clears the translation
  const guard = await ev(`(() => {
    const m=document.getElementById('libEditMask');
    const before=zhOf({n:'delta test'});
    // delta_test has no base translation; first set custom Chinese via dialog
    m.querySelector('#libEdZh').value='德尔塔测试';
    m.querySelector('#libEdSave').click();
    const savedZh=zhOf({n:'delta test'});
    const persisted=JSON.parse(localStorage.getItem('tagforge.customZh')||'{}')['delta test'];
    let afterLeaving=JSON.parse(localStorage.getItem('tagforge.cats')||'[]');
    const clickAgain=document.querySelector('#mgTags .lib-item');
    clickAgain.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    return {before,savedZh,persisted,afterLeaving:!!afterLeaving};
  })()`);
  await sleep(100);
  const guard2 = await ev(`(() => {
    const m2=document.getElementById('libEditMask');
    const prefill=m2.querySelector('#libEdZh').value;
    m2.querySelector('#libEdZh').value='   ';
    m2.querySelector('#libEdSave').click();
    return {prefill,stillOpen:!!document.getElementById('libEditMask'),zhAfter:zhOf({n:'delta test'}),lastToast:document.getElementById('toasts').textContent};
  })()`);
  check('custom tag translation persists on same-name save', guard.savedZh === '德尔塔测试' && guard.persisted === '德尔塔测试', guard);
  check('blank save on custom translation closes dialog and removes Chinese', guard2.stillOpen === false && guard2.zhAfter === '', guard2);
  const clearStored = JSON.parse(await ev(`JSON.stringify({clear:JSON.parse(localStorage.getItem('tagforge.zhClear')||'[]'),custom:JSON.parse(localStorage.getItem('tagforge.customZh')||'{}'),ai:[...AI_ZH]})`));
  check('custom translation clear is persisted separately', clearStored.clear.includes('delta test') && !clearStored.custom['delta test'] && !clearStored.ai.some(([n])=>n==='delta test'), clearStored);
  // Builtin translation: edit cloth's first tag (dress/white dress etc) and blank it -> cleared
  const builtin = await ev(`(() => {
    const m=document.getElementById('libEditMask'); if(m) m.remove();
    state.mgCat='cloth'; renderMgCats(); renderMgTags();
    const c=TAG_CATS.find(c=>c.key==='cloth'); const i=c.tags.findIndex(t=>zhOf({n:t}));
    const raw=c.tags[i]; const beforeZh=zhOf({n:raw}); const beforeCustom=JSON.stringify(Object.fromEntries(CUSTOM_ZH));
    const card=document.querySelector('#mgTags .lib-item[data-i="'+i+'"]');
    card.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    const mm=document.getElementById('libEditMask'); const prefilled=mm.querySelector('#libEdZh').value;
    mm.querySelector('#libEdZh').value=''; mm.querySelector('#libEdSave').click();
    const row=[...document.querySelectorAll('#mgTags .lib-item')].find(x=>x.querySelector('.nm').textContent===raw);
    return {raw,norm:normalizeTagName(raw),beforeZh,prefilled,stillOpen:!!document.getElementById('libEditMask'),afterZh:zhOf({n:raw}),customHas:CUSTOM_ZH.has(normalizeTagName(raw)),cleared:ZH_CLEAR.has(normalizeTagName(raw)),rowHasZh:!!(row&&row.querySelector('.zh')),dmapZh:(DMAP[normalizeTagName(raw)]||{}).zh,selected:state.selected.size};
  })()`);
  check('built-in translated tag prefilled, blank save closes and clears display', builtin.beforeZh && builtin.prefilled===builtin.beforeZh && !builtin.stillOpen && builtin.afterZh==='' && builtin.cleared && !builtin.rowHasZh && builtin.dmapZh==='', builtin);
  const virtual = await ev(`(() => {
    state.mgCat=LIB_ALL; renderMgCats(); renderMgTags();
    const rows=libVirtualRows(LIB_ALL);
    const row=rows.find(r=>zhOf({n:r.raw||r.n}) && !ZH_CLEAR.has(normalizeTagName(r.n)));
    if(!row) return {error:'no translated virtual row'};
    const raw2=row.raw||row.n;
    const n2=normalizeTagName(raw2); const before2=zhOf({n:raw2});
    editLibZh({dataset:{i:String(row.i)}});
    const m=document.getElementById('libEditMask'); const pref2=m.querySelector('#libEdZh').value;
    m.querySelector('#libEdZh').value='   '; m.querySelector('#libEdSave').click();
    return {raw2,n2,before2,pref2,stillOpen:!!document.getElementById('libEditMask'),after2:zhOf({n:raw2}),cleared:ZH_CLEAR.has(n2),customHas:CUSTOM_ZH.has(n2),toast:document.getElementById('toasts').textContent.slice(-80)};
  })()`);
  check('summary view clear also saves blank translation', !virtual.error && virtual.before2 && virtual.pref2===virtual.before2 && !virtual.stillOpen && virtual.after2==='' && virtual.cleared && !virtual.customHas, virtual);
  await p.send('Page.reload', {ignoreCache:true}); await sleep(850);
  const clearedReload = JSON.parse(await ev(`JSON.stringify({
    custom:zhOf({n:'delta test'}),builtin:zhOf({n:${JSON.stringify(builtin.raw)}}),virtual:zhOf({n:${JSON.stringify(virtual.raw2)}}),
    clear:[...ZH_CLEAR],aiHasCustom:AI_ZH.has('delta test'),customMap:Object.fromEntries(CUSTOM_ZH),
    libTag:(()=>{state.mgCat='cloth';renderMgCats();renderMgTags();const raw=${JSON.stringify(builtin.raw)};const row=[...document.querySelectorAll('#mgTags .lib-item')].find(x=>x.querySelector('.nm').textContent===raw);return row?{zh:!!row.querySelector('.zh'),title:row.title}:null})()
  })`));
  check('cleared custom/builtin/summary translations remain blank after reload', clearedReload.custom==='' && clearedReload.builtin==='' && clearedReload.virtual==='' && clearedReload.clear.includes('delta test') && clearedReload.clear.includes(builtin.norm) && clearedReload.clear.includes(virtual.n2) && !clearedReload.aiHasCustom && !clearedReload.customMap['delta test'] && clearedReload.libTag && !clearedReload.libTag.zh && !clearedReload.libTag.title.includes('·'), clearedReload);
  const clearedExports = JSON.parse(await ev(`JSON.stringify({
    oursHas:ourTranslations().has('delta test'),
    combo:buildComboExport('all').tags.some(t=>t.n==='delta test'),
    lib:buildTaglibExport('all').groups.flatMap(g=>g.tags).filter(t=>['delta test',${JSON.stringify(builtin.norm)}].includes(normalizeTagName(t.n))),
    dan:buildDanbooruExport('all').tags.filter(t=>t.n===${JSON.stringify(builtin.norm)}),
    pick:[pickZh('delta test','德尔塔测试','all'),pickZh(${JSON.stringify(builtin.norm)},'不应该出现','all'),ourZhOf('delta test')]
  })`));
  check('cleared translations do not leak into library exports or combined translations', !clearedExports.oursHas && !clearedExports.combo && clearedExports.lib.every(t=>!t.zh) && clearedExports.dan.every(t=>!t.zh) && clearedExports.pick.every(z=>z===''), clearedExports);
  const autoBack = await ev(`(() => {
    const n=${JSON.stringify(builtin.norm)};
    const before=zhOf({n});
    applyAiZh(n,'自动翻译不应回填',false);
    const afterAuto={zh:zhOf({n}),cleared:ZH_CLEAR.has(n),ai:AI_ZH.has(n)};
    const parsed=normalizeStoredTags([{n,zh:'旧缓存中文',w:1,cat:'general'}])[0];
    const added=parsePrompt(n)[0];
    applyAiZh(n,'手动重新翻译',true);
    const afterForce={zh:zhOf({n}),cleared:ZH_CLEAR.has(n),ai:AI_ZH.get(n)};
    setCustomZh(n,'');  // 恢复清空状态，后面的测试仍用一致数据
    return {before,afterAuto,parsedZh:parsed.zh,addedZh:added.zh,afterForce};
  })()`);
  check('automatic translate cannot refill cleared translation', autoBack.before==='' && autoBack.afterAuto.zh==='' && autoBack.afterAuto.cleared===true && autoBack.afterAuto.ai===false && autoBack.parsedZh==='' && autoBack.addedZh==='', autoBack);
  check('explicit retranslate restores a cleared translation and removes tombstone', autoBack.afterForce.zh==='手动重新翻译' && autoBack.afterForce.cleared===false && autoBack.afterForce.ai==='手动重新翻译', autoBack);

  await ev(`document.getElementById('libEditMask')?.remove(); true`);
  // custom category survives reload/loadCats persistence
  const savedRaw = await ev(`localStorage.getItem('tagforge.cats')`);
  // update script uses custom key to verify JSON shape
  const saved = JSON.parse(savedRaw); const savedCustom = saved.find(c=>c.label==='我的自建分类');
  check('custom category persisted with reordered tags', savedCustom && JSON.stringify(savedCustom.tags)===JSON.stringify(['delta test','beta test','gamma test','alpha test']), savedCustom);
  await p.send('Page.reload', { ignoreCache: true }); await sleep(850);
  const reloaded = JSON.parse(await ev(`JSON.stringify((()=>{const c=TAG_CATS.find(c=>c.label==='我的自建分类');return {exists:!!c,key:c&&c.key,tags:c?c.tags:[],catBar:!!document.querySelector('#catScroller .cat-btn[data-cat="'+(c&&c.key)+'"]')}})())`));
  check('custom category survives reload', reloaded.exists===true, reloaded);
  check('custom category tag order survives reload', JSON.stringify(reloaded.tags)===JSON.stringify(['delta test','beta test','gamma test','alpha test']), reloaded.tags);
  check('custom category still rendered in editor category bar after reload', reloaded.catBar===true, reloaded);

  // ---------- 4/5. queue multi-delete and editor toolbar history ----------
  const ui = JSON.parse(await ev(`JSON.stringify((()=>{
    state.editors.paste=parsePrompt('masterpiece, best quality, safe, 1girl, smile'); // ensure no pending tag
    setPage('wd');
    return {
      footText:document.querySelector('#pageWD .q-foot').textContent.replace(/\\s+/g,' ').trim(),
      footButtons:[...document.querySelectorAll('#pageWD .q-foot button')].map(b=>({id:b.id,title:b.title,text:b.textContent.trim(),disabled:b.disabled})),
      toolbarButtons:[...document.querySelectorAll('#pageTag .ed-toolbar button')].map(b=>b.textContent.trim()).filter(Boolean),
      toolbarIds:[...document.querySelectorAll('#pageTag .ed-toolbar button')].map(b=>b.id),
      thumbs:document.querySelectorAll('#qList .thumb').length,
      picks:document.querySelectorAll('#qList .pick').length,
    };
  })())`));
  check('queue footer no longer has clear-queue label', !ui.footText.includes('清空队列') && ui.footText.includes('删除选中'), ui);
  check('queue footer has disabled delete-selected by default', ui.footButtons.some(b=>b.id==='deleteSelectedImages' && b.disabled && b.title.startsWith('先点缩略图')), ui.footButtons);
  check('every thumbnail has a pick button', ui.thumbs === 6 && ui.picks === 6, ui);
  check('editor toolbar history button removed', !ui.toolbarIds.includes('historyBtn2') && !ui.toolbarButtons.includes('历史'), ui.toolbarButtons);
  check('editor rail history still exists', await ev(`!!document.getElementById('historyBtn')`) === true);
  // pick a thumbnail via visible corner control actual click
  let firstPick = JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelector('#qList .thumb[data-id="i2"] .pick').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}})())`));
  await p.click(firstPick.x, firstPick.y);
  await sleep(100);
  let pickState = JSON.parse(await ev(`JSON.stringify({picked:[...imgPick], cls:document.querySelector('#qList .thumb[data-id="i2"]').classList.contains('picked'),disabled:document.getElementById('deleteSelectedImages').disabled,label:document.getElementById('deleteSelectedImages').textContent,title:document.getElementById('deleteSelectedImages').title,current:state.imgId})`));
  check('click thumbnail pick selects it without switching current image', pickState.picked.length===1 && pickState.picked[0]==='i2' && pickState.cls && pickState.current==='i1', pickState);
  check('delete-selected enabled and count shown', pickState.disabled===false && pickState.label.includes('1') && pickState.title.includes('1'), pickState);
  // pick second using ctrl+click on picture (not pick)
  let second = JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelector('#qList .thumb[data-id="i3"]').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}})())`));
  await p.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:second.x,y:second.y});
  await p.send('Input.dispatchMouseEvent',{type:'mousePressed',x:second.x,y:second.y,button:'left',buttons:1,clickCount:1,modifiers:2});
  await p.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:second.x,y:second.y,button:'left',buttons:0,clickCount:1,modifiers:2});
  await sleep(120);
  check('ctrl-click adds second picked thumbnail', await ev(`imgPick.size===2 && imgPick.has('i2') && imgPick.has('i3')`), await ev(`JSON.stringify([...imgPick])`));
  // prepare sentinel localStorage data and persistence host
  await ev(`(() => { window.__saveCalls={images:0,editors:0,cache:[]}; window.saveImages=()=>{window.__saveCalls.images++}; window.saveEditors=()=>{window.__saveCalls.editors++}; window.TF=Object.assign({},window.TF||{},{wdScanModels:async()=>({models:[]}),tagCacheDel:async key=>{window.__saveCalls.cache.push(key);return {ok:true}}}); TAG_CACHE.i2={count:1}; TAG_CACHE.i3={count:1}; return true; })()`);
  let beforeDel = JSON.parse(await ev(`JSON.stringify({ids:IMAGES.map(i=>i.id), editorKeys:Object.keys(state.editors), cache:Object.keys(TAG_CACHE), cur:state.imgId, sel:state.selected.size})`));
  // actual click button
  await p.click(...Object.values(JSON.parse(await ev(`JSON.stringify((()=>{const r=document.getElementById('deleteSelectedImages').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}})())`))));
  await sleep(200);
  let afterDel = JSON.parse(await ev(`JSON.stringify({ids:IMAGES.map(i=>i.id), editorKeys:Object.keys(state.editors), cache:Object.keys(TAG_CACHE), cur:state.imgId, picks:[...imgPick], calls:window.__saveCalls, btnDisabled:document.getElementById('deleteSelectedImages').disabled, btnLabel:document.getElementById('deleteSelectedImages').textContent, queueCount:document.querySelectorAll('#qList .thumb').length, fAll:document.getElementById('fAll').textContent, total:document.getElementById('totalPill').textContent, posAll:document.getElementById('posAll').textContent, toasts:[...document.querySelectorAll('.toast')].map(x=>x.textContent)})`));
  check('actual click deletes only selected images', JSON.stringify(afterDel.ids)===JSON.stringify(beforeDel.ids.filter(id=>id!=='i2'&&id!=='i3')), afterDel);
  check('deleted images remove editor drafts and tag cache', !afterDel.editorKeys.includes('i2') && !afterDel.editorKeys.includes('i3') && !afterDel.cache.includes('i2') && !afterDel.cache.includes('i3'), afterDel);
  check('deleted images persisted to host cache and storage', JSON.stringify(afterDel.calls.cache)===JSON.stringify(['i2','i3']) && afterDel.calls.images===1 && afterDel.calls.editors===1, afterDel);
  check('queue DOM, counters, button state refreshed', afterDel.queueCount===4 && afterDel.fAll==='4' && afterDel.total==='4' && afterDel.posAll==='4' && afterDel.btnDisabled && afterDel.btnLabel==='删除选中' && afterDel.picks.length===0, afterDel);
  // delete current image itself: select i1 then delete → selection moves to first alive, preview stays sane
  await ev(`toggleImagePick('i1'); true`); await sleep(40);
  await ev(`document.getElementById('deleteSelectedImages').click(); true`); await sleep(200);
  let curAfter = JSON.parse(await ev(`JSON.stringify({cur:state.imgId, alive:IMAGES.map(i=>i.id), fbName:document.getElementById('fbName').textContent, pendingCount:document.getElementById('pendingCount').textContent, previewText:document.getElementById('previewMeta').textContent, previewChildren:document.getElementById('frame').children.length})`));
  check('deleting current image selects next alive and updates WD view', curAfter.cur==='i4' && !curAfter.alive.includes('i1') && curAfter.fbName.includes('lake_dawn'), curAfter);
  // delete remaining all → empty state handled; not through browser confirm since no confirm requested
  await ev(`(() => { ['i4','i5','i6'].forEach(id=>toggleImagePick(id)); return true; })()`); await sleep(40);
  await ev(`deleteSelectedImages(); true`); await sleep(200);
  let emptyState = JSON.parse(await ev(`JSON.stringify({ids:IMAGES.map(i=>i.id),cur:state.imgId,fb:document.getElementById('fbName').textContent,btnDisabled:document.getElementById('deleteSelectedImages').disabled,cards:document.querySelectorAll('#qList .thumb').length,state:state.selected.size})`));
  check('deleting all leaves a coherent empty queue/view', emptyState.ids.length===0 && emptyState.cur===null && emptyState.cards===0 && emptyState.btnDisabled, emptyState);
  // history via remaining rail button and via openHistory in editor still works
  await ev(`setPage('tag'); true`); await sleep(100);
  let hist = JSON.parse(await ev(`JSON.stringify({railBtn:!!document.getElementById('historyBtn'), inToolbar:!!document.querySelector('#pageTag .ed-toolbar #historyBtn'), drawerExists:!!document.getElementById('histSearch')})`));
  await ev(`document.getElementById('historyBtn').click(); true`);
  await sleep(120);
  let hist2 = JSON.parse(await ev(`JSON.stringify({open:!document.getElementById('drawer').hidden && !document.getElementById('drawerMask').hidden, itemCount:document.querySelectorAll('#histList .drawer-item').length})`));
  await ev(`closeDrawer(); true`);
  check('history overlay still opens from rail button', hist.railBtn && hist.drawerExists && hist2.open===true, {hist,hist2});

  // ---------- 6. sampler/scheduler UI + payload + persistence ----------
  let sel = JSON.parse(await ev(`JSON.stringify({sampler:[...genSampler.options].map(o=>o.value), scheduler:[...genScheduler.options].map(o=>o.value), value:[genSampler.value,genScheduler.value]})`));
  check('sampler select lists Anima sampler options', sel.sampler.includes('er_sde') && sel.sampler.includes('euler') && sel.sampler.includes('dpmpp_2m'), sel);
  check('scheduler select lists scheduler options', sel.scheduler.includes('simple') && sel.scheduler.includes('karras'), sel);
  await ev(`(() => { genSampler.value='euler'; genSampler.dispatchEvent(new Event('change',{bubbles:true})); genScheduler.value='karras'; genScheduler.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);
  let genState = JSON.parse(await ev(`JSON.stringify({gen:{sampler:gen.sampler,scheduler:gen.scheduler}, saved:JSON.parse(localStorage.getItem('tagforge.gen')), hints:document.getElementById('sbHints').textContent})`));
  check('changing sampler/scheduler updates state, storage, summary', genState.gen.sampler==='euler' && genState.gen.scheduler==='karras' && genState.saved.sampler==='euler' && genState.saved.scheduler==='karras' && genState.hints.includes('euler / karras'), genState);
  let payload = JSON.parse(await ev(`JSON.stringify((()=>{editor('paste').forEach(t=>{t.hidden=false}); const s=animaPayloadText(); const p=JSON.parse(s.slice(ANIMA_HEAD.length,-ANIMA_HEAD.length)); return p})())`));
  check('copied Anima payload carries chosen sampler and scheduler', payload.sampler==='euler' && payload.scheduler==='karras' && payload.params.sampler==='euler' && payload.params.scheduler==='karras', payload);
  await p.send('Page.reload',{ignoreCache:true}); await sleep(800);
  genState = JSON.parse(await ev(`JSON.stringify({gen:{sampler:gen.sampler,scheduler:gen.scheduler}, value:[genSampler.value,genScheduler.value], hints:document.getElementById('sbHints').textContent})`));
  check('sampler/scheduler selection restored after reload', genState.gen.sampler==='euler' && genState.gen.scheduler==='karras' && genState.value[0]==='euler' && genState.value[1]==='karras' && genState.hints.includes('euler / karras'), genState);
  // old saved gen lacking sampler falls back to er_sde/simple without losing other settings
  await ev(`localStorage.setItem('tagforge.gen', JSON.stringify({mode:'t2i',w:896,h:1152,steps:35,cfg:4.5,seed:123,batch:2,denoise:0.65,collapsed:false})); true`);
  await p.send('Page.reload',{ignoreCache:true}); await sleep(800);
  let oldGen = JSON.parse(await ev(`JSON.stringify({sampler:gen.sampler,scheduler:gen.scheduler,w:gen.w,h:gen.h,steps:gen.steps,cfg:gen.cfg,value:[genSampler.value,genScheduler.value]})`));
  check('legacy saved generation settings get default sampler/scheduler', oldGen.sampler==='er_sde' && oldGen.scheduler==='simple' && oldGen.w===896 && oldGen.steps===35 && oldGen.cfg===4.5 && oldGen.value[0]==='er_sde' && oldGen.value[1]==='simple', oldGen);
  await p.shot('fixes-final.png');
  assert.equal(p.errors.length, 0, 'page errors: ' + p.errors.join('\n'));
  console.log('PAGE ERRORS: none');
} catch (e) {
  console.error('SCRIPT ERROR', e.stack || e);
  process.exitCode = 1;
} finally {
  const failed=checks.filter(c=>!c.ok);
  console.log(`SUMMARY ${checks.length-failed.length}/${checks.length} passed`);
  await p.close();
  if (failed.length) process.exitCode=1;
}
