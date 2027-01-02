using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace LibManor;

// A project result can cover several distributions, and each distribution
// can contain several packages. A scan path is a label, never an open target.
internal sealed record ProjectDistribution(AssetFile File, bool Shared, string Match)
{
    internal bool Saved => !Shared && File.Status == "保存済み";

    // A visible package is the only way into this menu. Consult the complete
    // scan only to reject contradictory verdicts for the same package in the
    // same edition (a missing sibling in that archive is independent).
    internal static AssetFile[] VisibleSources(Asset item, ProjectImport origin, ProjectScan scan,
        JsonElement product, JsonElement[] visible)
    {
        if (!scan.Complete || origin.Unresolved || origin.Hit?.MatchedEdition != null ||
            product.Text("verdict") is not ("installed" or "partial")) return [];
        var local = Read(item, origin, scan, product).Where(row => row.Saved).Select(row => row.File).ToArray();
        // One place already has its own direct command in the ordinary menu.
        if (local.Length < 2 && (origin.Hit != null || item.FolderNames.Length == 0)) return [];
        var saved = local.ToLookup(file => (file.Name, file.Variation));
        var verdicts = product.Rows("packages").ToLookup(
            p => (p.Text("file"), p.Text("variation"), p.Text("name")), p => p.Text("verdict"));
        var choices = new List<AssetFile>();
        var seen = new HashSet<(string, string)>();
        foreach (var package in visible)
        {
            var verdict = package.Text("verdict");
            if (verdict is not ("installed" or "partial") || package.Text("file") is not { Length: > 0 } name ||
                package.Text("name") is not { Length: > 0 } entry ||
                !package.TryGetProperty("variation", out var label) || label.ValueKind != JsonValueKind.String) continue;
            var variation = package.Text("variation");
            if (!verdicts[(name, variation, entry)].Distinct().SequenceEqual(new[] { verdict }) ||
                saved[(name, variation)].ToArray() is not [var file] || !seen.Add((name, variation))) continue;
            choices.Add(file);
        }
        return choices.ToArray();
    }

    // Name-level remote hints cannot identify an edition. Use the same
    // scoped rows as the card, including the files hidden under "ほか".
    internal static (AssetFile File, FileMenuSource Source)[] UnityChoices(Asset item, ProjectImport origin,
        ProjectScan scan, JsonElement product, Func<string, bool> supported, IReadOnlySet<string>? remote)
    {
        if (!scan.Complete) return [];
        return Read(item, origin, scan, product)
            .Where(row => !row.Shared && supported(row.File.Name) &&
                (row.Saved || !row.File.IsEdition && remote?.Contains(row.File.Name) == true))
            .Select(row => (row.File, row.Saved ? FileMenuSource.Local : FileMenuSource.Remote)).ToArray();
    }

    internal static ProjectDistribution[] Read(Asset item, ProjectImport origin, ProjectScan scan, JsonElement product)
    {
        if (origin.Unresolved || !scan.Current || product.Text("boothId") != item.Id) return [];
        var details = item.FileDetails.ToLookup(f => f.Name, StringComparer.Ordinal);
        var packages = product.Rows("packages").ToLookup(ProjectMatch.SourceName, StringComparer.Ordinal);
        var names = item.Files.Union(details.Select(g => g.Key), StringComparer.Ordinal)
            .Where(name => !string.IsNullOrWhiteSpace(name) && (origin.Hit == null || origin.Hit.Names.Contains(name)));
        var repeated = item.FileDetails.GroupBy(file => file.Name, StringComparer.OrdinalIgnoreCase)
            .Where(group => group.Skip(1).Any()).Select(group => group.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        return names.SelectMany(Distributions).ToArray();

        IEnumerable<ProjectDistribution> Distributions(string name)
        {
            var rows = details[name].ToArray();
            if (repeated.Contains(name))
            {
                var variations = rows.Select(f => f.Variation).Where(v => v.Length > 0).Distinct();
                yield return new ProjectDistribution(new AssetFile { Name = name, Variation = string.Join("・", variations),
                    Status = "同名の配布ファイル " + rows.Length + " 件" }, true, "");
                yield break;
            }
            var file = rows.SingleOrDefault() ?? new AssetFile { Name = name };
            var selected = origin.Hit?.PackagesFor(name) ?? [];
            if (file.SharedName && file.Editions() is { Length: > 0 } editions &&
                (selected.Length == 0 || origin.Hit?.MatchedEdition != null))
            {
                foreach (var edition in editions)
                {
                    if (origin.Hit?.MatchedEdition is { } chosen && chosen.Variation != edition.Variation) continue;
                    // A shared archive name alone cannot identify which edition is installed.
                    var verified = packages[name].Where(p => p.Text("file") == name &&
                        p.Text("variation") == edition.Variation &&
                        (selected.Length == 0 || selected.Contains(p.Text("name")))).ToArray();
                    yield return new ProjectDistribution(edition, false, Label(verified, selected));
                }
                yield break;
            }
            if (file.SharedName || file.Status == "一部あり")
            {
                yield return new ProjectDistribution(file, true, "");
                yield break;
            }
            var hits = packages[name].Where(p => selected.Length == 0 || selected.Contains(p.Text("name"))).ToArray();
            yield return new ProjectDistribution(file, false, Label(hits, selected));
        }

        string Label(JsonElement[] hits, string[] selected)
        {
            if (hits.Length == 0) return "";
            var labels = hits.Select(p => scan.Label(p.Text("verdict"))).Distinct().ToArray();
            string match = labels.Length == 1 ? labels[0] : "";
            if (selected.Length > 0)
            {
                string suffix = selected.Length > 1 ? $"　ほか {selected.Length - 1} 件" : "";
                match = selected[0] + suffix + (match.Length == 0 ? "" : $"（{match}）");
            }
            return match;
        }
    }
}
