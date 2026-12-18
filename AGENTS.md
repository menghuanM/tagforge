# TagForge 维护指南

这份文件给自动化编码代理和后来维护者看的。目标不是规定代码风格，而是减少重复排查、误改生成物和无效回归。

## 零、仓库边界（先读这一节）

仓库根**只允许**这 11 个条目。看到别的，一律当作噪音，不要读、不要 grep、不要基于它下结论——先按第六节清单提示清理：

```
.git/  .tools/  .gitattributes  .gitignore  AGENTS.md  README.md
index.html  data/  desktop/  docs/  tools/
```

| 路径 | 角色 | 读 | 改 | 说明 |
|---|---|---|---|---|
| `AGENTS.md` | 本文件，唯一维护入口 | 是 | 是 | 规则有变化才改 |
| `README.md` | 对外说明 | 是 | 是 | 功能/构建方式变化才改 |
| `index.html` | Web 版唯一源码 | **按区间读** | **是** | 40 万字符、8140 行，禁止整文件读/打印 |
| `data/*.json` | 词库源数据 | 按需 | 是 | 体积大，只在验证词库时读 |
| `desktop/*.cs`、`TagForge.csproj`、`app.manifest` | 桌面壳源码 | 是 | 是 | 与前端契约相关时读 |
| `desktop/www/desktop.js`、`desktop.css` | 桌面前端逻辑/样式 | 是 | 是 | |
| `desktop/www/index.html`、`tagdata.js` | **生成物** | 否 | **否** | 分别由 `patch-html.mjs`、`build-tagdata.mjs` 生成 |
| `desktop/bin/`、`desktop/obj/` | 构建产物 | 否 | 否 | 未跟踪，可随时重建 |
| `docs/SOURCE-MAP.md` | `index.html` 的符号索引 | **是** | 否 | 由 `tools/source-map.mjs` 生成 |
| `docs/LEXICON-API.md` | 词库/译名接口与存储规范 | 是 | 是 | 存储语义变化时改 |
| `tools/` | 构建、自检、验证入口 | 是 | 是 | 见第五节 |
| `.tools/` | 本机工具链（dotnet SDK / NuGet 缓存 / 离线包） | 否 | 否 | 不是源码，不要在里面找实现 |

