using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json.Nodes;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace LibManor;

public sealed class AssetFile
{
    public string Name { get; set; } = "";
    public long? Bytes { get; set; }
    public string Status { get; set; } = "情報なし";
    public bool Superseded { get; set; }
    public bool IsNew { get; set; }
    public string Variation { get; set; } = "";
    public string[] SharedVariations { get; set; } = [];
    public AssetFile[] SharedEditions { get; set; } = [];
    [JsonIgnore] internal bool IsEdition { get; private init; }

    // Old catalogs only have search labels. Never infer a status from those labels.
    internal AssetFile[] Editions()
    {
        if (!SharedName || SharedEditions.Length != SharedVariations.Length ||
            SharedEditions.Any(row => string.IsNullOrWhiteSpace(row.Variation) ||
                row.Status is not ("保存済み" or "未取得")) ||
            SharedVariations.Select(Workspace.Fold).Distinct().Count() != SharedVariations.Length ||
            !SharedVariations.ToHashSet(StringComparer.Ordinal).SetEquals(SharedEditions.Select(row => row.Variation)))
            return [];
        return SharedEditions.Select(row => new AssetFile
        {
            Name = Name, Variation = row.Variation, Status = row.Status, Bytes = row.Bytes,
            IsNew = row.IsNew, Superseded = row.Superseded, IsEdition = true
        }).ToArray();
    }
    [JsonIgnore] public bool SharedName => SharedVariations.Length > 1;
    [JsonIgnore] public string EditionLabels => SharedName
        ? string.Join("・", SharedVariations.Where(s => s.Length > 0).Distinct()) : Variation;
}

public sealed record AssetVariation(string Name, bool Owned);

public sealed class AvatarCoverage
{
    public string[] Linked { get; set; } = [];
    public string[] Eligible { get; set; } = [];
    public string[] Inherited { get; set; } = [];
    public string[] Unset { get; set; } = [];
    public bool Generic { get; set; }
}

public sealed class Asset
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string Shop { get; set; } = "";
    public string DescriptionSnippet { get; set; } = "";
    public AssetVariation[] Variations { get; set; } = [];
    public string Genre { get; set; } = "";
    public string[] Avatars { get; set; } = [];
    public AvatarCoverage? Coverage { get; set; }
    // The offline sample stores avatar names. The shared Rust view supplies IDs for the live library.
    [JsonIgnore] public string[] AvatarKeys => Coverage?.Eligible ?? Avatars;
    [JsonIgnore] public string[] TargetLabels => Coverage switch
    {
        { Generic: true } => ["汎用品"],
        { Unset.Length: > 0 } => ["対応版未設定"],
        _ => Avatars
    };
    public string[] Files { get; set; } = [];
    public AssetFile[] FileDetails { get; set; } = [];
    public string[] FolderNames { get; set; } = [];
    public bool IsAdult { get; set; }
    public bool IsFree { get; set; }
    public bool Unpublished { get; set; }
    public bool Saved { get; set; }
    public bool Manual { get; set; }
    public bool Updated { get; set; }
    public bool Missing { get; set; }
    public string Status { get; set; } = "情報なし";
    public string? Thumbnail { get; set; }
}

public sealed record AssetSetFolder(string Id, string Name, string[] Ids)
{
    public string? RemovalRevision { get; set; }
    public string? ParentId { get; set; }
    public bool ParentDeleted { get; set; }
    public int Pending { get; set; }
    // The host omits empty maps. An init-only property is a constructor
    // argument in the generated JSON context and can lose this default.
    public Dictionary<string, string[]> FilesByProduct { get; set; } = [];
}

public sealed record SetTool(string Kind, string Name, string Relation, string? BoothId)
{
    internal string Description => Relation switch
    {
        "both" => "この子向けの設定と出力があります",
        "target" => "この子向けの設定があります。出力は未確認です",
        "output" => "同じ出力を参照しています。この子向けの設定は未確認です",
        _ => "この版では確認できない記録です"
    };
}

