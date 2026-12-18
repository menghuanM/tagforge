#!/usr/bin/env node
/**
 * 侧栏布局回归：拦住「生成参数卡底部多余空白」这一类 flex 分配错误。
 *
 * 背景（2026-12-18）：`.gen-card` 曾写成 `flex:1 1 252px`，被强制拉满侧栏剩余高度，
 * 面板内容到「重绘」就结束了，下面留一大条空区域；`.hist-card` 的 `flex:0 1 ...`
 * 又没接管剩余空间。修复是把 gen-card 改成 `flex:0 0 auto`、hist-card 改成 `flex:1 1 ...`。
 *
 * 同日第二轮（结论）：试过把 hist-card 改成 `flex:0 1 auto; max-height:clamp(120px,40vh,420px)`
 * 让卡片贴内容长高，结果空白被推到侧栏底部背景，用户明确选择「最近编辑撑满剩余空间」，
 * 于是恢复 `flex:1 1 clamp(64px,18vh,220px)`：列表区接管剩余高度、参数卡贴底收尾，
 * 空白留在可滚动的列表区内。记住这个取舍，别再反复横跳。
 *
 * 这个套件把当时的测量固化成断言，以后谁再动侧栏 flex，能立刻发现：
 *   - 参数卡内最后一行内容到底边不得留大空白（blankInsideCard）
 *   - .gen-body 不得出现内部滚动空白/裁切（scrollHeight ≈ clientHeight）
 *   - .tag-side 不得整体溢出（scrollHeight ≈ clientHeight）
 *   - 历史区域必须接管剩余高度（histHeight > 0）
 *   - 参数卡不得再被拉满视口（genCard.h < 55% vh）
 *   - 历史卡（1 条 / 4 条两种现场）必须接管剩余高度，底边贴近参数卡顶边
 *
 * 用法：node tools/verify-ui/verify-layout.mjs
 * 退出码：0 = 通过或跳过（无浏览器）；1 = 断言失败。
 */
import { launch } from './cdp.mjs';

const VIEWPORTS = [[1440, 900], [1280, 720], [1100, 620]];

const probe = `(() => {
  const rect = e => { const b = e.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), h: Math.round(b.height) }; };
  const gc = document.querySelector('#genCard');
  const gb = gc.querySelector('.gen-body');
  const rows = [...gb.children].filter(c => c.offsetHeight);
  const last = rows[rows.length - 1];
  const side = document.querySelector('.tag-side');
  const hist = document.querySelector('.hist-card');
  return {
    vw: innerWidth, vh: innerHeight,
    collapsed: gc.classList.contains('collapsed'),
    genCard: rect(gc),
    lastContentBottom: last ? Math.round(last.getBoundingClientRect().bottom) : null,
    blankInsideCard: last ? Math.round(rect(gc).b - last.getBoundingClientRect().bottom) : null,
    genScrollH: gb.scrollHeight, genClientH: gb.clientHeight,
    histHeight: hist ? rect(hist).h : null,
    histItems: document.querySelectorAll('#histMini .hitem').length,
    histToGenGap: hist ? Math.round(rect(gc).t - rect(hist).b) : null,
    sideOverflow: Math.round(side.scrollHeight - side.clientHeight),
  };
})()`;

