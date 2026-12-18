using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;

namespace TagForge;

/// <summary>WD 模型目录内的一个 onnx 条目（含同名 csv 词表状态）。</summary>
internal sealed class WdModelEntry
{
    public string Name { get; set; } = "";
    public string Path { get; set; } = "";
    public string CsvPath { get; set; } = "";
    public long Size { get; set; }
    public string Status { get; set; } = "incomplete"; // ok | nocsv | notag | incomplete
    public int Labels { get; set; }
    /// <summary>推理引擎：wd（WD14/v3，csv 词表）| haruka（tags.json 词表）。</summary>
    public string Engine { get; set; } = "wd";
    /// <summary>模型所在目录（多目录合并扫描时用于定位）。</summary>
    public string Dir { get; set; } = "";

    public Dictionary<string, object?> ToDict() => new()
    {
        ["name"] = Name,
        ["path"] = Path,
        ["csv"] = CsvPath,
        ["size"] = Size,
        ["status"] = Status,
        ["labels"] = Labels,
        ["engine"] = Engine,
        ["dir"] = Dir
    };
}

internal sealed class WdTag
{
    public string n = "";
    public double s;
    public string cat = "general";
}

/// <summary>把候选标签渲染成前端需要的 [{n,s,cat}]。</summary>
internal sealed class WdInferResult
{
    public List<WdTag> Tags { get; } = new();
    public long Ms { get; set; }
}

/// <summary>
/// WD (WD14 / WD v3) tagger 推理器，预处理严格对齐 ComfyUI-WD14-Tagger：
/// 等比缩放 → 白底 padding 成方形 → RGB 转 BGR → NHWC float32，不做归一化（0~255）。
/// </summary>
internal sealed class WdTagger : IDisposable
{
    private readonly object _gate = new();
    private InferenceSession? _session;
    private string _sessionKey = "";
    private int _size = 448;
    private string[] _names = Array.Empty<string>();
    private byte[] _cats = Array.Empty<byte>();

    /// <summary>
    /// 模型缓存开关（前端「缓存」按钮）。false（默认）= 每次推理结束后立即释放会话并回收内存；
    /// true = 会话常驻内存，下次推理直接复用。
    /// </summary>
    public bool KeepLoaded { get; set; }

    /// <summary>当前是否持有常驻会话（供宿主/探针核验缓存行为）。</summary>
    public bool HasSession
    {
        get { lock (_gate) return _session != null; }
    }

    /// <summary>在已持有 _gate 的前提下卸载会话（调用方负责加锁）。</summary>
    private void ReleaseSession()
    {
        try { _session?.Dispose(); } catch { /* ignore */ }
        _session = null;
        _sessionKey = "";
    }

    /// <summary>加载/复用模型与词表。</summary>
    private void EnsureLoaded(string modelPath, string csvPath)
    {
        var key = modelPath + "|" + csvPath + "|" + new FileInfo(modelPath).LastWriteTimeUtc.Ticks;
        if (_session != null && _sessionKey == key) return;

        _session?.Dispose();
        _session = null;
        _sessionKey = "";

        var names = new List<string>();
        var cats = new List<byte>();
        foreach (var line in File.ReadLines(csvPath))
        {
            if (names.Count == 0 && line.StartsWith("tag_id", StringComparison.OrdinalIgnoreCase)) continue;
            if (line.Length == 0) continue;
            var cols = line.Split(',');
            if (cols.Length < 3) continue;
            names.Add(cols[1].Replace('_', ' '));
            cats.Add(byte.TryParse(cols[2].Trim(), out var c) ? c : (byte)0);
        }
        if (names.Count == 0) throw new InvalidOperationException("词表 csv 为空：" + csvPath);

        var opts = new SessionOptions { GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL };
        var session = new InferenceSession(modelPath, opts);

        var input = session.InputMetadata.First();
        var dims = input.Value.Dimensions;
        var size = 448;
        if (dims.Length >= 3)
        {
            for (var i = 1; i < dims.Length; i++)
            {
                if (dims[i] > 16) { size = dims[i]; break; }
            }
        }

        _session = session;
        _sessionKey = key;
        _size = size;
        _names = names.ToArray();
        _cats = cats.ToArray();
    }

    public WdInferResult Infer(string modelPath, string csvPath, string imagePath)
    {
        lock (_gate)
        {
            try
            {
                return InferCore(modelPath, csvPath, imagePath);
            }
            finally
            {
                // 缓存关闭：无论是推理成功、预处理/推理抛异常还是提前返回，都必须把会话卸载。
                // 否则一次失败（例如图片解码失败）就会把模型留在内存里再也不释放。
                if (!KeepLoaded) ReleaseSession();
            }
        }
    }

