using System;
using System.Linq;
using System.Text.Json;

namespace LibManor;

// Navigation keeps the selection keys, never a project path, scan verdict or
// file handle. Resolve again after a catalog refresh or Back/Forward.
internal sealed record ProjectPanelTarget(string ProjectId, string ProductId, ProjectFileHit? Hit, string? Variation)
{
    internal static ProjectPanelTarget Capture(Asset item, ProjectImport origin) => Capture(item.Id, origin);

    internal static ProjectPanelTarget Capture(string productId, ProjectImport origin) =>
        new(origin.Project.Id, productId, origin.Hit is { } hit ? hit with { MatchedEdition = null } : null,
            origin.Hit?.MatchedEdition?.Variation);

    // A whole-product row can represent a preview opened from one of its
    // file shortcuts. Narrowing the query to a different edition cannot.
    internal bool MatchesRow(Asset item, ProjectImport row)
    {
        if (ProjectId != row.Project.Id || ProductId != item.Id || row.Unresolved) return false;
        if (row.Hit == null) return true;
        if (Hit == null || Hit.Names.Length == 0 ||
            row.Hit.MatchedEdition is { } edition && Variation != edition.Variation) return false;
        return Hit.Names.All(name => row.Hit.Names.Contains(name) &&
            (row.Hit.PackagesFor(name).Length == 0 ||
                Hit.PackagesFor(name).Length > 0 && Hit.PackagesFor(name).All(row.Hit.PackagesFor(name).Contains)));
    }

    internal static ProjectPanelTarget ForArchive(Asset item, ProjectImport narrowed, JsonElement file)
    {
        var target = Capture(item, narrowed);
        var name = file.Text("file");
        if (target.Hit?.Names is not [var selected] || selected != name)
            throw new InvalidOperationException("配布ファイルを選び直してください。");
        if (!item.FileDetails.Any(row => row.Name == name && row.SharedName)) return target;
        if (file.Flag("sharedLocal") && target.Variation == null) return target;
        var variation = file.Text("variation");
        if (string.IsNullOrWhiteSpace(variation) || target.Variation != null && variation != target.Variation)
            throw new InvalidOperationException("同名の配布ファイルの版を確認できません。版を選び直してください。");
        return target with { Variation = variation };
    }

    internal ProjectImport? Resolve(string routeId, UnityProject[] projects, Asset item)
    {
        if (ProjectId.Length == 0 || routeId != ProjectId || ProductId != item.Id ||
            projects.Where(p => p.Id == ProjectId).Take(2).ToArray() is not [{ State: "ok" } project]) return null;
        if (Hit == null) return new(project, null);
        if (Hit.Names.Length == 0 || Hit.Names.Any(name =>
            !item.Files.Contains(name) && !item.FileDetails.Any(f => f.Name == name))) return null;
        if (Variation == null) return new(project, Hit);
        if (Hit.Names is not [var name] ||
            item.FileDetails.Where(f => string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase)).Take(2).ToArray()
                is not [var shared] || shared.Name != name ||
            shared.Editions().SingleOrDefault(f => f.Variation == Variation) is not { } edition) return null;
        return new(project, Hit with { MatchedEdition = edition });
    }
}

// Retain only registration details from the project scan. The current "files"/"packages"
// responses are authoritative for paths, archive entries and timestamps.
internal sealed record ProjectImport(UnityProject Project, ProjectFileHit? Hit)
{
    internal bool Unresolved => Hit is { Names.Length: 0 };

    internal LibrarySearch.Product? PanelMatch(Asset item)
    {
        if (Hit == null || Unresolved) return null;
        var single = Hit.Names is [var name] && Hit.MatchedEdition == null &&
            item.FileDetails.Where(f => f.Name == name).ToArray() is [{ SharedName: false }] ? name : null;
        return new(item, single, false, 1, Hit.Names, [], Hit.MatchedEdition != null)
            { MatchedEdition = Hit.MatchedEdition };
    }

