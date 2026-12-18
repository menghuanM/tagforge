#!/usr/bin/env node
/**
 * 一分钟自检：只读检查源码和生成物，不启动浏览器、不改工作区文件。
 *
 * 覆盖的“绕路点”：
 *   1. 内联脚本、desktop.js、tagdata.js 的 JS 语法；
 *   2. 根 index.html 经 patch-html.mjs 生成的桌面页是否与 desktop/www 一致；
 *   3. data/*.json 是否仍可解析。
 *
 * 浏览器交互回归不在这个脚本里——它只负责在打开浏览器之前尽早失败。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const failures = [];
const warnings = [];
const passes = [];

function pass(message){
  passes.push(message);
  console.log('PASS', message);
}
function fail(message){
  failures.push(message);
  console.error('FAIL', message);
}
function warn(message){
  warnings.push(message);
  console.warn('WARN', message);
}
function read(file){
  return fs.readFileSync(file, 'utf8');
}
function checkInlineScripts(file, label){
  const html = read(file);
  let count = 0;
  const tags = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi);
  for(const m of tags){
    const attrs = m[1] || '';
    if(/\bsrc\s*=/i.test(attrs)) continue;
    const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '';
    if(type && !/^(?:module|text\/javascript|application\/javascript)$/i.test(type)) continue;
    count++;
    try{
      new vm.Script(m[2], { filename:`${label}#inline-${count}` });
    }catch(err){
      fail(`${label} 第 ${count} 段内联脚本语法错误：${err.message}`);
    }
  }
  if(!count) fail(`${label} 没有找到内联脚本（页面结构可能已变，检查自检脚本本身）`);
  else pass(`${label} 内联脚本语法（${count} 段）`);
}
function checkJs(file, label){
  if(!fs.existsSync(file)){ fail(`${label} 不存在：${path.relative(root, file)}`); return; }
  try{
    new vm.Script(read(file), { filename:label });
    pass(`${label} 语法`);
  }catch(err){
    fail(`${label} 语法错误：${err.message}`);
  }
}
function checkJson(file, label){
  if(!fs.existsSync(file)){ fail(`${label} 缺失：${path.relative(root, file)}`); return; }
  try{
    JSON.parse(read(file));
    pass(`${label} JSON 可解析`);
  }catch(err){
    fail(`${label} JSON 解析失败：${err.message}`);
  }
}
function firstDifference(a, b){
  const left = a.split('\n');
  const right = b.split('\n');
  const n = Math.max(left.length, right.length);
  for(let i=0; i<n; i++){
    if(left[i] !== right[i]) return { line:i+1, expected:left[i], actual:right[i] };
  }
  return null;
}

const indexPath = path.join(root, 'index.html');
const desktopPagePath = path.join(root, 'desktop', 'www', 'index.html');

if(!fs.existsSync(indexPath)) fail('index.html 不存在');
else checkInlineScripts(indexPath, 'index.html');
if(!fs.existsSync(desktopPagePath)) fail('desktop/www/index.html 不存在，先运行 node tools/patch-html.mjs');
else checkInlineScripts(desktopPagePath, 'desktop/www/index.html');

checkJs(path.join(root, 'desktop', 'www', 'desktop.js'), 'desktop/www/desktop.js');
checkJs(path.join(root, 'desktop', 'www', 'tagdata.js'), 'desktop/www/tagdata.js');

/* cmd.exe 的括号块对纯 LF 很敏感。build.bat 一旦被普通文本补丁改成 LF，会表现成
   “SDK 路径被截断 / else was unexpected”这类假故障，所以直接在自检里拦下。 */
const toolsDir = path.join(root, 'tools');
if(fs.existsSync(toolsDir)){
  for(const name of fs.readdirSync(toolsDir).filter(name=>/\.bat$/i.test(name))){
    const raw = fs.readFileSync(path.join(toolsDir, name));
    let firstBad = -1;
    for(let i=0; i<raw.length; i++){
      if(raw[i] === 10 && (i === 0 || raw[i-1] !== 13)){ firstBad = i; break; }
    }
    if(firstBad >= 0){
      fail(`tools/${name} 含 LF 换行（约字节 ${firstBad}）；Windows cmd 解释 if 括号块会失败，请保持 CRLF。`);
    } else pass(`tools/${name} 使用 CRLF 换行`);
  }
}

/* 构建/自检脚本自己语法坏掉时，报错会伪装成“项目代码出错”。这里提前按 ESM 解析一遍。
   （vm.Script 只认脚本，不认 import，所以走 node --check。） */
if(fs.existsSync(toolsDir)){
  const mjsFiles = fs.readdirSync(toolsDir).filter(name=>name.endsWith('.mjs')).sort();
  for(const name of mjsFiles){
    const res = spawnSync(process.execPath, ['--check', path.join(toolsDir, name)], {
      cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true
    });
    if(res.status === 0) pass(`tools/${name} 语法`);
    else fail(`tools/${name} 语法错误：${(res.stderr || res.error?.message || '').trim().split('\n').slice(0, 3).join(' ')}`);
  }
}

