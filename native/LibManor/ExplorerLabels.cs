using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace LibManor;

// Presentation only. Original file and folder names remain the action keys.
internal static class ExplorerLabels
{
    // Keep the one-letter placeholder, but skip leading BOOTH tags when
    // there's a title after them. Never rewrite the title used by search.
    private static string ArtworkName(string title)
    {
        var name = title.AsSpan().Trim();
        while (!name.IsEmpty && name[0] is '【' or '[' or '［')
        {
            int end = name.IndexOf(name[0] switch { '【' => '】', '[' => ']', _ => '］' });
            if (end < 0 || name[(end + 1)..].TrimStart().IsEmpty) break;
            name = name[(end + 1)..].TrimStart();
        }
        name = name.TrimStart("【[［「『（(“\" ".AsSpan());
        return name.IsEmpty ? "?" : name.ToString();
    }

    internal static string ArtworkInitial(string title) => StringInfo.GetNextTextElement(ArtworkName(title));

    // Compare complete text elements before filtering or paging the set, so
    // changing the search cannot change the letters on the remaining rows.
    internal static Dictionary<string, string> SetInitials(IEnumerable<Asset> members)
    {
        var initials = new Dictionary<string, string>(StringComparer.Ordinal);
        var names = members.Where(a => string.IsNullOrEmpty(a.Thumbnail))
            .Select(a => (a.Id, Name: ArtworkName(a.Title)));
        foreach (var group in names.GroupBy(a => StringInfo.GetNextTextElement(a.Name)))
        {
            if (group.Count() < 2) continue;
            string first = group.First().Name;
            int offset = 0;
            while (offset < first.Length)
            {
                int length = StringInfo.GetNextTextElementLength(first.AsSpan(offset));
                if (!group.All(a => a.Name.Length > offset &&
                    StringInfo.GetNextTextElementLength(a.Name.AsSpan(offset)) == length &&
                    a.Name.AsSpan(offset, length).SequenceEqual(first.AsSpan(offset, length)))) break;
                offset += length;
            }
            foreach (var (id, name) in group)
            {
                var suffix = name[offset..].TrimStart();
                if (suffix.Length > 0) initials[id] = StringInfo.GetNextTextElement(suffix);
            }
        }
        return initials;
    }

    internal static Avatar[] OtherAvatars(LibraryState state, Asset item)
    {
        if (item.Coverage is { Generic: true } or { Unset.Length: > 0 }) return [];
        var keys = item.AvatarKeys;
        if (keys.Length < 2) return [];
        var byKey = state.Avatars.ToLookup(state.KeyFor, StringComparer.Ordinal);
        return keys.Distinct(StringComparer.Ordinal).Skip(1)
            .Select(key => byKey[key].Take(2).ToArray() is [var avatar] ? avatar : null)
            .OfType<Avatar>().ToArray();
    }

    internal static IEnumerable<string> Marks(Asset item)
    {
        if (item.Manual) yield return "手動";
        if (item.Coverage?.Unset.Length > 0) yield return "対応版未設定";
        if (item.Unpublished) yield return "非公開";
        if (item.IsFree) yield return "無料";
        if (item.IsAdult) yield return "R-18";
    }

    internal static string Shop(Asset item) => string.IsNullOrWhiteSpace(item.Shop) ? "—" : item.Shop;

    internal readonly record struct LocalShortcut(AssetFile? File, UnityChoices? Choices)
    {
        internal static LocalShortcut Read(Asset item, Func<string, bool> supported)
        {
            var file = ExplorerEntry.OfflineLocalFile(item, supported);
            return new(file, file == null ? SavedUnityChoices(item, supported, remoteConfigured: false) : null);
        }

        // The row is bound before its remote observer is attached. The
        // first frame must use the same local target as a pending probe.
        internal LocalShortcut ForStatus(string status) =>
            status is "" or "pending" or "offline" or "unity" ? this : default;
    }

    internal sealed record UnityChoices(int Count, string Hint)
    {
        // Reserve room for the action cue even on a minimum-width card.
        // The hint and the picker always give the full count.
        internal string Caption => Count < 100 ? $"Unity {Count}件 ›" : "Unity 99+ ›";
    }

    // Only preview the candidates that can go directly to the saved picker.
    internal static UnityChoices? MatchedUnityChoices(Asset item, ExplorerEntry[] entries, Func<string, bool> supported)
    {
        var matches = ExplorerEntry.SavedRowChoices(item, entries, supported);
        return matches.Length > 1 ? MatchedUnityChoices(item, matches) : null;
    }

    internal static UnityChoices MatchedUnityChoices(Asset item, AssetFile[] matches) =>
        DescribeChoices(item, matches.Length, matches.Take(3), "一致した保存済みの候補");

