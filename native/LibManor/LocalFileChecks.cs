using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace LibManor;

// Only negative observations survive a redraw. Neither a path nor permission
// to open a file is retained. The owner is a single library snapshot.
internal sealed class LocalFileChecks
{
    private readonly Dictionary<(string Id, string Name, string Variation), FileEdition> pending = new();
    internal event Action<string>? Changed;

    internal FileEdition? ForFile(string id, AssetFile file) =>
        pending.GetValueOrDefault((id, file.Name, file.Variation));

    internal FileEdition? ForRow(Asset item, ExplorerEntry[] entries) =>
        pending.Count > 0 && ExplorerEntry.ReviewTarget(item, entries) is { } file ? ForFile(item.Id, file) : null;

    internal void Observe(string id, string title, JsonElement[] files)
    {
        bool changed = false;
        foreach (var group in files.GroupBy(f => (Id: id, Name: f.Text("file"), Variation: f.Text("variation"))))
        {
            if (group.Key.Name == "" || group.Count() != 1) continue;
            var file = group.Single();
            if (FileEdition.NeedsLocalCheck(file))
            {
                var edition = FileEdition.From(title, file);
                if (pending.GetValueOrDefault(group.Key) == edition) continue;
                pending[group.Key] = edition;
                changed = true;
            }
            else if (file.Text("path") != "" && file.Text("stamp") != "" &&
                pending.GetValueOrDefault(group.Key) == FileEdition.From(title, file))
                changed |= pending.Remove(group.Key);
        }
        if (changed) Changed?.Invoke(id);
    }
}
