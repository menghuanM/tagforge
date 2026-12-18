using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;

namespace TagForge;

/// <summary>
/// Haruka tagger（Mobile 版）推理器。
/// Mobile 模型把预处理 / 后处理都合进了图里：
///   输入  kuzu_pixel_values  UINT8 [1,H,W,3]（动态尺寸，NHWC，RGB，0~255）
///   输出  logits             FLOAT [1,98782]（sigmoid 已应用，直接是概率）
/// 因此这里只负责：解码图片 → alpha 白合成 → RGB → 原尺寸喂入 → 按类别阈值筛选。
/// 词表 tags.json 结构：{"0": ["1girl", 0, 8664866], ...}，即 id -> [label, categoryId, count]。
/// </summary>
internal sealed class HarukaTagger : IDisposable
{
    private readonly object _gate = new();
    private InferenceSession? _session;
    private string _sessionKey = "";
    private string[] _names = Array.Empty<string>();
    private byte[] _cats = Array.Empty<byte>();

    /// <summary>最近一次成功创建的会话实际使用的执行提供器：cuda / cpu。</summary>
    public string Provider { get; private set; } = "";

    /// <summary>
    /// 模型缓存开关（前端「缓存」按钮）。false（默认）= 每次推理结束后立即释放会话并回收内存；
    /// true = 会话常驻内存，下次推理直接复用。
    /// </summary>
    public bool KeepLoaded { get; set; }

    /// <summary>CUDA 启用失败的原因（仅在发生过回落时有值）。</summary>
    public string FallbackReason { get; private set; } = "";

    /// <summary>可选日志出口，由宿主（MainForm）注入，用来把 provider 决策写进 log.txt。</summary>
    internal static Action<string>? LogSink;

    private static readonly object NativeLock = new();
    private static bool _nativePrepared;
    private static bool _cudaProbed;
    private static bool _cudaAvailable = true;

    public HarukaTagger() => PrepareNativeLibraries();

    /// <summary>
    /// 设备开关：false（默认）= 用户选择 CPU 档，即使 provider DLL 存在也只用 CPU；
    /// true = 用户选择 GPU 档，按 CUDA → CPU 顺序尝试。状态由前端 localStorage 记忆，启动时下发。
    /// </summary>
    public static bool GpuEnabled { get; private set; }

    /// <summary>切换设备档位（cpu / cuda）。会清掉 provider 探测缓存，下次建会话按新档位执行。</summary>
    public static void SetDevice(string? device)
    {
        var wantGpu = string.Equals(device, "cuda", StringComparison.OrdinalIgnoreCase)
                      || string.Equals(device, "gpu", StringComparison.OrdinalIgnoreCase);
        GpuEnabled = wantGpu;
        lock (NativeLock) { _cudaProbed = false; }
        Log("推理设备切换为：" + (wantGpu ? "GPU（CUDA）" : "CPU"));
    }

    /// <summary>丢弃当前会话，让下次推理按新档位重建（切换设备后调用）。</summary>
    public void ResetSession() => Dispose();

    /// <summary>设备检测里的一项缺失信息（前端弹窗直接渲染）。</summary>
    public sealed class DeviceIssue
    {
        /// <summary>缺失项名称。</summary>
        public string title { get; set; } = "";
        /// <summary>具体说明（查到/没查到的路径、不可用原因等）。</summary>
        public string detail { get; set; } = "";
        /// <summary>下载 / 安装地址。</summary>
        public string url { get; set; } = "";
        /// <summary>链接文案。</summary>
        public string linkText { get; set; } = "";
    }

    private const string CudaUrl = "https://developer.nvidia.com/cuda-downloads";
    private const string ProviderUrl = "https://www.nuget.org/packages/Microsoft.ML.OnnxRuntime.Gpu.Windows/1.20.1";

