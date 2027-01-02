using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    // World, search and avatar cards can all be realized outside the viewport.
    // Check only the local purchase flags of a visible empty card. The host
    // checks them again before a user-initiated lookup can contact BOOTH.
    private FrameworkElement EmptyCardFiles(Asset item, DesktopHost host, Action details)
    {
        var library = workspace.State;
        var queue = DispatcherQueue;
        var body = new StackPanel { Spacing = 4 };
        int revision = 0;
        bool checkedCard = false;
        string? shown = null;

        bool Current() => body.IsLoaded && client.Host == host && workspace.State == library;
        void Render(string kind, JsonElement config = default)
        {
            var key = kind == "purchased" && !config.GetProperty("integration").Flag("extensionBridgeConnected")
                ? "disconnected" : kind;
            if (shown == key) return;
            shown = key;
            body.Children.Clear();
            if (kind == "checking")
            {
                body.Children.Add(InspectorNote("ファイル情報を確認しています…"));
                return;
            }
            if (kind == "offline")
            {
                var actions = new CommandStrip { Spacing = 4 };
                actions.Children.Add(FileLink("接続を確認", () => Navigate(new(Screen.Import, "import-pairing-code"))));
                actions.Children.Add(FileLink("インポートを開く", () => Navigate(new(Screen.Import))));
                body.Children.Add(LibraryPages.Band(InspectorNote("配布ファイルの確認には受信を開始してください。"), actions, 480));
                return;
            }
            if (kind is "present" or "unknown")
            {
                body.Children.Add(LibraryPages.Band(InspectorNote(kind == "present"
                    ? "配布ファイルの情報が更新されました。" : "ファイル情報がまだありません。"),
                    FileLink("配布ファイルを確認", details), 300));
                return;
            }
            MissingFileActions(body, item.Id, item.Title, kind, config, (label, run) =>
            {
                if (Current()) LiveWork(label, run);
            });
        }

        async void Check()
        {
            if (checkedCard || !Current() || !InView(body)) return;
            checkedCard = true;
            int ticket = ++revision;
            bool Active() => ticket == revision && Current();
            if (!host.Listening) { Render("offline"); return; }
            try
            {
                var kind = (await Request("fileCheck", item.Id)).Text("kind");
                if (!Active()) return;
                // Free files do not depend on the browser being connected.
                var config = kind == "purchased" ? await ReadBridgeStatus(Active) : default;
                if (!Active()) return;
                Render(host.Listening ? kind : "offline", config);
            }
            catch (Exception)
            {
                if (Active()) Render(host.Listening ? "unknown" : "offline");
            }
        }

        void Reset()
        {
            ++revision;
            checkedCard = false;
        }
        void ConnectionChanged() => queue.TryEnqueue(() =>
        {
            if (!Current()) return;
            Reset();
            Check();
        });
        Render(host.Listening ? "checking" : "offline");
        body.Loaded += (_, _) =>
        {
            host.ConnectionChanged += ConnectionChanged;
            Check();
        };
        body.Unloaded += (_, _) =>
        {
            host.ConnectionChanged -= ConnectionChanged;
            Reset();
        };
        body.EffectiveViewportChanged += (_, _) => Check();
        return body;
    }
}
