# TagForge

本地、离线的提示词（tag）编辑器，面向 AI 绘图工作流。同一套界面有两种形态：

- **单文件 Web 应用**：直接双击根目录 `index.html` 即可使用，无服务器、无依赖。
- **Windows 桌面版**：`desktop/` 下的 WinForms 外壳，用 WebView2 承载同一套前端，并额外提供 EXE 级能力（本地图片读取、拖放取真实路径、WD14 Tagger 反推、模型自动下载）。

所有数据（词库、译名、历史、设置）默认只存在本机，不依赖任何在线服务。

## 功能概览

- 标签分类浏览、搜索、自动补全、中文译名（含分词组合兜底）
- 提示词解析 / 规范化 / 去重 / 排序，支持权重与 BREAK 等语法
- 词库导入导出：`taglib` / `danbooru` / `combo` 三种 JSON 与 CSV 格式互转，见 [`docs/LEXICON-API.md`](docs/LEXICON-API.md)
- 在线翻译（可选）：免费机翻 MyMemory / Google 自动回退，或兼容 OpenAI 的 AI 接口；API Key 仅保存在浏览器 `localStorage`，不上传任何服务器
- 桌面版：图片库管理、EXIF 元数据读写、WD14 Tagger 反推打标

## 目录结构

```
tagforge/
├─ AGENTS.md                 维护指南 / AI 阅读入口（改代码前先读）
├─ index.html                单文件 Web 版（内联全部 CSS/JS，前端源码主体）
├─ data/                     词库源数据（构建输入）
│  ├─ taglib.json            分类 + 二级分组 + 标签 + 中文
│  ├─ danbooru.json          扁平全量表（约 1.2 万条，按热度排序）
│  └─ zh_extra.json          短语 / 单词补译表
├─ desktop/                  WinForms 桌面壳
│  ├─ TagForge.csproj        net8.0-windows，WinExe，自包含 win-x64
│  ├─ Program.cs / MainForm.cs / Native.cs / AppInfo.cs / ImageMeta.cs / WdTagger.cs
│  ├─ app.manifest           高 DPI 与权限声明
│  ├─ assets/icon.ico
│  └─ www/                   随程序内嵌的前端资源
│     ├─ desktop.css         桌面版样式增量
│     ├─ desktop.js          桌面版逻辑（宿主桥接、拖放、图片库）
│     ├─ index.html          由 tools/patch-html.mjs 生成（勿手改）
│     └─ tagdata.js          由 tools/build-tagdata.mjs 生成（勿手改）
├─ tools/                    构建、自检、检索与验证入口
│  ├─ build.bat              一键构建桌面版（CRLF，勿改换行）
│  ├─ check-project.mjs      一分钟只读自检：语法 / 生成物同步 / 目录约定
│  ├─ grep.mjs               源码检索（默认排除生成物与产物）
│  ├─ source-map.mjs         生成 docs/SOURCE-MAP.md 索引
│  ├─ patch-html.mjs         根 index.html → desktop/www/index.html
│  ├─ build-tagdata.mjs      data/*.json → desktop/www/tagdata.js
│  ├─ fetch-danbooru.mjs     Danbooru 公开 API 抓取模板
│  ├─ make-icon.mjs          生成 ico
│  ├─ verify-ui/             浏览器交互回归（cdp.mjs + 四个套件）
│  └─ shot/                  截图小工具（C#）
├─ docs/
│  ├─ SOURCE-MAP.md          index.html 的函数 / 常量 / DOM id 行号索引（生成）
│  └─ LEXICON-API.md         词库数据接口与导入导出规范
└─ .tools/                   本机工具链：dotnet SDK、NuGet 缓存、离线包（不入库）
```

## 构建

开发前先读 [`AGENTS.md`](AGENTS.md)：它记录了根页面 / 生成物的边界、译名清空状态的唯一来源，以及容易重复返工的区域。

### Web 版

无需构建。用浏览器打开根目录 `index.html` 即可。

### 桌面版

前置：Windows x64、Node.js（用于跑 `tools/*.mjs`）、.NET 8 SDK。

```bat
tools\build.bat
```

`build.bat` 做两件事：