public sealed class AssetSet
{
    public SetTool[] Tools { get; set; } = [];
    private string[]? root;
    public string[] RootIds { get => root ?? Ids; set => root = value; }
    public AssetSetFolder[] Folders { get; set; } = [];
    public bool HasCover { get; set; }
    public string? CoverPath { get; set; }
    internal int Pending => Folders.Sum(f => f.Pending);
    public Dictionary<string, string[]> FilesByProduct { get; set; } = [];
    internal string[] FilesFor(string? folderId, string productId)
    {
        var section = folderId == null ? FilesByProduct : Folders.FirstOrDefault(f => f.Id == folderId)?.FilesByProduct;
        return section?.GetValueOrDefault(productId) ?? [];
    }
    internal IEnumerable<string> RecordedNames() =>
        FilesByProduct.Values.Concat(Folders.SelectMany(f => f.FilesByProduct.Values)).SelectMany(names => names);
    public string[] IdsIn(string? folderId) => folderId == null ? RootIds :
        Folders.FirstOrDefault(f => f.Id == folderId)?.Ids ?? [];
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string[] Ids { get; set; } = [];
    public string[] AvatarIds { get; set; } = [];
    public long Created { get; set; }
    public long Updated { get; set; }
    public bool Pinned { get; set; }
    public bool ReadOnly { get; set; }
}

public sealed class UnityProject
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Version { get; set; } = "";
    public string State { get; set; } = "";
    public string Running { get; set; } = "";
    public string Source { get; set; } = "";
    public string? Thumbnail { get; set; }
    public bool CanOpen { get; set; }
    public bool SyncBlocked { get; set; }
    public bool BridgeInstalled { get; set; }
    internal string ProjectFolder { get; set; } = "";
    internal bool LaunchAmbiguous { get; set; }
    internal string ThumbnailSource { get; set; } = "";
    internal bool BridgeNeedsRepair { get; set; }
    internal (string Name, string Version)[] VpmPackages { get; init; } = [];
    private long? installedCount;
    internal event Action? InstalledCountChanged;
    internal long? InstalledCount
    {
        get => installedCount;
        set
        {
            if (installedCount == value) return;
            installedCount = value;
            InstalledCountChanged?.Invoke();
        }
    }
    private long scannedAt;
    internal event Action? ScannedAtChanged;
    public long ScannedAt
    {
        get => scannedAt;
        set
        {
            if (scannedAt == value) return;
            scannedAt = value;
            ScannedAtChanged?.Invoke();
        }
    }
    public string Kind { get; set; } = "unknown";
    public long Modified { get; set; }
    public bool Manual { get; set; }
    public string[] AvatarIds { get; set; } = [];
}

public sealed class Avatar
{
    public string Id { get; set; } = "";
    public bool IsBuiltin { get; set; }
    public string Name { get; set; } = "";
    public bool Owned { get; set; }
    public string Body { get; set; } = "";
    public string BodyId { get; set; } = "";
    public string[] Aliases { get; set; } = [];
    public string? Thumbnail { get; set; }
}

public sealed class LibraryRecord
{
    public string Title { get; set; } = "";
    public string Detail { get; set; } = "";
    public string Date { get; set; } = "";
    public string? ProductId { get; set; }
}

public sealed record ImportMatch(string Id, string Title, string File, string Relative, long Bytes);

public sealed class ImportReport
{
    public bool Applied { get; set; }
    public ulong Revision { get; set; }
    public int Added { get; set; }
    public int Updated { get; set; }
    public int Unchanged { get; set; }
    public int Skipped { get; set; }
    public string[] Warnings { get; set; } = [];
    public string[] Examples { get; set; } = [];
    public ImportMatch[] Matches { get; set; } = [];
    public string Summary => $"追加 {Added} 件　更新 {Updated} 件　変更なし {Unchanged} 件　スキップ {Skipped} 件";
}

public sealed class InitialLayout
{
    public int? Sidebar { get; set; }
    public bool? RailClosed { get; set; }
    public int? Genres { get; set; }
    public bool? GenreClosed { get; set; }
    public bool? ProjectCards { get; set; }
    public bool? PanelOpen { get; set; }
    public int? PanelWidth { get; set; }
    public string? AvatarHero { get; set; }
    public InitialPanel? Panel { get; set; }
}

