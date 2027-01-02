using Uno.UI.Hosting;

namespace LibManor;

internal static class Program
{
    [STAThread]
    public static void Main(string[] args) =>
        UnoPlatformHostBuilder.Create().App(() => new App()).UseMacOS().UseWin32().Build().Run();
}