**已移出仓库**（不在本仓库，别再搜）：`weilin-comfyui-tools/`（第三方 GPL 词库参考副本）、`dist/`（旧发布包）、`dsh-session-*.zip`（会话复盘素材）。需要时到 `E:\projectsdata\_tagforge-archive\20261218\` 取。`.bak/` 历史备份已清理。

### 检索纪律

```powershell
node tools/grep.mjs setCustomZh            # 默认只搜手改源码，生成物/产物已排除
node tools/grep.mjs genSampler --ctx 2     # 带上下文
node tools/grep.mjs <pattern> --files      # 只看命中文件与条数
```

- **不要** `Select-String -Path *.html -Recurse`、不要对仓库根跑全量递归搜索：`index.html` + `desktop/www/index.html` + `tagdata.js` 合计约 150 万字符，命中会被生成物淹没，这正是历史会话反复整文件读 HTML 的起点。
- 需要搜生成页时显式加 `--generated`，需要搜词库时加 `--data`。
- 定位函数先查 `docs/SOURCE-MAP.md` 拿行号，再用 read 的 `offset`/`limit` 读几十行。

### 临时文件纪律

- 脚本、截图、验证产物、诊断快照一律写到系统临时目录（`%TEMP%` 或 `node:os.tmpdir()`），**不要**在仓库根或 `.tools/` 下新建目录。
- `tools/verify-ui/` 已经这样做了；别为了“方便”在仓库里建 `*-verification/`、`*-shots/`、`edgeprofile*`、`out.txt`、`*.log`。
- 一次性验证脚本要么并入 `tools/verify-ui/` 并登记进 `SUITES`，要么用完就删；不要留在 `.tools/` 里变成“看起来像入口”的历史副本。

## 一、先确认改哪里

| 路径 | 角色 | 是否手改 |
|---|---|---|
| `index.html` | Web 版唯一源码，内联全部 HTML/CSS/JS | **是** |
| `desktop/www/desktop.js` | 桌面壳专用的前端逻辑 | **是** |
| `desktop/www/index.html` | 由 `tools/patch-html.mjs` 从根 `index.html` 生成 | **否** |
| `desktop/www/tagdata.js` | 由 `tools/build-tagdata.mjs` 从 `data/*.json` 生成 | **否** |
| `desktop/bin/`、`desktop/obj/` | 本机构建产物，已在 `.gitignore` 中 | **否** |
| `data/*.json` | 词库源数据 | **是**，除非只是验证，避免重写 |
| `.tools/` | 本机 dotnet SDK / NuGet 缓存 / 离线包，**只服务构建**（见第零节） | **否** |

编辑前端时先改根 `index.html`。改完后必须运行：

```powershell
node tools/patch-html.mjs
node tools/check-project.mjs
```

`check-project.mjs` 会在临时目录里重新生成一份桌面页，逐字节和 `desktop/www/index.html` 比较，并检查内联脚本、`desktop.js`、`tagdata.js`、`data/*.json` 语法、`tools/build.bat` 换行和 `docs/SOURCE-MAP.md` 是否过期。它不改工作区文件，是打开浏览器前最快的一道检查。

### 读 40 万字符的 `index.html` 怎么读

`index.html` 约 8000 行、40 万字节，内联了全部 HTML/CSS/JS。历史会话里最常见的浪费就是 `Get-Content index.html` / `Select-String` 反复整文件输出（331 次 + 320 次），上下文被压缩两轮。

- **先查索引**：`docs/SOURCE-MAP.md` 由 `node tools/source-map.mjs` 生成，含函数行号、全大写常量行号、分节行号、DOM id 清单。
- **再读区间**：拿到行号后用 read 工具 `offset` / `limit` 只读需要的那几十行，不要整文件读、不要整文件打印到终端。
- **查调用关系**：用 grep 搜函数名，而不是把文件内容输出一遍。
- 改过 `index.html` 后（增删函数）运行 `node tools/source-map.mjs` 刷新索引；`check-project.mjs` 会拦住过期索引。

## 二、最短开发闭环

1. 先用一句话复述用户要的**最终可见行为**。需求里出现“留空”“清空”“不能……”这类双重语义时，先确认语义，不要先写拦截逻辑。
2. 用 `docs/SOURCE-MAP.md` 里的行号 + read 的区间读取定位函数，而不是对 40 万字符的单文件反复整文件搜索。先找 `zhOf`、`libRowZh`、`renderMgTags`、`serializeTags` 之类的入口，再顺着调用链往下看。
3. 只改根源码，不在 `desktop/www/index.html` 或 `desktop/bin/**/www` 里补丁式修改。
4. 先写一个最小验证（页面状态 / 函数返回值 / 单次真实点击），确认核心语义，再写全量回归。
5. 运行 `node tools/check-project.mjs`。
6. 涉及桌面前端时重新构建：

   ```powershell
   tools\build.bat
   ```

7. 构建后检查 `desktop/bin/Release/net8.0-windows/win-x64/TagForge.exe` 和 `TagForge.dll` 的时间戳。`desktop/bin/**/www` 是运行时解包目录，通常要等 EXE 启动后才会更新，不是构建失败。
8. 最后再更新文档和汇报产物。

## 三、这个项目最容易绕路的区域

### 1. 译名状态

译名不是单字段，而是六个来源叠加：

| 来源 | 持久化位置 | 作用 |
|---|---|---|
| `CUSTOM_ZH` | `tagforge.customZh` | 用户手填的非空译名，优先级最高 |
| `ZH_CLEAR` | `tagforge.zhClear` | 用户明确保存为空的标签（否定状态） |
| `ZH_LOCK` | `tagforge.zhLock` | 跳过自动翻译、保持英文 |
| `AI_ZH` | `tagforge.translate.cache` | 在线翻译缓存 |
| `DMAP` / `DICT` | 词库运行时 | 内置词表 / 导入词表自带的中文 |
| 编辑项 `t.zh` | `tagforge.editors*`、历史 | 旧编辑数据，必须服从上面的状态 |

所有显示路径都应通过统一的读取函数：`zhOf`（标签）、`dictZhOf`（词表记录）、`libRowZh`（词库卡片）、`pickZh` / `ourTranslations`（导出）。不要再直接读 `d.zh` 或 `t.zh` 来决定显示，否则清空状态一定会漏。

**写规则：**

- 非空译名只通过 `setCustomZh(name, zh)` 写。它会同时更新自定义表、持久化 AI 缓存，并移除清空标记。
- 保存空译名必须调用 `setCustomZh(name, '')`，不能走原来的 `if(newZh) setCustomZh(...)` 分支。后者正是“删掉中文又回来”的根因。
- 清空后必须同步编辑器里的 `t.zh = ''`；`loadZhClear()` 要在 `loadTranslate()` 之前调用。
- 自动翻译不得回填清空项。只有用户右键显式“翻译成中文”时才允许 `force` 解除清空标记；这是有意的例外。
- 导出必须经过 `pickZh` / `ourTranslations`；CSV 只是导出结果，不要单独再查 `DMAP.zh`。

相关调用链：

- 显示：`zhOf` / `libRowZh` / `dictZhOf`
- 编辑保存：`editLibTag` / `editLibZh` → `setCustomZh`
- 启动：`loadCustomZh` → `loadZhLock` → `loadZhClear` → `loadTranslate`
- 旧数据清洗：`normalizeStoredTags` / `sanitizeEditorZh`
- 导出：`buildTaglibExport` / `buildDanbooruExport` / `buildComboExport`

清空语义的完整状态表在 `docs/LEXICON-API.md` 的“存储位置”一节。

### 2. 根页面 / 桌面页

根页面和桌面页不是逐字节相同：桌面页会注入 `desktop.css`、`tagdata.js`、`desktop.js` 以及若干桌面分支。不要直接 diff 两份文件后手工同步；用生成脚本。改 `tools/patch-html.mjs` 后要同时检查根页面和桌面生成页。

### 3. 图片队列

删除队列图片会同时清理 `IMAGES`、`state.editors[id]`、`window.TAG_CACHE[id]` 和宿主 tagcache，但不删除磁盘原图。`desktop/www/desktop.js` 必须暴露 `window.saveEditors`，否则删除后只保存在内存，重开就会回来。

### 4. 两类历史入口

侧栏 `#historyBtn` / `#openHistory` 是有效入口；编辑器工具栏里旧的 `#historyBtn2` 已删除。不要再把它加回来。