1. 调用 `node tools/patch-html.mjs`，把根 `index.html` 打上桌面版补丁（注入 `desktop.css`、`desktop.js`、`tagdata.js` 引用，以及若干桌面专属分支），输出 `desktop/www/index.html`；
2. 用本地 NuGet 缓存还原依赖，再执行 `dotnet publish -c Release`，产物位于
   `desktop\bin\Release\net8.0-windows\win-x64\TagForge.exe`。

脚本默认使用仓库内 `.tools\dotnet\dotnet.exe`（本地便携 SDK）与 `.tools\nuget`（本地包缓存），可用环境变量 `TAGFORGE_NODE` 指定 Node 路径。若你没有 `.tools` 目录，把 `build.bat` 里的 `SDK` / `NUGET_PACKAGES` 改成本机 `dotnet` 与默认缓存路径即可。

只改前端时，不必每次启动浏览器。先跑快速自检：

```bat
node tools\check-project.mjs
```

它会检查根页面、桌面生成页、`desktop.js`、`tagdata.js` 和词库 JSON 的语法，并在临时目录重新生成桌面页，逐字节确认 `desktop/www/index.html` 没有忘记更新；同时检查 `tools/*.mjs` 与 `build.bat` 换行、`docs/SOURCE-MAP.md` 是否过期、仓库根有没有混进临时产物。

定位代码时用统一的检索入口，它默认跳过生成物和构建产物：

```bat
node tools\grep.mjs setCustomZh
node tools\grep.mjs genSampler --ctx 2
node tools\grep.mjs <关键词> --files
```

### 重新生成词库

```bat
node tools\build-tagdata.mjs
```

把 `data/taglib.json`、`data/danbooru.json`、`data/zh_extra.json` 合并压缩为 `desktop/www/tagdata.js`（`window.TF_TAGDATA`）。脚本还会读取 `data/history.json` 取最近 40 条作为演示历史；该文件含个人使用记录，已被 `.gitignore` 排除，缺失时请自行创建一个内容为 `[]` 的文件，或删掉脚本中对应的 `readJSON` 调用。

### 抓取新词表

```bat
node tools\fetch-danbooru.mjs --limit 20000 --out data\danbooru-20261213.json
```

走 Danbooru 公开只读接口，默认 1 秒/请求限速。产出文件可直接被编辑器「导入 Danbooru」吃下，格式见 `docs/LEXICON-API.md`。

## 桌面版依赖

| 依赖 | 版本 | 用途 |
|---|---|---|
| .NET | `net8.0-windows` | 目标框架，`SelfContained` + `PublishSingleFile` |
| Microsoft.WebView2 | 1.0.2903.40 | 承载前端页面，提供宿主桥接与拖放取真实路径 |
| Microsoft.ML.OnnxRuntime | 1.20.1 | 运行 WD14 Tagger ONNX 模型做图像反推 |

运行时需要本机安装 WebView2 Runtime（Windows 11 已内置）。WD14 模型首次使用时会自动探测本机 ComfyUI 模型目录并支持按需下载。

## 数据存放位置

桌面版默认把运行期数据写在 exe 同级目录（`www/`、`images/`、`settings.json`）；可用环境变量覆盖：

```bat
set TAGFORGE_DATA_DIR=D:\TagForgeData
```

Web 版全部存在浏览器 `localStorage`（`tagforge.danbooru`、`tagforge.cats`、`tagforge.translate`、`tagforge.customZh` 等），键名含义见 `docs/LEXICON-API.md`。

## 数据来源与致谢

内置词库的分类结构、初始标签与中文译名，来源于开源项目 **WeiLin-Comfyui-Tools**：

- 上游：<https://github.com/weilin9999/WeiLin-Comfyui-Tools>
- 许可：**GNU GPL-2.0**
- 本项目仅将其 SQLite 词库转换为 `data/taglib.json`、`data/danbooru.json` 作为**词库数据来源**，**未随本仓库分发上游源码**；上游完整代码请见上述仓库，并遵循其 GPL-2.0 条款。
- 标签英文名本身来自 [Danbooru](https://danbooru.donmai.us) 公开标签体系；缺失的中文译名由本项目补充（`zh_extra.json` 与编辑器内手工译名）。

如果你要再分发本项目并包含上述词库数据，请自行评估并遵守 GPL-2.0 的相应义务。

## 许可

本仓库暂未附带 `LICENSE` 文件。开源前请按你的分发方式补齐（若沿用上游词库数据，需选择 GPL-2.0 兼容许可），并同步更新本节。

> AI生成
