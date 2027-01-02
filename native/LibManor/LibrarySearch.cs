using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace LibManor;

// The catalog already contains display names, visible editions and file names.
// The host supplies only the matching IDs for each term in the remaining fields.
internal sealed class LibrarySearch
{
    internal sealed record Product(Asset Asset, string? File, bool Description, int Rank,
        string[] MatchedFiles, string[] MatchedFolders, bool Variation)
    {
        internal AssetFile? MatchedEdition { get; init; }
    }

    // A card may disappear while its preview stays open. Store the names
    // and edition that the user picked, never the old catalog or a path.
    internal sealed record AvatarScope(string Id, string? File, string[] Files, string[] Folders,
        bool Variation, string? Edition, string? SingleVariation)
    {
        internal bool CatalogOnly => Variation && Files.Length == 0 && Folders.Length == 0;

        internal static AvatarScope? Capture(Product? match) => match == null ? null :
            new(match.Asset.Id, match.File, match.MatchedFiles, match.MatchedFolders, match.Variation,
                match.MatchedEdition?.Variation, match.File == null ? null :
                    match.Asset.FileDetails.FirstOrDefault(f => f.Name == match.File)?.Variation);

        internal static AvatarScope Archive(Asset item, string name, string variation)
        {
            var rows = item.FileDetails.Where(f => string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase)).Take(2).ToArray();
            if (rows is [{ SharedName: true }])
                return new(item.Id, null, [name], [], true, variation, null);
            return new(item.Id, rows.Length > 1 ? null : name, [name], [], false, null, rows.FirstOrDefault()?.Variation);
        }

        internal bool Matches(Product? match) => match != null && match.Asset.Id == Id &&
            Files.ToHashSet(StringComparer.Ordinal).SetEquals(match.MatchedFiles) &&
            Folders.ToHashSet(StringComparer.Ordinal).SetEquals(match.MatchedFolders) &&
            Edition == match.MatchedEdition?.Variation && File == match.File;