### 5. Windows 批处理换行

`tools/build.bat` 必须保持 CRLF。它被普通补丁改成纯 LF 后，`cmd.exe` 会错误解析带括号的 `if` 块，现象像“dotnet 路径被截断”或 `else was unexpected`，并不是 SDK 坏掉。仓库的 `.gitattributes` 已约定 `*.bat text eol=crlf`，`tools/check-project.mjs` 也会检查；不要在自检报错时去重装 .NET。

`build.bat` 现在的行为，遇到失败时按顺序对照，不要重复手搓命令：

1. 先用仓库内离线缓存 restore（`-r win-x64`），不完整时自动回退正常源。
2. publish 失败且日志里出现 `NETSDK1112`（缺 `Microsoft.NETCore.App.Runtime.win-x64`）时，自动从正常源补一次 RID 运行时包并重试 publish；这类错误不是 SDK 损坏。
3. publish 输出写在 `.tools\tmp\build-publish.log`，失败先看这份日志，不要再把整条 publish 命令重跑一遍。
4. 构建立刻校验 `desktop\bin\Release\net8.0-windows\win-x64\TagForge.exe` 存在并打印时间戳；报告“构建成功”前必须确认时间戳是本次的。

## 四、跨仓库边界：采样器与 Anima

采样器、调度器（scheduler）、出图参数这些**能力不在本仓库**，消费端和清单在兄弟项目：

| 项目 | 路径 | 职责 |
|---|---|---|
| TagForge（本仓库） | `E:\projectsdata\tagforge` | 选择 UI、`tagforge.gen` 持久化、`animaPayloadText()` 生成的 payload 字段 |
| comfyui-anima-ui-lab | `E:\projectsdata\comfyui-anima-ui-lab` | Anima 面板与采样器/Scheduler 选项清单、payload 消费端 |