const checks = [];
const check = (name, cond, detail = '') => {
  checks.push({ name, passed: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const toggleGen = `(() => { const h = document.querySelector('#genHead'); if (h) h.click(); return 1; })()`;

// 造 n 条历史，复现「最近编辑只有 1 条时被拉满、下面一大条空白」的现场
const injectHist = n => `(() => {
  const mk = i => ({ id: 'layout-probe' + i, ts: Date.now() - i * 3600000, kind: '文生图', count: 10 + i, sig: 'layout-probe-sig-' + i, tags: [] });
  state.history = Array.from({ length: ${n} }, (_, i) => mk(i));
  renderHist();
  return document.querySelectorAll('#histMini .hitem').length;
})()`;

let browserGone = false;
let c = null;
try {
  c = await launch({ width: VIEWPORTS[0][0], height: VIEWPORTS[0][1], port: 9500 });
} catch (e) {
  const msg = String(e && e.message || e);
  if (/BrowserMissing|未找到 Edge\/Chrome/.test(msg)) {
    console.log('SKIP 未找到 Edge/Chrome，可用 TAGFORGE_BROWSER 指定浏览器路径');
    process.exit(0);
  }
  console.log(`FAIL 启动浏览器失败 — ${msg.slice(0, 300)}`);
  process.exit(1);
}
const pageUrl = 'file:///' + c.file.replace(/\\/g, '/');

for (const [w, h] of VIEWPORTS) {
  const tag = `${w}x${h}`;
  const t0 = Date.now();
  try {
    // 三档视口复用同一个浏览器实例：只切 CDP 视口 + 重新加载页面拿到干净状态，
    // 省掉两次冷启动和两次进程树扫描（close 里的 PowerShell 扫描是主要的固定开销）。
    c.errors.length = 0;
    await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await c.send('Page.navigate', { url: pageUrl });
    await c.waitFor(`document.readyState === 'complete' && !!document.querySelector('#genCard')`, 15000, 'panel ready');

    // 展开态
    await c.evalJs(`(() => { const g = document.querySelector('#genCard'); if (g.classList.contains('collapsed')) document.querySelector('#genHead').click(); return 1; })()`);
    await c.waitStable(probe, 3, 150, 10000);
    const open = await c.evalJs(probe);

    check(`${tag} 参数卡展开`, open.collapsed === false);
    check(`${tag} 卡内底部无多余空白`, open.blankInsideCard !== null && open.blankInsideCard <= 24,
      `blankInsideCard=${open.blankInsideCard}px（阈值 24）`);
    check(`${tag} 参数区无内部滚动空白/裁切`, Math.abs(open.genScrollH - open.genClientH) <= 2,
      `scrollH=${open.genScrollH} clientH=${open.genClientH}`);
    check(`${tag} 侧栏无整体溢出`, Math.abs(open.sideOverflow) <= 2, `sideOverflow=${open.sideOverflow}px`);
    check(`${tag} 历史区域接管剩余高度`, open.histHeight > 0, `histHeight=${open.histHeight}px`);
    check(`${tag} 参数卡未被拉满视口`, open.genCard.h < Math.round(open.vh * 0.55),
      `genCard.h=${open.genCard.h}px < ${Math.round(open.vh * 0.55)}px`);

    // 最近编辑卡：接管剩余高度、底边贴住参数卡顶边（用户选定的布局，2026-12-18）
    for (const n of [1, 4]) {
      await c.evalJs(injectHist(n));
      await c.waitStable(probe, 3, 150, 10000);
      const hv = await c.evalJs(probe);
      check(`${tag} 最近编辑注入 ${n} 条`, hv.histItems === n, `histItems=${hv.histItems}`);
      check(`${tag} 最近编辑接管剩余高度（${n} 条）`, hv.histHeight !== null && hv.histHeight > 0,
        `histHeight=${hv.histHeight}px`);
      check(`${tag} 最近编辑底边贴住参数卡（${n} 条）`, hv.histToGenGap !== null && Math.abs(hv.histToGenGap) <= 24,
        `histToGenGap=${hv.histToGenGap}px（阈值 24）`);
      check(`${tag} 侧栏无溢出（${n} 条）`, Math.abs(hv.sideOverflow) <= 2, `sideOverflow=${hv.sideOverflow}px`);
      check(`${tag} 参数卡仍无内嵌空白（${n} 条）`, hv.blankInsideCard !== null && hv.blankInsideCard <= 24,
        `blankInsideCard=${hv.blankInsideCard}px`);
    }
    await c.evalJs(`(() => { state.history = []; renderHist(); return 1; })()`);

    // 折叠态
    await c.evalJs(toggleGen);
    await c.waitStable(probe, 3, 150, 10000);
    const collapsed = await c.evalJs(probe);
    check(`${tag} 参数卡折叠`, collapsed.collapsed === true);
    check(`${tag} 折叠后卡片高度收敛`, collapsed.genCard.h <= 60, `genCard.h=${collapsed.genCard.h}px`);
    check(`${tag} 折叠后历史区域填满`, collapsed.histHeight > 0 && Math.abs(collapsed.sideOverflow) <= 2,
      `histHeight=${collapsed.histHeight}px sideOverflow=${collapsed.sideOverflow}px`);
    check(`${tag} 无页面异常`, c.errors.length === 0, c.errors.join(' | ').slice(0, 200));
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/BrowserMissing|未找到 Edge\/Chrome/.test(msg)) { browserGone = true; break; }
    check(`${tag} 套件执行`, false, msg.slice(0, 300));
  } finally {
    console.log(`⏱ ${tag} 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}
try { await c.close(); } catch {}

const failed = checks.filter(x => !x.passed);
const passed = checks.length - failed.length;
if (browserGone) {
  console.log('SKIP 未找到 Edge/Chrome，可用 TAGFORGE_BROWSER 指定浏览器路径');
  process.exit(0);
}
console.log(`SUMMARY ${passed}/${checks.length} passed`);
if (failed.length) {
  for (const f of failed) console.log('  ✗', f.name);
  process.exit(1);
}
console.log('LAYOUT: 侧栏无多余空白');