    /// <summary>
    /// 切 GPU 前的设备检测：只看 exe 同级目录的 onnxruntime_providers_cuda.dll 是否存在、CUDA 是否可用。
    /// 返回空列表表示检测通过；否则每项都可直接展示给用户（含下载链接）。
    /// </summary>
    public static List<DeviceIssue> CheckCudaEnvironment()
    {
        var issues = new List<DeviceIssue>();
        var exeDir = AppContext.BaseDirectory;
        var providerDll = Path.Combine(exeDir, "onnxruntime_providers_cuda.dll");

        // 1) NVIDIA 驱动 / CUDA 运行环境（nvcuda.dll 由显卡驱动提供）
        var driverOk = false;
        try
        {
            if (NativeLibrary.TryLoad("nvcuda.dll", out var handle))
            {
                driverOk = true;
                if (handle != IntPtr.Zero) NativeLibrary.Free(handle);
            }
        }
        catch { /* 找不到就是没有 */ }
        if (!driverOk)
        {
            issues.Add(new DeviceIssue
            {
                title = "未检测到 NVIDIA 驱动 / CUDA 运行环境",
                detail = "系统里找不到 nvcuda.dll，说明没有可用 NVIDIA 驱动（或不是 N 卡）。",
                url = CudaUrl,
                linkText = "下载 CUDA / 驱动"
            });
        }

        // 2) exe 同级目录的 CUDA 执行提供器 DLL（发布包里默认被剔除，需要用户自行放入）
        var dllOk = File.Exists(providerDll);
        if (!dllOk)
        {
            issues.Add(new DeviceIssue
            {
                title = "缺少 onnxruntime_providers_cuda.dll",
                detail = "未在 exe 同级目录找到该文件：" + exeDir,
                url = ProviderUrl,
                linkText = "下载 1.20.1 版 provider"
            });
        }

        // 3) onnxruntime 运行时是否真的能登记 CUDAExecutionProvider
        if (dllOk)
        {
            lock (NativeLock) { _cudaProbed = false; }
            if (!CudaProviderAvailable())
            {
                issues.Add(new DeviceIssue
                {
                    title = "CUDAExecutionProvider 不可用",
                    detail = "provider DLL 已存在但无法登记（通常是 CUDA / cuDNN 运行库缺失或版本不匹配）。",
                    url = CudaUrl,
                    linkText = "下载 CUDA 运行库"
                });
            }
        }

        Log(issues.Count == 0
            ? "GPU 设备检测通过（provider DLL 与 CUDA 均可用）"
            : "GPU 设备检测未通过，缺失 " + issues.Count + " 项：" + string.Join("；", issues.Select(i => i.title)));
        return issues;
    }

    private static void Log(string message)
    {
        try { LogSink?.Invoke("[haruka] " + message); } catch { /* ignore */ }
    }

    /// <summary>
    /// 进程初始化阶段调用（幂等）：把 torch 自带的 CUDA / cuDNN 计算库目录追加进 PATH，
    /// 让 onnxruntime_providers_cuda.dll 能解析到 cudart64_12.dll / cublas64_12.dll / cudnn64_9.dll 等底库。
    /// 目录不存在或注入失败都静默跳过，绝不阻断启动。
    /// </summary>
    public static void PrepareNativeLibraries()
    {
        lock (NativeLock)
        {
            if (_nativePrepared) return;
            _nativePrepared = true;

            foreach (var dir in CandidateCudaLibDirs())
            {
                try
                {
                    if (!Directory.Exists(dir)) continue;
                    var full = Path.GetFullPath(dir)
                        .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                    var path = Environment.GetEnvironmentVariable("PATH") ?? "";
                    var already = path.Split(';', StringSplitOptions.RemoveEmptyEntries)
                        .Any(p => string.Equals(p.Trim().TrimEnd('\\'), full, StringComparison.OrdinalIgnoreCase));
                    if (already)
                    {
                        Log("CUDA 运行库目录已在 PATH 中：" + full);
                        continue;
                    }
                    // 进程级 PATH：只影响本进程，不改系统环境变量
                    Environment.SetEnvironmentVariable("PATH", full + ";" + path, EnvironmentVariableTarget.Process);
                    Log("CUDA 运行库目录已注入 PATH：" + full);
                }
                catch (Exception ex)
                {
                    Log("注入 CUDA 运行库目录失败（忽略）：" + ex.Message);
                }
            }
        }
    }