public sealed class InitialPanel
{
    public string[] Tabs { get; set; } = [];
    public int Active { get; set; }
}

public sealed class LibraryState
{
    public InitialLayout? InitialLayout { get; set; }
    public bool ShowAdultImages { get; set; }
    public bool RemoteConfigured { get; set; }
    public bool TrialHistoryEnabled { get; set; }
    private Dictionary<string, string>? labels;
    [JsonIgnore] public bool Live => labels != null;
    public string KeyFor(Avatar avatar) => Live ? avatar.Id : avatar.Name;
    public string AvatarLabel(string key) => labels?.GetValueOrDefault(key) ?? key;
    internal void PrepareLive()
    {
        // These are presentation labels only. The knowledge editor reads the original names separately.
        foreach (var group in Avatars.GroupBy(a => a.Name).Where(g => g.Count() > 1))
            foreach (var avatar in group) avatar.Name = $"{avatar.Name}（{avatar.Id}）";
        labels = Avatars.ToDictionary(a => a.Id, a => a.Name);
        foreach (var asset in Items.Concat(Worlds))
        {
            if (asset.Coverage == null) throw new JsonException();
            asset.Avatars = asset.Coverage.Eligible.Select(AvatarLabel).ToArray();
        }
    }
    public ImportReport? Report { get; set; }
    public LibraryRecord[] Purchases { get; set; } = [];
    public LibraryRecord[] Logs { get; set; } = [];
    public bool Sample { get; set; }
    public Asset[] Items { get; set; } = [];
    public Asset[] Worlds { get; set; } = [];
    public Avatar[] Avatars { get; set; } = [];
    public string[] SidebarAvatars { get; set; } = [];
    public UnityProject[] Projects { get; set; } = [];
    public AssetSet[] Sets { get; set; } = [];
    public string[] AssetGenres { get; set; } = [];
    public string[] WorldGenres { get; set; } = [];
    public string[] PinnedGenres { get; set; } = [];
    public string? ChangedId { get; set; }
    public ulong? UndoRevision { get; set; }
    public string? Error { get; set; }
}

internal sealed record LibraryRequest(string Path, string Op, string? SetId, string? Name, string[]? Ids, string? AvatarId, string? Genre,
    string? Json, ulong? Revision, string? Folder, ImportMatch[]? Matches, string[]? AvatarIds = null,
    string? FolderId = null, string? DestinationId = null, string? Id = null, int? Index = null, bool? Remove = null,
    string[]? Files = null, string[]? ExpectedFiles = null, string? TargetKind = null, string? DestinationFolderId = null,
    bool? Confirmed = null, string? ExpectedRevision = null);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(LibraryRequest))]
[JsonSerializable(typeof(LibraryState))]
internal partial class LibraryJson : JsonSerializerContext { }

/// <summary>Rust の同期 API を UI スレッドの外で直列実行する。</summary>
public sealed class LibraryClient
{
    internal DesktopHost? Host { get; init; }
    private UnityProject[]? detected;

    internal ProjectDiscovery Discovery { get; } = new();

    internal void SetProjects(ProjectListing result)
    {
        Discovery.Replace(result);
        detected = result.Visible;
    }