    /// <summary>在已持有 _gate 的前提下执行一次反推；会话释放由 <see cref="Infer"/> 统一负责。</summary>
    private WdInferResult InferCore(string modelPath, string csvPath, string imagePath)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        EnsureLoaded(modelPath, csvPath);

        var session = _session!;
        var inputName = session.InputMetadata.Keys.First();

        var data = Preprocess(imagePath, _size);
        var tensor = new DenseTensor<float>(data, new[] { 1, _size, _size, 3 });
        var inputs = new List<NamedOnnxValue> { NamedOnnxValue.CreateFromTensor(inputName, tensor) };
        float[] scores;
        // 输出对象必须先于会话释放，缓存关闭时外层会 Dispose 会话
        using (var outputs = session.Run(inputs))
        {
            scores = outputs.First().AsEnumerable<float>().ToArray();
        }

        var result = new WdInferResult();
        var n = Math.Min(scores.Length, _names.Length);
        for (var i = 0; i < n; i++)
        {
            var cat = _cats[i];
            // 0=general, 4=character, 9=rating（分级标签不参与反推）
            if (cat != 0 && cat != 4) continue;
            var score = scores[i];
            if (score < 0.02f) continue;
            result.Tags.Add(new WdTag
            {
                n = EscapeTag(_names[i]),
                s = Math.Round(score, 4),
                cat = cat == 4 ? "character" : "general"
            });
        }
        result.Tags.Sort((a, b) => b.s.CompareTo(a.s));
        if (result.Tags.Count > 900) result.Tags.RemoveRange(900, result.Tags.Count - 900);
        result.Ms = sw.ElapsedMilliseconds;
        return result;
    }

    /// <summary>与 ComfyUI 一致：等比缩放 + 白底居中 padding；24bpp 内存序天然是 BGR。</summary>
    private static float[] Preprocess(string path, int size)
    {
        // 统一走 ImageDecode：GDI+ 解不了 WebP，这里必须能回落系统 WIC，否则 WebP 图会在第一步失败
        using var src = ImageDecode.Load(path);
        var ratio = (double)size / Math.Max(src.Width, src.Height);
        var w = Math.Max(1, (int)(src.Width * ratio));
        var h = Math.Max(1, (int)(src.Height * ratio));

        using var resized = new Bitmap(w, h, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(resized))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.DrawImage(src, new Rectangle(0, 0, w, h));
        }

        using var canvas = new Bitmap(size, size, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(canvas))
        {
            g.Clear(Color.White);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.DrawImage(resized, new Point((size - w) / 2, (size - h) / 2));
        }

        var buffer = new float[size * size * 3];
        var bmpData = canvas.LockBits(new Rectangle(0, 0, size, size), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try
        {
            var row = new byte[bmpData.Stride];
            var idx = 0;
            for (var y = 0; y < size; y++)
            {
                Marshal.Copy(bmpData.Scan0 + y * bmpData.Stride, row, 0, row.Length);
                for (var x = 0; x < size; x++)
                {
                    var o = x * 3;
                    buffer[idx++] = row[o];     // B
                    buffer[idx++] = row[o + 1]; // G
                    buffer[idx++] = row[o + 2]; // R
                }
            }
        }
        finally
        {
            canvas.UnlockBits(bmpData);
        }
        return buffer;
    }

    /// <summary>标签名转义：括号加反斜杠（前端 normalizeTagName 会还原）。</summary>
    private static string EscapeTag(string raw)
    {
        var s = raw.Trim().Replace('_', ' ');
        return s.Replace("(", "\\(").Replace(")", "\\)");
    }

    public void Dispose()
    {
        lock (_gate)
        {
            try { _session?.Dispose(); } catch { /* ignore */ }
            _session = null;
            _sessionKey = "";
        }
    }
}

/// <summary>模型目录扫描 + ComfyUI 目录探测 + 内置模型下载。</summary>
internal static class WdModels
{
    public static readonly (string Id, double SizeMb)[] Catalog =
    {
        ("haruka-tagger-fp16-mobile", 386.4),
        ("wd-eva02-large-tagger-v3", 1268.0),
        ("wd-vit-large-tagger-v3", 1218.0),
        ("wd-swinv2-tagger-v3", 445.8),
        ("wd-convnext-tagger-v3", 404.0),
        ("wd-vit-tagger-v3", 361.0),
        ("wd-v1-4-convnextv2-tagger-v2", 372.0),
        ("wd-v1-4-convnext-tagger-v2", 370.0),
        ("wd-v1-4-swinv2-tagger-v2", 357.0),
        ("wd-v1-4-vit-tagger-v2", 354.0),
        ("wd-v1-4-moat-tagger-v2", 311.0)
    };