    /// <summary>候选 CUDA / cuDNN 运行库目录：先环境变量覆盖，再本机 torch 自带目录。</summary>
    private static IEnumerable<string> CandidateCudaLibDirs()
    {
        var env = Environment.GetEnvironmentVariable("TAGFORGE_CUDA_LIBS");
        if (!string.IsNullOrWhiteSpace(env))
            foreach (var part in env.Split(';', StringSplitOptions.RemoveEmptyEntries))
                if (!string.IsNullOrWhiteSpace(part)) yield return part.Trim();

        // torch（CUDA 版）随包携带的 CUDA / cuDNN 运行库
        yield return @"E:\Pythone\Lib\site-packages\torch\lib";
    }

    /// <summary>原始类别 id：0=general 1=artist 3=copyright 4=character 6=year 9=rating。</summary>
    private static readonly Dictionary<byte, double> CatThreshold = new()
    {
        [0] = 0.35,
        [1] = 0.65,
        [3] = 0.60,
        [4] = 0.85,
        [6] = 0.50,
        [9] = 0.50
    };

    /// <summary>
    /// 模型图内已内置 letterbox 到 448×448，所以这里只需先把长边压到 448：
    /// 图内 resize 退化为恒等变换，只做 pad，速度最优且与官方预处理等价。
    /// </summary>
    private const int TargetLongSide = 448;

    private static string CatName(byte c) => c switch
    {
        1 => "artist",
        3 => "copyright",
        4 => "character",
        6 => "year",
        9 => "rating",
        _ => "general"
    };

    private void EnsureLoaded(string modelPath, string tagsJsonPath)
    {
        var key = modelPath + "|" + tagsJsonPath + "|" + new FileInfo(modelPath).LastWriteTimeUtc.Ticks
                  + "|" + (File.Exists(tagsJsonPath) ? new FileInfo(tagsJsonPath).LastWriteTimeUtc.Ticks.ToString() : "0");
        if (_session != null && _sessionKey == key) return;

        _session?.Dispose();
        _session = null;
        _sessionKey = "";

        var (names, cats) = LoadTags(tagsJsonPath);
        if (names.Length == 0) throw new InvalidOperationException("词表 tags.json 为空：" + tagsJsonPath);

        var session = CreateSession(modelPath);

        _session = session;
        _sessionKey = key;
        _names = names;
        _cats = cats;
    }

    /// <summary>
    /// 按「CUDA → CPU」的顺序创建会话。任何环节（provider DLL 缺失、cuDNN 依赖不全、会话创建抛异常）
    /// 都静默降级到纯 CPU，保证方法一定返回可用会话，绝不把异常丢给调用方中断用户操作。
    /// </summary>
    private InferenceSession CreateSession(string modelPath)
    {
        if (!GpuEnabled)
        {
            // 用户显式选择 CPU 档：静默走 CPU，不算回落
            FallbackReason = "";
            Log("设备档位为 CPU，跳过 CUDA");
        }
        else if (CudaDisabledByEnv())
        {
            FallbackReason = "TAGFORGE_DISABLE_CUDA 已开启";
        }
        else if (!CudaProviderAvailable())
        {
            FallbackReason = "未发现 CUDAExecutionProvider";
        }
        else
        {
            SessionOptions? cudaOpts = null;
            var swCuda = System.Diagnostics.Stopwatch.StartNew();
            try
            {
                cudaOpts = BaseOptions();
                cudaOpts.AppendExecutionProvider_CUDA(0);
                var cudaSession = new InferenceSession(modelPath, cudaOpts);
                Provider = "cuda";
                FallbackReason = "";
                Log($"CUDA 会话就绪（device 0，加载 {swCuda.ElapsedMilliseconds} ms）：{Path.GetFileName(modelPath)}");
                return cudaSession;
            }
            catch (Exception ex)
            {
                // provider 能登记但底层 cudart / cuDNN 缺库时，异常会在会话创建阶段抛出
                FallbackReason = ex.GetType().Name + ": " + ex.Message;
                Log($"CUDA 会话创建失败，自动回落 CPU（{FallbackReason}）");
            }
            finally
            {
                try { cudaOpts?.Dispose(); } catch { /* ignore */ }
            }
        }

        var cpuOpts = BaseOptions();
        try
        {
            var swCpu = System.Diagnostics.Stopwatch.StartNew();
            var cpuSession = new InferenceSession(modelPath, cpuOpts);
            Provider = "cpu";
            Log($"CPU 会话就绪（加载 {swCpu.ElapsedMilliseconds} ms）：{Path.GetFileName(modelPath)}"
                + (string.IsNullOrEmpty(FallbackReason) ? "" : $"，CUDA 不可用原因：{FallbackReason}"));
            return cpuSession;
        }
        finally
        {
            try { cpuOpts.Dispose(); } catch { /* ignore */ }
        }
    }

