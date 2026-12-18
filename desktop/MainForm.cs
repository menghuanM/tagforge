using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Net.Http.Headers;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.ML.OnnxRuntime;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace TagForge;

public sealed class MainForm : Form
{
    private const string ResourcePrefix = "TagForge.www.";

    private readonly WebView2 _web = new();
    private readonly Panel _splash = new();
    private readonly Label _splashTitle = new();
    private readonly Label _splashSub = new();
    private readonly string _dataDir;
    private readonly string _wwwDir;
    private readonly string _imagesDir;
    private readonly string _settingsPath;
    private readonly WdTagger _wd = new();
    private readonly HarukaTagger _haruka = new();
    private readonly WdDownloader _downloader = new();
    private string _modelDir = "";
    private string _wdModel = "";
    private CancellationTokenSource? _batchCts;
    private bool _ready;
    private bool _preloadEnabled;
    // 模型缓存开关（前端「缓存」按钮）：false=每次反推后释放会话；true=会话常驻内存
    private bool _keepModel;
    private DateTime _bootT0;
    private System.Windows.Forms.Timer? _splashTimer;
    private bool _disposed;
    // 启动加速：环境创建与资源解包在构造函数里先跑，OnShown 时直接取结果
    private Task<CoreWebView2Environment>? _envTask;
    private Task? _assetsTask;
    // 只在首次启动后预热模型；后续 reload 不重复触发
    private bool _bootPreloadDone;

    public MainForm()
    {
        // 默认所有数据都写在 exe 所在目录（.\）；TAGFORGE_DATA_DIR 可覆盖
        var portable = Environment.GetEnvironmentVariable("TAGFORGE_DATA_DIR");
        _dataDir = !string.IsNullOrWhiteSpace(portable)
            ? Path.GetFullPath(portable)
            : AppContext.BaseDirectory;
        _wwwDir = Path.Combine(_dataDir, "www");
        _imagesDir = Path.Combine(_dataDir, "images");
        _settingsPath = Path.Combine(_dataDir, "settings.json");

        Directory.CreateDirectory(_dataDir);
        Directory.CreateDirectory(_wwwDir);
        Directory.CreateDirectory(_imagesDir);

        // HarukaTagger 的 provider 决策写进同一份 log.txt，便于确认走的是 GPU 还是 CPU
        HarukaTagger.LogSink = Log;

        SuspendLayout();
        Text = "TagForge";
        FormBorderStyle = FormBorderStyle.Sizable;
        StartPosition = FormStartPosition.CenterScreen;
        // 允许窗口缩小到 900×560；CSS 侧用响应式断点重排控件
        MinimumSize = new Size(900, 560);
        ClientSize = new Size(1400, 880);
        BackColor = Color.FromArgb(8, 10, 14);
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        KeyPreview = false;

        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { /* ignore */ }

        BuildSplash();

        _web.Dock = DockStyle.Fill;
        // 拖放走网页 DOM：Chromium 自己接收外部拖放，页面里拿到 dataTransfer.files 后
        // 用 postMessageWithAdditionalObjects 把 File 交给宿主，宿主再从 CoreWebView2File.Path
        // 取本地绝对路径（网页 DOM 侧拿不到路径，宿主侧才能真正拿到）。
        // 注意：AllowExternalDrop 必须为 true，否则 Chromium 拒绝外部拖放、光标显示禁止图案，
        // 宿主窗口同样收不到 DragEnter（历史日志已证实这条路走不通）。
        _web.AllowExternalDrop = true;
        _web.DefaultBackgroundColor = Color.FromArgb(8, 10, 14);
        Controls.Add(_web);
        Controls.Add(_splash);
        _splash.BringToFront();

        // 宿主级拖放仍保留为兜底：极少数环境页面未收到 DOM drop 时，由窗口接手。
        foreach (var target in new Control[] { this, _web })
        {
            target.AllowDrop = true;
            target.DragEnter += OnFilesDragEnter;
            target.DragLeave += OnFilesDragLeave;
            target.DragDrop += OnFilesDragDrop;
        }

        LoadSettings();
        ResumeLayout(false);

        // 启动加速：WebView2 环境创建（约 100ms）与 www 资源解包（约 60ms）互不依赖，
        // 且都不需要窗口句柄，直接在构造函数里并发开跑。等 OnShown 里真正初始化控件时
        // 这两件事已经完成，不再串行占用「窗口出现 → 页面出画」这段用户实际等待的时间。
        _assetsTask = Task.Run(ExtractAssets);
        _envTask = CreateWebViewEnvironmentAsync();
    }

    /// <summary>创建 WebView2 环境（浏览器进程在这一步拉起，是首屏链路里最靠前的一段耗时）。</summary>
    private Task<CoreWebView2Environment> CreateWebViewEnvironmentAsync()
    {
        var options = new CoreWebView2EnvironmentOptions
        {
            Language = "zh-CN",
            AdditionalBrowserArguments = "--disable-features=msWebOOUI,msPdfOOUI --autoplay-policy=no-user-gesture-required"
                + (int.TryParse(Environment.GetEnvironmentVariable("TAGFORGE_DEBUG_PORT"), out var dbgPort) && dbgPort > 0
                    ? $" --remote-debugging-port={dbgPort} --remote-allow-origins=*" : "")
        };

        return CoreWebView2Environment.CreateAsync(
            null,
            Path.Combine(_dataDir, "WebView2"),
            options);
    }

    private void BuildSplash()
    {
        _splash.Dock = DockStyle.Fill;
        _splash.BackColor = Color.FromArgb(8, 10, 14);

        _splashTitle.Text = "TagForge";
        _splashTitle.AutoSize = true;
        _splashTitle.Font = new Font("Segoe UI", 24f, FontStyle.Bold);
        _splashTitle.ForeColor = Color.FromArgb(233, 238, 246);

        _splashSub.Text = "正在启动本地工作区…";
        _splashSub.AutoSize = true;
        _splashSub.Font = new Font("Microsoft YaHei UI", 9.5f);
        _splashSub.ForeColor = Color.FromArgb(102, 112, 127);

        _splash.Controls.Add(_splashTitle);
        _splash.Controls.Add(_splashSub);
        _splash.Resize += (_, _) => CenterSplash();
    }

