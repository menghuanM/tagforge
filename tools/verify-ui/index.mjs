#!/usr/bin/env node
/**
 * 一条命令跑完前端交互回归：node tools/verify-ui/index.mjs
 *
 * 存在原因：历史会话里每个修复都现场新造一个 CDP 脚本，脚本目录写在工作区，
 * 每次启动无头浏览器都要申请 danger-full-access，62 次审批全部耗在同一件事上。
 * 现在：
 *   - 脚本入库，不需要重新发明；
 *   - 浏览器 profile / 截图 / 中间产物都落在 os.tmpdir()，不写工作区；
 *   - 没有 Edge/Chrome 时输出 SKIP（退出码 0），而不是伪装成功能回归失败。
 *
 * 用法：
 *   node tools/verify-ui/index.mjs                 # 全部
 *   node tools/verify-ui/index.mjs --only fixes    # 只跑六项修复回归
 *   node tools/verify-ui/index.mjs --only desktop  # 只跑桌面页清空译名
 *   node tools/verify-ui/index.mjs --only zh       # 只跑中文显示回归
 *   node tools/verify-ui/index.mjs --only layout   # 只跑侧栏布局回归
 *
 * 退出码：0 = 全部通过或跳过；1 = 有脚本失败。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const here = import.meta.dirname;

const SUITES = [
  {
    key: 'fixes',
    file: 'verify-fixes.mjs',
    label: '六项前端修复回归（拖动滚动 / 分类排序 / 译名清空 / 队列删除 / 历史按钮 / 采样器）',
    needsBrowser: true,
  },
  {
    key: 'desktop',
    file: 'verify-desktop-clear.mjs',
    label: '桌面生成页清空译名（真实内置词库）',
    needsBrowser: true,
  },
  {
    key: 'zh',
    file: 'verify-zh.mjs',
    label: '中文显示回归',
    needsBrowser: true,
  },
  {
    key: 'translate',
    file: 'verify-translate-fallback.mjs',
    label: '免费翻译回退与设置保存（额度用尽 / 自动切换 / 邮箱参数 / 完成即保存）',
    needsBrowser: true,
  },
  {
    key: 'layout',
    file: 'verify-layout.mjs',
    label: '侧栏布局（参数卡底部空白 / 折叠态 / 三档视口）',
    needsBrowser: true,
  },
];

const argv = process.argv.slice(2);
const onlyIdx = argv.indexOf('--only');
const only = onlyIdx >= 0 ? (argv[onlyIdx + 1] || '').split(',').map(s => s.trim()).filter(Boolean) : null;
const suites = only ? SUITES.filter(s => only.includes(s.key)) : SUITES;

if (!suites.length) {
  console.error(`没有匹配的套件。可用：${SUITES.map(s => s.key).join(', ')}`);
  process.exit(1);
}

const results = [];
for (const s of suites) {
  const started = Date.now();
  console.log(`\n=== ${s.key} :: ${s.label} ===`);
  const r = spawnSync(process.execPath, [path.join(here, s.file)], {
    cwd: path.resolve(here, '..', '..'),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15 * 60 * 1000,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  process.stdout.write(out);

  const skipped = /未找到 Edge\/Chrome|BrowserMissing/.test(out);
  const failedChecks = (out.match(/^FAIL /gm) || []).length;
  const summaryLine = out.match(/SUMMARY (\d+)\/(\d+) passed/);
  const checksLine = out.match(/checks: (\d+), failed: (\d+)/);
  const passedChecks = summaryLine
    ? Number(summaryLine[1])
    : checksLine ? Number(checksLine[1]) - Number(checksLine[2]) : (out.match(/^PASS /gm) || []).length;
  const totalFailed = summaryLine
    ? Number(summaryLine[2]) - Number(summaryLine[1])
    : checksLine ? Number(checksLine[2]) : failedChecks;
  const status = skipped ? 'SKIP' : (r.status === 0 ? 'PASS' : 'FAIL');
  results.push({ key: s.key, status, passedChecks, failedChecks: totalFailed, ms: Date.now() - started });
  // 给上一个无头浏览器留出退出时间，避免端口和磁盘还在收尾时启动下一个套件。
  await new Promise(res => setTimeout(res, 800));
}

console.log('\n=== 汇总 ===');
for (const r of results) {
  console.log(`${r.status.padEnd(4)} ${r.key.padEnd(8)} PASS=${r.passedChecks} FAIL=${r.failedChecks} ${(r.ms / 1000).toFixed(1)}s`);
}
const failed = results.filter(r => r.status === 'FAIL');
if (failed.length) {
  console.error(`\n有 ${failed.length} 个套件失败：${failed.map(r => r.key).join(', ')}`);
  console.error('先看上面的 FAIL 行和 SUMMARY 行，再决定改代码还是改断言；不要重装 SDK、不要重建整套脚本。');
  process.exit(1);
}
const skippedAll = results.every(r => r.status === 'SKIP');
if (skippedAll) {
  console.log('\n全部跳过：本机没有 Edge/Chrome。设置 TAGFORGE_BROWSER 指向浏览器可执行文件后可再跑。');
} else {
  console.log('\n全部通过。');
}