    /// <summary>两种 provider 共用的基础选项（CPU 线程数、图优化等级）。</summary>
    private static SessionOptions BaseOptions() => new()
    {
        GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
        InterOpNumThreads = 1,
        IntraOpNumThreads = Math.Max(1, Math.Min(8, Environment.ProcessorCount - 1))
    };

    /// <summary>探测当前 ORT 运行时是否带 CUDAExecutionProvider（provider DLL 缺失时为 false）。</summary>
    private static bool CudaProviderAvailable()
    {
        if (_cudaProbed) return _cudaAvailable;
        _cudaProbed = true;
        try
        {
            var providers = OrtEnv.Instance().GetAvailableProviders() ?? Array.Empty<string>();
            _cudaAvailable = providers.Any(p => p.Contains("CUDA", StringComparison.OrdinalIgnoreCase));
            Log("可用 ExecutionProvider：" + string.Join(", ", providers));
            if (!_cudaAvailable) Log("未发现 CUDAExecutionProvider（provider DLL 缺失或依赖不全），走 CPU");
        }
        catch (Exception ex)
        {
            _cudaAvailable = false;
            Log("探测 ExecutionProvider 失败，按 CPU 处理：" + ex.Message);
        }
        return _cudaAvailable;
    }

    /// <summary>调试/排障开关：设置 TAGFORGE_DISABLE_CUDA=1 可强制走 CPU，不写代码也能验证回落链路。</summary>
    private static bool CudaDisabledByEnv()
    {
        var v = Environment.GetEnvironmentVariable("TAGFORGE_DISABLE_CUDA");
        var off = !string.IsNullOrWhiteSpace(v)
                  && v.Trim() != "0"
                  && !v.Trim().Equals("false", StringComparison.OrdinalIgnoreCase);
        if (off) Log("TAGFORGE_DISABLE_CUDA 已开启，跳过 CUDA，使用 CPU");
        return off;
    }

    /// <summary>
    /// 后台预热：提前建会话并跑一次纯白图的空推理，把「首次点击」的加载 + 首帧开销挪到启动阶段。
    /// 预热只是优化，任何异常都吞掉；正式推理若发现会话不可用会自行重建。
    /// </summary>
    public void Preload(string modelPath, string tagsJsonPath)
    {
        try
        {
            lock (_gate)
            {
                EnsureLoaded(modelPath, tagsJsonPath);
                var session = _session;
                if (session == null) return;
                try
                {
                    var inputName = session.InputMetadata.Keys.First();
                    var buf = new byte[TargetLongSide * TargetLongSide * 3];
                    Array.Fill(buf, (byte)255);
                    var tensor = new DenseTensor<byte>(buf, new[] { 1, TargetLongSide, TargetLongSide, 3 });
                    var inputs = new List<NamedOnnxValue> { NamedOnnxValue.CreateFromTensor(inputName, tensor) };
                    var sw = System.Diagnostics.Stopwatch.StartNew();
                    using var outputs = session.Run(inputs);
                    Log($"预热推理完成（{Provider}）：{sw.ElapsedMilliseconds} ms");
                }
                catch (Exception ex)
                {
                    Log("预热推理失败（忽略）：" + ex.Message);
                }
            }
        }
        catch (Exception ex)
        {
            Log("预加载失败（忽略）：" + ex.Message);
        }
    }