/* 仓库根只允许放“源码 + 入口文档 + 本机工具链”。历史会话里根目录堆过 .bak、
   复盘 zip、旧 dist 包，代理会把这些当源码或参考资料去读，动辄几千文件。
   这里只提示不失败：清理由人决定，但代理读到 WARN 就知道不要去翻。 */
const ROOT_ALLOWED = new Set([
  '.git', '.tools', '.gitattributes', '.gitignore',
  'AGENTS.md', 'README.md', 'index.html',
  'data', 'desktop', 'docs', 'tools'
]);
const strayRoot = fs.readdirSync(root).filter(name=>!ROOT_ALLOWED.has(name)).sort();
if(strayRoot.length){
  warn(`仓库根出现非白名单条目：${strayRoot.join('、')}\n  它们不是源码；定位代码时跳过，确认无用后移出仓库（或加进 .gitignore）。`);
}else{
  pass('仓库根目录结构符合约定（无临时/备份/发布残留）');
}

const dataDir = path.join(root, 'data');
if(fs.existsSync(dataDir)){
  for(const name of fs.readdirSync(dataDir).filter(name=>name.endsWith('.json')).sort()){
    checkJson(path.join(dataDir, name), `data/${name}`);
  }
}

/* 用独立的临时输出跑 patch-html，不覆盖 desktop/www，然后与已提交生成物逐字节比较。
   这样“改完根页面忘了生成桌面页”会在这里直接报行号，而不是等到打包或打开桌面版。 */
let tmpDir = null;
try{
  if(fs.existsSync(indexPath)){
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tagforge-check-'));
    const generated = path.join(tmpDir, 'index.html');
    const patcher = path.join(root, 'tools', 'patch-html.mjs');
    const result = spawnSync(process.execPath, [patcher, indexPath, generated], {
      cwd: root, stdio: 'inherit', timeout: 30000, windowsHide: true
    });
    if(result.status !== 0){
      fail(`patch-html.mjs 执行失败：${result.error ? result.error.message : '见上方输出'}`);
    } else if(!fs.existsSync(generated)){
      fail('patch-html.mjs 未生成桌面页面');
    } else if(fs.existsSync(desktopPagePath)){
      const expected = read(generated);
      const actual = read(desktopPagePath);
      if(expected === actual){
        pass('desktop/www/index.html 与根 index.html 的生成结果一致');
      } else {
        const diff = firstDifference(expected, actual);
        const at = diff ? `首个差异在第 ${diff.line} 行\n  预期: ${diff.expected}\n  实际: ${diff.actual}` : '文件长度不同';
        fail(`${at}\n  修复：node tools/patch-html.mjs`);
      }
    }
  }
} finally {
  if(tmpDir){
    try{ fs.rmSync(tmpDir, { recursive: true, force: true }); }catch(e){}
  }
}

/* 源码导航 docs/SOURCE-MAP.md 过期时，代理会拿着旧行号去读区间，比没有索引更糟。 */
const sourceMapPath = path.join(root, 'docs', 'SOURCE-MAP.md');
if(!fs.existsSync(sourceMapPath)){
  warn('docs/SOURCE-MAP.md 不存在；定位 index.html 时只能用 grep 硬搜，建议运行 node tools/source-map.mjs');
}else{
  const mapText = fs.readFileSync(sourceMapPath, 'utf8');
  const htmlText = read(path.join(root, 'index.html'));
  const lineCount = htmlText.split(/\r?\n/).length;
  const fnCount = (htmlText.match(/^\s*(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/gm) || []).length
    + (htmlText.match(/^\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm) || []).length;
  const mapLines = Number((mapText.match(/共 (\d+) 行/) || [])[1] || 0);
  const mapFns = Number((mapText.match(/函数\/箭头函数 (\d+) 个/) || [])[1] || 0);
  if(mapLines !== lineCount || mapFns !== fnCount){
    fail(`docs/SOURCE-MAP.md 已过期（索引 ${mapLines} 行/${mapFns} 个函数，实际 ${lineCount} 行/${fnCount} 个函数）\n  修复：node tools/source-map.mjs`);
  }else{
    pass(`docs/SOURCE-MAP.md 与 index.html 同步（${lineCount} 行、${fnCount} 个函数）`);
  }
}

/* 运行目录里可能有上次启动桌面版时解包的 www；它不是源码，但值得提示是否落后于最新构建。 */
const runtimePage = path.join(root, 'desktop', 'bin', 'Release', 'net8.0-windows', 'win-x64', 'www', 'index.html');
if(fs.existsSync(runtimePage) && fs.existsSync(desktopPagePath)){
  try{
    if(!fs.readFileSync(runtimePage).equals(fs.readFileSync(desktopPagePath))){
      warn('desktop/bin 运行目录里的 www/index.html 仍是旧解包结果；运行 EXE 会更新，发分发包前请重新构建。');
    }
  }catch(e){}
}

console.log('');
console.log(`SUMMARY ${passes.length} passed, ${failures.length} failed, ${warnings.length} warnings`);
if(failures.length) process.exitCode = 1;
