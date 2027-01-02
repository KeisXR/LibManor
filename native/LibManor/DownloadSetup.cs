using System.Text.Json;

namespace LibManor;

internal enum DownloadRequirement { Ready, Manual, Connection, Catalog, Folder, Routing }

internal static class DownloadSetup
{
    internal static DownloadRequirement Check(JsonElement config, JsonElement file, DownloadIdentity target)
    {
        if (!file.Flag("supported")) return DownloadRequirement.Manual;
        if (!config.Flag("listening") || !config.GetProperty("integration").Flag("extensionBridgeConnected"))
            return DownloadRequirement.Connection;
        if (!target.Valid || file.Flag("ambiguous") || file.Text("file") == "")
            return DownloadRequirement.Catalog;
        if (string.IsNullOrWhiteSpace(config.Text("folder"))) return DownloadRequirement.Folder;
        return config.Flag("routeDownloads") ? DownloadRequirement.Ready : DownloadRequirement.Routing;
    }
}
