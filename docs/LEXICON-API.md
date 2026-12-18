# 词库数据接口（TagForge v1）

> 目标：内置词库随程序发布；Danbooru 词表可以持续更新（导入别人抓好的文件），
> 我们自己翻译的中文与完整标签表可以随时导出、备份、迁移。
> 全程本地、离线，不依赖任何在线服务。

---

## 1. 三个文件，各管一件事

| 文件 | 内容 | 用途 |
|---|---|---|
| `taglib-YYYYMMDD-HHMM.json` | 分类 + 二级分组 + 标签 + 中文 | 结构备份，按分类浏览 |
| `danbooru-YYYYMMDD-HHMM.json` | 扁平全量表（1.2 万+ 条）+ 中文 + 译名来源 | 完整词表备份、增量合并 |
| `combo-YYYYMMDD-HHMM.json` | 翻译后比对 Danbooru 不存在的英文原文 + 中文（如 `detailed five fingers`） | 组合描述词（Danbooru 里没有的新词）集中校对 |

三个文件可以分别导出，也可以勾选「两种都要」同时导出 JSON 与 CSV。

`combo` 格式：`{"format":"tagforge.combo","v":1,"count":N,"tags":[{"n":"detailed five fingers","zh":"五个手指细节","zhSrc":"ours","origin":"translated-extra"}]}`。规则：点「翻译」后把英文原文与 Danbooru 原始词表比对，**不存在**才收进 combo 并附中文；**存在**则中文直接挂在 Danbooru 词条上（danbooru 文件里），不进 combo。`origin` 固定为 `translated-extra`。

---

## 2. 格式定义

### 2.1 taglib

```json
{
  "format": "tagforge.taglib",
  "v": 1,
  "createdAt": "2026-12-10T03:50:00.000Z",
  "source": "builtin+user",
  "groups": [
    {
      "key": "cloth",
      "label": "服饰",
      "tags": [
        { "n": "serafuku", "zh": "水手服" },
        { "n": "school uniform", "zh": "校服" }
      ]
    }
  ]
}
```

- `key` 是程序内部使用的分类标识，**不要改**
- `label` 是显示名，可以随意改
- `n` 是标签名，已规范化（小写、下划线转空格）；导出时保持原样，导入时自动规范化
- `zh` 可省略（表示无译名）

CSV 版（`taglib-*.csv`）：

```
categoryKey,categoryLabel,tag,zh
cloth,服饰,serafuku,水手服
```

### 2.2 danbooru

```json
{
  "format": "tagforge.danbooru",
  "v": 1,
  "createdAt": "2026-12-10T03:50:00.000Z",
  "source": "danbooru",
  "count": 12000,
  "tags": [
    { "n": "1girl", "zh": "一个女孩", "hot": 5975112, "zhSrc": "builtin" },
    { "n": "extremely detailed", "zh": "极其细致", "zhSrc": "ours" }
  ]
}
```

- `hot` 是 Danbooru 热度（帖子数），用于分类排序；可省略（按 0 处理）
- `zhSrc`：`ours` = 我们自己翻译的（在线翻译或手工修改），`builtin` = 内置译名
  - **导出时 `ours` 优先于 `builtin`**，这是「我们自己的翻译」的落地方式
- CSV 版（`danbooru-*.csv`）：`tag,zh,zhSource,hot`

---

## 3. 导入：接受什么

「导入 Danbooru」对话框同时接受 **JSON 与 CSV**，并自动识别这几种写法：

| 形式 | 示例 |
|---|---|
| 标准格式 | `{"format":"tagforge.danbooru","tags":[{"n":"...","zh":"..."}]}` |
| 裸数组（对象） | `[{"n":"1girl","zh":"一个女孩","hot":100}]` |
| 裸数组（字符串） | `["1girl","1boy"]` |
| 键值映射 | `{"1girl":"一个女孩","1boy":"一个男孩"}` |
| taglib 分组 | `{"format":"tagforge.taglib","groups":[...]}` |
| CSV 带表头 | `tag,zh,hot` 或 `zh`/`cn`/`中文`/`tag`/`name` 等别名 |
| CSV 无表头 | `1girl,一个女孩,100`（第一列=标签，第二列=中文） |
| TSV | 同上，自动检测制表符分隔 |