    internal static UnityProject[] ReadProjects(JsonElement data)
    {
        return data.Rows("projects").Where(p => !p.Flag("hidden")).Select(p => new UnityProject
        {
            Id = p.Text("id"), Name = p.Text("name"), Version = p.Text("version"),
            State = p.Text("state"),
            Running = p.Text("running"), Source = p.Text("source"), Manual = p.Text("source") == "manual",
            CanOpen = p.Flag("editorAvailable") && p.Text("state") == "ok" && p.Text("version") != "",
            SyncBlocked = p.Flag("syncBlocked"),
            BridgeInstalled = p.Flag("bridgeInstalled"),
            BridgeNeedsRepair = p.Flag("bridgeNeedsRepair"),
            VpmPackages = p.Rows("packages").Select(pkg => (Name: pkg.Text("name"), Version: pkg.Text("version")))
                .Where(pkg => !string.IsNullOrWhiteSpace(pkg.Name)).ToArray(),
            ThumbnailSource = p.Text("thumbnailSource"),
            InstalledCount = p.Text("state") == "ok" && p.TryGetProperty("installedCount", out var count)
                && count.ValueKind == JsonValueKind.Number && count.TryGetUInt32(out uint n) ? n : null,
            ProjectFolder = p.Text("path"),
            LaunchAmbiguous = p.Flag("launchAmbiguous"),
            Kind = p.Text("kind"), Modified = p.Number("modified"), ScannedAt = p.Number("scannedAt"),
            Thumbnail = p.Text("thumbnailPath") is { Length: > 0 } image ? image : null,
            AvatarIds = p.Rows("avatars").Select(a => a.Text("id")).ToArray()
        }).ToArray();
    }

    private readonly SemaphoreSlim gate = new(1, 1);
    public string DatabasePath { get; }