- 涉及“采样器 / scheduler / Anima / 共享绘图模式”的需求：先在本仓库 grep `genSampler`、`genScheduler`、`animaPayloadText` 确认前端契约，再去伴侣项目看消费端。
- 不要在本仓库的备份目录、旧 HTML 快照、`*.log` 里穷举搜索采样器——那里从来没有实现。历史会话为此花掉约 30 分钟。`weilin-comfyui-tools/` 已移出仓库（`E:\projectsdata\_tagforge-archive\20261218\`），只在需要追溯词库来源时去那里看，不要在本仓库找。
- 修改伴侣项目属于工作区外改动，要在汇报里单独说明改了什么、为什么必须改在那里。
- 相关文件：`panel_tagforge.py`、`panel_colab_tagforge.py`（伴侣项目侧）。

## 五、验证资源

先跑：

```powershell
node tools/check-project.mjs
```

浏览器交互回归已经入库，按改动范围分层跑，**不要每次都直接上全量**：

```powershell
node tools/verify-ui/index.mjs                # 全部：fixes + desktop + zh + layout，约 2.5 分钟（原 5.5 分钟）
node tools/verify-ui/index.mjs --only layout  # 侧栏布局（60 项断言，三档视口 + 展开/折叠），约 20 秒
node tools/verify-ui/index.mjs --only fixes   # 六项前端修复（62 项断言），约 70 秒
node tools/verify-ui/index.mjs --only desktop # 桌面生成页清空译名（8 项断言），约 25 秒
node tools/verify-ui/index.mjs --only zh      # 中文显示回归（43 项断言），约 32 秒
node tools/verify-ui/index.mjs --only translate # 免费翻译回退与设置保存（额度用尽 / 自动切换 / 邮箱参数 / 完成即保存），约 10 秒
```

分层规则（2026-12-18 定，起因：「改一下 UI 却要等六分钟」）：

| 改动类型 | 跑什么 | 耗时量级 |
| --- | --- | --- |
| 只动 CSS / 布局常量 | `check-project.mjs` + `--only layout` | 秒级 + 20 秒 |
| 动翻译 / 清空译名逻辑 | `check-project.mjs` + `--only zh,translate,desktop` | 1 分半 |
| 动拖动 / 排序 / 队列 / 历史 / 采样器 | `--only fixes` | 70 秒 |
| 跨模块、提交前、发版前 | 全量 | 2.5 分钟 |

- 只有改到 `index.html` 里的脚本语义时才需要 `--only fixes`；纯布局调整跑全量属于浪费，别再把全量当默认动作。
- 三档视口共用同一个浏览器实例（`Emulation.setDeviceMetricsOverride` + 重新导航拿干净状态），`close` 走 CDP `Browser.close` 优雅退出后再扫描确认，因此单套件固定开销从约 25 秒降到约 7 秒；不要为了「稳」改回每档视口独立启动浏览器。
- 浏览器 profile、截图、中间产物都建在系统临时目录，**不写工作区**，因此不需要 `danger-full-access`。不要再为“在 `.tools/` 建 Edge 临时目录”申请提权。
- 没有 Edge/Chrome 时输出 `SKIP`、退出码 0；可用 `TAGFORGE_BROWSER=<可执行文件>` 指定浏览器。
- 改动涉及新的交互路径时，在本目录新增 `verify-*.mjs` 并在 `index.mjs` 的 `SUITES` 里登记，不要另起一套脚本目录。
- `.tools/` 里的历史验证脚本（旧 `fix-verify/`、`verify-zh.mjs`、`verify-translate.mjs`、`verify-category-click.mjs`、`wd-*`、`shot-*` 等）已于 2026-12-18 清理，不要再去找它们，也不要把它们当成当前入口。

**已知基线噪声：**

- `tools/check-project.mjs` 若提示 `desktop/bin/.../www/index.html` 过期，只是运行时解包目录旧了；重新启动 EXE 或重新构建即可检测，不影响 `desktop/www` 源生成物。
- 旧的 prompt 检查（`verify-prompt.mjs` / `collect-prompt-checks.mjs`）在已被清理的 `.tools/` 里，现有 `SUITES` 不包括它；需要恢复时从 `E:\projectsdata\_tagforge-archive\` 之外的 git 历史或会话记录里取，不要凭空重写断言。

## 六、提交前检查清单

- [ ] 改的是 `index.html` / `desktop/www/desktop.js` / `data/*.json`，没有直接改生成页
- [ ] 运行过 `node tools/patch-html.mjs`
- [ ] 运行过 `node tools/check-project.mjs`，无 FAIL
- [ ] 运行过 `node tools/verify-ui/index.mjs`（至少相关套件），无 FAIL
- [ ] 增删过函数后运行过 `node tools/source-map.mjs`
- [ ] 译名变更覆盖“正常显示 / 清空 / 重载 / 导出”四个场景
- [ ] 需要交付桌面版时运行过 `tools\build.bat`
- [ ] 没有把 `.tools`、`desktop/bin` 的旧产物当成源码
- [ ] 仓库根没有新增非白名单文件，没有遗留临时脚本、截图、日志（`check-project.mjs` 会 WARN）

> AI生成