        internal Product? Resolve(Asset item)
        {
            if (Id != item.Id || Folders.Except(item.FolderNames).Any() ||
                Files.Except(item.Files.Concat(item.FileDetails.Select(f => f.Name))).Any()) return null;
            AssetFile? edition = null;
            if (Edition != null || File != null)
            {
                if (Files is not [var name]) return null;
                var rows = item.FileDetails.Where(f => string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase))
                    .Take(2).ToArray();
                if (Edition != null)
                {
                    if (rows is not [var shared] || shared.Name != name ||
                        shared.Editions().SingleOrDefault(row => row.Variation == Edition) is not { } current) return null;
                    edition = current;
                }
                else if (rows.Length > 1 || rows is [{ SharedName: true }] ||
                    rows is [var single] && single.Name != name || rows.FirstOrDefault()?.Variation != SingleVariation) return null;
            }
            return new(item, File, false, 1, Files, Folders, Variation) { MatchedEdition = edition };
        }
    }
    // File choices belong to a specific occurrence of the product. A folder
    // and the root of the same set may specify entirely different archives.
    internal sealed record SetFiles(string SetId, string? FolderId, string ProductId, string[] Names)
    {
        // Empty string denotes the root. Older preferences have no section:
        // infer it only if all selected products occur together in exactly one.
        internal static bool TrySection(AssetSet set, string[] selected, string? section, out string? folderId)
        {
            folderId = null;
            if (selected.Length == 0) return true;
            var wanted = selected.ToHashSet(StringComparer.Ordinal);
            bool Contains(string[] ids) => wanted.IsSubsetOf(ids);
            if (section == "") return Contains(set.RootIds);
            var matches = set.Folders.Where(f => (section == null || f.Id == section) && Contains(f.Ids)).Take(2).ToArray();
            if (section == null && Contains(set.RootIds)) return matches.Length == 0;
            if (matches is not [var folder]) return false;
            folderId = folder.Id;
            return true;
        }

        internal static SetFiles? Capture(AssetSet set, string? folderId, Asset item)
        {
            var names = set.FilesFor(folderId, item.Id);
            return names.Length == 0 ? null : new(set.Id, folderId, item.Id, names.Distinct(StringComparer.Ordinal).ToArray());
        }

        internal static Dictionary<string, SetFiles> Checked(AssetSet set, string? folderId, Asset[] items,
            Dictionary<string, SetFiles>? previous)
        {
            var selections = new Dictionary<string, SetFiles>(StringComparer.Ordinal);
            foreach (var item in items)
            {
                // After a library refresh keep the previous restriction until it
                // can be verified. Disappearing names must not expose every file.
                var prior = previous?.GetValueOrDefault(item.Id);
                var files = prior != null && prior.SetId == set.Id && prior.FolderId == folderId
                    ? prior : Capture(set, folderId, item);
                if (files != null) selections.Add(item.Id, files);
            }
            return selections;
        }

        internal void CheckListing(LibraryState state, string id, JsonElement[] files)
        {
            // A partial response must not silently turn a multi-file choice into one ZIP.
            if (state.Items.Concat(state.Worlds).Where(p => p.Id == id).Take(2).ToArray() is not [var item] ||
                Resolve(state.Sets, item) == null ||
                !Names.ToHashSet(StringComparer.Ordinal).SetEquals(files.Select(f => f.Text("file"))))
                throw new InvalidOperationException("セットの使用ファイルが変わりました。「ファイル指定」で選び直してください。");
        }

        internal Product? Resolve(AssetSet[] sets, Asset item)
        {
            if (item.Id != ProductId || Names.Length == 0 ||
                sets.Where(s => s.Id == SetId).Take(2).ToArray() is not [var set] ||
                !set.IdsIn(FolderId).Contains(ProductId) ||
                !Names.ToHashSet(StringComparer.Ordinal).SetEquals(set.FilesFor(FolderId, ProductId)) ||
                Names.Except(item.Files.Concat(item.FileDetails.Select(f => f.Name))).Any()) return null;
            // Set choices store filenames, not editions. Never infer an
            // edition just because only one of its copies is downloaded.
            string? single = Names is [var name] && item.FileDetails
                .Where(f => string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase)).Take(2).ToArray()
                is [{ SharedName: false } file] && file.Name == name ? name : null;
            return new(item, single, false, 1, Names, [], false);
        }
    }

    internal sealed record Set(AssetSet Value, string Reason, int Rank, string? MemberId);
    internal sealed record Result(Product[] Items, Product[] Worlds, Set[] Sets);
    private sealed record More(HashSet<string> Descriptions, HashSet<string> Folders, HashSet<string> Files);

    internal readonly string[] Terms;
    internal string Query => string.Join(" ", Terms);
    internal LibrarySearch(string text) => Terms = Workspace.Fold(text)
        .Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).Distinct().ToArray();
    internal bool Matches(string value) => Terms.Length > 0 && Terms.All(Workspace.Fold(value).Contains);

    internal static IEnumerable<(string Title, string Genre)> GenreLocations(LibraryState state, bool world)
    {
        // The Rust catalog supplies every genre in sidebar order, even on first
        // launch. Keep any additional labels already present in older libraries.
        var catalog = world ? state.WorldGenres : state.AssetGenres;
        var products = world ? state.Worlds : state.Items;
        var keys = catalog.Append("無料").Append("未分類").Concat(products.Select(item => item.Genre));
        foreach (var key in keys.Where(key => !string.IsNullOrWhiteSpace(key)).Distinct(StringComparer.Ordinal))
            yield return (key == "未分類" ? "ジャンル未設定" : key, key);
    }

    // Match the 2.x page index against WinUI's existing ImportView.Go anchors.
    // Keep labels specific to the controls shown in this app while accepting the old wording.
    internal static readonly (string Key, string Title, string Path, string Keywords)[] ImportLocations =
    [
        ("import-booth", "BOOTH からの取得", "インポート", "1. BOOTH から読み込む BOOTH の更新 読み込み 取り込み 受信 新しい商品"),
        ("import-library-walk", "新しい商品を取り込む・すべて再取得", "インポート › BOOTH からの取得", "ライブラリ全取得 商品情報を取得 ギフト 無料ダウンロード 新着 差分 すべて取り込む"),
        ("import-asset-updates", "持っているアセットの更新を確認", "インポート › BOOTH からの取得", "更新確認 新版 更新チェック"),
        ("import-free-product", "無料 URL を追加", "インポート › BOOTH からの取得", "ライブラリにない無料商品を追加"),
        ("import-existing-files", "PC のファイルを結び付ける", "インポート", "3. 手元のファイル フォルダを調べる スキャン 照合 商品未設定のファイル"),
        ("import-register-existing", "別のフォルダから取り込む", "インポート › PC のファイルを結び付ける", "ダウンロード済みファイルを登録 取り込み元を選ぶ Downloads zip unitypackage"),
        ("import-unlinked-files", "未照合のファイル", "インポート › PC のファイルを結び付ける", "商品未設定のファイル 未紐付け 未設定ファイル"),
        ("import-classification", "分類", "インポート", "2. 分類 未分類を分類 まとめて分類 古い分類 再分類 中止 中断"),
        ("import-exclusions", "商品を管理・除外", "インポート › 管理・詳細", "商品の管理 除外を解除 非表示 未分類の商品"),
        ("import-reclassify-all", "すべて再分類", "インポート › 管理・詳細", "分類し直す"),
        ("import-json", "JSON ファイルから読み込む", "インポート › 管理・詳細", "書き出したファイル"),
        ("import-thumbnails", "サムネイルを保存", "インポート › 管理・詳細", "キャッシュ 画像保存"),
        ("import-pairing-code", "ペアリングコード（インポート）", "インポート › 管理・詳細", "拡張機能 コードをコピー"),
        ("import-extension-help", "拡張機能の使い方・受信履歴", "インポート › 管理・詳細", "Chrome Edge")
    ];

    // Both search surfaces expose child controls, while the category page renders
    // only their existing parent rows. No operation or saved value belongs here.
    internal sealed record SettingLink(string Key, string Parent, string Title, string Keywords, string Note);
    internal static readonly SettingLink[] SettingLinks =
    [
        new("startup-section", "startup", "起動と常駐", "バックグラウンド 常駐 トレイ 自動起動", "バックグラウンドとログイン時の動作を確認します。"),
        new("design-section", "hero", "デザイン", "見た目 見出し画像 ヒーロー", "アバター詳細の見出し画像の設定に移動します。"),
        new("remote-about", "remote", "リモートライブラリについて", "同期 競合", "コピーは商品ごとの手動操作です。同名ファイルは上書きしません。"),
        new("route-about", "routing", "自動整理について詳しく", "自動整理", "拡張機能から受け取ったダウンロード情報を使います。保存先と拡張機能の受信を先に設定してください。"),
        new("asset-updates-all", "asset-updates", "全商品をまとめて確認対象にする", "更新確認 確認対象 アセットの更新", "「すべての商品を対象にする」に移動します。"),
        new("asset-updates-auto", "asset-updates", "1日1回の自動確認", "自動確認 更新確認 アセットの更新", "「自動で確認」に移動します。"),
        new("asset-updates-add", "asset-updates", "確認対象に追加", "更新確認 商品を選択 アセットの更新", "「商品ごとに設定」に移動します。"),
        new("asset-updates-check", "asset-updates", "今すぐ確認", "更新確認 アセットの更新", "更新確認のボタンに移動します。"),
        new("unity-detect", "unity-editor", "Unity を探す", "Unity Hub Unity.exe 参照 再検出 インストール先 調べた場所", "Unity の再検出や、エディターの指定ができます。"),
        new("unity-bridge-folder", "unity-bridge", "エディタ拡張のフォルダ", "ALCOM ユーザーパッケージ Unity 拡張 フォルダを表示", "接続設定で拡張のフォルダーを確認します。"),
        new("unity-bridge-auto-thumb", "unity-bridge", "アップロード時にサムネイルを自動取得", "サムネイル サムネ エディタ拡張 アップロード プロジェクト", "接続設定で自動取得の状態を確認します。"),
        new("unity-bridge-code", "unity-bridge", "Unity 接続用のコード", "接続用のコード 作り直す トークン Unity 拡張", "接続設定でコードの管理に移動します。"),
        new("unity-bridge-about", "unity-bridge", "Unity の窓でできること", "エディタ拡張 サムネイルを撮影 サムネを撮影 Tools", "接続設定でエディタ拡張の使い方を確認します。"),
        new("ai-agent-permissions", "agent", "AI エージェントの権限", "MCP 権限 許可 制限", "連携中の「権限を管理」に移動します。"),
        new("ai-agent-clients", "agent", "AI エージェントへの登録", "MCP の設定 SKILL Codex Claude Desktop Gemini Copilot", "エージェントの設定に移動します。"),
        new("ai-agent-config", "agent", "AI エージェント接続用のコード", "MCP 接続用のコード 作り直す トークン", "接続用のコードの管理に移動します。"),
        new("ai-agent-about", "agent", "AI エージェントに渡すもの", "MCP プライバシー 渡す範囲", "渡す情報の説明を開きます。"),
        new("agent-perm-page", "agent", "AI エージェントの権限を管理", "MCP 権限管理 許可 制限", "許可する操作を確認します。"),
        new("agent-perm-library", "agent", "ライブラリの閲覧（AI エージェント）", "MCP 検索 アバター search_library", "ライブラリを検索する権限です。"),
        new("agent-perm-files", "agent", "手元ファイル・パスの閲覧（AI エージェント）", "MCP パス product_files", "保存場所や書庫の内容を確認する権限です。"),
        new("agent-perm-unity-project", "agent", "Unity プロジェクト情報の閲覧（AI エージェント）", "MCP unity_project 導入済み", "プロジェクト名と導入状況を確認する権限です。"),
        new("agent-perm-download", "agent", "BOOTH からのダウンロード（AI エージェント）", "MCP download_file 自動ダウンロード 確認なし", "ダウンロードの許可と確認方法を選ぶ項目です。"),
        new("agent-perm-unity-import", "agent", "Unity へのインポート（AI エージェント）", "MCP import_to_unity 取り込み Unityで開く", "ファイルを Unity に渡す権限です。"),
        new("agent-perm-adult", "agent", "R-18 の商品を含める（AI エージェント）", "MCP R18 年齢制限 成人向け", "成人向け商品の情報を渡す権限です。"),
        new("agent-perm-presets", "agent", "まとめて変更（AI エージェントの権限）", "MCP 既定に戻す すべて制限する プリセット", "権限をまとめて変更するボタンに移動します。"),
        new("agent-perm-about", "agent", "常に渡さないもの（AI エージェントの権限）", "MCP プライバシー 除外 購入金額", "渡さない情報の説明を開きます。"),
        new("classification-feedback", "maintenance", "分類改善用データ", "JSON 書き出し その他 未分類 デバッグ", "分類改善用データの書き出しに移動します。"),
        new("maintenance-tools", "maintenance", "メンテナンス", "初期データを追加 対応表を再適用 デバッグ", "初期データと対応表の操作に移動します。")
    ];

    internal static readonly IReadOnlyDictionary<string, string> SettingCategories = new Dictionary<string, string>
    {
        ["一般"] = "起動と常駐 デザイン 見出し画像 ヒーロー 自動起動",
        ["ライブラリ"] = "ライブラリとダウンロード 保存先 自動整理 リモート アセットの更新 更新設定",
        ["BOOTH"] = "BOOTH の読み込み方 拡張機能（推奨） ペアリング",
        ["Unity"] = "unitypackage Unityで開く エディタ拡張",
        ["セキュリティ"] = "アセットの検査 パッケージ検査 セキュリティチェック",
        ["AI エージェント"] = "MCP AI エージェント連携 Claude Code Cursor 権限",
        ["対応表"] = "対応表を編集 同梱の対応表 別名 共通素体 アバターを追加",
        ["アプリ情報"] = "アプリ情報とデータ バージョン情報 ライセンス 使い方 アップデート 配布元 プライバシー デバッグ メンテナンス"
    };

    private static More[] Read(JsonElement response, int count)
    {
        if (response.ValueKind == JsonValueKind.Undefined)
            return Enumerable.Range(0, count).Select(_ => new More([], [], [])).ToArray();
        if (response.ValueKind != JsonValueKind.Array || response.GetArrayLength() != count)
            throw new JsonException();
        static HashSet<string> Ids(JsonElement group, string key)
        {
            if (group.ValueKind != JsonValueKind.Object || !group.TryGetProperty(key, out var ids) ||
                ids.ValueKind != JsonValueKind.Array) throw new JsonException();
            return ids.EnumerateArray().Select(id => id.ValueKind == JsonValueKind.String && id.GetString() is { Length: > 0 } value
                ? value : throw new JsonException()).ToHashSet();
        }
        return response.EnumerateArray().Select(g => new More(
            Ids(g, "descriptions"), Ids(g, "folders"), Ids(g, "files"))).ToArray();
    }

    internal static string AvatarNames(Avatar avatar) => string.Join("\n", [avatar.Name, .. avatar.Aliases]);

    internal static string AvatarFields(Avatar avatar) =>
        string.Join("\n", [avatar.Name, avatar.Id, avatar.Body, .. avatar.Aliases]);

    // Built lazily for matching explorer rows and reused until the next snapshot.
    internal sealed class FileIndex
    {
        internal readonly Dictionary<string, string?> Editions = new(StringComparer.Ordinal);
        internal readonly (string Name, string Text)[] Files;
        internal readonly (string Name, string Text)[] Folders;
        internal readonly string Variations;

        internal FileIndex(Asset item, bool includeProductVariations)
        {
            // Only a recorded, unambiguous edition may narrow a filename. Older
            // snapshots can have filenames without details or editions.
            foreach (var detail in item.FileDetails)
            {
                if (detail.SharedName || Editions.TryGetValue(detail.Name, out var prior) && prior != detail.Variation)
                    Editions[detail.Name] = null;
                else Editions[detail.Name] = detail.Variation;
            }
            string? EditionText(string name)
            {
                // Index shared labels for discovery. Only the individual
                // edition records can narrow a hit within a shared name.
                if (Editions.TryGetValue(name, out var label) && label == null)
                    return string.Join("\n", item.FileDetails.Where(f => f.Name == name && (!includeProductVariations || f.SharedName))
                        .Select(f => f.EditionLabels));
                return Editions.GetValueOrDefault(name);
            }
            Files = item.Files.Union(Editions.Keys)
                .Select(name => (name, Workspace.Fold(name + "\n" + EditionText(name)))).ToArray();
            Folders = item.FolderNames.Distinct().Select(name => (name, Workspace.Fold(name))).ToArray();
            var labels = item.FileDetails.Select(f => f.EditionLabels);
            if (includeProductVariations) labels = labels.Concat(item.Variations.Select(v => v.Name));
            Variations = Workspace.Fold(string.Join("\n", labels));
        }
    }

    private static string[] Related((string Name, string Text)[] rows, List<string> terms)
    {
        if (terms.Count == 0) return [];
        // Keep catalog order. If the words span several rows, show the rows
        // that explain the match without selecting an arbitrary first one.
        var common = rows.Where(r => terms.All(r.Text.Contains)).Select(r => r.Name).ToArray();
        return common.Length != 0 ? common :
            rows.Where(r => terms.Any(r.Text.Contains)).Select(r => r.Name).ToArray();
    }

    private static AssetFile? MatchEdition(Asset item, string name, List<string> variationTerms)
    {
        // A word already present in the filename cannot distinguish the editions.
        // Never use availability as a tie-breaker, even if only one copy is saved.
        if (variationTerms.Count == 0) return null;
        var filename = Workspace.Fold(name);
        var specific = variationTerms.Where(term => !filename.Contains(term)).ToArray();
        if (specific.Length == 0) return null;
        var details = item.FileDetails.Where(f => string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase))
            .Take(2).ToArray();
        if (details is not [var shared] || shared.Name != name || !shared.SharedName) return null;
        var matches = shared.Editions().Where(f => specific.All(Workspace.Fold(f.Variation).Contains))
            .Take(2).ToArray();
        return matches is [var edition] ? edition : null;
    }

    private Product? MatchProduct(Asset item, string visible, More[] more)
    {
        if (Terms.All(visible.Contains))
        {
            int rank = item.Id == Query || Workspace.Fold(item.Title) == Query ? 3 :
                Matches(item.Title) ? 2 : 1;
            return new(item, null, false, rank, [], [], false);
        }

        var snippet = Workspace.Fold(item.DescriptionSnippet);
        return MatchFiles(item, visible, new(item, includeProductVariations: true),
            i => snippet.Contains(Terms[i]) || more[i].Descriptions.Contains(item.Id));
    }

    internal Product? MatchFiles(Asset item, string visible, FileIndex index, Func<int, bool>? inDescription = null,
        Func<string, bool>? matchesAvatar = null)
    {
        List<string> fileTerms = [], folderTerms = [], variationTerms = [];
        bool description = false;
        for (int i = 0; i < Terms.Length; i++)
        {
            var term = Terms[i];
            if (visible.Contains(term)) continue;
            bool file = index.Files.Any(f => f.Text.Contains(term));
            bool folder = index.Folders.Any(f => f.Text.Contains(term));
            bool variation = index.Variations.Contains(term);
            if (file) fileTerms.Add(term);
            if (folder) folderTerms.Add(term);
            if (variation) variationTerms.Add(term);
            if (file || folder || variation) continue;
            // A file or edition hit retains its scope even when its label
            // also happens to be a registered avatar alias.
            if (matchesAvatar?.Invoke(term) == true) continue;
            if (inDescription?.Invoke(i) == true) description = true;
            else return null;
        }

        // "Cape Lite" should not also offer a directory named Cape_Colors
        // just because it shares the first word with the matching archive.
        if (fileTerms.Count > 0 && folderTerms.Count > 0)
        {
            var terms = fileTerms.Union(folderTerms).ToArray();
            bool completeFile = index.Files.Any(row => terms.All(row.Text.Contains));
            bool completeFolder = index.Folders.Any(row => terms.All(row.Text.Contains));
            if (completeFile && !completeFolder) folderTerms.Clear();
            if (completeFolder && !completeFile) fileTerms.Clear();
        }
        var matchedFiles = Related(index.Files, fileTerms);
        var matchedFolders = Related(index.Folders, folderTerms);
        string? single = null;
        if (matchedFiles is [var candidate] && matchedFolders.Length == 0 &&
            index.Editions.GetValueOrDefault(candidate, "") is string edition && variationTerms.All(Workspace.Fold(edition).Contains))
            single = candidate;
        return new(item, single, description, description ? 0 : 1,
            matchedFiles, matchedFolders, variationTerms.Count != 0)
        {
            MatchedEdition = !description && single == null && matchedFiles is [var name] && matchedFolders.Length == 0
                ? MatchEdition(item, name, variationTerms) : null
        };
    }

    // Full descriptions can be slow on large libraries. The snapshot already
    // has all local filenames, editions and titles. Don't wait on the host
    // before making those results available, or scan twice on fast replies.
    internal async Task<(Result Found, bool Partial)> FindInStages(LibraryState state,
        Task<JsonElement>? fullText, Action<Result>? showLocal, CancellationToken token)
    {
        Task<Result> Match(JsonElement extra = default) =>
            Task.Run(() => Find(state, extra, token), token);
        if (fullText == null) return (await Match(), false);
        Result? local = null;
        if (showLocal != null && !fullText.IsCompleted)
        {
            await Task.WhenAny(fullText, Task.Delay(100, token));
            if (!fullText.IsCompleted && !token.IsCancellationRequested)
            {
                local = await Match();
                token.ThrowIfCancellationRequested();
                if (!fullText.IsCompleted) showLocal(local);
            }
        }
        try
        {
            var extra = await fullText;
            token.ThrowIfCancellationRequested();
            return (await Match(extra), false);
        }
        catch (Exception error) when (error is InvalidOperationException or IOException or JsonException)
        {
            token.ThrowIfCancellationRequested();
            return (local ?? await Match(), true);
        }
    }

    // Full text can add products but never changes the file scope of an
    // already matching product. Set folder matches can change the destination.
    internal static bool SameRows(Result left, Result right) =>
        left.Items.Select(m => m.Asset).SequenceEqual(right.Items.Select(m => m.Asset)) &&
        left.Worlds.Select(m => m.Asset).SequenceEqual(right.Worlds.Select(m => m.Asset)) &&
        left.Sets.SequenceEqual(right.Sets);

    internal Result Find(LibraryState state, JsonElement response = default, CancellationToken token = default)
    {
        if (Terms.Length == 0) return new([], [], []);
        var more = Read(response, Terms.Length);
        var avatars = state.Avatars.ToDictionary(a => a.Id, AvatarFields);
        string AvatarText(string id) => avatars.GetValueOrDefault(id, id);
        var products = state.Items.Concat(state.Worlds).ToDictionary(a => a.Id);
        var matches = new Dictionary<string, Product>();
        foreach (var item in products.Values)
        {
            token.ThrowIfCancellationRequested();
            // Only use eligible avatars, never the full set of compatibility links.
            string visible = Workspace.Fold(string.Join("\n", [item.Title, item.Shop, item.Id, item.Genre,
                .. item.TargetLabels, .. item.AvatarKeys.Select(AvatarText)]));
            if (MatchProduct(item, visible, more) is { } match) matches.Add(item.Id, match);
        }

        var sets = new List<Set>();
        foreach (var set in state.Sets)
        {
            token.ThrowIfCancellationRequested();
            var name = Workspace.Fold(set.Name);
            var targets = Workspace.Fold(set.AvatarIds.Length == 0 ? "汎用" :
                string.Join("\n", set.AvatarIds.Select(AvatarText)));
            // Include the current members, not the merge base of a derived folder.
            var members = set.Ids.Where(products.ContainsKey).Select(id => products[id])
                .Select(a => (a.Id, a.Title, Text: Workspace.Fold(string.Join("\n", [a.Title, a.Shop, a.Id, a.Genre, .. a.Files])))).ToArray();
            string reason = "";
            HashSet<string> matchingMembers = [];
            bool found = true;
            for (int i = 0; i < Terms.Length; i++)
            {
                var term = Terms[i];
                if (name.Contains(term) || targets.Contains(term)) continue;
                if (more[i].Folders.Contains(set.Id)) reason = "フォルダー名に一致";
                else if (more[i].Files.Contains(set.Id)) reason = "指定ファイルに一致";
                else
                {
                    var matching = members.Where(m => m.Text.Contains(term)).ToArray();
                    if (matching.Length == 0) { found = false; break; }
                    matchingMembers.UnionWith(matching.Select(m => m.Id));
                    reason = matchingMembers.Count == 1 ? $"セット内の「{matching[0].Title}」に一致"
                        : $"セット内の {matchingMembers.Count} 点に一致";
                }
            }
            if (found)
                sets.Add(new(set, reason, name == Query ? 3 : Terms.All(name.Contains) ? 2 : Terms.Any(name.Contains) ? 1 : 0,
                    matchingMembers.Count == 1 ? matchingMembers.Single() : null));
        }
        Product[] Ordered(Asset[] list) => list.Where(a => matches.ContainsKey(a.Id))
            .Select(a => matches[a.Id]).OrderByDescending(m => m.Rank).ToArray();
        return new(Ordered(state.Items), Ordered(state.Worlds),
            sets.OrderByDescending(s => s.Rank).ThenByDescending(s => s.Value.Pinned).ToArray());
    }
}
