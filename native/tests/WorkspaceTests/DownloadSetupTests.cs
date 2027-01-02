using System;
using System.Text.Json;
using LibManor;

internal static class DownloadSetupTests
{
    internal static void Run()
    {
        static void Verify(DownloadRequirement expected, bool listening = true, bool connected = true,
            bool supported = true, string id = "42", bool ambiguous = false, string folder = "library", bool routing = true)
        {
            using var status = JsonDocument.Parse($$"""
                {"listening":{{(listening ? "true" : "false")}},"integration":{"extensionBridgeConnected":{{(connected ? "true" : "false")}} },
                 "folder":"{{folder}}","routeDownloads":{{(routing ? "true" : "false")}} }
                """);
            using var row = JsonDocument.Parse($$"""
                {"file":"Jacket.zip","supported":{{(supported ? "true" : "false")}},
                 "ambiguous":{{(ambiguous ? "true" : "false")}},"downloadId":"{{id}}"}
                """);
            var file = row.RootElement;
            var actual = DownloadSetup.Check(status.RootElement, file, DownloadIdentity.From("123", file));
            if (actual != expected) throw new InvalidOperationException($"Expected {expected}, got {actual}");
        }
        Verify(DownloadRequirement.Manual, supported: false, listening: false);
        Verify(DownloadRequirement.Connection, listening: false, folder: "", routing: false);
        Verify(DownloadRequirement.Connection, connected: false, id: "");
        Verify(DownloadRequirement.Catalog, id: "");
        Verify(DownloadRequirement.Catalog, id: "bad");
        Verify(DownloadRequirement.Catalog, ambiguous: true);
        Verify(DownloadRequirement.Folder, folder: " ", routing: false);
        Verify(DownloadRequirement.Routing, routing: false);
        Verify(DownloadRequirement.Ready);
    }
}