    /// <summary>Haruka 的 HF 仓库（与 WD 的 SmilingWolf 仓库不同，词表也换成 tags.json）。</summary>
    public const string HarukaRepo = "Smashinfries/haruka-tagger-onnx-mobile";

    public static bool IsHaruka(string model) =>
        model.Contains("haruka", StringComparison.OrdinalIgnoreCase);

    private static readonly string[] Mirrors =
    {
        "https://hf-mirror.com",
        "https://huggingface.co"
    };

    /// <summary>扫描单个目录（保留原有语义）。</summary>
    public static List<WdModelEntry> Scan(string dir) => ScanMany(new[] { dir });

    /// <summary>合并扫描多个目录：同名模型以先出现的目录为准，去重。</summary>
    public static List<WdModelEntry> ScanMany(IEnumerable<string> dirs)
    {
        var list = new List<WdModelEntry>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var dir in dirs)
        {
            if (string.IsNullOrWhiteSpace(dir)) continue;
            string full;
            try { full = Path.GetFullPath(dir); } catch { continue; }
            if (!Directory.Exists(full)) continue;

            IEnumerable<string> files;
            try { files = Directory.EnumerateFiles(full, "*.onnx", SearchOption.TopDirectoryOnly); }
            catch { continue; }

            foreach (var file in files)
            {
                var name = Path.GetFileNameWithoutExtension(file);
                if (!seen.Add(name)) continue;
                list.Add(BuildEntry(full, file, name));
            }
        }
        list.Sort((a, b) => string.Compare(a.Name, b.Name, StringComparison.OrdinalIgnoreCase));
        return list;
    }

    private static WdModelEntry BuildEntry(string dir, string file, string name)
    {
        var entry = new WdModelEntry { Name = name, Path = file, Dir = dir, Engine = IsHaruka(name) ? "haruka" : "wd" };
        try
        {
            var info = new FileInfo(file);
            long bytes = info.Length;
            // 符号链接 / 链接文件自身长度为 0，需解析到真实目标再取体积
            if (bytes == 0 && info.LinkTarget != null)
            {
                try
                {
                    if (info.ResolveLinkTarget(true) is FileInfo real) bytes = real.Length;
                }
                catch { }
            }
            entry.Size = bytes;

            var csv = Path.Combine(dir, name + ".csv");
            if (File.Exists(csv))
            {
                entry.Engine = "wd";
                entry.CsvPath = csv;
                entry.Labels = CountLabels(csv);
                entry.Status = entry.Size < 1_000_000 || entry.Labels < 100 ? "incomplete" : "ok";
                return entry;
            }

            // Haruka（含用户改过名的变体）：词表是目录下共享的 tags.json
            var tagsJson = Path.Combine(dir, "tags.json");
            var ownJson = Path.Combine(dir, name + ".json");
            var tablePath = File.Exists(tagsJson) ? tagsJson : (File.Exists(ownJson) ? ownJson : "");
            if (entry.Engine == "haruka" || tablePath.Length > 0)
            {
                entry.Engine = "haruka";
                if (tablePath.Length == 0)
                {
                    entry.Status = "notag";
                    return entry;
                }
                entry.CsvPath = tablePath;
                entry.Labels = CountTagsJson(tablePath);
                entry.Status = entry.Size < 1_000_000 || entry.Labels < 100 ? "incomplete" : "ok";
                return entry;
            }

            entry.Status = "nocsv";
            return entry;
        }
        catch
        {
            entry.Status = "incomplete";
            return entry;
        }
    }

    private static readonly Dictionary<string, (long ticks, int count)> TagCountCache = new();

    private static int CountTagsJson(string path)
    {
        try
        {
            var fi = new FileInfo(path);
            var ticks = fi.LastWriteTimeUtc.Ticks;
            lock (TagCountCache)
            {
                if (TagCountCache.TryGetValue(path, out var hit) && hit.ticks == ticks) return hit.count;
            }
            using var doc = JsonDocument.Parse(File.ReadAllBytes(path));
            var n = doc.RootElement.ValueKind == JsonValueKind.Object
                ? doc.RootElement.EnumerateObject().Count()
                : (doc.RootElement.ValueKind == JsonValueKind.Array ? doc.RootElement.GetArrayLength() : 0);
            lock (TagCountCache) { TagCountCache[path] = (ticks, n); }
            return n;
        }
        catch
        {
            return 0;
        }
    }

    private static int CountLabels(string csv)
    {
        var n = 0;
        using var reader = new StreamReader(csv);
        string? line;
        var first = true;
        while ((line = reader.ReadLine()) != null)
        {
            if (first && line.StartsWith("tag_id", StringComparison.OrdinalIgnoreCase)) { first = false; continue; }
            first = false;
            if (line.Length > 0) n++;
        }
        return n;
    }

    private static List<string>? _detectCache;

    /// <summary>探测本机常见 ComfyUI 模型目录（含 custom_nodes\*\models）。结果按进程缓存，避免反复扫盘。</summary>
    public static List<string> DetectComfyDirs()
    {
        if (_detectCache != null) return new List<string>(_detectCache);
        var found = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void TryAdd(string dir)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) return;
                if (!Directory.EnumerateFiles(dir, "*.onnx", SearchOption.TopDirectoryOnly).Any()) return;
                if (seen.Add(Path.GetFullPath(dir))) found.Add(Path.GetFullPath(dir));
            }
            catch { /* ignore */ }
        }

        // 1) 环境变量
        foreach (var key in new[] { "COMFYUI_HOME", "COMFYUI_PATH" })
        {
            var v = Environment.GetEnvironmentVariable(key);
            if (!string.IsNullOrWhiteSpace(v)) foreach (var d in Children(Path.Combine(v, "custom_nodes"))) TryAdd(Path.Combine(d, "models"));
        }

        // 2) 已知路径
        TryAdd(@"E:\Apps\ComfyUI_windows_portable\ComfyUI\custom_nodes\ComfyUI-WD14-Tagger\models");

        // 3) 各盘符根目录下形如 *ComfyUI* 的目录（含一层子目录）
        var roots = new List<string>();
        DriveInfo[] drives;
        try { drives = DriveInfo.GetDrives(); } catch { drives = Array.Empty<DriveInfo>(); }
        foreach (var drive in drives)
        {
            if (!drive.IsReady) continue;
            if (drive.DriveType != DriveType.Fixed) continue;
            var scanned = 0;
            foreach (var d1 in Children(drive.RootDirectory.FullName))
            {
                if (++scanned > 400) break;
                var leaf = Path.GetFileName(d1);
                if (leaf.Contains("comfyui", StringComparison.OrdinalIgnoreCase))
                {
                    var nested = Path.Combine(d1, "ComfyUI");
                    roots.Add(Directory.Exists(nested) ? nested : d1);
                    continue;
                }
                var name = leaf.ToLowerInvariant();
                if (name is "windows" or "$recycle.bin" or "programdata" or "program files" or "program files (x86)" or "users" or "system volume information") continue;
                var inner = 0;
                foreach (var d2 in Children(d1))
                {
                    if (++inner > 200) break;
                    if (Path.GetFileName(d2).Contains("comfyui", StringComparison.OrdinalIgnoreCase))
                    {
                        var nested2 = Path.Combine(d2, "ComfyUI");
                        roots.Add(Directory.Exists(nested2) ? nested2 : d2);
                    }
                }
            }
        }

        foreach (var root in roots.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            var customNodes = Path.Combine(root, "custom_nodes");
            foreach (var node in Children(customNodes)) TryAdd(Path.Combine(node, "models"));
            TryAdd(Path.Combine(root, "models"));
        }
        _detectCache = found;
        return new List<string>(found);
    }

    private static IEnumerable<string> Children(string dir)
    {
        try
        {
            return Directory.Exists(dir)
                ? Directory.EnumerateDirectories(dir).ToArray()
                : Array.Empty<string>();
        }
        catch { return Array.Empty<string>(); }
    }

    /// <summary>内置清单里某个模型的下载地址（镜像优先）。</summary>
    public static IEnumerable<(string Url, string Mirror)> Urls(string model, string fileName)
    {
        var repo = IsHaruka(model) ? HarukaRepo : "SmilingWolf/" + model;
        foreach (var mirror in Mirrors)
            yield return ($"{mirror}/{repo}/resolve/main/{fileName}", mirror);
    }

    public static string FileNameFor(string model, string part)
    {
        if (IsHaruka(model)) return part == "csv" ? "tags.json" : model + ".onnx";
        return part == "csv" ? "selected_tags.csv" : "model.onnx";
    }

    /// <summary>Haruka 的词表是目录级共享的 tags.json，因此本地名固定为 tags.json。</summary>
    public static string LocalNameFor(string model, string part)
    {
        if (IsHaruka(model)) return part == "csv" ? "tags.json" : model + ".onnx";
        return part == "csv" ? model + ".csv" : model + ".onnx";
    }
}