    // Count saved catalog choices, not paths. The host can still collapse
    // multiple editions that refer to one physical file when the user opens it.
    internal static UnityChoices? SavedUnityChoices(Asset item, Func<string, bool> supported, bool remoteConfigured)
    {
        if (item.FileDetails.Length == 0 || item.FileDetails is [{ SharedName: false }]) return null;
        var names = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var first = new List<AssetFile>(3);
        int count = 0;
        void Include(AssetFile file)
        {
            count++;
            if (first.Count < 3) first.Add(file);
        }
        foreach (var file in item.FileDetails)
        {
            if (!supported(file.Name)) continue;
            if (!names.TryAdd(file.Name, file.Name)) return null;
            if (file.Status == "未取得" && !remoteConfigured) continue;
            if (file.Status is not ("保存済み" or "一部あり")) return null;
            if (file.SharedName)
            {
                var editions = file.Editions();
                if (!editions.Any(e => e.Status == "保存済み")) return null;
                foreach (var edition in editions)
                    if (edition.Status == "保存済み") Include(edition);
            }
            else if (file.Status == "保存済み") Include(file);
            else return null;
        }
        if (count < 2 || item.Files.Any(name => supported(name) && names.GetValueOrDefault(name) != name))
            return null;
        return DescribeChoices(item, count, first, "保存済みの候補");
    }

    // The row previews at most three files. Only replace the large picker
    // when those exact choices fit and can be told apart without a tooltip.
    internal static AssetFile[] RowMenuFiles(Asset item, ExplorerEntry[] entries, Func<string, bool> supported,
        UnityChoices displayed)
    {
        if (displayed.Count is < 2 or > 3) return [];
        AssetFile[] files;
        if (entries.Length == 0)
        {
            if (SavedUnityChoices(item, supported, remoteConfigured: false) != displayed) return [];
            var names = item.FileDetails.Where(f => supported(f.Name) && f.Status is "保存済み" or "一部あり")
                .Select(f => f.Name).ToArray();
            files = ExplorerEntry.SavedMenuFiles(item, names);
        }
        else
        {
            files = ExplorerEntry.SavedRowChoices(item, entries, supported);
            if (files.Length != displayed.Count || MatchedUnityChoices(item, files) != displayed) return [];
        }
        if (files.Length != displayed.Count || files.Select(f => Workspace.Fold(SavedMenuLabel(f).Caption))
            .Distinct(StringComparer.Ordinal).Count() != files.Length) return [];
        return files;
    }

    private static string ChoiceLabel(AssetFile file)
    {
        var name = InspectionDisplay.Label(file.Name);
        var variation = InspectionDisplay.Label(file.Variation).Trim();
        return variation.Length == 0 || variation == name ? name : variation + "　" + name;
    }

    // A long name is still one command. Keep the edition at the start and
    // the version/extension at the end, without cutting a text element.
    internal static (string Caption, string Full) SavedMenuLabel(AssetFile file)
    {
        var full = ChoiceLabel(file);
        var elements = StringInfo.ParseCombiningCharacters(full);
        return (elements.Length > 24 ? full[..elements[8]] + "…" + full[elements[^15]..] : full, full);
    }

    private static UnityChoices DescribeChoices(Asset item, int count, IEnumerable<AssetFile> first, string description)
    {
        var preview = string.Join("\n", first.Select(ChoiceLabel));
        if (count > 3) preview += $"\nほか {count - 3:N0} 件";
        return new(count, $"{InspectionDisplay.Label(item.Title)} の{description} {count:N0} 件から選んでUnityで開く\n{preview}");
    }

    internal static string AmbiguousStatus(Asset item, ExplorerEntry entry)
    {
        var count = item.FileDetails.Where(f => f.Name == entry.Name)
            .Sum(f => f.SharedName ? f.SharedVariations.Length : 1);
        return count > 1 ? $"同名{count}版" : "版未確定";
    }

    internal static string Match(Asset item, ExplorerEntry entry)
    {
        if (entry.Folder) return entry.Label;
        if (entry.Edition is { } exact) return exact.Variation + "　" + entry.Name;
        var editions = item.FileDetails.Where(f => f.Name == entry.Name)
            .Select(f => f.EditionLabels).Where(s => !string.IsNullOrWhiteSpace(s) && s != entry.Name)
            .Distinct(StringComparer.Ordinal);
        string label = string.Join("・", editions);
        return label.Length == 0 ? entry.Name : label + "　" + entry.Name;
    }

    internal static string Caption(Asset item, ExplorerEntry[] entries, AssetFile? direct)
    {
        if (entries.Length == 0) return direct is { IsEdition: true }
            ? $"{direct.Variation}　{direct.Name}　ほかの版は未取得" : "";
        var first = direct == null ? entries[0] : entries.First(e => !e.Folder && e.Name == direct.Name);
        if (direct?.IsEdition == true) first = first with { Edition = direct };
        var caption = Match(item, first);
        return entries.Length == 1 ? caption : $"{caption}　ほか {entries.Length - 1}件";
    }

    internal static string Hint(Asset item, ExplorerEntry[] entries)
    {
        var details = new List<string> { item.Title };
        var marks = string.Join("　", Marks(item));
        if (marks.Length > 0) details.Add(marks);
        if (!string.IsNullOrWhiteSpace(item.Shop)) details.Add(item.Shop);
        if (item.Coverage?.Unset.Length > 0)
            details.Add("どのアバター向けを購入したか判定できません。「分類を編集」の「購入した対応版」で設定できます。");
        details.AddRange(entries.Take(5).Select(e => Match(item, e)));
        if (entries.Length > 5) details.Add("…");
        return string.Join("\n", details);
    }
}