    private void CenterSplash()
    {
        var cx = _splash.ClientSize.Width / 2;
        var cy = _splash.ClientSize.Height / 2;
        _splashTitle.Location = new Point(cx - _splashTitle.Width / 2, cy - 46);
        _splashSub.Location = new Point(cx - _splashSub.Width / 2, cy + 6);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            var dark = 1;
            Native.DwmSetWindowAttribute(Handle, Native.DWMWA_USE_IMMERSIVE_DARK_MODE, ref dark, sizeof(int));
            var round = Native.DWMWCP_ROUND;
            Native.DwmSetWindowAttribute(Handle, Native.DWMWA_WINDOW_CORNER_PREFERENCE, ref round, sizeof(int));
        }
        catch { /* Windows 10 早期版本没有这些属性 */ }
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        _bootT0 = DateTime.Now;
        Log($"[boot] shown at {BootMs()}ms (process->shown {ProcessUptimeMs()}ms)");
        CenterSplash();
        await InitWebViewAsync();
        // 模型预热改到首帧之后（见 StartBootPreload）：ONNX 建会话要抢 CPU 和磁盘，
        // 放在页面出画前会和渲染进程抢资源，反而把 page painted 推后。
    }

    /// <summary>
    /// 首帧出画后再预热模型：先让渲染进程把页面画出来，隔一小段再占用 CPU，
    /// 避免「明明能 1 秒出画，却因为模型加载被拖到 3 秒」。
    /// </summary>
    private void StartBootPreload()
    {
        if (_bootPreloadDone) return;
        _bootPreloadDone = true;
        var timer = new System.Windows.Forms.Timer { Interval = 400 };
        timer.Tick += (_, _) =>
        {
            timer.Stop();
            timer.Dispose();
            if (_disposed) return;
            StartHarukaPreload();
        };
        timer.Start();
    }

    protected override void WndProc(ref Message m)
    {
        switch (m.Msg)
        {
            case Native.WM_NCCALCSIZE when m.WParam != IntPtr.Zero:
                m.Result = IntPtr.Zero;
                return;

            case Native.WM_GETMINMAXINFO:
                ApplyMaximizedBounds(ref m);
                return;
        }

        base.WndProc(ref m);
    }

    private void ApplyMaximizedBounds(ref Message m)
    {
        try
        {
            var mmi = Marshal.PtrToStructure<Native.MINMAXINFO>(m.LParam);
            var monitor = Native.MonitorFromWindow(Handle, Native.MONITOR_DEFAULTTONEAREST);
            var info = new Native.MONITORINFO { cbSize = Marshal.SizeOf<Native.MONITORINFO>() };
            if (Native.GetMonitorInfo(monitor, ref info))
            {
                var work = info.rcWork;
                var mon = info.rcMonitor;
                mmi.ptMaxPosition.X = work.Left - mon.Left;
                mmi.ptMaxPosition.Y = work.Top - mon.Top;
                mmi.ptMaxSize.X = work.Right - work.Left;
                mmi.ptMaxSize.Y = work.Bottom - work.Top;
                mmi.ptMaxTrackSize.X = Math.Max(mmi.ptMaxTrackSize.X, mmi.ptMaxSize.X);
                mmi.ptMaxTrackSize.Y = Math.Max(mmi.ptMaxTrackSize.Y, mmi.ptMaxSize.Y);
                Marshal.StructureToPtr(mmi, m.LParam, false);
            }
            m.Result = IntPtr.Zero;
        }
        catch (Exception ex)
        {
            Log(ex);
        }
    }

    private async Task InitWebViewAsync()
    {
        StartSplashTicker();
        try
        {
            // 这两件事在构造函数里就已经开始，正常情况到这里已接近完成
            if (_assetsTask != null) await _assetsTask;
            else await Task.Run(ExtractAssets);
            Log($"[boot] assets ready at {BootMs()}ms");

            var env = _envTask != null
                ? await _envTask
                : await CreateWebViewEnvironmentAsync();
            Log($"[boot] env ready at {BootMs()}ms");

            await _web.EnsureCoreWebView2Async(env);
            Log($"[boot] core ready at {BootMs()}ms");
            var core = _web.CoreWebView2;

            // core 就绪后再确认一次：个别版本在 CoreWebView2 创建前设置 AllowExternalDrop 会被忽略。
            // 这里必须是 true —— 页面靠 DOM 的 drop 事件拿文件，再由宿主换成本地路径。
            _web.AllowExternalDrop = true;
            Log($"[drop] 拖放已启用 form={AllowDrop} web={_web.AllowDrop} externalDrop={_web.AllowExternalDrop}");

            var s = core.Settings;
            s.AreDefaultContextMenusEnabled = false;
            s.AreDevToolsEnabled = false;
            s.IsStatusBarEnabled = false;
            s.AreBrowserAcceleratorKeysEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsSwipeNavigationEnabled = false;
            s.IsPasswordAutosaveEnabled = false;
            s.IsGeneralAutofillEnabled = false;
            s.IsPinchZoomEnabled = false;

            core.WebMessageReceived += OnWebMessage;
            core.NavigationCompleted += OnNavigationCompleted;
            core.NewWindowRequested += (_, args) =>
            {
                args.Handled = true;
                OpenExternal(args.Uri);
            };

            // 本地 file:// 页面：不依赖服务端或虚拟域名
            core.Navigate(new Uri(Path.Combine(_wwwDir, "index.html")).AbsoluteUri);
            Log($"[boot] navigate issued at {BootMs()}ms");

            var guard = new System.Windows.Forms.Timer { Interval = 12000 };
            guard.Tick += (_, _) =>
            {
                guard.Stop();
                guard.Dispose();
                if (!_ready) _splash.Visible = false;
            };
            guard.Start();
        }
        catch (WebView2RuntimeNotFoundException ex)
        {
            Log(ex);
            ShowRuntimeMissing();
        }
        catch (Exception ex)
        {
            Log(ex);
            _splash.Visible = false;
            MessageBox.Show(this, "界面初始化失败：\n" + ex.Message + "\n\n日志：" + Path.Combine(_dataDir, "log.txt"),
                "TagForge", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void ShowRuntimeMissing()
    {
        _splash.Visible = false;
        var result = MessageBox.Show(this,
            "未检测到 Microsoft Edge WebView2 运行时。\n\n" +
            "Windows 11 和绝大多数 Windows 10 已自带该组件；\n" +
            "若缺失，可点击“确定”打开官方下载页，安装后重新启动 TagForge。",
            "TagForge",
            MessageBoxButtons.OKCancel,
            MessageBoxIcon.Warning);

        if (result == DialogResult.OK)
            OpenExternal("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (!e.IsSuccess)
        {
            Log($"navigation failed: {e.WebErrorStatus}");
            StopSplashTicker();
            return;
        }

        _ready = true;
        Log($"[boot] page painted at {BootMs()}ms");
        StopSplashTicker();
        _splash.Visible = false;
        StartBootPreload();
        PostWinState();
        Post(new Dictionary<string, object?>
        {
            ["cmd"] = "app.info",
            ["version"] = AppInfo.Version,
            ["dataDir"] = _dataDir
        });
    }

    private void ExtractAssets()
    {
        var asm = typeof(MainForm).Assembly;
        foreach (var res in asm.GetManifestResourceNames())
        {
            if (!res.StartsWith(ResourcePrefix, StringComparison.Ordinal)) continue;
            var rel = res[ResourcePrefix.Length..];
            if (rel.Length == 0) continue;

            var dest = Path.Combine(_wwwDir, rel);
            var dir = Path.GetDirectoryName(dest);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

            using var stream = asm.GetManifestResourceStream(res);
            if (stream == null) continue;
            // 增量覆盖：目标文件已存在且大小一致时跳过写盘，避免每次启动全量重写
            if (File.Exists(dest) && new FileInfo(dest).Length == stream.Length) continue;
            using var fs = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.Read);
            stream.CopyTo(fs);
        }
    }

    private long BootMs() => (long)(DateTime.Now - _bootT0).TotalMilliseconds;

    private void StartSplashTicker()
    {
        if (_splashTimer != null) return;
        _splashTimer = new System.Windows.Forms.Timer { Interval = 300 };
        _splashTimer.Tick += (_, _) =>
        {
            try
            {
                if (_splash != null && _splash.Visible && _splashSub != null)
                    _splashSub.Text = $"正在启动本地工作区… {BootMs() / 1000.0:0.0}s";
            }
            catch { /* ignore */ }
        };
        _splashTimer.Start();
    }

    private void StopSplashTicker()
    {
        try { _splashTimer?.Stop(); _splashTimer?.Dispose(); } catch { /* ignore */ }
        _splashTimer = null;
    }

    private static long ProcessUptimeMs()
    {
        try
        {
            using var p = System.Diagnostics.Process.GetCurrentProcess();
            return (long)(DateTime.Now - p.StartTime).TotalMilliseconds;
        }
        catch { return -1; }
    }

    private async void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            var cmd = root.TryGetProperty("cmd", out var c) ? c.GetString() : null;
            var id = root.TryGetProperty("id", out var i) && i.ValueKind == JsonValueKind.Number ? i.GetInt32() : 0;

            switch (cmd)
            {
                case "win":
                    HandleWindowAction(root.TryGetProperty("action", out var a) ? a.GetString() : null);
                    break;

                case "drag":
                    Native.ReleaseCapture();
                    Native.SendMessage(Handle, Native.WM_NCLBUTTONDOWN, (IntPtr)Native.HTCAPTION, IntPtr.Zero);
                    PostWinState();
                    break;

                case "resize":
                {
                    var dir = root.TryGetProperty("dir", out var d) ? d.GetString() : null;
                    var code = Native.HitTestCode(dir ?? "");
                    if (code != 0)
                    {
                        Native.ReleaseCapture();
                        Native.SendMessage(Handle, Native.WM_NCLBUTTONDOWN, (IntPtr)code, IntPtr.Zero);
                        PostWinState();
                    }
                    break;
                }

                case "clip.write":
                {
                    var text = root.TryGetProperty("text", out var t) ? t.GetString() ?? "" : "";
                    var ok = SetClipboard(text);
                    Reply(id, ok, new() { ["ok"] = ok });
                    break;
                }

                case "clip.read":
                {
                    var text = GetClipboard();
                    Reply(id, text != null, new() { ["text"] = text ?? "" });
                    break;
                }

                case "ai.translate":
                {
                    var baseUrl = root.TryGetProperty("base", out var b) ? b.GetString() ?? "" : "";
                    var key = root.TryGetProperty("key", out var k) ? k.GetString() ?? "" : "";
                    var model = root.TryGetProperty("model", out var m) ? m.GetString() ?? "" : "";
                    var system = root.TryGetProperty("system", out var sy) ? sy.GetString() ?? "" : "";
                    var user = root.TryGetProperty("user", out var us) ? us.GetString() ?? "" : "";
                    var (ok, content, error) = await CallChatAsync(baseUrl, key, model, system, user);
                    Reply(id, ok, new() { ["content"] = content, ["error"] = error });
                    break;
                }

                case "ai.freeTranslate":
                {
                    var provider = root.TryGetProperty("provider", out var p) ? p.GetString() ?? "mymemory" : "mymemory";
                    var q = root.TryGetProperty("q", out var qq) ? qq.GetString() ?? "" : "";
                    var email = root.TryGetProperty("email", out var em) ? em.GetString() ?? "" : "";
                    var (ok, zh, error) = await CallFreeTranslateAsync(provider, q, email);
                    Reply(id, ok, new() { ["zh"] = zh, ["error"] = error });
                    break;
                }

                case "drop.web":
                {
                    // 页面 DOM drop 转交过来的拖入项：File 走 AdditionalObjects（才拿得到真实路径），
                    // 网页图片地址由页面从 dataTransfer 里解析后随消息带过来。
                    // 注意：普通 postMessage（无附加对象）时 AdditionalObjects 为 null，必须先判空。
                    var rawPaths = new List<string>();
                    var additional = e.AdditionalObjects;
                    if (additional != null)
                    {
                        foreach (var obj in additional)
                        {
                            if (obj is CoreWebView2File file && !string.IsNullOrWhiteSpace(file.Path))
                                rawPaths.Add(file.Path);
                        }
                    }

                    var urls = new List<string>();
                    if (root.TryGetProperty("urls", out var urlArr) && urlArr.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var one in urlArr.EnumerateArray())
                        {
                            var s = one.GetString();
                            if (!string.IsNullOrWhiteSpace(s) && urls.Count < 20) urls.Add(s);
                        }
                    }

                    // 页面兜底：虚拟文件拿不到路径时，页面把内容转 base64 传来，这里落盘进 images 目录
                    var blobs = new List<(string Name, byte[] Bytes)>();
                    if (root.TryGetProperty("blobs", out var blobArr) && blobArr.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var one in blobArr.EnumerateArray())
                        {
                            if (blobs.Count >= 8) break;
                            var name = one.TryGetProperty("name", out var nm) ? nm.GetString() ?? "" : "";
                            var data = one.TryGetProperty("data", out var db) ? db.GetString() : null;
                            if (string.IsNullOrWhiteSpace(data)) continue;
                            try
                            {
                                var comma = data.IndexOf(',');
                                if (data.StartsWith("data:", StringComparison.OrdinalIgnoreCase) && comma > 0)
                                    data = data[(comma + 1)..];
                                var bytes = Convert.FromBase64String(data);
                                if (bytes.Length > 0) blobs.Add((name, bytes));
                            }
                            catch (Exception ex)
                            {
                                Log(ex);
                            }
                        }
                    }

                    // 优先级：真实本地路径 > 页面传来的图片内容 > 网络地址下载
                    var paths = ExpandImagePaths(rawPaths);
                    if (paths.Count == 0)
                    {
                        foreach (var b in blobs)
                        {
                            try { paths.Add(SaveBlobToImages(b.Name, b.Bytes)); }
                            catch (Exception ex) { Log(ex); }
                        }
                    }

                    var remoteUrls = paths.Count > 0 ? new List<string>() : urls;
                    Log($"[drop] 页面拖入 原始 {rawPaths.Count} 项 → 本地 {paths.Count} 项，网络 {remoteUrls.Count} 项，内容 {blobs.Count} 项");

                    if (paths.Count == 0 && remoteUrls.Count == 0)
                    {
                        Post(new Dictionary<string, object?> { ["cmd"] = "drop.reject" });
                        break;
                    }

                    _ = Task.Run(() => ImportDroppedAsync(paths, remoteUrls));
                    break;
                }

                case "log.client":
                    Log("[js] " + (root.TryGetProperty("text", out var logText) ? logText.GetString() : ""));
                    break;

                case "images.pick":
                    PickImages(id);
                    break;

                case "file.save":
                {
                    var name = root.TryGetProperty("name", out var n) ? n.GetString() ?? "tags.txt" : "tags.txt";
                    var text = root.TryGetProperty("text", out var t) ? t.GetString() ?? "" : "";
                    SaveText(id, name, text);
                    break;
                }

                case "file.pick":
                {
                    var filter = root.TryGetProperty("filter", out var f) ? f.GetString() : null;
                    PickTextFile(id, filter);
                    break;
                }

                case "shell.openData":
                    OpenPath(_dataDir);
                    break;

                case "shell.openImages":
                    OpenPath(_imagesDir);
                    break;

                case "shell.openUrl":
                {
                    var url = root.TryGetProperty("url", out var u) ? u.GetString() : null;
                    if (!string.IsNullOrWhiteSpace(url)) OpenExternal(url);
                    break;
                }

                case "app.quit":
                    Close();
                    break;

                /* ---------------- WD 反推 ---------------- */
                case "wd.version":
                    Reply(id, true, new()
                    {
                        ["version"] = AppInfo.Version,
                        ["onnx"] = typeof(InferenceSession).Assembly.GetName().Version?.ToString() ?? ""
                    });
                    break;

                case "wd.scanModels":
                {
                    var dir = root.TryGetProperty("dir", out var dd) ? dd.GetString() : null;
                    if (!string.IsNullOrWhiteSpace(dir)) SetModelDir(dir);
                    Reply(id, true, BuildScanPayload(notify: false));
                    break;
                }

                case "wd.pickModelDir":
                {
                    using var dlg = new FolderBrowserDialog
                    {
                        Description = "选择存放 WD onnx 模型（及同名 csv 词表）的目录",
                        UseDescriptionForTitle = true,
                        ShowNewFolderButton = true,
                        SelectedPath = Directory.Exists(_modelDir) ? _modelDir : AppContext.BaseDirectory
                    };
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                    {
                        SetModelDir(dlg.SelectedPath);
                        Reply(id, true, BuildScanPayload(notify: false));
                        break;
                    }
                    Reply(id, true, new() { ["cancelled"] = true });
                    break;
                }

                case "wd.downloadModel":
                {
                    var model = root.TryGetProperty("model", out var m) ? m.GetString() ?? "" : "";
                    var part = root.TryGetProperty("part", out var p) ? p.GetString() ?? "all" : "all";
                    if (string.IsNullOrWhiteSpace(model)) { Reply(id, false, new() { ["error"] = "缺少 model" }); break; }
                    if (_downloader.Busy) { Reply(id, false, new() { ["error"] = "已有下载任务在进行" }); break; }
                    var dir = ModelDir();
                    Reply(id, true, new() { ["started"] = true, ["dir"] = dir, ["model"] = model });
                    _ = Task.Run(async () =>
                    {
                        var (ok, error) = await _downloader.DownloadAsync(
                            dir, model, part,
                            evt =>
                            {
                                evt["cmd"] = "wd.download";
                                UiPost(evt);
                            },
                            Log);
                        if (!ok) Log("[wd] 下载失败：" + error);
                        var payload = BuildScanPayload(notify: false);
                        payload["cmd"] = "wd.download";
                        payload["phase"] = "finish";
                        payload["model"] = model;
                        payload["success"] = ok;
                        payload["message"] = error;
                        UiPost(payload);
                    });
                    break;
                }

                case "wd.cancelDownload":
                    _downloader.Cancel();
                    Reply(id, true);
                    break;

                case "wd.setModel":
                {
                    var m0 = root.TryGetProperty("model", out var mz) ? mz.GetString() ?? "" : "";
                    var unloaded = false;
                    if (!string.IsNullOrWhiteSpace(m0) && !string.Equals(_wdModel, m0.Trim(), StringComparison.Ordinal))
                    {
                        // 缓存开启（模型常驻）时切模型：先卸载旧模型的会话，避免新旧模型同时占内存
                        if (_keepModel)
                        {
                            _wd.Dispose();
                            _haruka.Dispose();
                            unloaded = true;
                            Log("[cache] 缓存开启，切换模型前已卸载旧模型会话：" + _wdModel);
                        }
                        _wdModel = m0.Trim();
                        SaveSettings();
                        // 预热同步开启时按预热语义立刻加载新模型；预热关闭则等下次点反推再加载
                        if (unloaded && _preloadEnabled) StartHarukaPreload();
                    }
                    Reply(id, true, new()
                    {
                        ["model"] = _wdModel,
                        ["keepModel"] = _keepModel,
                        ["unloaded"] = unloaded,
                        ["preload"] = _preloadEnabled
                    });
                    break;
                }

                /* 推理设备切换：前端仅在切到 GPU 时请求，宿主做「provider DLL + CUDA」检测，
                   不通过就把缺失项回给前端（前端弹窗 + 退回 CPU 档）。 */
                case "wd.device":
                {
                    var dev = root.TryGetProperty("device", out var dv) ? dv.GetString() ?? "cpu" : "cpu";
                    var wantGpu = string.Equals(dev, "cuda", StringComparison.OrdinalIgnoreCase)
                                  || string.Equals(dev, "gpu", StringComparison.OrdinalIgnoreCase);

                    if (!wantGpu)
                    {
                        HarukaTagger.SetDevice("cpu");
                        _haruka.ResetSession();
                        Reply(id, true, new() { ["device"] = "cpu", ["issues"] = new List<object>() });
                        break;
                    }

                    var issues = HarukaTagger.CheckCudaEnvironment();
                    if (issues.Count > 0)
                    {
                        // 检测不通过：宿主侧也保持 CPU，避免后续推理误用 GPU 档
                        HarukaTagger.SetDevice("cpu");
                        _haruka.ResetSession();
                        Reply(id, false, new()
                        {
                            ["device"] = "cpu",
                            ["issues"] = issues,
                            ["error"] = string.Join("；", issues.Select(x => x.title))
                        });
                        break;
                    }

                    HarukaTagger.SetDevice("cuda");
                    _haruka.ResetSession();
                    Log("[haruka] 设备检测通过，已切到 GPU 档");
                    if (_preloadEnabled) StartHarukaPreload();
                    Reply(id, true, new() { ["device"] = "cuda", ["issues"] = new List<object>() });
                    break;
                }

                /* 模型预热开关：只有前端记忆为「开启」时才在启动后跑一次后台预加载 */
                case "wd.preload":
                {
                    var hasOn = root.TryGetProperty("on", out var onv);
                    var on = hasOn && (onv.ValueKind == JsonValueKind.True
                                       || (onv.ValueKind == JsonValueKind.String && onv.GetString() == "1")
                                       || onv.ToString() == "1");
                    _preloadEnabled = on;
                    Log("[haruka] 模型预热：" + (on ? "开启" : "关闭"));
                    if (on) StartHarukaPreload();
                    Reply(id, true, new() { ["on"] = on });
                    break;
                }

                /* 模型缓存开关：关闭（默认）=每次反推结束即释放推理会话；开启=会话常驻内存 */
                case "wd.keepModel":
                {
                    var hasOn = root.TryGetProperty("on", out var onv);
                    var on = hasOn && (onv.ValueKind == JsonValueKind.True
                                       || (onv.ValueKind == JsonValueKind.String && onv.GetString() == "1")
                                       || onv.ToString() == "1");
                    _keepModel = on;
                    _wd.KeepLoaded = on;
                    _haruka.KeepLoaded = on;
                    var released = false;
                    if (!on)
                    {
                        // 关闭缓存即刻把已常驻的会话卸载掉，不必等下一次反推
                        _wd.Dispose();
                        _haruka.Dispose();
                        released = true;
                    }
                    Log("[cache] 模型缓存：" + (on ? "开启（会话常驻）" : "关闭（反推后释放）"));
                    Reply(id, true, new()
                    {
                        ["on"] = on,
                        ["released"] = released,
                        ["wdSession"] = _wd.HasSession,
                        ["harukaSession"] = _haruka.HasSession
                    });
                    break;
                }

                /* 只读探针：核验缓存开关下会话是否真的常驻/已释放 */
                case "wd.cacheState":
                    Reply(id, true, new()
                    {
                        ["keepModel"] = _keepModel,
                        ["preload"] = _preloadEnabled,
                        ["model"] = _wdModel,
                        ["wdSession"] = _wd.HasSession,
                        ["harukaSession"] = _haruka.HasSession,
                        ["provider"] = _haruka.Provider
                    });
                    break;

                case "wd.infer":
                {
                    var url = root.TryGetProperty("url", out var u2) ? u2.GetString() ?? "" : "";
                    var model = root.TryGetProperty("model", out var m2) ? m2.GetString() ?? _wdModel : _wdModel;
                    var imgId = root.TryGetProperty("imgId", out var i2) ? (i2.ValueKind == JsonValueKind.String ? i2.GetString() ?? "" : i2.ToString()) : "";
                    _ = Task.Run(() =>
                    {
                        var (ok, res, ms, error) = RunInfer(url, model);
                        if (ok)
                        {
                            _wdModel = model;
                            // 推理结果落本地缓存（不写原图）；同一张图换模型再推理直接覆盖同一份缓存
                            WriteTagCache(imgId, model, LocalPathOf(url) ?? url, res, ms);
                            UiReply(id, true, new()
                            {
                                ["res"] = res.Select(t => new Dictionary<string, object?>
                                {
                                    ["n"] = t.n, ["s"] = t.s, ["cat"] = t.cat
                                }).ToList(),
                                ["ms"] = ms,
                                ["model"] = model,
                                ["imgId"] = imgId,
                                ["provider"] = _haruka.Provider,
                                // 缓存关闭时应为 false（会话已在推理结束后释放），开启时应为 true
                                ["keepModel"] = _keepModel,
                                ["wdSession"] = _wd.HasSession,
                                ["harukaSession"] = _haruka.HasSession
                            });
                        }
                        else
                        {
                            UiReply(id, false, new() { ["error"] = error, ["imgId"] = imgId });
                        }
                    });
                    break;
                }

                case "wd.inferBatch":
                {
                    var model = root.TryGetProperty("model", out var m3) ? m3.GetString() ?? _wdModel : _wdModel;
                    var list = new List<(string Id, string Url)>();
                    if (root.TryGetProperty("images", out var arr) && arr.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var it in arr.EnumerateArray())
                        {
                            var iid = it.TryGetProperty("id", out var a1) ? a1.GetString() ?? "" : "";
                            var iurl = it.TryGetProperty("url", out var a2) ? a2.GetString() ?? "" : "";
                            if (iurl.Length > 0) list.Add((iid, iurl));
                        }
                    }
                    _batchCts?.Cancel();
                    _batchCts = new CancellationTokenSource();
                    var token = _batchCts.Token;
                    Reply(id, true, new() { ["started"] = true, ["total"] = list.Count, ["model"] = model });
                    _ = Task.Run(() =>
                    {
                        var failed = 0;
                        for (var i = 0; i < list.Count; i++)
                        {
                            if (token.IsCancellationRequested) break;
                            var item = list[i];
                            UiPost(new() { ["cmd"] = "wd.infer", ["phase"] = "itemStart", ["index"] = i, ["total"] = list.Count, ["imgId"] = item.Id });
                            var (ok, res, ms, error) = RunInfer(item.Url, model);
                            if (!ok) failed++;
                            else WriteTagCache(item.Id, model, LocalPathOf(item.Url) ?? item.Url, res, ms);
                            UiPost(new()
                            {
                                ["cmd"] = "wd.infer",
                                ["phase"] = "item",
                                ["index"] = i,
                                ["total"] = list.Count,
                                ["imgId"] = item.Id,
                                ["ok"] = ok,
                                ["ms"] = ms,
                                ["error"] = error,
                                ["res"] = ok
                                    ? res.Select(t => new Dictionary<string, object?> { ["n"] = t.n, ["s"] = t.s, ["cat"] = t.cat }).ToList()
                                    : new List<Dictionary<string, object?>>()
                            });
                        }
                        _wdModel = model;
                        UiPost(new()
                        {
                            ["cmd"] = "wd.infer",
                            ["phase"] = "done",
                            ["total"] = list.Count,
                            ["failed"] = failed,
                            ["cancelled"] = token.IsCancellationRequested,
                            ["model"] = model
                        });
                    });
                    break;
                }

                case "wd.cancelInfer":
                    _batchCts?.Cancel();
                    Reply(id, true);
                    break;

                /* ---------------- WD tag 缓存（独立文件，绝不写原图） ---------------- */
                case "wd.cacheAll":
                    Reply(id, true, new() { ["items"] = LoadAllTagCache() });
                    break;

                case "wd.cacheGet":
                {
                    var key = root.TryGetProperty("key", out var k1)
                        ? (k1.ValueKind == JsonValueKind.String ? k1.GetString() ?? "" : k1.ToString())
                        : "";
                    var item = ReadTagCache(key);
                    if (item == null) Reply(id, true, new() { ["found"] = false });
                    else Reply(id, true, new() { ["found"] = true, ["item"] = item });
                    break;
                }

                case "wd.cacheDel":
                {
                    var key = root.TryGetProperty("key", out var k2)
                        ? (k2.ValueKind == JsonValueKind.String ? k2.GetString() ?? "" : k2.ToString())
                        : "";
                    var removed = false;
                    try
                    {
                        var p = TagCachePathOf(key);
                        if (File.Exists(p)) { File.Delete(p); removed = true; }
                    }
                    catch (Exception ex) { Log(ex); }
                    Reply(id, true, new() { ["removed"] = removed });
                    break;
                }
            }

            await Task.CompletedTask;
        }
        catch (Exception ex)
        {
            Log(ex);
            try
            {
                using var doc2 = JsonDocument.Parse(e.WebMessageAsJson);
                if (doc2.RootElement.TryGetProperty("id", out var rid) && rid.ValueKind == JsonValueKind.Number)
                    Reply(rid.GetInt32(), false, new() { ["error"] = ex.Message });
            }
            catch { /* ignore */ }
        }
    }

    private void HandleWindowAction(string? action)
    {
        switch (action)
        {
            case "min":
                WindowState = FormWindowState.Minimized;
                break;
            case "toggle":
                WindowState = WindowState == FormWindowState.Maximized
                    ? FormWindowState.Normal
                    : FormWindowState.Maximized;
                break;
            case "close":
                Close();
                return;
        }

        BeginInvoke(new Action(PostWinState));
    }

    private void PostWinState()
    {
        Post(new Dictionary<string, object?>
        {
            ["cmd"] = "win.state",
            ["maximized"] = WindowState == FormWindowState.Maximized
        });
    }

    private void Post(object payload)
    {
        try
        {
            if (_web.CoreWebView2 == null) return;
            var json = JsonSerializer.Serialize(payload, payload.GetType());
            _web.CoreWebView2.PostWebMessageAsJson(json);
        }
        catch (Exception ex)
        {
            Log(ex);
        }
    }

    private void Reply(int id, bool ok, Dictionary<string, object?>? extra = null)
    {
        var payload = new Dictionary<string, object?>
        {
            ["cmd"] = "reply",
            ["id"] = id,
            ["ok"] = ok
        };
        if (extra != null)
        {
            foreach (var kv in extra) payload[kv.Key] = kv.Value;
        }
        Post(payload);
    }

    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(90) };

    /// <summary>转发到兼容 OpenAI Chat Completions 的接口；密钥只在本机使用，不落盘。</summary>
    private static async Task<(bool ok, string content, string error)> CallChatAsync(
        string baseUrl, string key, string model, string system, string user)
    {
        if (string.IsNullOrWhiteSpace(baseUrl)) return (false, "", "未填写 Base URL");
        if (string.IsNullOrWhiteSpace(model)) return (false, "", "未填写模型");
        var url = baseUrl.Trim().TrimEnd('/') + "/chat/completions";
        var payload = new
        {
            model,
            temperature = 0,
            messages = new object[]
            {
                new { role = "system", content = system },
                new { role = "user", content = user }
            }
        };
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, url);
            req.Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json");
            if (!string.IsNullOrWhiteSpace(key))
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key.Trim());
            using var res = await Http.SendAsync(req);
            var body = await res.Content.ReadAsStringAsync();
            if (!res.IsSuccessStatusCode)
                return (false, "", $"HTTP {(int)res.StatusCode} {Clip(body, 200)}");
            using var doc = JsonDocument.Parse(body);
            var content = doc.RootElement
                .GetProperty("choices")[0]
                .GetProperty("message")
                .GetProperty("content")
                .GetString() ?? "";
            return (true, content, "");
        }
        catch (Exception ex)
        {
            return (false, "", ex.GetBaseException().Message);
        }
    }

    /// <summary>免费机器翻译：MyMemory / Google，均无需密钥。译文只用于本地缓存。</summary>
    private static async Task<(bool ok, string zh, string error)> CallFreeTranslateAsync(string provider, string q, string email)
    {
        if (string.IsNullOrWhiteSpace(q)) return (false, "", "没有待翻译内容");
        try
        {
            string url;
            if (string.Equals(provider, "google", StringComparison.OrdinalIgnoreCase))
            {
                url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q="
                    + Uri.EscapeDataString(q);
            }
            else
            {
                url = "https://api.mymemory.translated.net/get?q=" + Uri.EscapeDataString(q)
                    + "&langpair=" + Uri.EscapeDataString("en|zh-CN");
                // 填入邮箱可把 MyMemory 每日免费额度从 5000 字符提升到 50000，邮箱只发给 MyMemory
                var mail = (email ?? "").Trim();
                if (mail.Contains('@')) url += "&de=" + Uri.EscapeDataString(mail);
            }
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.UserAgent.ParseAdd("Mozilla/5.0 TagForge/1.0");
            // 免费接口单独限时：额度用尽会立刻 429，网络不通时也要尽快回退到另一个引擎
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            using var res = await Http.SendAsync(req, cts.Token);
            var body = await res.Content.ReadAsStringAsync(cts.Token);
            if (!res.IsSuccessStatusCode)
            {
                if ((int)res.StatusCode == 429) return (false, "", "HTTP 429 今日免费额度已用尽");
                return (false, "", $"HTTP {(int)res.StatusCode} {Clip(body, 160)}");
            }
            using var doc = JsonDocument.Parse(body);
            var zh = "";
            if (string.Equals(provider, "google", StringComparison.OrdinalIgnoreCase))
            {
                if (doc.RootElement.ValueKind == JsonValueKind.Array && doc.RootElement.GetArrayLength() > 0)
                {
                    var seg = doc.RootElement[0];
                    if (seg.ValueKind == JsonValueKind.Array)
                        foreach (var part in seg.EnumerateArray())
                            if (part.ValueKind == JsonValueKind.Array && part.GetArrayLength() > 0)
                                zh += part[0].GetString() ?? "";
                }
            }
            else
            {
                // MyMemory 额度用尽时也可能回 200，但 responseData / translatedText 可能缺失
                if (doc.RootElement.TryGetProperty("responseData", out var data)
                    && data.TryGetProperty("translatedText", out var textEl))
                    zh = textEl.GetString() ?? "";
            }
            zh = System.Net.WebUtility.HtmlDecode(zh ?? "");
            // MyMemory 额度用尽时可能仍回 200，把警告文案放进 translatedText，不能当作译文缓存
            if (zh.Contains("MYMEMORY WARNING", StringComparison.OrdinalIgnoreCase)
                || zh.Contains("USED ALL AVAILABLE FREE TRANSLATIONS", StringComparison.OrdinalIgnoreCase)
                || zh.Contains("NEXT AVAILABLE IN", StringComparison.OrdinalIgnoreCase))
                return (false, "", "HTTP 429 今日免费额度已用尽：" + Clip(zh, 120));
            return (true, zh ?? "", "");
        }
        catch (OperationCanceledException)
        {
            return (false, "", "请求超时（15 秒）");
        }
        catch (Exception ex)
        {
            return (false, "", ex.GetBaseException().Message);
        }
    }

    private static string Clip(string text, int max) =>
        string.IsNullOrEmpty(text) ? "" : (text.Length <= max ? text : text[..max] + "…");

    private static bool SetClipboard(string text)
    {
        for (var attempt = 0; attempt < 6; attempt++)
        {
            try
            {
                Clipboard.SetText(text);
                return true;
            }
            catch
            {
                Thread.Sleep(25);
            }
        }
        return false;
    }

    private static string? GetClipboard()
    {
        for (var attempt = 0; attempt < 6; attempt++)
        {
            try
            {
                return Clipboard.ContainsText() ? Clipboard.GetText() : null;
            }
            catch
            {
                Thread.Sleep(25);
            }
        }
        return null;
    }

    /* ---------------- 拖放导入 ---------------- */
    // 策略与「导入图片」完全一致：本地图片只引用原路径 + 缓存缩略图（原图零复制）；
    // 网络图片先下载到 images 目录落地，再按常规导入生成缩略图。

    private static readonly string[] DropImageExts =
        { ".png", ".jpg", ".jpeg", ".jpe", ".jfif", ".webp", ".bmp", ".gif", ".avif" };

    private static readonly Regex HtmlImgSrc = new(
        @"<img\b[^>]*\bsrc\s*=\s*[""']([^""']+)[""']", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private bool _dropHover;
    private int _dragLeaveStamp;
    private long _dragProbeAt;

    private void OnFilesDragEnter(object? sender, DragEventArgs e)
    {
        _dragLeaveStamp++;   // 取消尚未生效的 DragLeave 隐藏

        // 只要带数据就先接受，避免格式判断失败让光标变成禁止图案；能不能导入在 Drop 阶段再判定。
        var ok = e.Data != null;
        e.Effect = ok ? DragDropEffects.Copy : DragDropEffects.None;
        PostDropHover(ok);

        ProbeDrag(sender, e);
    }

    /// <summary>诊断用：记录拖拽进入时的数据格式，便于定位「光标禁止 / 拖不进来」。</summary>
    private void ProbeDrag(object? sender, DragEventArgs e)
    {
        var now = Environment.TickCount64;
        if (now - _dragProbeAt < 700) return;
        _dragProbeAt = now;

        string forms;
        bool fileDrop;
        int urls;
        try
        {
            forms = e.Data == null ? "null" : string.Join("|", e.Data.GetFormats(false));
            fileDrop = e.Data != null && HasLocalFiles(e.Data);
            urls = e.Data == null ? 0 : ImageUrlsOf(e.Data).Count;
        }
        catch (Exception ex)
        {
            Log(ex);
            forms = "probe-error";
            fileDrop = false;
            urls = 0;
        }

        Log($"[drop] enter src={sender?.GetType().Name} formats=[{forms}] fileDrop={fileDrop} urls={urls} effect={e.Effect}");
    }

    private async void OnFilesDragLeave(object? sender, EventArgs e)
    {
        // 拖拽在窗口内跨控件移动时也会触发 DragLeave，延迟一点再隐藏，避免遮罩闪烁
        var stamp = ++_dragLeaveStamp;
        await Task.Delay(140);
        if (IsDisposed || stamp != _dragLeaveStamp) return;
        PostDropHover(false);
    }

    private void OnFilesDragDrop(object? sender, DragEventArgs e)
    {
        PostDropHover(false);
        if (e.Data == null) return;

        // 浏览器里拖出来的图片：FileDrop 给的是随时会被清理的临时文件，
        // 因此只要能拿到网络地址就优先按网络图片落地保存。
        var urls = ImageUrlsOf(e.Data);
        var paths = urls.Count > 0 ? new List<string>() : LocalFilesOf(e.Data);

        if (paths.Count == 0 && urls.Count == 0)
        {
            Post(new Dictionary<string, object?> { ["cmd"] = "drop.reject" });
            return;
        }

        Log($"[drop] 本地 {paths.Count} 项，网络 {urls.Count} 项");
        _ = Task.Run(() => ImportDroppedAsync(paths, urls));
    }

    private void PostDropHover(bool on)
    {
        if (_dropHover == on) return;
        _dropHover = on;
        Post(new Dictionary<string, object?> { ["cmd"] = "drop.hover", ["on"] = on });
    }

    private static bool HasLocalFiles(IDataObject data)
    {
        try { return data.GetDataPresent(DataFormats.FileDrop); }
        catch { return false; }
    }

    /// <summary>从拖放数据里挑出网络图片地址（浏览器拖图会带 HTML 片段 / uri-list）。</summary>
    private static List<string> ImageUrlsOf(IDataObject data)
    {
        var urls = new List<string>();

        void Add(string? raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return;
            var s = raw.Trim().Trim('"', '\'', '<', '>');
            if (s.StartsWith("//", StringComparison.Ordinal)) s = "https:" + s;
            if (!s.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
                !s.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return;
            if (urls.Contains(s, StringComparer.OrdinalIgnoreCase)) return;
            urls.Add(s);
        }

        try
        {
            if (data.GetDataPresent(DataFormats.Html))
            {
                var html = data.GetData(DataFormats.Html) as string ?? "";
                foreach (Match m in HtmlImgSrc.Matches(html)) Add(m.Groups[1].Value);
            }
            if (data.GetDataPresent("text/uri-list"))
            {
                var list = data.GetData("text/uri-list") as string ?? "";
                foreach (var line in list.Split('\n')) Add(line);
            }
            if (urls.Count == 0 && data.GetDataPresent(DataFormats.UnicodeText))
            {
                var text = data.GetData(DataFormats.UnicodeText) as string ?? "";
                foreach (var line in text.Split('\n')) Add(line);
            }
        }
        catch { /* 忽略无法解析的拖放格式 */ }

        if (urls.Count > 20) urls.RemoveRange(20, urls.Count - 20);
        return urls;
    }

    /// <summary>拖入的本地文件 / 文件夹（文件夹递归收取图片，最多 300 张）。</summary>
    private List<string> LocalFilesOf(IDataObject data)
    {
        string[]? dropped = null;
        try { dropped = data.GetData(DataFormats.FileDrop) as string[]; } catch { }
        return dropped == null ? new List<string>() : ExpandImagePaths(dropped);
    }

    /// <summary>把拖入的路径展开成图片文件清单：文件夹递归、非图片按扩展名过滤。</summary>
    private static List<string> ExpandImagePaths(IEnumerable<string> dropped)
    {
        var list = new List<string>();

        foreach (var p in dropped)
        {
            if (string.IsNullOrWhiteSpace(p)) continue;
            try
            {
                if (Directory.Exists(p))
                {
                    foreach (var f in Directory.EnumerateFiles(p, "*", SearchOption.AllDirectories))
                    {
                        if (!DropImageExts.Contains(Path.GetExtension(f), StringComparer.OrdinalIgnoreCase)) continue;
                        list.Add(f);
                        if (list.Count >= 300) return list;
                    }
                    continue;
                }
                if (!File.Exists(p)) continue;
                // 单文件也按图片扩展名过滤，非图片直接跳过（前端会提示只支持图片）
                if (!DropImageExts.Contains(Path.GetExtension(p), StringComparer.OrdinalIgnoreCase)) continue;
                list.Add(p);
            }
            catch { /* 无权限等异常路径直接跳过 */ }
        }
        return list;
    }

    private async Task ImportDroppedAsync(List<string> paths, List<string> urls)
    {
        var items = new List<Dictionary<string, object?>>();
        var errors = new List<Dictionary<string, object?>>();

        foreach (var p in paths)
        {
            try { items.Add(ImportImage(p)); }
            catch (Exception ex)
            {
                Log(ex);
                errors.Add(new() { ["name"] = Path.GetFileName(p), ["reason"] = ex.Message });
            }
        }

        foreach (var u in urls)
        {
            try { items.Add(await ImportRemoteImageAsync(u)); }
            catch (Exception ex)
            {
                Log(ex);
                errors.Add(new() { ["name"] = u, ["reason"] = ex.Message });
            }
        }

        UiPost(new Dictionary<string, object?>
        {
            ["cmd"] = "drop.import",
            ["items"] = items,
            ["errors"] = errors,
            ["local"] = paths.Count,
            ["remote"] = urls.Count
        });
    }

    /// <summary>网络图片：下载后落盘到 images 目录（本地留存一份，避免来源失效），再按常规导入。</summary>
    private async Task<Dictionary<string, object?>> ImportRemoteImageAsync(string url)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, url);
        req.Headers.TryAddWithoutValidation("User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 TagForge/1.0");
        req.Headers.TryAddWithoutValidation("Accept", "image/avif,image/webp,image/png,image/*,*/*;q=0.8");

        using var res = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
        if (!res.IsSuccessStatusCode) throw new InvalidOperationException($"下载失败 HTTP {(int)res.StatusCode}");

        var bytes = await res.Content.ReadAsByteArrayAsync();
        if (bytes.Length == 0) throw new InvalidOperationException("下载内容为空");

        var mediaType = res.Content.Headers.ContentType?.MediaType ?? "";
        if (mediaType.StartsWith("text/", StringComparison.OrdinalIgnoreCase) ||
            mediaType.Contains("html", StringComparison.OrdinalIgnoreCase) ||
            mediaType.Contains("json", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("该地址不是图片");

        var hash = Convert.ToHexString(SHA1.HashData(bytes)).ToLowerInvariant()[..16];
        var dest = Path.Combine(_imagesDir, hash + ImageExtFor(url, mediaType, bytes));
        if (!File.Exists(dest)) File.WriteAllBytes(dest, bytes);

        var item = ImportImage(dest);
        item["origin"] = url;   // 记录来源地址，便于回溯
        item["remote"] = true;
        return item;
    }

    /// <summary>页面传来的图片内容（虚拟文件没有本地路径）：按内容 hash 落盘进 images 目录，返回本地路径。</summary>
    private string SaveBlobToImages(string name, byte[] bytes)
    {
        var hash = Convert.ToHexString(SHA1.HashData(bytes)).ToLowerInvariant()[..16];
        var ext = ImageExtFor(name ?? "", "", bytes);
        var dest = Path.Combine(_imagesDir, hash + ext);
        if (!File.Exists(dest)) File.WriteAllBytes(dest, bytes);
        return dest;
    }

    private static string ImageExtFor(string url, string mediaType, byte[] bytes)
    {
        var mt = mediaType.ToLowerInvariant();
        if (mt.Contains("jpeg") || mt.Contains("jpg")) return ".jpg";
        if (mt.Contains("png")) return ".png";
        if (mt.Contains("webp")) return ".webp";
        if (mt.Contains("gif")) return ".gif";
        if (mt.Contains("bmp")) return ".bmp";
        if (mt.Contains("avif")) return ".avif";

        if (bytes.Length >= 12)
        {
            if (bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47) return ".png";
            if (bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF) return ".jpg";
            if (bytes[0] == 0x47 && bytes[1] == 0x49 && bytes[2] == 0x46) return ".gif";
            if (bytes[0] == 0x42 && bytes[1] == 0x4D) return ".bmp";
            if (bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46 &&
                bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50) return ".webp";
        }

        var ext = Path.GetExtension(Uri.TryCreate(url, UriKind.Absolute, out var u) ? u.AbsolutePath : url).ToLowerInvariant();
        return DropImageExts.Contains(ext, StringComparer.OrdinalIgnoreCase) ? ext : ".jpg";
    }

    private void PickImages(int id)
    {
        using var dlg = new OpenFileDialog
        {
            Title = "导入图片",
            Filter = "图片文件|*.png;*.jpg;*.jpeg;*.webp;*.bmp|所有文件|*.*",
            Multiselect = true,
            CheckFileExists = true
        };

        if (dlg.ShowDialog(this) != DialogResult.OK)
        {
            Reply(id, true, new() { ["items"] = Array.Empty<object>() });
            return;
        }

        var items = new List<Dictionary<string, object?>>();
        foreach (var path in dlg.FileNames)
        {
            try
            {
                items.Add(ImportImage(path));
            }
            catch (Exception ex)
            {
                Log(ex);
            }
        }

        Reply(id, true, new() { ["items"] = items });
    }

    private Dictionary<string, object?> ImportImage(string path)
    {
        var fullPath = Path.GetFullPath(path);
        var bytes = File.ReadAllBytes(fullPath);
        var hash = Convert.ToHexString(SHA1.HashData(bytes)).ToLowerInvariant()[..16];

        // 本地已有图片：整份不复制、不搬运，仅引用原文件路径；只缓存一张小预览图供队列/列表展示。
        // 原图只在其自身位置保存一份，避免 34MB 照片变成 68MB 占用。
        var info = ImageMeta.Inspect(bytes);
        var thumbPath = EnsureThumb(fullPath, hash);   // 固定尺寸预览缩略图（可失败，失败回退原图）

        return new Dictionary<string, object?>
        {
            ["id"] = hash,
            ["name"] = Path.GetFileName(fullPath),
            ["w"] = info.Width,
            ["h"] = info.Height,
            ["url"] = new Uri(fullPath).AbsoluteUri,
            ["thumb"] = string.IsNullOrEmpty(thumbPath) ? "" : new Uri(thumbPath).AbsoluteUri,
            ["prompt"] = info.Positive ?? "",
            ["negative"] = info.Negative ?? "",
            ["source"] = info.Source ?? ""
        };
    }

    /// <summary>生成固定尺寸预览缩略图存于 _thumb/{hash}.jpg，返回缩略图绝对路径，失败返回 null。</summary>
    private string? EnsureThumb(string imagePath, string hash)
    {
        var thumbDir = Path.Combine(_imagesDir, "_thumb");
        try { Directory.CreateDirectory(thumbDir); } catch { return null; }
        var thumbPath = Path.Combine(thumbDir, $"{hash}.jpg");
        if (File.Exists(thumbPath)) return thumbPath;
        try
        {
            // 走 ImageDecode：GDI+ 解不了 WebP，缩略图也要能落到 WIC 才不至于整页回退原图
            using var bmp = ImageDecode.Load(imagePath);
            int maxDim = 512;
            double ratio = Math.Min(1.0, Math.Min((double)maxDim / bmp.Width, (double)maxDim / bmp.Height));
            int w = Math.Max(1, (int)(bmp.Width * ratio));
            int h = Math.Max(1, (int)(bmp.Height * ratio));
            using var resized = new Bitmap(w, h);
            using var g = Graphics.FromImage(resized);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.DrawImage(bmp, new Rectangle(0, 0, w, h), 0, 0, bmp.Width, bmp.Height, GraphicsUnit.Pixel);
            resized.Save(thumbPath, ImageFormat.Jpeg);
            return thumbPath;
        }
        catch
        {
            // 生成失败（例如 WebP 等 GDI+ 不支持的格式）：前端回退加载原图，不影响功能
            return null;
        }
    }

    private void SaveText(int id, string name, string text)
    {
        // 按扩展名给出合适的过滤器：导出词库时会用 .json / .csv
        var ext = Path.GetExtension(name).ToLowerInvariant();
        var filter = ext switch
        {
            ".json" => "JSON 文件|*.json|所有文件|*.*",
            ".csv" => "CSV 文件|*.csv|所有文件|*.*",
            _ => "文本文件|*.txt|所有文件|*.*"
        };

        using var dlg = new SaveFileDialog
        {
            Title = "导出",
            FileName = name,
            Filter = filter,
            OverwritePrompt = true
        };

        if (dlg.ShowDialog(this) != DialogResult.OK)
        {
            Reply(id, false);
            return;
        }

        try
        {
            File.WriteAllText(dlg.FileName, text, new UTF8Encoding(false));
            Reply(id, true, new() { ["path"] = dlg.FileName });
        }
        catch (Exception ex)
        {
            Log(ex);
            Reply(id, false);
        }
    }

    // 读取用户选择的词表文件（JSON / CSV / TXT），内容回传给页面解析
    private void PickTextFile(int id, string? filter)
    {
        using var dlg = new OpenFileDialog
        {
            Title = "选择词表文件",
            Filter = string.IsNullOrWhiteSpace(filter)
                ? "词表文件|*.json;*.csv;*.txt|所有文件|*.*"
                : filter,
            CheckFileExists = true
        };

        if (dlg.ShowDialog(this) != DialogResult.OK)
        {
            Reply(id, true, new() { ["cancelled"] = true });
            return;
        }

        try
        {
            var info = new FileInfo(dlg.FileName);
            if (info.Length > 64 * 1024 * 1024)
            {
                Reply(id, false, new() { ["error"] = "文件过大（超过 64MB）" });
                return;
            }
            var text = File.ReadAllText(dlg.FileName, Encoding.UTF8);
            Reply(id, true, new()
            {
                ["name"] = info.Name,
                ["path"] = dlg.FileName,
                ["text"] = text
            });
        }
        catch (Exception ex)
        {
            Log(ex);
            Reply(id, false, new() { ["error"] = ex.Message });
        }
    }

    /* ---------------- WD 反推：模型目录 / 扫描 / 推理 ---------------- */

    /// <summary>当前模型目录；未配置时默认 exe 目录下 models，并按需创建。</summary>
    private string ModelDir()
    {
        if (!string.IsNullOrWhiteSpace(_modelDir))
        {
            try { Directory.CreateDirectory(_modelDir); } catch { /* ignore */ }
            // 已保存目录里没有任何 .onnx 时，仍尝试回落探测 ComfyUI 目录，避免上次误选的空目录把界面卡死
            if (WdModels.Scan(_modelDir).Count == 0)
            {
                var alt = WdModels.DetectComfyDirs().FirstOrDefault(d => !string.Equals(d, _modelDir, StringComparison.OrdinalIgnoreCase));
                if (!string.IsNullOrEmpty(alt))
                {
                    _modelDir = alt;
                    _wdDetectNotice = "已检测到 ComfyUI 模型目录：" + _modelDir;
                    SaveSettings();
                }
            }
            return _modelDir;
        }

        // 首次启动：默认 <exe>\models，若为空则探测 ComfyUI 目录
        var def = Path.Combine(AppContext.BaseDirectory, "models");
        try { Directory.CreateDirectory(def); } catch { /* ignore */ }

        if (WdModels.Scan(def).Count == 0)
        {
            var detected = WdModels.DetectComfyDirs();
            if (detected.Count > 0)
            {
                _modelDir = detected[0];
                _wdDetectNotice = "已检测到 ComfyUI 模型目录：" + _modelDir;
                SaveSettings();
                return _modelDir;
            }
        }

        _modelDir = def;
        SaveSettings();
        return _modelDir;
    }

    private string _wdDetectNotice = "";

    /// <summary>
    /// 参与扫描的全部模型目录：始终包含 exe 同级的 .\models，再加上用户自定义目录（去重，.\\models 优先）。
    /// 这样把模型丢进 exe 目录下的 models 就能被自动发现，不必再手动选目录。
    /// </summary>
    private List<string> AllModelDirs()
    {
        var dirs = new List<string>();
        var exeModels = Path.Combine(AppContext.BaseDirectory, "models");
        try { Directory.CreateDirectory(exeModels); } catch { /* ignore */ }
        dirs.Add(exeModels);

        try
        {
            var cur = ModelDir();
            if (!string.IsNullOrWhiteSpace(cur) &&
                !dirs.Contains(cur, StringComparer.OrdinalIgnoreCase))
                dirs.Add(cur);
        }
        catch { /* ignore */ }

        return dirs;
    }

    /// <summary>合并扫描 .\models 与自定义目录。</summary>
    private List<WdModelEntry> ScanAllModels() => WdModels.ScanMany(AllModelDirs());

    /// <summary>记住用户选择的模型目录并持久化。</summary>
    private void SetModelDir(string dir)
    {
        try
        {
            dir = Path.GetFullPath(dir);
            Directory.CreateDirectory(dir);
        }
        catch (Exception ex)
        {
            Log(ex);
        }
        _modelDir = dir;
        SaveSettings();
    }

    /// <summary>扫描结果 + 探测到的候选目录，作为前端面板数据。</summary>
    private Dictionary<string, object?> BuildScanPayload(bool notify)
    {
        var dirs = AllModelDirs();
        var dir = dirs.Count > 0 ? dirs[dirs.Count - 1] : ModelDir();
        var models = WdModels.ScanMany(dirs);
        var detected = WdModels.DetectComfyDirs();

        // 保留用户已选模型（即使未下载 / 不完整），避免扫描时被自动改成别的模型；
        // 只有从未选过模型时才自动挑一个可用的。
        if (string.IsNullOrWhiteSpace(_wdModel))
        {
            var auto = models.FirstOrDefault(m => m.Status == "ok") ?? models.FirstOrDefault();
            if (auto != null)
            {
                _wdModel = auto.Name;
                SaveSettings();
            }
        }

        var notice = _wdDetectNotice;
        if (!string.IsNullOrWhiteSpace(notice)) _wdDetectNotice = "";

        return new()
        {
            ["ok"] = true,
            ["dir"] = dir,
            ["dirs"] = dirs,
            ["defaultDir"] = Path.Combine(AppContext.BaseDirectory, "models"),
            ["exeDir"] = AppContext.BaseDirectory,
            ["models"] = models.Select(m => m.ToDict()).ToList(),
            ["detected"] = detected,
            ["model"] = _wdModel,
            ["needDownload"] = models.All(m => m.Status != "ok"),
            ["notice"] = notice,
            ["catalog"] = WdModels.Catalog.Select(c => new Dictionary<string, object?>
            {
                ["id"] = c.Id,
                ["sizeMb"] = c.SizeMb
            }).ToList()
        };
    }

    /// <summary>
    /// 界面起来后在后台线程预热 Haruka 模型（建会话 + 首帧空推理），
    /// 用户第一次点反推时不再等加载。失败静默忽略，不影响任何功能。
    /// </summary>
    private void StartHarukaPreload()
    {
        if (!_preloadEnabled) return;
        var wanted = _wdModel;
        _ = Task.Run(() =>
        {
            try
            {
                var models = ScanAllModels();
                var entry = models.FirstOrDefault(m => m.Name == wanted && m.Engine == "haruka" && m.Status == "ok")
                            ?? models.FirstOrDefault(m => m.Engine == "haruka" && m.Status == "ok");
                if (entry == null) return;

                Log($"[haruka] 后台预加载开始：{entry.Name}");
                var sw = System.Diagnostics.Stopwatch.StartNew();
                _haruka.Preload(entry.Path, entry.CsvPath);
                Log($"[haruka] 后台预加载结束（{_haruka.Provider}）：{sw.ElapsedMilliseconds} ms");
            }
            catch (Exception ex) { Log(ex); }
        });
    }

    /// <summary>同步执行一次推理（在后台线程调用）。按模型类型分流：haruka 走 HarukaTagger，其余走 WD。</summary>
    private (bool ok, List<WdTag> res, long ms, string error) RunInfer(string url, string model)
    {
        try
        {
            var path = LocalPathOf(url);
            if (path == null || !File.Exists(path)) return (false, new(), 0, "图片文件不存在");

            var entry = ScanAllModels().FirstOrDefault(m => m.Name == model);
            if (entry == null) return (false, new(), 0, "模型目录里没有该模型：" + model + "（可在面板下载补齐）");
            if (entry.Status == "nocsv") return (false, new(), 0, "缺少同名词表：" + entry.Name + ".csv");
            if (entry.Status == "notag") return (false, new(), 0, "Haruka 模型缺少词表 tags.json（可在面板补齐）");
            if (entry.Status != "ok") return (false, new(), 0, "模型文件不完整：" + entry.Name);

            _wdModel = entry.Name;
            var r = entry.Engine == "haruka"
                ? _haruka.Infer(entry.Path, entry.CsvPath, path)
                : _wd.Infer(entry.Path, entry.CsvPath, path);
            return (true, r.Tags, r.Ms, "");
        }
        catch (Exception ex)
        {
            Log(ex);
            return (false, new(), 0, ex.Message);
        }
    }

    /* ---------------- WD tag 缓存：按图片 id 落独立 json，绝不写回原图 ---------------- */

    private string TagCacheDir()
    {
        var dir = Path.Combine(_dataDir, "tagcache");
        if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
        return dir;
    }

    /// <summary>把图片 id 收敛成安全文件名（去掉路径分隔符等）。</summary>
    private static string TagCacheKey(string? key)
    {
        var sb = new StringBuilder();
        foreach (var c in key ?? "")
        {
            if (char.IsLetterOrDigit(c) || c == '-' || c == '_') sb.Append(c);
            if (sb.Length >= 64) break;
        }
        return sb.Length > 0 ? sb.ToString() : "unknown";
    }

    private string TagCachePathOf(string? key) => Path.Combine(TagCacheDir(), TagCacheKey(key) + ".json");

    private static List<Dictionary<string, object?>> TagsToDicts(List<WdTag> res) =>
        res.Select(t => new Dictionary<string, object?>
        {
            ["n"] = t.n,
            ["s"] = t.s,
            ["cat"] = t.cat
        }).ToList();

    /// <summary>推理成功后写缓存。同一张图换模型再推理，直接覆盖同一份缓存文件。</summary>
    private void WriteTagCache(string? key, string model, string sourcePath, List<WdTag> res, long ms)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(key) || res == null) return;
            var payload = new Dictionary<string, object?>
            {
                ["id"] = TagCacheKey(key),
                ["model"] = model ?? "",
                ["ms"] = ms,
                ["source"] = sourcePath ?? "",
                ["updated"] = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"),
                ["res"] = TagsToDicts(res)
            };
            var dest = TagCachePathOf(key);
            var tmp = dest + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(payload));
            File.Move(tmp, dest, true);   // 覆盖旧缓存
        }
        catch (Exception ex)
        {
            Log(ex);
        }
    }

    private Dictionary<string, object?>? ReadTagCache(string? key)
    {
        try
        {
            var p = TagCachePathOf(key);
            if (!File.Exists(p)) return null;
            return JsonSerializer.Deserialize<Dictionary<string, object?>>(File.ReadAllText(p));
        }
        catch (Exception ex)
        {
            Log(ex);
            return null;
        }
    }

    private List<Dictionary<string, object?>> LoadAllTagCache()
    {
        var list = new List<Dictionary<string, object?>>();
        try
        {
            foreach (var f in Directory.EnumerateFiles(TagCacheDir(), "*.json"))
            {
                try
                {
                    using var doc = JsonDocument.Parse(File.ReadAllText(f));
                    var e = doc.RootElement;
                    var id = e.TryGetProperty("id", out var pid) ? pid.GetString() ?? "" : "";
                    if (string.IsNullOrEmpty(id)) id = Path.GetFileNameWithoutExtension(f);
                    var count = e.TryGetProperty("res", out var r) && r.ValueKind == JsonValueKind.Array ? r.GetArrayLength() : 0;
                    if (count == 0) continue;
                    list.Add(new Dictionary<string, object?>
                    {
                        ["id"] = id,
                        ["model"] = e.TryGetProperty("model", out var m) ? m.GetString() ?? "" : "",
                        ["ms"] = e.TryGetProperty("ms", out var ms) && ms.ValueKind == JsonValueKind.Number ? ms.GetInt64() : 0L,
                        ["updated"] = e.TryGetProperty("updated", out var u) ? u.GetString() ?? "" : "",
                        ["source"] = e.TryGetProperty("source", out var src) ? src.GetString() ?? "" : "",
                        ["count"] = count
                    });
                }
                catch { /* 单个坏文件跳过 */ }
            }
        }
        catch (Exception ex)
        {
            Log(ex);
        }
        return list;
    }

    private static string? LocalPathOf(string url)
    {
        if (string.IsNullOrWhiteSpace(url)) return null;
        try
        {
            if (url.StartsWith("file:", StringComparison.OrdinalIgnoreCase)) return new Uri(url).LocalPath;
            if (Path.IsPathRooted(url)) return url;
            return null;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>后台线程安全地回消息（WebView2 只能在 UI 线程投递）。</summary>
    private void UiPost(Dictionary<string, object?> payload)
    {
        try
        {
            if (IsDisposed || !IsHandleCreated) return;
            BeginInvoke(new Action(() => Post(payload)));
        }
        catch { /* ignore */ }
    }

    private void UiReply(int id, bool ok, Dictionary<string, object?>? extra = null)
    {
        try
        {
            if (IsDisposed || !IsHandleCreated) return;
            BeginInvoke(new Action(() => Reply(id, ok, extra)));
        }
        catch { /* ignore */ }
    }

    private void OpenPath(string path)
    {
        try
        {
            Process.Start(new ProcessStartInfo { FileName = path, UseShellExecute = true });
        }
        catch (Exception ex)
        {
            Log(ex);
        }
    }

    private void OpenExternal(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return;
        if (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return;
        OpenPath(url);
    }

    private void LoadSettings()
    {
        try
        {
            if (!File.Exists(_settingsPath)) return;
            var json = File.ReadAllText(_settingsPath);
            var s = JsonSerializer.Deserialize<WindowSettings>(json);
            if (s == null) return;

            var w = Math.Max(s.W, MinimumSize.Width);
            var h = Math.Max(s.H, MinimumSize.Height);
            var rect = new Rectangle(s.X, s.Y, w, h);
            var visible = Screen.AllScreens.Any(sc => sc.WorkingArea.IntersectsWith(rect));
            if (visible) Bounds = rect;

            if (s.Maximized) WindowState = FormWindowState.Maximized;

            _modelDir = s.ModelDir ?? "";
            _wdModel = s.WdModel ?? "";
        }
        catch (Exception ex)
        {
            Log(ex);
        }
    }

    private void SaveSettings()
    {
        try
        {
            var b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            var s = new WindowSettings
            {
                X = b.X,
                Y = b.Y,
                W = b.Width,
                H = b.Height,
                Maximized = WindowState == FormWindowState.Maximized,
                ModelDir = _modelDir,
                WdModel = _wdModel
            };
            File.WriteAllText(_settingsPath, JsonSerializer.Serialize(s));
        }
        catch (Exception ex)
        {
            Log(ex);
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        SaveSettings();
        base.OnFormClosing(e);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !_disposed)
        {
            _disposed = true;
            try { _web.Dispose(); } catch { }
            try { _wd.Dispose(); } catch { }
            try { _haruka.Dispose(); } catch { }
        }
        base.Dispose(disposing);
    }

    private void Log(Exception ex) => Log(ex.ToString());

    private void Log(string message)
    {
        try
        {
            File.AppendAllText(Path.Combine(_dataDir, "log.txt"),
                $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {message}{Environment.NewLine}");
        }
        catch { /* ignore */ }
    }

    private sealed class WindowSettings
    {
        public int X { get; set; }
        public int Y { get; set; }
        public int W { get; set; }
        public int H { get; set; }
        public bool Maximized { get; set; }
        public string? ModelDir { get; set; }
        public string? WdModel { get; set; }
    }
}