/// <summary>模型下载器：镜像优先，失败回落 huggingface.co；支持进度回报与取消。</summary>
internal sealed class WdDownloader
{
    private CancellationTokenSource? _cts;

    public bool Busy
    {
        get { lock (this) return _cts != null; }
    }

    public void Cancel()
    {
        lock (this)
        {
            try { _cts?.Cancel(); } catch { /* ignore */ }
        }
    }

    public async Task<(bool ok, string error)> DownloadAsync(
        string dir,
        string model,
        string part,
        Action<Dictionary<string, object?>> progress,
        Action<string> log)
    {
        CancellationTokenSource cts;
        lock (this)
        {
            if (_cts != null) return (false, "已有下载任务在进行");
            cts = new CancellationTokenSource();
            _cts = cts;
        }

        try
        {
            Directory.CreateDirectory(dir);
            var parts = part == "csv" ? new[] { "csv" } : new[] { "onnx", "csv" };
            foreach (var p in parts)
            {
                cts.Token.ThrowIfCancellationRequested();
                var ok = await DownloadOneAsync(dir, model, p, progress, log, cts.Token);
                if (!ok) return (false, "所有下载源都失败：" + model + " (" + p + ")");
            }
            progress(new() { ["phase"] = "done", ["model"] = model, ["part"] = part, ["file"] = model });
            return (true, "");
        }
        catch (OperationCanceledException)
        {
            progress(new() { ["phase"] = "cancelled", ["model"] = model, ["part"] = part });
            return (false, "已取消");
        }
        catch (Exception ex)
        {
            log(ex.ToString());
            progress(new() { ["phase"] = "error", ["model"] = model, ["part"] = part, ["message"] = ex.Message });
            return (false, ex.Message);
        }
        finally
        {
            lock (this)
            {
                _cts = null;
                cts.Dispose();
            }
        }
    }