字段别名：`n` / `tag` / `name`，`zh` / `zh_CN` / `cn`，`hot` / `count` / `posts`。

**解析失败会显示具体错误，不会写入任何数据。**

---

## 4. 合并策略

导入时有三档，默认是「只补空译名」：

| 策略 | 行为 |
|---|---|
| `fill`（默认） | 已有中文的条目不覆盖，只给缺译名的补上 |
| `ours` | 保留我们自己的译名，只追加新标签 |
| `overwrite` | 用导入文件的译名覆盖同名条目 |

另外有「同时刷新分类列表」开关：打开时，新标签按热度补进「人物」分类，**单次最多补 200 条**，避免分类被撑爆。

导入完成后会记录来源信息（`tagforge.danbooru.meta`），导出对话框里能看到「上次导入时间 / 新增条数」。

---

## 5. 存储位置

| localStorage key | 内容 |
|---|---|
| `tagforge.danbooru` | 导入后的完整词表（含译名），存在时优先于内置表 |
| `tagforge.danbooru.meta` | 最近一次导入的时间与统计 |
| `tagforge.cats` | 分类栏的增删改动 |
| `tagforge.translate` | `{cfg, cache}`，在线翻译配置与译名缓存（`ours` 的来源之一）。`cfg.freeEmail` 是可选的 MyMemory 邮箱，仅用于提升其每日免费额度（请求时作为 `de` 参数发给 MyMemory），不影响其它引擎 |
| `tagforge.customZh` | `{tag: zh}`，用户在「全部分类」或词库管理里手动改/补的中文译名，独立持久化 |
| `tagforge.zhClear` | `["tag", ...]`，用户在词库管理里把译名留空保存过的标签；导出时会省略其 `zh`，不会再被内置词库、AI 缓存或分词兜底显示出来。此决定不随词表 JSON 导出，迁移到新机器需在清空后继续使用同一浏览器资料，或重新清空 |

词库编辑框里把已有中文清空后点保存，会持久化记入 `tagforge.zhClear`（同时删除对应自定义译名和翻译缓存）。在具体分类和「全部分类」等汇总视图里清空都一样；右键「翻译成中文」是显式重新翻译，会解除该标记并接受新译名。自动翻译不会回填已清空标签。

桌面版数据目录由 `TAGFORGE_DATA_DIR` 决定，默认在 exe 同级目录。

---

## 6. 典型工作流

**只更新词表、保留我们的翻译**

1. 拿到新的 `danbooru-*.json`（别人抓的，或自己抓的）
2. 词库管理 → 导入 Danbooru → 浏览选择文件
3. 策略选「保留我们的译名，只补新增 tag」
4. 导入 → 看预览里的「新增 / 补空译名 / 冲突」

**备份后换机器**

1. 导出 → 两种格式都勾 → 得到 2 个 JSON（或 4 个文件含 CSV）
2. 新机器上：先导入 `danbooru-*.json`（策略选「保留我们的译名」），再导入 `taglib-*.json` 恢复分类
3. 翻译缓存单独存在 `tagforge.translate`，如需完整迁移可用「导出 → 只导出自定义译名」

**回到内置词表**

导入对话框左下角「恢复内置词表」会清空 `tagforge.danbooru` 与 meta，回到随程序发布的 1.2 万条。

---

## 7. 给抓取脚本的约定

如果要自己写 Danbooru 抓取脚本，只要输出下面任一格式即可直接被导入：

```json
[{"n": "tag_name", "zh": "", "hot": 12345}]
```

- `n` 用 Danbooru 原始写法（下划线），程序会规范化
- `zh` 留空字符串也可以；中文可以后续用「翻译」功能补
- `hot` 用帖子数或任意单调的排序值

也可以直接输出标准格式，带上 `format` / `v` / `createdAt`，便于人读和版本对照。

> AI生成