    /// <summary>解析 tags.json 成按 id 索引的名字 / 类别数组。</summary>
    private static (string[] names, byte[] cats) LoadTags(string path)
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(path));
        if (doc.RootElement.ValueKind == JsonValueKind.Object)
        {
            var items = new List<(int id, string name, byte cat)>();
            var maxId = -1;
            foreach (var p in doc.RootElement.EnumerateObject())
            {
                if (!int.TryParse(p.Name, out var id) || id < 0) continue;
                if (p.Value.ValueKind != JsonValueKind.Array) continue;
                var arr = p.Value;
                if (arr.GetArrayLength() < 2) continue;
                var label = arr[0].ValueKind == JsonValueKind.String ? arr[0].GetString() : arr[0].ToString();
                if (string.IsNullOrWhiteSpace(label)) continue;
                var cat = arr[1].TryGetInt32(out var c) ? (byte)c : (byte)0;
                items.Add((id, label!, cat));
                if (id > maxId) maxId = id;
            }
            if (maxId < 0) return (Array.Empty<string>(), Array.Empty<byte>());
            var names = new string[maxId + 1];
            var cats = new byte[maxId + 1];
            foreach (var (id, name, cat) in items)
            {
                names[id] = name;
                cats[id] = cat;
            }
            for (var i = 0; i < names.Length; i++)
                if (string.IsNullOrEmpty(names[i])) { names[i] = ""; }
            return (names, cats);
        }
        if (doc.RootElement.ValueKind == JsonValueKind.Array)
        {
            var arr = doc.RootElement;
            var n = arr.GetArrayLength();
            var names = new string[n];
            var cats = new byte[n];
            for (var i = 0; i < n; i++)
            {
                var item = arr[i];
                if (item.ValueKind != JsonValueKind.Array || item.GetArrayLength() < 2) { names[i] = ""; continue; }
                names[i] = item[0].ValueKind == JsonValueKind.String ? item[0].GetString() ?? "" : item[0].ToString();
                cats[i] = item[1].TryGetInt32(out var c) ? (byte)c : (byte)0;
            }
            return (names, cats);
        }
        return (Array.Empty<string>(), Array.Empty<byte>());
    }

    public WdInferResult Infer(string modelPath, string tagsJsonPath, string imagePath)
    {
        lock (_gate)
        {
            try
            {
                return InferCore(modelPath, tagsJsonPath, imagePath);
            }
            finally
            {
                // 缓存关闭：推理成功、预处理/推理抛异常或提前返回都必须卸载会话，
                // 否则一次失败（例如图片解码失败）就会把模型留在内存里再也不释放。
                if (!KeepLoaded) ReleaseSession();
            }
        }
    }

    /// <summary>在已持有 _gate 的前提下执行一次反推；会话释放由 <see cref="Infer"/> 统一负责。</summary>
    private WdInferResult InferCore(string modelPath, string tagsJsonPath, string imagePath)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        EnsureLoaded(modelPath, tagsJsonPath);

        var session = _session!;
        var inputName = session.InputMetadata.Keys.First();

        var (rgb, w, h) = Preprocess(imagePath);
        var tensor = new DenseTensor<byte>(rgb, new[] { 1, h, w, 3 });
        var inputs = new List<NamedOnnxValue> { NamedOnnxValue.CreateFromTensor(inputName, tensor) };
        float[] scores;
        // 会话与输出对象的释放顺序必须先于会话卸载：缓存关闭时外层会 Dispose 会话
        using (var outputs = session.Run(inputs))
        {
            scores = outputs.First().AsEnumerable<float>().ToArray();
        }

        // 词表与模型必须配套：条目数等于输出维度，否则说明 tags.json 放错了
        if (_names.Length != scores.Length)
            throw new InvalidOperationException(
                $"词表条目数 {_names.Length} 与模型输出维度 {scores.Length} 不一致，请确认 tags.json 与该模型配套");

        var result = new WdInferResult();
        var n = Math.Min(scores.Length, _names.Length);
        for (var i = 0; i < n; i++)
        {
            var name = _names[i];
            if (string.IsNullOrEmpty(name)) continue;
            var cat = _cats[i];
            var thr = CatThreshold.TryGetValue(cat, out var t) ? t : 0.5;
            var score = scores[i];
            if (score < thr) continue;
            result.Tags.Add(new WdTag
            {
                n = EscapeTag(name),
                s = Math.Round(score, 4),
                cat = CatName(cat)
            });
        }
        result.Tags.Sort((a, b) => b.s.CompareTo(a.s));
        if (result.Tags.Count > 1200) result.Tags.RemoveRange(1200, result.Tags.Count - 1200);
        result.Ms = sw.ElapsedMilliseconds;
        return result;
    }

    /// <summary>解码 → alpha 白合成 → RGB 字节（NHWC 用）。</summary>
    private static (byte[] rgb, int w, int h) Preprocess(string path)
    {
        // 统一走 ImageDecode：GDI+ 解不了 WebP，这里必须能回落系统 WIC，否则 WebP 图会在第一步失败
        using var src = ImageDecode.Load(path);
        var w = src.Width;
        var h = src.Height;
        if (w <= 0 || h <= 0) throw new InvalidOperationException("图片尺寸无效：" + path);

        Bitmap? scaled = null;
        try
        {
            var longest = Math.Max(w, h);
            if (longest > TargetLongSide)
            {
                var scale = TargetLongSide / (double)longest;
                w = Math.Max(1, (int)Math.Round(src.Width * scale));
                h = Math.Max(1, (int)Math.Round(src.Height * scale));
                scaled = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                using var g = Graphics.FromImage(scaled);
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.DrawImage(src, new Rectangle(0, 0, w, h));
            }

            var rect = new Rectangle(0, 0, w, h);
            using var flat = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(flat))
            {
                g.CompositingMode = CompositingMode.SourceCopy;
                g.DrawImage(scaled ?? src, rect);
            }

            var bd = flat.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            byte[] buf;
            try
            {
                buf = new byte[bd.Stride * h];
                Marshal.Copy(bd.Scan0, buf, 0, buf.Length);
            }
            finally { flat.UnlockBits(bd); }

            var rgb = new byte[w * h * 3];
            var stride = bd.Stride;
            for (var y = 0; y < h; y++)
            {
                var row = y * stride;
                for (var x = 0; x < w; x++)
                {
                    var p = row + x * 4;
                    int b = buf[p], gg = buf[p + 1], r = buf[p + 2], a = buf[p + 3];
                    if (a < 255)
                    {
                        // alpha 白底合成（与 notebook 预处理一致）
                        r = (r * a + 255 * (255 - a)) / 255;
                        gg = (gg * a + 255 * (255 - a)) / 255;
                        b = (b * a + 255 * (255 - a)) / 255;
                    }
                    var o = (y * w + x) * 3;
                    rgb[o] = (byte)r;
                    rgb[o + 1] = (byte)gg;
                    rgb[o + 2] = (byte)b;
                }
            }
            return (rgb, w, h);
        }
        finally
        {
            scaled?.Dispose();
        }
    }

    private static string EscapeTag(string raw)
    {
        var s = raw.Trim().Replace('_', ' ');
        return s.Replace("(", "\\(").Replace(")", "\\)");
    }

    /// <summary>在已持有 _gate 的前提下卸载会话（调用方负责加锁）。</summary>
    private void ReleaseSession()
    {
        try { _session?.Dispose(); } catch { /* ignore */ }
        _session = null;
        _sessionKey = "";
        Log("会话已释放（缓存关闭）");
    }

    /// <summary>当前是否持有常驻会话（供宿主/探针核验缓存行为）。</summary>
    public bool HasSession
    {
        get { lock (_gate) return _session != null; }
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