    public LibraryClient(string? directory = null)
    {
        directory ??= Environment.GetEnvironmentVariable("LIBMANOR_UNO_DATA_DIR");
        if (string.IsNullOrWhiteSpace(directory))
            directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "LibManor.Uno.Dev");
        DatabasePath = Path.Combine(directory, "uno-review.sqlite");
    }

    public static LibraryClient Imports()
    {
        var root = Path.GetDirectoryName(new LibraryClient().DatabasePath)!;
        return new LibraryClient(Path.Combine(root, "uno-imports"));
    }

    public Task<LibraryState> ImportAsync(string json, ulong? revision = null) =>
        SendAsync("importJson", json: json, revision: revision);
    public Task<LibraryState> MatchAsync(string folder, ulong? revision = null, ImportMatch[]? matches = null) =>
        SendAsync("matchFiles", folder: folder, revision: revision, matches: matches);

    public Task<LibraryState> LoadAsync() => SendAsync("load");
    public Task<LibraryState> CreateEmptyAsync(string name, string? avatarId = null, string[]? avatarIds = null) =>
        SendAsync("createEmpty", name: name, avatarId: avatarId, avatarIds: avatarIds);
    public Task<LibraryState> CreateAsync(string name, string[] ids, string? avatarId = null, string[]? avatarIds = null) =>
        SendAsync("create", name: name, ids: ids, avatarId: avatarId, avatarIds: avatarIds);
    public Task<LibraryState> AddAsync(string setId, string[] ids, string? folderId = null) =>
        SendAsync("add", setId, ids: ids, folderId: folderId ?? "");
    public Task<LibraryState> RenameAsync(string setId, string name, string[]? avatarIds = null) =>
        SendAsync("rename", setId, name, avatarIds: avatarIds);
    public Task<LibraryState> SetFolderAsync(string setId, string? folderId, string name, bool remove = false) =>
        SendAsync("setFolder", setId, name, folderId: folderId, remove: remove);
    internal Task<LibraryState> RemoveFolderAsync(string setId, AssetSetFolder folder)
    {
        if (string.IsNullOrWhiteSpace(folder.RemovalRevision))
            throw new InvalidOperationException("フォルダの内容を確認できません。マイセットを読み直してください。");
        return SendAsync("setFolder", setId, name: "", folderId: folder.Id, remove: true,
            confirmed: true, expectedRevision: folder.RemovalRevision);
    }
    public Task<LibraryState> MoveSetProductAsync(string setId, string id, string? folderId, string? destinationId, int? index = null) =>
        SendAsync("moveSetProduct", setId, id: id, folderId: folderId, destinationId: destinationId, index: index);
    internal Task<LibraryState> CopySetProductAsync(AssetSet source, string? folderId, string id, string destinationId,
        string? destinationFolderId) =>
        SendAsync("copySetProduct", source.Id, id: id, folderId: folderId ?? "", destinationId: destinationId,
            destinationFolderId: destinationFolderId ?? "", expectedFiles: source.FilesFor(folderId, id));
    public Task<LibraryState> SetProductFilesAsync(AssetSet set, string? folderId, string id, string[] files) =>
        SendAsync("setProductFiles", set.Id, id: id, folderId: folderId ?? "", files: files, expectedFiles: set.FilesFor(folderId, id));
    public Task<LibraryState> DeleteAsync(string setId) => SendAsync("delete", setId);
    public Task<LibraryState> DuplicateAsync(string setId) => SendAsync("duplicate", setId);
    public Task<LibraryState> RemoveAsync(string setId, string[] ids, string? folderId = null) =>
        SendAsync("remove", setId, ids: ids, folderId: folderId ?? "");
    internal Task<LibraryState> UndoSetChangeAsync(string setId, ulong revision) =>
        SendAsync("undoSetChange", setId, revision: revision);
    public Task<LibraryState> PinAsync(string setId) => SendAsync("pin", setId);
    public Task<LibraryState> PinGenreAsync(string genre) => SendAsync("pinGenre", name: genre);
    public Task<LibraryState> ClassifyAsync(string[] ids, string? genre, string? targetKind = null) =>
        SendAsync("classify", ids: ids, genre: genre, targetKind: targetKind);

    private async Task<LibraryState> SendAsync(string op, string? setId = null, string? name = null, string[]? ids = null, string? avatarId = null, string? genre = null,
        string? json = null, ulong? revision = null, string? folder = null, ImportMatch[]? matches = null,
        string[]? avatarIds = null, string? folderId = null, string? destinationId = null, string? id = null,
        int? index = null, bool? remove = null, string[]? files = null, string[]? expectedFiles = null, string? targetKind = null,
        string? destinationFolderId = null, bool? confirmed = null, string? expectedRevision = null)
    {
        if (!Path.IsPathFullyQualified(DatabasePath))
            throw new InvalidOperationException("Uno の検証用フォルダーは絶対パスで指定してください。");
        var request = new LibraryRequest(DatabasePath, op, setId, name, ids, avatarId, genre, json, revision, folder, matches,
            avatarIds, folderId, destinationId, id, index, remove, files, expectedFiles, targetKind, destinationFolderId,
            confirmed, expectedRevision);
        await gate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (Host == null) return await Task.Run(() => Call(request)).ConfigureAwait(false);
            var payload = JsonSerializer.Serialize(request, LibraryJson.Default.LibraryRequest);
            var data = await Host.Send(payload).ConfigureAwait(false);
            if (op == "classify") data = await Host.Send(new JsonObject { ["op"] = "load" }).ConfigureAwait(false);
            var state = data.Deserialize(LibraryJson.Default.LibraryState) ?? throw new JsonException();
            state.PrepareLive();
            if (detected != null) state.Projects = detected;
            return state;
        }
        catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException)
        {
            throw new InvalidOperationException("LibManor の Rust ライブラリを読み込めません。アプリを再ビルドしてください。", ex);
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException("ライブラリからの応答を読み取れませんでした。", ex);
        }
        finally { gate.Release(); }
    }

    private static LibraryState Call(LibraryRequest request)
    {
        var result = Request(JsonSerializer.Serialize(request, LibraryJson.Default.LibraryRequest));
        if (result == 0) throw new InvalidOperationException("ライブラリからの応答がありません。");
        string json;
        try { json = Marshal.PtrToStringUTF8(result)!; }
        finally { Free(result); }
        var state = JsonSerializer.Deserialize(json, LibraryJson.Default.LibraryState)
            ?? throw new JsonException();
        if (!string.IsNullOrEmpty(state.Error)) throw new InvalidOperationException(state.Error);
        return state;
    }

    [DllImport("libmanor_core", EntryPoint = "lm_request", CallingConvention = CallingConvention.Cdecl)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.SafeDirectories)]
    private static extern nint Request([MarshalAs(UnmanagedType.LPUTF8Str)] string json);

    [DllImport("libmanor_core", EntryPoint = "lm_free", CallingConvention = CallingConvention.Cdecl)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.SafeDirectories)]
    private static extern void Free(nint result);
}