    internal ProjectImport Narrow(string name, AssetFile? edition = null)
    {
        var prior = Hit?.MatchedEdition;
        if (string.IsNullOrWhiteSpace(name) || edition != null && (!edition.IsEdition || edition.Name != name) ||
            prior != null && (prior.Name != name || edition != null && prior.Variation != edition.Variation))
            throw new InvalidOperationException("配布ファイルを選び直してください。");
        return this with { Hit = new([name], Hit?.PackagesFor(name) ?? []) { MatchedEdition = prior ?? edition } };
    }

    internal bool Saved(Asset? asset, bool productSaved) => Hit == null ? productSaved :
        Hit.MatchedEdition is { } edition ? edition.Status == "保存済み" :
        asset?.FileDetails.Any(f => Hit.Names.Contains(f.Name) && f.Status is "保存済み" or "一部あり") == true;

    internal JsonElement[] Files(JsonElement[] rows)
    {
        if (Hit == null) return rows;
        if (Hit.MatchedEdition is { } edition)
        {
            if (Hit.Names is not [var name] || name != edition.Name)
                throw new InvalidOperationException("一致した版を特定できません。プロジェクトを調べ直してください。");
            return [ExplorerEntry.ResolveEdition(rows, edition)];
        }
        var selected = rows.Where(f => Hit.Names.Contains(f.Text("file"))).ToArray();
        if (Unresolved || Hit.Names.Any(name => !selected.Any(f => f.Text("file") == name)))
            throw new InvalidOperationException("一致した配布ファイルが変わりました。プロジェクトを調べ直してください。");
        return selected;
    }

    internal JsonElement[] Packages(JsonElement[] rows)
    {
        if (Hit == null) return rows;
        if (Unresolved)
            throw new InvalidOperationException("配布ファイルを特定できません。プロジェクトを調べ直してください。");
        if (Hit.Packages.Length == 0) return rows;
        var allowed = Hit.PackagesFor(Hit.Names[0]).ToHashSet(StringComparer.Ordinal);
        if (Hit.Names.Skip(1).Any(name => !allowed.SetEquals(Hit.PackagesFor(name))))
            throw new InvalidOperationException("一致した配布ファイルを選び直してください。");
        static string PackageName(JsonElement p)
        {
            var path = p.Text("entry") is { Length: > 0 } entry ? entry : p.Text("name");
            return path[(path.LastIndexOfAny(['/', '\\']) + 1)..];
        }
        var selected = rows.Where(p => allowed.Contains(PackageName(p))).ToArray();
        if (selected.Length == 0 || !allowed.SetEquals(selected.Select(PackageName)))
            throw new InvalidOperationException("一致したパッケージが見つかりません。プロジェクトを調べ直してください。");
        return selected;
    }

    internal string Summary(JsonElement product, ProjectScan scan, Asset? asset = null)
    {
        if (Hit == null) return "";
        if (Hit.EditionConflict) return "すべての条件に一致する版がありません。検索語を減らしてください。";
        if (Unresolved) return "配布ファイルを特定できません。プロジェクトを調べ直してください。";
        if (Hit.MatchedEdition is { } edition)
            return $"{edition.Variation}　{edition.Name}（{edition.Status}）";
        if (Hit.Packages.Length == 0)
        {
            if (Hit.Names.Length > 1) return $"{Hit.Names[0]}　ほか {Hit.Names.Length - 1}件";
            var name = Hit.Names[0];
            var statuses = asset?.FileDetails.Where(f => f.Name == name).Select(f => f.Status).Distinct().ToArray();
            return statuses is [var status] && status.Length > 0 ? $"{name}（{status}）" : name;
        }
        var rows = product.Rows("packages").Where(p =>
        {
            var file = ProjectMatch.SourceName(p);
            return Hit.Names.Contains(file) && Hit.PackagesFor(file).Contains(p.Text("name"));
        }).ToArray();
        if (rows.Length == 1 && Hit.Names.Length == 1)
            return $"{Hit.Names[0]}　›　{rows[0].Text("name")}（{scan.Label(rows[0].Text("verdict"))}）";
        return $"一致した配布ファイル {Hit.Names.Length}件　パッケージ {rows.Length}件";
    }
}
