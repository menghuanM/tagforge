using System.Threading;

namespace TagForge;

internal static class Program
{
    private const string MutexName = @"Local\TagForge.Desktop.SingleInstance.v1";
    private static Mutex? _mutex;

    [STAThread]
    private static void Main()
    {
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
