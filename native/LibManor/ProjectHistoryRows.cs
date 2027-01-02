using Microsoft.UI.Xaml;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private ProjectPages.HistoryLinks? ProjectHistoryLinks(LibraryClient owner, LibraryState state)
    {
        if (!IsTrial || route.Kind != Screen.Projects || projectSource != owner || owner.Host is not { } host)
            return null;
        bool Current() => owner == client && owner == projectSource && owner.Host == host &&
            route.Kind == Screen.Projects && state == workspace.State;
        async Task<Dictionary<string, string>> Read()
        {
            try
            {
                if (!Current()) return [];
                var settings = await host.Send(new JsonObject { ["op"] = "historyWork", ["action"] = "settings" });
                return Current() ? ProjectBrowseModel.HistoryLabels(settings) : [];
            }
            catch (InvalidOperationException)
            {
                // An unavailable registry must never prevent using the list.
                // Its error and recovery actions are available under Settings.
                return [];
            }
        }
        return new(new Lazy<Task<Dictionary<string, string>>>(Read), id =>
        {
            if (!Current()) return false;
            trialHistoryProject = id;
            return true;
        });
    }
}

internal static partial class ProjectPages
{
    // One lazy request per list, shared across filters, layouts and duplicate
    // avatar groups. Only populate the relevant controls, never redraw rows.
    internal sealed record HistoryLinks(Lazy<Task<Dictionary<string, string>>> Labels, Func<string, bool> Select)
    {
        internal void Attach(FrameworkElement target, string id, Action<string> show)
        {
            async void Loaded(object sender, RoutedEventArgs args)
            {
                // A fast unload/reload while the shared read is pending must
                // not schedule two insertions for this row.
                target.Loaded -= Loaded;
                var labels = await Labels.Value;
                if (!target.IsLoaded)
                {
                    target.Loaded += Loaded;
                    return;
                }
                if (labels.TryGetValue(id, out var label)) show(label);
            }
            target.Loaded += Loaded;
        }
    }
}