    private static async Task<bool> DownloadOneAsync(
        string dir,
        string model,
        string part,
        Action<Dictionary<string, object?>> progress,
        Action<string> log,
        CancellationToken token)
    {
        var remote = WdModels.FileNameFor(model, part);
        var local = Path.Combine(dir, WdModels.LocalNameFor(model, part));
        var temp = local + ".part";

        using var http = new HttpClient { Timeout = TimeSpan.FromMinutes(30) };
        http.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", "TagForge/1.0 (+wd-tagger)");

        foreach (var (url, mirror) in WdModels.Urls(model, remote))
        {
            try
            {
                progress(new()
                {
                    ["phase"] = "progress", ["model"] = model, ["part"] = part,
                    ["file"] = Path.GetFileName(local), ["received"] = 0L, ["total"] = 0L, ["mirror"] = mirror
                });

                using var resp = await http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, token);
                if (!resp.IsSuccessStatusCode)
                {
                    log($"[wd] {url} -> HTTP {(int)resp.StatusCode}");
                    continue;
                }

                var total = resp.Content.Headers.ContentLength ?? 0L;
                var received = 0L;
                var lastReport = 0L;
                var stamp = System.Diagnostics.Stopwatch.StartNew();

                await using (var input = await resp.Content.ReadAsStreamAsync(token))
                await using (var output = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20, true))
                {
                    var buffer = new byte[1 << 20];
                    int read;
                    while ((read = await input.ReadAsync(buffer, token)) > 0)
                    {
                        await output.WriteAsync(buffer.AsMemory(0, read), token);
                        received += read;
                        if (stamp.ElapsedMilliseconds - lastReport > 400)
                        {
                            lastReport = stamp.ElapsedMilliseconds;
                            progress(new()
                            {
                                ["phase"] = "progress", ["model"] = model, ["part"] = part,
                                ["file"] = Path.GetFileName(local), ["received"] = received,
                                ["total"] = total, ["mirror"] = mirror
                            });
                        }
                    }
                }

                if (total > 0 && received != total)
                {
                    log($"[wd] 体积不一致 {url} {received}/{total}");
                    try { File.Delete(temp); } catch { /* ignore */ }
                    continue;
                }

                if (File.Exists(local)) File.Delete(local);
                File.Move(temp, local);
                return true;
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                log($"[wd] {url} 失败：{ex.Message}");
                try { if (File.Exists(temp)) File.Delete(temp); } catch { /* ignore */ }
            }
        }
        return false;
    }
}
