using System.Threading;

namespace TagForge;

internal static class Program
{
    private const string MutexName = @"Local\TagForge.Desktop.SingleInstance.v1";
    private static Mutex? _mutex;

    [STAThread]
    private static void Main()
    {
        // 进程初始化阶段先把 CUDA / cuDNN 运行库目录挂进 PATH，
        // 让 onnxruntime_providers_cuda.dll 能解析到 cudart / cublas / cudnn 等底库（失败静默忽略）。
        HarukaTagger.PrepareNativeLibraries();

        ApplicationConfiguration.Initialize();

        bool createdNew;
        _mutex = new Mutex(true, MutexName, out createdNew);
        if (!createdNew)
        {
            Native.ActivateExistingWindow("TagForge");
            return;
        }

        Application.Run(new MainForm());
        GC.KeepAlive(_mutex);
    }
}
