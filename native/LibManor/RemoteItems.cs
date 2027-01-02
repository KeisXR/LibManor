using Microsoft.UI.Xaml;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Hints never contain paths. Re-resolve the selected edition with the host
    // when invoked, even if its row was updated only a moment earlier.
    private sealed record RemoteItem(string Id, Action<string, bool> Render, string[]? Filter)
    {
        // Only this binding can keep its last display during a background refresh.
        // A recycled control gets a new binding, even for another edition of the same product.
        private string? displayed;
        private HashSet<string>? displayedFiles;
        private bool displayedMissing;

        internal void Checking(bool retry = false)
        {
            if (retry || displayed is null or "offline") Update("pending");
        }

        internal void Update(string status, HashSet<string>? files = null, bool confirmedMissing = false)
        {
            // The status can stay "unity" while the available editions change.
            if (displayed == status && displayedMissing == confirmedMissing && (displayedFiles == files ||
                files != null && displayedFiles?.SetEquals(files) == true)) return;
            displayed = status;
            displayedFiles = files;
            displayedMissing = confirmedMissing;
            Render(status, confirmedMissing);
        }
    }
    private sealed record RemoteHint(long Until, string Status, HashSet<string>? UnityFiles)
    {
        // The name list is bounded. A filtered "missing" label must not
        // silently remove the other choices from an import action.
        internal bool ConfirmedMissing(bool available) =>
            available && Status == "missing" && Until > Environment.TickCount64;

        internal bool AppliesTo(RemoteItem item) => Until > Environment.TickCount64 &&
            (Status != "unity" || item.Filter == null || UnityFiles != null);
        internal void Apply(RemoteItem item, bool available)
        {
            // Product presence is not evidence that a specific file is available.
            var otherEdition = Status == "unity" && item.Filter != null &&
                UnityFiles?.Overlaps(item.Filter) != true;
            item.Update(otherEdition ? "missing" : Status, available && !otherEdition ? UnityFiles : null,
                ConfirmedMissing(available));
        }
    }
    private readonly Dictionary<FrameworkElement, RemoteItem> remoteViews = [];
    private readonly Dictionary<string, RemoteHint> remoteHints = [];
    private (DesktopHost Host, LibraryState Library)? remoteOwner;
    private LibraryState? hintLibrary => remoteOwner is { } owner && ReferenceEquals(owner.Host, client.Host)
        ? owner.Library : null;
    private bool checkingRemote, remoteUnavailable;
    private int remoteGeneration;

    private void WatchFileStatus(object sender, RoutedEventArgs args)
    {
        if (sender is not FrameworkElement text || client.Host == null) return;
        WatchRowTransfer(text);
        if (!workspace.State.RemoteConfigured) return;
        // A recycled list container can change products without being unloaded.
        text.DataContextChanged += Recycled;
        text.Unloaded += Detach;
        text.EffectiveViewportChanged += RemoteViewport;
        Bind();

        void Bind()
        {
            remoteViews.Remove(text);
            if (text.DataContext is AssetRow { ProbeRemote: true } row)
                ObserveRemote(text, row.Item.Id, row.SetRemote, row.RemoteFilter);
        }
        void Recycled(FrameworkElement element, DataContextChangedEventArgs e) => Bind();
        void Detach(object s, RoutedEventArgs e)
        {
            text.DataContextChanged -= Recycled;
            text.Unloaded -= Detach;
            text.EffectiveViewportChanged -= RemoteViewport;
            remoteViews.Remove(text);
        }
    }

    private void TrackRemoteItem(FrameworkElement element, string id, Action<string> update, string[]? filter = null) =>
        TrackRemoteItem(element, id, (status, _) => update(status), filter);

    private void TrackRemoteItem(FrameworkElement element, string id, Action<string, bool> update, string[]? filter)
    {
        element.Loaded += (_, _) => ObserveRemote(element, id, update, filter);
        element.Unloaded += (_, _) => remoteViews.Remove(element);
        element.EffectiveViewportChanged += RemoteViewport;
        if (element.IsLoaded) ObserveRemote(element, id, update, filter);
    }

    private void ObserveRemote(FrameworkElement element, string id, Action<string, bool> update, string[]? filter)
    {
        if (client.Host == null || !workspace.State.RemoteConfigured || id == "") return;
        PrepareRemoteHints();
        var item = remoteViews[element] = new(id, update, filter);
        if (remoteHints.TryGetValue(id, out var cached) && cached.AppliesTo(item))
            cached.Apply(item, !remoteUnavailable);
        else if (remoteUnavailable) item.Update("offline");
        else
        {
            item.Checking();
            QueueRemoteItems();
        }
    }

    private void PrepareRemoteHints()
    {
        if (client.Host is not { } host || ReferenceEquals(hintLibrary, workspace.State)) return;
        remoteOwner = (host, workspace.State);
        remoteViews.Clear();
        remoteHints.Clear();
        workspace.ClearRemoteEditions();
        remoteUnavailable = false;
        remoteGeneration++;
    }

    private void RemoteViewport(FrameworkElement element, EffectiveViewportChangedEventArgs args)
    {
        if (remoteViews.ContainsKey(element) && !remoteUnavailable) QueueRemoteItems();
    }

    private void RetryRemoteItem(string id)
    {
        remoteGeneration++;
        remoteUnavailable = false;
        foreach (var key in remoteHints.Where(pair => pair.Value.Status == "offline").Select(pair => pair.Key).ToArray())
            remoteHints.Remove(key);
        remoteHints.Remove(id);
        if (workspace.SetRemoteEditions(id, 0, null)) RefreshRemoteSelection();
        foreach (var item in remoteViews.Values.Where(v => v.Id == id).ToArray()) item.Checking(retry: true);
        QueueRemoteItems();
    }

    // Keep a previously shown positive hint only to require re-selection if
    // it is now missing. It cannot grant access or authorize a direct import.
    private IEnumerable<string>? OfferedRemoteFiles(string id) =>
        ReferenceEquals(hintLibrary, workspace.State) && remoteHints.TryGetValue(id, out var hint)
            ? hint.UnityFiles : null;

    private bool RemoteUnresolved(string id) => workspace.State.RemoteConfigured &&
        (!ReferenceEquals(hintLibrary, workspace.State) || remoteUnavailable ||
            !remoteHints.TryGetValue(id, out var hint) || hint.Until <= Environment.TickCount64 ||
            hint.Status == "offline" || hint.Status == "unity" && hint.UnityFiles == null);

    private bool RemoteStillMissing(string id)
    {
        if (workspace.State.RemoteConfigured && ReferenceEquals(hintLibrary, workspace.State) &&
            remoteHints.TryGetValue(id, out var hint) && hint.ConfirmedMissing(!remoteUnavailable)) return true;
        // A row can remain on screen beyond the cache lifetime. Show all
        // options on this click and refresh the visible batch for next time.
        QueueRemoteItems();
        return false;
    }

    private static bool InView(FrameworkElement element)
    {
        if (!element.IsLoaded || element.XamlRoot is not { } root || element.ActualHeight <= 0) return false;
        try
        {
            var point = element.TransformToVisual(root.Content).TransformPoint(new Windows.Foundation.Point());
            return point.Y + element.ActualHeight > 0 && point.Y < root.Size.Height &&
                point.X + element.ActualWidth > 0 && point.X < root.Size.Width;
        }
        catch (ArgumentException) { return false; }
        catch (InvalidOperationException) { return false; }
    }

    private async void QueueRemoteItems()
    {
        if (checkingRemote || remoteUnavailable) return;
        checkingRemote = true;
        try
        {
            while (remoteViews.Count > 0 && client.Host is { } host && workspace.State.RemoteConfigured)
            {
                await Task.Delay(150);
                if (busy) continue;
                if (!ReferenceEquals(hintLibrary, workspace.State)) break;
                if (client.Host != host) continue;
                var ids = remoteViews.Where(p => InView(p.Key))
                    .Where(p => !remoteHints.TryGetValue(p.Value.Id, out var hit) || !hit.AppliesTo(p.Value))
                    .Select(p => p.Value.Id).Distinct()
                    .Take(16).ToArray();
                if (ids.Length == 0) break;
                bool includeFiles = remoteViews.Values.Any(v => ids.Contains(v.Id) && v.Filter != null);
                await ReadRemoteBatch(host, ids, includeFiles);
                if (remoteUnavailable) break;
            }
        }
        finally { checkingRemote = false; }
    }

    private void RefreshRemoteSelection()
    {
        // Do not rebuild the panel or reset focus when only the button changed.
        var position = IsExplorer && workspace.Scope == AssetScope.Missing ? CapturePosition() : null;
        bool changed = workspace.RefreshMissing();
        if (!IsExplorer || !ready || !IsLoaded) return;
        if (changed) DisplayRows(position);
        else if (!WorldCards) DownloadSelection.IsEnabled = workspace.Selected.Any(workspace.NeedsDownload);
    }

    // Shared by visible shortcuts and an explicit remote/missing filter.
    // Always re-check the library and retry generation after a host response.
    private async Task ReadRemoteBatch(DesktopHost host, string[] ids, bool includeFiles)
    {
        if (client.Host != host || !ReferenceEquals(hintLibrary, workspace.State)) return;
        var generation = remoteGeneration;
        foreach (var item in remoteViews.Values.Where(v => ids.Contains(v.Id)).ToArray()) item.Checking();
        JsonElement reply = default;
        try
        {
            reply = await host.Send(new JsonObject { ["op"] = "remoteHints",
                ["ids"] = ProjectTransfer.Values(ids), ["includeFiles"] = includeFiles });
        }
        catch (Exception) { /* Manual retry only, as for a disconnected share. */ }
        if (client.Host != host || generation != remoteGeneration ||
            !ReferenceEquals(hintLibrary, workspace.State)) return;
        remoteUnavailable = !reply.Flag("available");
        var result = reply.ValueKind == JsonValueKind.Object && reply.TryGetProperty("items", out var map)
            ? map : default;
        if (!ids.Any(id => result.Text(id) != "")) remoteUnavailable = true;
        bool selectionChanged = remoteUnavailable && workspace.ClearRemoteEditions();
        var editions = includeFiles && !remoteUnavailable && reply.TryGetProperty("remoteEditions", out var groups)
            && groups.ValueKind == JsonValueKind.Object ? groups : default;
        foreach (var id in ids)
        {
            var status = result.Text(id);
            if (status == "" && !remoteUnavailable) continue; // Deferred after a slow batch.
            if (status is not ("unity" or "remote" or "missing")) status = "offline";
            HashSet<string>? names = null;
            if (includeFiles && status == "unity")
            {
                if (reply.TryGetProperty("unityFiles", out var matches) &&
                    matches.ValueKind == JsonValueKind.Object && matches.TryGetProperty(id, out var list) &&
                    list.ValueKind == JsonValueKind.Array)
                    names = list.EnumerateArray().Where(v => v.ValueKind == JsonValueKind.String)
                        .Select(v => v.GetString()!).ToHashSet(StringComparer.Ordinal);
                else status = "offline";
            }
            long until = Environment.TickCount64 + 60_000;
            remoteHints[id] = new(until, status, names);
            HashSet<(string File, string Variation)>? matchesByEdition = null;
            if (status is "remote" or "unity" && editions.ValueKind == JsonValueKind.Object)
                matchesByEdition = editions.Rows(id)
                    .Where(row => row.ValueKind == JsonValueKind.Object && row.Text("file").Length > 0 &&
                        row.TryGetProperty("variation", out var variant) && variant.ValueKind == JsonValueKind.String)
                    .Select(row => (row.Text("file"), row.Text("variation"))).ToHashSet();
            selectionChanged |= workspace.SetRemoteEditions(id, until, matchesByEdition);
        }
        foreach (var item in remoteViews.Values.ToArray())
        {
            if (remoteHints.TryGetValue(item.Id, out var hit) && hit.AppliesTo(item))
                hit.Apply(item, !remoteUnavailable);
            else if (remoteUnavailable) item.Update("offline");
        }
        if (selectionChanged) RefreshRemoteSelection();
    }
}
