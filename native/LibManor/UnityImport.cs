using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using DeliveryReceipt = LibManor.ProjectTransfer.DeliveryReceipt;

namespace LibManor;

public sealed partial class MainPage
{
    private enum ImportNavigation { End, Back, ReselectFiles, Refresh, DestinationChanged, PreviewChanged }
    private sealed class EmptyUnitySourceException()
        : InvalidOperationException("Unity に渡せるパッケージや素材が見つかりませんでした。") { }

    private static void ResetLaunchOnBack(UnityLaunchChoice launch, bool hadChoice, ImportNavigation? result)
    {
        // A project chosen during launch would otherwise skip the target
        // picker as soon as its window is ready, even for a different file.
        // Project pages stay scoped. Refresh and retry keep their target.
        // Editor setup can launch a project after discovery found no windows.
        // There was no target picker in that case, but Back still changes files.
        if (launch.CanReselect && (result == ImportNavigation.ReselectFiles || hadChoice && result == ImportNavigation.Back))
            launch.Reselect();
    }
    private const string ChangedBeforeInspection = "渡す先の Unity または設定が変わりました。もう一度選んでください";
    private const string ChooseDestinationAgain = "渡す先の Unity または設定が変わりました。まだ送信していません。渡す先を確認してください。";

    private async Task<ImportNavigation> UnityImport(string? id, string path, string? stamp = null, string? entryName = null,
        string? sourceLabel = null, JsonObject? remoteSource = null, bool canChooseSource = false,
        bool allowDirect = true, ProjectImport? origin = null, UnityLaunchChoice? launch = null, FileEdition? edition = null,
        string packageQuery = "", bool association = false, LibraryFileSource? librarySource = null,
        string[]? archiveMatches = null, UnityPreviewBatch? previewBatch = null, bool reviewArchive = false,
        UnitySourceChoice? sharedPreview = null, UnityPreviewChecks? previewChecks = null)
    {
        if (librarySource != null)
        {
            if (id != null || remoteSource != null || origin != null || edition != null || launch != null ||
                association || path != librarySource.DiskPath || stamp != librarySource.Stamp)
                throw new InvalidOperationException("ファイルタブで保存先を確認して選び直してください。");
            allowDirect &= !librarySource.Remote && entryName == null && archiveMatches == null;
        }
        else if (string.IsNullOrEmpty(id)) throw new InvalidOperationException("商品を選び直してください。");
#if LIBMANOR_TRIAL_SMOKE
        // Test profiles share Unity discovery with the interactive desktop.
        allowDirect = false;
#endif
        launch ??= new UnityLaunchChoice(origin?.Project);
        if (association && (origin != null || launch.Project != null || remoteSource != null || entryName != null ||
            packageQuery.Length > 0 || !path.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException("関連付けで開けるのは手元の単体パッケージだけです。");
        var listing = librarySource?.Request("packages") ??
            new JsonObject { ["op"] = "packages", ["id"] = id, ["path"] = path, ["stamp"] = stamp };
        if (origin != null) listing["projectId"] = origin.Project.Id;
        if (remoteSource != null) listing["remoteSource"] = remoteSource.DeepClone();
        else if (IsTrial && edition != null && !string.IsNullOrEmpty(stamp)) listing["checkFolder"] = true;
        var owner = Host;
        JsonElement data;
        bool folderConfirmed = false;
        if (sharedPreview != null && (edition is not { SharedLocal: true } || !canChooseSource ||
            entryName == null || packageQuery.Length == 0 || reviewArchive || previewBatch != null ||
            archiveMatches != null || association || librarySource != null))
            throw new InvalidOperationException(SharedLocalFile.Changed);
        if (edition is { SharedLocal: true })
        {
            if (id == null || remoteSource != null || string.IsNullOrEmpty(stamp) ||
                entryName != null && packageQuery.Length > 0 && sharedPreview == null)
                throw new InvalidOperationException(SharedLocalFile.Changed);
            var current = sharedPreview == null ? await FileChoices(id, default) :
                await FileChoices(id, default, includePackageEntries: true);
            if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
            if (!edition.MatchesLocal(current, path, stamp))
                throw new InvalidOperationException(SharedLocalFile.Changed);
            if (sharedPreview != null && !sharedPreview.ConfirmSharedIndex(id, path, stamp, entryName!, current))
                return ImportNavigation.PreviewChanged;
            // The registration identifies a physical file, not which edition
            // it contains. Always show the inspection, including single items.
            allowDirect = false;
            sourceLabel = edition.DisplayLabel;
        }
        // Choosing a target and reviewing its findings may take time. Do
        // not silently continue if another edition was moved in the meantime.
        async Task VerifySharedSource()
        {
            if (sharedPreview == null || id == null || entryName == null || string.IsNullOrEmpty(stamp)
                || !IsLoaded || client.Host != owner)
                throw new InvalidOperationException(SharedLocalFile.Changed);
            var current = await FileChoices(id, default, includePackageEntries: true);
            if (!sharedPreview.ConfirmSharedIndex(id, path, stamp, entryName, current))
                throw new InvalidOperationException("書庫の検索結果が変わりました。Unity には渡していません。配布ファイルを選び直してください。");
        }
        try
        {
            data = await owner.Send(listing);
            if (data.Flag("needsFolder") && IsTrial && remoteSource == null && edition != null && id != null && stamp is { Length: > 0 })
            {
                if (!IsLoaded || client.Host != owner || !await ChooseUnityFolder(id, path, stamp)
                    || !IsLoaded || client.Host != owner) return ImportNavigation.End;
                // Keep the caller's edition and any project or entry restriction.
                // Choosing a folder never permits a different file or an automatic handoff.
                var current = sharedPreview == null ? await Request("files", id) :
                    await FileChoices(id, default, includePackageEntries: true);
                if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
                if (!edition.MatchesLocal(current, path, stamp))
                    throw new InvalidOperationException("ファイルが変わりました。もう一度選択してください。");
                if (sharedPreview != null && !sharedPreview.ConfirmSharedIndex(id, path, stamp, entryName!, current))
                    return ImportNavigation.PreviewChanged;
                data = await owner.Send(listing);
                folderConfirmed = true;
                allowDirect = false;
            }
        }
        catch (InvalidOperationException ex) when (edition != null && id != null && ProjectTransfer.SourceChanged(ex.Message))
        {
            if (IsLoaded && client.Host == owner) await RecheckFile(id, edition, origin, launch, ex.Message);
            return ImportNavigation.End;
        }
        if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
        if (librarySource != null && (data.Text("stamp") != librarySource.Stamp || data.Text("path") != path))
            throw new InvalidOperationException("ファイルまたは保存先が変わりました。ファイルタブで選び直してください。");
        if (data.Flag("needsFolder") || folderConfirmed && data.Text("stamp") != stamp)
            throw new InvalidOperationException("設定後の保存先とファイルを確認できません。版を選び直してください。");
        if (!data.TryGetProperty("truncated", out var truncated) || truncated.ValueKind != JsonValueKind.False)
            throw new InvalidOperationException("書庫の一覧を最後まで確認できません。");
        if (sharedPreview != null && !sharedPreview.MatchesSharedArchive(data))
        {
            if (data.Text("kind") == "zip" && data.Text("stamp") == stamp) return ImportNavigation.PreviewChanged;
            throw new InvalidOperationException(SharedLocalFile.Changed);
        }
        var packages = data.Rows("packages");
        if (association && !ProjectTransfer.SinglePackage(data, stamp))
            throw new InvalidOperationException("選んだ単体パッケージを確認できません。配布ファイルを選び直してください。");
        if (packages.Length == 0)
            throw new EmptyUnitySourceException();
        string source = sourceLabel ?? Path.GetFileName(path);
        if (origin != null)
        {
            source = InspectionDisplay.Label(origin.Project.Name) + " に渡す\n" + source;
            if (edition != null && origin.Hit != null) origin = origin.Narrow(edition.Name);
            packages = origin.Packages(packages);
        }
        var importPath = data.Text("destination");
        var kind = data.Text("kind");
        // A stale preview may return to the source picker only before any
        // target discovery, inspection or dispatch. Never retry a delivery.
        bool sameArchive = canChooseSource && kind == "zip" && edition != null &&
            !string.IsNullOrEmpty(stamp) && data.Text("stamp") == stamp;
        if (reviewArchive)
        {
            if (!sameArchive || entryName != null || previewBatch != null || packageQuery.Length != 0)
                throw new InvalidOperationException("配布ファイルが変わりました。一覧から選び直してください。");
            allowDirect = false;
        }
        // The source picker can show a shortcut from a cached index. Match
        // it against the current, project-scoped listing before narrowing it.
        if (entryName != null && packageQuery.Length > 0 &&
            (kind != "zip" || remoteSource != null || string.IsNullOrEmpty(stamp) || data.Text("stamp") != stamp ||
             !UnityArchiveSelection.ConfirmsEntry(packages, packageQuery, entryName)))
        {
            if (sameArchive && remoteSource == null) return ImportNavigation.PreviewChanged;
            throw new InvalidOperationException("書庫の検索結果が変わりました。配布ファイルから選び直してください。");
        }
        // Validate the complete listing as well as the project-scoped match.
        int direct = ProjectTransfer.DirectEntry(data, entryName);
        if (archiveMatches != null)
        {
            if (entryName != null || kind is not ("zip" or "looseZip") || association || packageQuery.Length > 0)
                throw new InvalidOperationException("ファイルタブで書庫の検索結果を確認してください。");
            packages = FilePlace.ResolveImports(packages, archiveMatches);
            source += $"　検索結果 {packages.Length:N0} 件";
            direct = -1;
        }
        bool materials = kind is "loose" or "looseZip";
        if (librarySource != null && materials) allowDirect = false;
        if (materials && (string.IsNullOrWhiteSpace(importPath) || kind == "loose" && packages.Length != 1))
            throw new InvalidOperationException("Unity 内の配置先を確認できません。ファイルを選び直してください。");
        // A file selected in the archive browser stays scoped to that entry.
        // Its index in the full listing may differ from the filtered list.
        if (entryName != null)
        {
            packages = packages.Where(p => p.Text("entry") == entryName).ToArray();
            if (packages.Length != 1) throw new InvalidOperationException("選んだファイルを確認できません。目次を読み直してください。");
            direct = materials ? -1 : 0;
        }
        // Even for a single package or an explicitly requested entry, ask
        // the user to choose it after setting the library for the first time.
        if (folderConfirmed) direct = -1;
        if (reviewArchive) direct = -1;
        // Only show the listing's hints for its own destination. They are
        // deliberately absent from the selection, inspection and launch requests.
        bool showVerdicts = !materials && origin != null && launch.Project?.Id == origin.Project.Id &&
            data.Text("projectId") == origin.Project.Id && data.Number("scannedAt") > 0;
        var choices = packages.Select(p => new UnityChoice(p.Text("entry") == "" ? p.Text("name") : p.Text("entry"),
            FormatSize(p.Number("size")), p.Text("name"),
            showVerdicts ? UnityArchiveSelection.ProjectLabel(p.Text("projectVerdict")) : "")).ToArray();
        // The cached index only seeds the search field. Require an exact
        // search hit in the fresh listing, never fall through to a different file.
        if (packageQuery.Length > 0 && entryName == null)
        {
            var search = new LibrarySearch(packageQuery);
            if (kind != "zip" || !choices.Any(c => search.Matches(c.Label)))
            {
                if (sameArchive) return ImportNavigation.PreviewChanged;
                throw new InvalidOperationException("検索したパッケージが書庫に見つかりません。配布ファイルを確認してください。");
            }
            direct = -1;
        }
        var filter = new UnityFileFilter { Query = packageQuery };
        int[] chosen = ProjectTransfer.InitialEntries(kind, choices.Length, direct);
        if (previewBatch != null)
        {
            if (kind != "zip" || remoteSource != null || librarySource != null || edition is not { SharedLocal: false } ||
                entryName != null || archiveMatches != null || association || !canChooseSource ||
                string.IsNullOrEmpty(stamp) || data.Text("stamp") != stamp)
                throw new InvalidOperationException("保存済みの書庫を確認できません。配布ファイルから選び直してください。");
            try { chosen = UnityArchiveSelection.ConfirmPreviewBatch(packages, packageQuery, previewBatch); }
            catch (InvalidOperationException) when (sameArchive) { return ImportNavigation.PreviewChanged; }
            allowDirect = false;
            direct = -1;
        }
        UnityArchiveHistory.Scope? page = null;
        if (canChooseSource && choices.Length > 1 && kind is "zip" or "looseZip" &&
            !folderConfirmed && entryName == null && archiveMatches == null && id != null &&
            edition != null && stamp is { Length: > 0 } && data.Text("stamp") == stamp)
        {
            // A fresh review cannot inherit checks from before the mismatch.
            // Back may still restore choices made during this review.
            page = new(new(id, edition, path, remoteSource != null), stamp, kind, importPath, packageQuery, origin?.Project.Id,
                reviewArchive);
            if (previewBatch == null && launch.Archives.Take(page, packages) is { } restored)
            {
                filter = restored;
                chosen = restored.Checked;
            }
            if (previewBatch == null && previewChecks is { Edited: true })
            {
                try { chosen = previewChecks.Resolve(packages, packageQuery); }
                catch (InvalidOperationException) when (sameArchive) { return ImportNavigation.PreviewChanged; }
            }
        }
        Task<JsonElement> Discover(UnityProject? project)
        {
            var request = new JsonObject { ["op"] = "instances", ["includeProjects"] = true };
            if (project != null) request["projectId"] = project.Id;
            else request["boothId"] = id;
            return owner.Send(request);
        }
        // The preview already supplied an explicit selection. Back still
        // opens the full picker with those checks. A new library needs review.
        bool revisitTarget = previewBatch != null && !folderConfirmed;
        string? changed = null;
        bool canChooseEntry = direct < 0;
        // Only an explicit open of a verified product file can request this.
        // The picker and missing-editor fallbacks also use the OS association.
        bool fileNameOpen = association && allowDirect && edition is { SharedLocal: false } &&
            !launch.Files.NeedsPicker && launch.Files.Targets == null;
        while (true)
        {
            UnityPickerAssociation? systemChoice = null;
            if (canChooseEntry && !revisitTarget)
            {
                bool checkEditor = !association && origin == null && launch.Project == null;
                if (checkEditor && remoteSource == null && librarySource == null && !launch.Files.NeedsPicker &&
                    !string.IsNullOrEmpty(stamp) && data.Text("stamp") == stamp &&
                    (materials || kind == "zip" && choices.Length > 1))
                    systemChoice = new();
                chosen = materials && choices.Length == 1
                    ? await ConfirmUnityMaterial(source, choices[0], importPath, kind == "looseZip", canChooseSource, checkEditor, systemChoice)
                    : await PickUnityArchive(materials ? "Unity に渡すファイル" : "Unity に渡すパッケージ",
                        source, choices, previous: chosen, materials: materials, canBack: canChooseSource,
                        filterState: filter, destination: importPath, checkEditor: checkEditor, systemChoice: systemChoice);
                if (chosen is [-1])
                {
                    if (page != null) previewChecks?.ReturnFromArchive(packages, packageQuery, filter.Checked);
                    if (page != null) launch.Archives.Save(page, packages, filter);
                    return ImportNavigation.Back;
                }
                if (chosen.Length == 0) return ImportNavigation.End;
            }
            // Several loose assets are wrapped into one package by the host.
            int count = data.Text("kind") == "zip" ? chosen.Length : 1;
            if (count > 256) throw new InvalidOperationException("一度に検査できるパッケージは 256 件までです。");
            if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
            var entries = chosen.Select(i => packages[i].Text("entry")).ToArray();
            var description = string.Join("\n", entries.Where(s => s.Length > 0).Prepend(source));
            if (librarySource != null && filter.Query.Length > 0) allowDirect = false;
            bool useSystem = association || systemChoice?.Requested == true;
            var pick = useSystem
                ? (Accepted: true, Target: (JsonObject?)null, Back: false, HadChoice: false)
                : await UnityTarget(launch, Discover, source, entries, canChooseEntry || canChooseSource,
                    changed, id, count, allowDirect);
            if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
            revisitTarget = false;
            changed = null;
            if (pick.Back && !canChooseEntry) return ImportNavigation.Back;
            if (pick.Back)
            {
                if (librarySource != null) allowDirect = false;
                continue;
            }
            if (!pick.Accepted) return ImportNavigation.End;

            var inspect = librarySource?.Request("inspect") ??
                new JsonObject { ["op"] = "inspect", ["id"] = id, ["path"] = path, ["stamp"] = data.Text("stamp") };
            inspect["entries"] = ProjectTransfer.Values(entries);
            if (remoteSource != null) inspect["remoteSource"] = remoteSource.DeepClone();
            var result = await InspectAndDeliver(inspect, pick.Target, launch, count, description, importPath,
                fileReview: new UnityFileReview(canChooseEntry || canChooseSource, pick.HadChoice, kind == "zip" ? entries : null)
                    { Distribution = edition?.DisplayLabel ?? "" },
                allowDirect: allowDirect && pick.Target != null,
                recheck: edition == null || id == null ? null : reason => RecheckFile(id, edition, origin, launch, reason),
                keepArchive: kind == "zip" && canChooseEntry
                    ? kept => chosen = UnityPrecheck.RestoreArchiveChoices(chosen, entries, kept) : null,
                verifySharedSource: sharedPreview == null ? null : VerifySharedSource,
                useAssociation: useSystem, fileNameOpen: fileNameOpen);
            fileNameOpen = false;
            if (librarySource != null) allowDirect = false;
            if (result is ImportNavigation.Refresh or ImportNavigation.DestinationChanged)
            {
                if (result == ImportNavigation.DestinationChanged)
                {
                    launch.Files.RequireChoice();
                    changed = ChooseDestinationAgain;
                }
                revisitTarget = true;
                continue;
            }
            ResetLaunchOnBack(launch, pick.HadChoice, result);
            if (result == ImportNavigation.ReselectFiles)
            {
                if (canChooseEntry) continue;
                if (canChooseSource) return ImportNavigation.Back;
                result = ImportNavigation.Back;
            }
            if (result != ImportNavigation.Back) return result;
            if (pick.HadChoice) revisitTarget = true;
            else if (!canChooseEntry) return ImportNavigation.Back;
        }
    }

    private void OpenSetUnity(AssetSet set) =>
        LiveWork("セットの候補を確認", () => UnitySetImport(set), compact: true);

    private async Task UnitySetImport(AssetSet set)
    {
        var owner = Host;
        Task<JsonElement> Discover(UnityProject? expected)
        {
            var request = new JsonObject { ["op"] = "instances", ["includeProjects"] = true };
            if (expected != null) request["projectId"] = expected.Id;
            return owner.Send(request);
        }
        var session = new UnitySetSession(set.AvatarIds, Discover, window => owner.Send(new JsonObject
        {
            ["op"] = "setImportPlan", ["setId"] = set.Id, ["target"] = window
        }), () => owner.Send(new JsonObject { ["op"] = "editors" }));
        string? requestedProduct = null;
        void RequestProduct(string id) => requestedProduct = id;
        var dialog = UnitySetPicker(set, session, offerProjects: IsTrial, requestProduct: RequestProduct);
        while (true)
        {
            var choice = await ShowSetPickerWithEditor(dialog, session);
            if (!IsLoaded || client.Host != owner) return;
            // Wait for the modal to close before navigating. A product link
            // always exits this handoff, even when other packages are checked.
            if (requestedProduct is { } product)
            {
                OpenProduct(product);
                return;
            }
            if (choice != ContentDialogResult.Primary || session.Ready is not { } ready) return;
            bool current;
            try
            {
                var check = await AwaitUnityPreparation(owner, session.StillCurrent(), true, set.Name,
                    ready.Selection.All.Count(p => p.Selected), set: true);
                if (!IsLoaded || client.Host != owner) return;
                if (check.Back) continue;
                if (check.Stopped) return;
                current = check.Value;
            }
            catch (InvalidOperationException) { current = false; }
            if (!IsLoaded || client.Host != owner) return;
            if (!current)
            {
                dialog = UnitySetPicker(set, session, offerProjects: IsTrial, requestProduct: RequestProduct,
                    changed: "起動中の Unity が変わりました。渡す先と候補をもう一度確認してください。");
                continue;
            }
            var selection = ready.Selection;
            var (files, names) = selection.Request();
            var result = await InspectAndDeliver(new JsonObject { ["op"] = "inspectSet", ["setId"] = set.Id, ["files"] = files },
                ready.Window?.Target, session.Launch, names.Length, string.Join("\n", names.Prepend(set.Name)),
                set: set, allowDirect: ready.Window != null,
                setPackages: selection.Summarize(selection.Groups).Ordered);
            if (result == ImportNavigation.End) return;
            if (result is ImportNavigation.Refresh or ImportNavigation.DestinationChanged ||
                session.Launch.Project != null && ready.Window == null)
                dialog = UnitySetPicker(set, session, offerProjects: IsTrial, requestProduct: RequestProduct,
                    changed: result == ImportNavigation.DestinationChanged ? ChooseDestinationAgain : null);
        }
    }

    private async Task<ImportNavigation> InspectAndDeliver(JsonObject command, JsonObject? target, UnityLaunchChoice launch,
        int count, string description,
        string importPath = "", AssetSet? set = null, UnityFileReview? fileReview = null, bool allowDirect = true,
        Func<string, Task>? recheck = null, UnitySelection.Package[]? setPackages = null,
        Action<string[]>? keepArchive = null, Func<Task>? verifySharedSource = null,
        bool fileNameOpen = false, bool useAssociation = false)
    {
#if LIBMANOR_TRIAL_SMOKE
        // All routes, including sets, must stop at review in a smoke build.
        allowDirect = false;
        fileNameOpen = false;
#endif
        var owner = Host;
        JsonElement review;
        DesktopHost.ReviewSession channel;
        string requestId;
        Dictionary<int, string>? includedBundles = null;
        bool canBack = set != null || fileReview?.CanGoBack == true;
        string phase = set != null ? "セットのパッケージを取り出して検査しています" :
            importPath.Length > 0 ? "Unity パッケージにして検査しています" :
            fileReview?.ArchivePaths != null ? "圧縮ファイルから取り出して検査しています" :
            "パッケージを検査しています";
        if (useAssociation && (target != null || set != null || launch.Project != null))
            throw new InvalidOperationException("プロジェクトやセットの送信には関連付けを使用できません。");
        while (true)
        {
            launch.ScopeInspection(command, target, useAssociation);
            requestId = Guid.NewGuid().ToString("N");
            if (Notice.IsOpen) Notice.Message = $"{phase}…（{count:N0} 件）";
            command["requestId"] = requestId;
            command["target"] = target?.DeepClone();
            command["direct"] = useAssociation ? fileNameOpen : allowDirect;
            if (fileNameOpen) command["fileNameOpen"] = true;
            if (useAssociation) command["useAssociation"] = true;
            try
            {
                try
                {
                    if (!useAssociation && target != null && importPath.Length == 0 &&
                        command["librarySource"] == null && command["unlinked"] == null &&
                        (setPackages != null || command["id"] != null))
                    {
                        var source = description.Split('\n', 2)[0];
                        var check = await CheckBundledPackages(owner, command, count, source, setPackages, fileReview, canBack);
                        if (check.Navigation is { } exit) return exit;
                        if (check.Kept is { } kept)
                        {
                            command = kept.Command;
                            setPackages = kept.Packages;
                            fileReview = kept.FileReview;
                            if (fileReview?.ArchivePaths is { } paths) keepArchive?.Invoke(paths);
                            includedBundles = check.Included;
                            count = kept.Labels.Length;
                            description = string.Join("\n", kept.Labels.Prepend(source));
                            allowDirect = false;
                            command["direct"] = false;
                        }
                    }
                    if (verifySharedSource != null)
                    {
                        await verifySharedSource();
                        if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
                    }
                    channel = owner.BeginReview();
                    var prepared = await AwaitUnityPreparation(owner, channel.Send(command), canBack,
                        description.Split('\n', 2)[0], count, requestId, set != null, channel, phase);
                    if (prepared.Stopped)
                    {
                        if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
                        if (prepared.Back) return ImportNavigation.ReselectFiles;
                        LiveMessage("検査を中止しました。Unity には渡していません。");
                        return ImportNavigation.End;
                    }
                    review = prepared.Value;
                }
                finally
                {
                    if (Notice.Severity == InfoBarSeverity.Informational)
                    {
                        Notice.ClearValue(InfoBar.ActionButtonProperty);
                        Notice.IsOpen = false;
                    }
                    QueueInspectionSummaries();
                }
                break;
            }
            // The same message can occur during delivery. Only a failed inspect
            // is known to be unsent. Never retry launch or an unknown outcome.
            catch (InvalidOperationException ex) when (!useAssociation && ex.Message == ChangedBeforeInspection)
            {
                return ImportNavigation.DestinationChanged;
            }
            catch (InvalidOperationException ex) when (recheck != null && ProjectTransfer.SourceChanged(ex.Message))
            {
                if (IsLoaded && client.Host == owner) await recheck(ex.Message);
                return ImportNavigation.End;
            }
            catch (InvalidOperationException ex) when (!useAssociation && target == null && ProjectTransfer.EditorHint(ex.Message) is { } hint)
            {
                // Only an explicit retry can re-resolve a missing editor. Keep the selected entries.
                var retry = new StackPanel { Spacing = 10 };
                var editorHint = Paragraph(hint);
                retry.Children.Add(editorHint);
                bool noEditor = ProjectTransfer.CanOfferAssociation(ex.Message);
                var primary = set == null ? UnityHandoffButton(count, allowDirect) : "候補を確認";
                var dialog = Prompt("Unity に渡す準備", new ScrollViewer { MaxHeight = 360, Content = retry }, primary);
                dialog.DefaultButton = ContentDialogButton.None;
                dialog.SecondaryButtonText = "Unity を選択";
                var association = new Button { Content = "関連付けで開く" };
                var associationNote = InspectorNote("検査後に確認すると、.unitypackage に関連付けられたアプリで開きます。プロジェクトは指定できません。");
                var help = InspectorNote(set == null
                    ? UnityHandoffNote(count, scoped: false, allowDirect) + "\n「Unity を選択」でエディターを変更した場合も、この手順に進みます。"
                    : "起動後に渡す先とセットの候補を確認します。ここでは送信しません。");
                void ChooseProject(UnityProject project)
                {
                    editorHint.Visibility = Visibility.Collapsed;
                    launch.Choose(project);
                    dialog.SecondaryButtonText = "";
                    association.Visibility = associationNote.Visibility = Visibility.Collapsed;
                    dialog.PrimaryButtonText = primary;
                    help.Text = $"渡す先　{InspectionDisplay.Label(project.Name)}（Unity {InspectionDisplay.Label(project.Version)}）\n" +
                        (set == null ? UnityHandoffNote(count, scoped: true, allowDirect) : "この登録先でセットの候補を確認します。ここでは送信しません。");
                }
                void ReselectProject()
                {
                    launch.Reselect();
                    dialog.SecondaryButtonText = "Unity を選択";
                    if (noEditor && command["librarySource"] == null)
                        association.Visibility = associationNote.Visibility = Visibility.Visible;
                    dialog.PrimaryButtonText = "渡す先を選ぶ";
                    help.Text = "選択したファイルを保持して、起動中の Unity から渡す先を選びます。ここでは送信しません。";
                }
                if ((noEditor || ex.Message.StartsWith("Unity が起動していません", StringComparison.Ordinal)) &&
                    await ImportProjectOptions(command["id"]?.GetValue<string>(), set?.AvatarIds, dialog, choose: ChooseProject,
                        reselect: set == null && launch.Project == null ? ReselectProject : null) is { } projects)
                    retry.Children.Add(projects);
                retry.Children.Add(help);
                retry.Children.Add(Paragraph(description));
                if (set == null && noEditor && command["librarySource"] == null)
                {
                    association.Click += (_, _) => { useAssociation = true; dialog.Hide(); };
                    retry.Children.Add(association);
                    retry.Children.Add(associationNote);
                }
                bool back = false;
                if (canBack)
                {
                    var change = new Button { Content = fileReview is { HasFilePicker: false }
                        ? "渡す先の選択に戻る" : "ファイルの選択に戻る" };
                    dialog.RegisterPropertyChangedCallback(ContentDialog.IsPrimaryButtonEnabledProperty,
                        (_, _) => change.IsEnabled = dialog.IsPrimaryButtonEnabled);
                    change.Click += (_, _) =>
                    {
                        if (!change.IsLoaded || !dialog.IsPrimaryButtonEnabled) return;
                        back = true;
                        dialog.Hide();
                    };
                    retry.Children.Insert(1, change);
                }
                // Cancelling editor selection only closes the nested picker. Reopen
                // this prompt without repeating inspection, discovery or delivery.
                while (true)
                {
                    var result = await dialog.ShowAsync();
                    if (!IsLoaded || owner != client.Host) return ImportNavigation.End;
                    if (back) return fileReview?.HasFilePicker == true ? ImportNavigation.ReselectFiles : ImportNavigation.Back;
                    if (useAssociation || result == ContentDialogResult.Primary) break;
                    if (launch.Project != null || result != ContentDialogResult.Secondary) return ImportNavigation.End;
                    bool configured = await SelectUnityEditor();
                    if (!IsLoaded || owner != client.Host) return ImportNavigation.End;
                    if (configured) break;
                }
                if (useAssociation) continue;
                // Re-enter through the original picker with the current registration,
                // files and filters. The first inspection grants no permission.
                return ImportNavigation.Refresh;
            }
        }

        bool finished = false, failed = false;
        string? requiredProduct = null;
        try
        {
            launch.CheckReview(review);
            if (includedBundles != null && review.Text("destinationProjectId") != command["projectId"]!.GetValue<string>())
                throw new InvalidOperationException("事前に確認したプロジェクトが変わりました。Unity には渡していません。");
            var reports = review.Rows("packages");
            var destination = InspectionDisplay.Label(review.Text("destinationLabel"));
            if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
            bool direct = (useAssociation ? fileNameOpen : allowDirect) &&
                ProjectTransfer.CanDeliverDirectly(review, count, command["librarySource"] != null);
            int[] selected;
            if (direct)
            {
                selected = Enumerable.Range(0, count).ToArray();
            }
            else
            {
                var choice = await ChooseInspectedPackages(review, count, description, importPath,
                    ProjectTransfer.BundledOwners(command, review, count), fileReview, canBack, setPackages, useAssociation,
                    includedBundles);
                requiredProduct = choice.Product;
                if (requiredProduct != null) return ImportNavigation.End;
                if (choice.Navigation is { } navigation) return navigation;
                selected = choice.Selected;
            }
            if (!IsLoaded || client.Host != owner || selected.Length == 0 || !ProjectTransfer.CanConfirm(review, count, selected))
                return ImportNavigation.End;
            if (verifySharedSource != null)
            {
                await verifySharedSource();
                if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
            }
            var ids = ProjectTransfer.SetProducts(command).ToArray();
            var titles = ids.Distinct().ToDictionary(id => id, id => id);
            if (titles.Count > 0)
                foreach (var item in workspace.State.Items.Concat(workspace.State.Worlds))
                    if (titles.ContainsKey(item.Id)) titles[item.Id] = item.Title;
            var ordered = selected.Select(index => new TransferItem(reports[index],
                ids.Length == reports.Length ? titles[ids[index]] : null,
                setPackages?.Length == reports.Length ? setPackages[index] : null,
                fileReview?.Entry(index, reports.Length))).ToArray();
            count = selected.Length;

            var operation = review.Text("operationId");
            var until = review.Number("expiresAtMs");
            async Task<JsonElement> SendRemaining(int[] left)
            {
                if (!IsLoaded || client.Host != owner) throw new DesktopHost.NotSentException();
                var request = channel.Send(new JsonObject { ["op"] = "launch", ["id"] = operation,
                    ["useAssociation"] = useAssociation,
                    ["target"] = target?.DeepClone(), ["indices"] = ProjectTransfer.Values(left.Select(i => selected[i])), ["confirmed"] = !direct });
                if (await Task.WhenAny(request, Task.Delay(400)) == request || request.IsCompleted) return await request;
                LiveMessage($"{destination} に渡しています（{left[0] + 1} / {count} 件）　{ordered[left[0]].Label}",
                    InfoBarSeverity.Informational);
                try { return await request; }
                finally { if (Notice.Severity == InfoBarSeverity.Informational) Notice.IsOpen = false; }
            }
            int sent;
            ProjectTransfer.DeliveryStopped? stopped = null;
            try
            {
                sent = await ProjectTransfer.Deliver(count, SendRemaining,
                    i => RetryBusy(destination, ordered, i, until),
                    i => WaitForImport(channel, operation, destination, ordered, i, selected[i], until),
                    i => ordered[i].Label, association: useAssociation);
            }
            catch (ProjectTransfer.DeliveryStopped ex)
            {
                sent = ex.Sent;
                stopped = ex;
                failed = true;
            }
            finished = sent == count;
            if (!IsLoaded || client.Host != owner) return ImportNavigation.End;
            ShowDeliveryResult(command, review.Text("destinationProjectId"), destination, selected, ordered, sent, stopped,
                importPath: importPath, distribution: fileReview?.Distribution ?? "");
            return ImportNavigation.End;
        }
        catch
        {
            failed = true;
            throw;
        }
        finally
        {
            if (!finished)
            {
                try
                {
                    await channel.Send(new JsonObject { ["op"] = "cancelReview", ["requestId"] = requestId });
                    if (requiredProduct != null && IsLoaded && client.Host == owner) OpenProduct(requiredProduct);
                }
                catch (InvalidOperationException) when (failed) { /* Preserve the original transfer error. */ }
                catch (InvalidOperationException) when (ImportCheckVisible)
                {
                    Notice.Message += "残りの検査の取り消しを確認できませんでした。";
                }
            }
        }
    }

    private void RememberWindowsAvHint()
    {
        if (prefs.WindowsAvHintSeen) return;
        prefs.WindowsAvHintSeen = true;
        SavePreferences();
    }

    private void OpenWindowsAvSettings() => Navigate(new(Screen.Settings, "security-amsi"));

    private sealed record ImportCheck(LibraryClient Owner, string Message, InfoBarSeverity Severity,
        string Label, Func<Task> Run, bool AvHint, DeliveryReceipt Receipt);
    private readonly List<ImportCheck> pendingImportChecks = [];
    private readonly ProjectTransfer.RecentDeliveries recentDeliveries = new();
    private ImportCheck? CurrentImportCheck =>
        (Notice.Content as CommandStrip)?.Tag as ImportCheck;
    private bool ImportCheckVisible => Notice.IsOpen && CurrentImportCheck != null;

    // Keep only a post-delivery scan, never the command that sent files.
    // Like the React notice stack, newer results take precedence.
    private void DeferImportCheck()
    {
        if (!Notice.IsOpen || CurrentImportCheck is not { } check || check.Owner != client) return;
        pendingImportChecks.Add(check with { Message = Notice.Message });
        if (pendingImportChecks.Count > 10) pendingImportChecks.RemoveAt(0);
    }

    private void ResumeImportCheck()
    {
        if (busy || Notice.IsOpen || pendingImportChecks.Count == 0) return;
        var check = pendingImportChecks[^1];
        pendingImportChecks.RemoveAt(pendingImportChecks.Count - 1);
        if (check.Owner != client) return;
        LiveMessage(check.Message, check.Severity, delivery: true);
        SetImportCheckAction(check);
    }

    private void SetImportCheckAction(ImportCheck check)
    {
        StopNoticeClock();
        var button = LiveButton(check.Label, () =>
        {
            if (busy || !Notice.IsOpen || client.Host == null || client != check.Owner || !ReferenceEquals(CurrentImportCheck, check)) return;
            // Consume this action before LiveWork replaces the banner.
            Notice.IsOpen = false;
            LiveWork(check.Label, check.Run);
        });
        var actions = new CommandStrip { Spacing = 6, Margin = new Thickness(0, 0, 0, 10), Tag = check };
        actions.Children.Add(button);
        actions.Children.Add(LiveButton("送信の内訳", () =>
        {
            if (!busy && Notice.IsOpen && client == check.Owner && ReferenceEquals(CurrentImportCheck, check))
                OpenDeliveryReceipt(check.Receipt);
        }));
        if (check.AvHint)
            actions.Children.Add(LiveButton("追加検査の設定", () =>
            {
                if (!busy && Notice.IsOpen && client == check.Owner && ReferenceEquals(CurrentImportCheck, check))
                    OpenWindowsAvSettings();
            }));
        Notice.Content = actions;
    }

    private async Task<JsonElement> ScanAfterImport(LibraryClient owner, string project, string[] products)
    {
        if (client != owner) throw new InvalidOperationException("ライブラリが切り替わりました。プロジェクトを選び直してください。");
        var data = await Host.Send(new JsonObject { ["op"] = "projectScan", ["id"] = project, ["force"] = true,
            ["deliveryProducts"] = ProjectTransfer.Values(products) });
        if (client != owner) throw new InvalidOperationException("ライブラリが切り替わりました。プロジェクトを選び直してください。");
        ApplyCompletedScan(owner, project, data);
        // A manual post-Import scan clears the hold. Read the updated
        // results in the matching tab without launching another scan.
        if (client == owner && contentsOptions.TryGetValue(owner, out var views) &&
            views.TryGetValue(project, out var view) && view.AfterImport is { } refresh)
            await refresh();
        return data;
    }

    private void RecheckDelivery(LibraryClient owner, DeliveryReceipt receipt)
    {
        if (!IsLoaded || busy || client != owner || owner.Host == null || receipt.Target is not { } target) return;
        // Only consume the selected transfer. Identical labels can belong to
        // different sends and a newer notification can be visible.
        pendingImportChecks.RemoveAll(check => ReferenceEquals(check.Receipt, receipt));
        if (ReferenceEquals(CurrentImportCheck?.Receipt, receipt)) Notice.IsOpen = false;
        LiveWork("導入状況を照合", () => CheckImported(
            () => ScanAfterImport(owner, target.Project, target.Products), receipt, target.Products));
    }

    private AssetSet? InterruptedSet(DeliveryReceipt receipt) =>
        receipt is { InterruptedSetId: { Length: > 0 } id, Unconfirmed: null, Unsent.Length: > 0, Association: false }
            ? workspace.State.Sets.FirstOrDefault(set => set.Id == id && !set.ReadOnly) : null;

    private bool AddInterruptedSetGuide(StackPanel body, DeliveryReceipt receipt)
    {
        if (InterruptedSet(receipt) is not { } set) return false;
        body.Children.Add(InspectorHeading("マイセット　" + InspectionDisplay.Label(set.Name), 14));
        body.Children.Add(InspectorNote("再開するには「Unity に渡す」で同じプロジェクトを選び、導入状況を確認して残りだけを選び直してください。"));
        return route != new Route(Screen.Set, set.Id);
    }

    private void ReturnToInterruptedSet(LibraryClient owner, DeliveryReceipt receipt)
    {
        if (!IsLoaded || owner != client) return;
        if (InterruptedSet(receipt) is { } set) OpenSet(set.Id);
        else LiveMessage("元のマイセットを開けません。一覧で現在の状態を確認してください。", InfoBarSeverity.Warning);
    }

    // Reading a receipt is offline. Only an explicit request after the
    // dialog closes can start a scan, never another delivery.
    private async void OpenDeliveryReceipt(DeliveryReceipt? selected = null, string? projectId = null)
    {
        if (busy || !IsLoaded) return;
        var owner = client;
        DeliveryReceipt? current = null;
        ContentDialogResult action;
        busy = true;
        try
        {
            var body = new StackPanel { Spacing = 10 };
            var details = new StackPanel { Spacing = 8 };
            var scroll = new ScrollViewer { MaxHeight = 440, Content = body };
            var dialog = new ContentDialog
            {
                Title = selected != null ? "送信の内訳" : projectId == null ? "Unity への送信履歴" : "このプロジェクトへの送信履歴",
                Content = scroll,
                XamlRoot = XamlRoot, CloseButtonText = "閉じる"
            };
            void Show(DeliveryReceipt receipt)
            {
                current = receipt;
                if (scroll.VerticalOffset > 0) scroll.ChangeView(null, 0, null, true);
                dialog.PrimaryButtonText = receipt.Target != null && owner.Host != null
                    ? receipt.Unconfirmed == null ? "Import 後に照合" : "送信せずに照合"
                    : "";
                details.Children.Clear();
                details.Children.Add(InspectorHeading(receipt.Destination));
                if (receipt.Distribution.Length > 0) details.Children.Add(InspectorNote(receipt.Distribution));
                details.Children.Add(InspectorNote($"{receipt.RecordedAt:MM/dd HH:mm:ss}　{receipt.Guidance}"));
                AddReceiptRows(details, receipt, showAll: true);
                dialog.SecondaryButtonText = AddInterruptedSetGuide(details, receipt) ? "セットを開く" : "";
            }
            if (selected != null) Show(selected);
            else
            {
                var entries = projectId == null ? recentDeliveries.Snapshot() : recentDeliveries.ForProject(projectId);
                body.Children.Add(InspectorNote(projectId != null
                    ? entries.Length == 0 ? "直近 10 回の送信履歴にこのプロジェクトの記録はありません。"
                        : "このライブラリの直近 10 回から、このプロジェクトへの送信だけを表示します。"
                    : entries.Length == 0 ? "この起動中に Unity への送信記録はありません。"
                        : "このライブラリでの直近 10 回までを、アプリを閉じるまで表示します。"));
                if (entries.Length == 1) Show(entries[0]);
                else if (entries.Length > 1)
                {
                    var chooser = new ComboBox { HorizontalAlignment = HorizontalAlignment.Stretch };
                    AutomationProperties.SetName(chooser, "Unity への送信を選択");
                    foreach (var entry in entries)
                    {
                        string label = entry.HistoryLabel(projectId != null);
                        var option = new ComboBoxItem { Content = label };
                        AutomationProperties.SetName(option, label);
                        ToolTipService.SetToolTip(option, label);
                        chooser.Items.Add(option);
                    }
                    chooser.SelectionChanged += (_, _) =>
                    {
                        if ((uint)chooser.SelectedIndex < entries.Length) Show(entries[chooser.SelectedIndex]);
                    };
                    chooser.SelectedIndex = 0;
                    body.Children.Add(chooser);
                }
            }
            body.Children.Add(details);
            action = await dialog.ShowAsync();
        }
        catch (Exception) { ShowError("送信の内訳を表示できませんでした。"); return; }
        finally { busy = false; ResumeNotices(); }
        if (current == null || busy || client != owner) return;
        if (action == ContentDialogResult.Primary) RecheckDelivery(owner, current);
        else if (action == ContentDialogResult.Secondary) ReturnToInterruptedSet(owner, current);
    }

    private static void AddReceiptRows(StackPanel body, DeliveryReceipt receipt, bool showAll, string[]? statuses = null)
    {
        string WithStatus(int index, string label) => statuses != null && index < statuses.Length
            ? $"{statuses[index]}　{label}" : label;
        void Group(string title, string[] labels, int offset, bool filterable = false)
        {
            if (labels.Length == 0) return;
            var list = new StackPanel { Spacing = 4 };
            var lines = labels.Select((name, i) => $"{offset + i + 1}. {WithStatus(offset + i, name)}").ToArray();
            var rows = new StackPanel { Spacing = 4 };
            void Render(string[] visible)
            {
                rows.Children.Clear();
                AppendBatch(rows, visible, label =>
                {
                    var line = InspectorNote(label);
                    line.IsTextSelectionEnabled = true;
                    return line;
                });
            }
            if (filterable && statuses != null && statuses.Length >= labels.Length)
            {
                var remaining = lines.Where((_, i) => statuses[offset + i] != "導入済み").ToArray();
                if (remaining.Length > 0 && remaining.Length < labels.Length)
                {
                    var toggle = new CheckBox { Content = $"導入済みを除く（{remaining.Length} 件）" };
                    toggle.Click += (_, _) => Render(toggle.IsChecked == true ? remaining : lines);
                    list.Children.Add(toggle);
                }
            }
            list.Children.Add(rows);
            Render(lines);
            string header = $"{title}　{labels.Length} 件";
            if (labels.Length <= (showAll ? 6 : 2))
            {
                body.Children.Add(InspectorHeading(header));
                body.Children.Add(list);
                return;
            }
            body.Children.Add(new Expander { Header = header, Content = list, HorizontalAlignment = HorizontalAlignment.Stretch });
        }
        var acknowledged = receipt.Acknowledged;
        if (receipt.Association)
            Group("関連付けで開いたパッケージ", acknowledged, 0);
        else if (showAll || receipt.Interrupted || acknowledged.Length > 1)
            Group("今回 Unity に渡したパッケージ", acknowledged, 0, filterable: true);
        else if (acknowledged is [var single] && statuses is { Length: > 0 })
        {
            body.Children.Add(InspectorHeading("今回 Unity に渡したパッケージ", 14));
            body.Children.Add(Paragraph(WithStatus(0, single)));
        }
        else if (acknowledged.Length == 1)
            body.Children.Add(InspectorNote("今回 Unity に渡したパッケージ　" + acknowledged[0]));
        if (receipt.Unconfirmed is { } uncertain)
        {
            Group("送信結果が未確認のパッケージ", [uncertain], acknowledged.Length);
            if (!showAll) body.Children.Add(InspectorNote(receipt.Guidance));
        }
        Group("未送信のパッケージ", receipt.Unsent, acknowledged.Length + (receipt.Unconfirmed == null ? 0 : 1));
        if (receipt.Materials is { } materials)
        {
            body.Children.Add(InspectorHeading("Unity に取り込む場合の配置先"));
            var path = InspectorNote(materials.Destination);
            path.IsTextSelectionEnabled = true;
            body.Children.Add(path);
            Group("書庫内で選んだ素材", materials.Entries, 0);
        }
    }

    private void ShowDeliveryResult(JsonObject command, string project, string destination, int[] selected,
        TransferItem[] ordered, int sent, ProjectTransfer.DeliveryStopped? stopped,
        Func<Task<JsonElement>>? scan = null, string importPath = "", string distribution = "")
    {
        int count = ordered.Length;
        bool finished = sent == count;
        // Check the uncertain item without counting it as acknowledged.
        var receipt = DeliveryReceipt.From(destination, ordered.Select(item => item.Label).ToArray(), sent, stopped?.Unconfirmed == true)
            with
            {
                Distribution = distribution,
                InterruptedSetId = scan == null && !finished && stopped?.Unconfirmed != true &&
                    command["op"]?.GetValue<string>() == "inspectSet" ? command["setId"]?.GetValue<string>() : null,
                Association = command["useAssociation"]?.GetValue<bool>() == true,
                Materials = ProjectTransfer.MaterialLayout.From(importPath, command["entries"] as JsonArray)
            };
        string? unconfirmed = receipt.Unconfirmed;
        var products = unconfirmed == null ? ProjectTransfer.DeliveredProducts(command, selected, sent)
            : ProjectTransfer.ReviewedProducts(command, selected[..(sent + 1)]);
        // Synthetic scans belong only to the smoke test banner.
        if (scan == null) receipt = receipt.WithScanTarget(project, products,
            ordered.Select(item => item.Report.Text("deliveryKey")).ToArray());
        recentDeliveries.Record(receipt);
        // The open project tab reads the latest attempt synchronously.
        if (project.Length > 0 && (sent > 0 || unconfirmed != null)) MarkProjectDeliveryPending(project);
        bool canCheck = receipt.Target != null || scan != null && project.Length > 0 && products.Length > 0;
        string message = stopped == null ? ProjectTransfer.DeliverySummary(destination, count, sent, receipt.Association)
            : $"{destination}　{stopped.Message}";
        if (sent > 0 && stopped == null)
            message += $"（{ordered[0].Label}" + (sent > 1 ? $" ほか {sent - 1} 件）" : "）");
        if (sent > 0 && receipt.Materials is { } materials)
            message += $"取り込むと {materials.Folder} に入ります。";
        if (unconfirmed != null && canCheck) message += "　再送せずに導入状況を照合できます。";
        else if (receipt.Association && sent > 0) message += receipt.Guidance;
        else if (sent > 0) message += "Unity の Import 画面で確認してください。";
        bool hint = finished && !prefs.WindowsAvHintSeen && ordered.Any(item => ProjectTransfer.NeedsWindowsAvHint(item.Report));
        if (hint)
        {
            message += "Windows の追加検査をオンにすると、スクリプトや DLL をセキュリティ製品でも検査できます。";
            RememberWindowsAvHint();
        }
        var details = new NoticeCommand("送信の内訳", () => OpenDeliveryReceipt(receipt));
        LiveMessage(message, stopped != null ? InfoBarSeverity.Error :
            !finished && sent > 0 ? InfoBarSeverity.Warning : InfoBarSeverity.Success, delivery: canCheck || receipt.Interrupted,
            actions: canCheck ? [] : hint ? [details, new NoticeCommand("追加検査の設定", OpenWindowsAvSettings)] : [details]);
        if (canCheck)
        {
            var owner = client;
            scan ??= () => ScanAfterImport(owner, project, products);
            if (unconfirmed != null)
                OfferImportCheck("送信せずに照合", scan, receipt, products);
            else OfferImportCheck("Import 後に照合", scan, receipt, products, hint);
        }
    }

    private void OfferImportCheck(string label, Func<Task<JsonElement>> scan, DeliveryReceipt receipt,
        string[] products, bool hint = false)
    {
        // Identical banners can represent different products. Each handoff
        // owns its scan until it is dismissed or consumed by SetImportCheckAction.
        SetImportCheckAction(new ImportCheck(client, Notice.Message, Notice.Severity, label,
            () => CheckImported(scan, receipt, products), hint, receipt));
    }

    private async Task CheckImported(Func<Task<JsonElement>> scan, DeliveryReceipt receipt, string[] products)
    {
        var owner = client;
        var destination = receipt.Destination;
        var unconfirmed = receipt.Unconfirmed;
        var items = workspace.State.Items.Concat(workspace.State.Worlds).ToDictionary(a => a.Id);
        while (true)
        {
            JsonElement data;
            try { data = await scan(); }
            catch (InvalidOperationException error)
            {
                if (!IsLoaded || client != owner) return;
                LiveMessage($"{destination} の導入状況を確認できませんでした。{error.Message}\n" +
                    "パッケージを再送せずに、照合だけをやり直せます。", InfoBarSeverity.Error, delivery: true);
                OfferImportCheck("照合をやり直す", scan, receipt, products);
                return;
            }
            if (!IsLoaded || client != owner) return;
            var state = ProjectScan.Read(data);
            Notice.IsOpen = false;
            var body = new StackPanel { Spacing = 8 };
            body.Children.Add(Paragraph(destination, 16));
            if (receipt.Distribution.Length > 0) body.Children.Add(InspectorNote(receipt.Distribution));
            var statuses = receipt.EntryLabels(data);
            if (receipt.EntrySummary(statuses) is { Length: > 0 } summary)
            {
                body.Children.Add(InspectorHeading($"送信分の照合　{summary}", 15));
                body.Children.Add(InspectorNote("このプロジェクトに以前から入っていたものも含みます。"));
            }
            AddReceiptRows(body, receipt, showAll: false, statuses);
            if (statuses.Length > 0)
            {
                if (statuses.Contains("不明"))
                    body.Children.Add(InspectorNote("元のファイルや照合結果を確認できないパッケージは「不明」と表示します。"));
                body.Children.Add(ImportDivider());
                body.Children.Add(InspectorHeading("商品全体の導入状況", 15));
            }
            if (unconfirmed != null)
            {
                body.Children.Add(InspectorNote("照合は全バージョンが対象です。以前の導入も含むため、今回の送信が成功したかは Unity で確認してください。"));
            }
            else body.Children.Add(InspectorNote("以下は渡した商品の全バージョンを対象に、プロジェクトの内容を照合した結果です。"));
            if (!state.Current)
                body.Children.Add(Paragraph("最新の導入状況を確認できません。Unity の処理が終わってから調べ直してください。"));
            else
            {
                var found = data.Rows("products").ToDictionary(p => p.Text("boothId"));
                if (!state.Complete) body.Children.Add(Paragraph("照合は一部のみです。確認できなかった商品は「不明」と表示します。"));
                foreach (var id in products)
                {
                    if (!found.TryGetValue(id, out var product))
                    {
                        body.Children.Add(Paragraph("不明　" + (items.GetValueOrDefault(id)?.Title ?? id)));
                        continue;
                    }
                    body.Children.Add(Paragraph(state.Label(product.Text("verdict")) + "　" + product.Text("title"), 16));
                    if (product.Text("versionText") is { Length: > 0 } note) body.Children.Add(InspectorNote(note));
                    var rows = product.Rows("packages");
                    bool multiple = rows.Select(ProjectMatch.SourceName).Distinct().Skip(1).Any();
                    string previous = "";
                    foreach (var package in rows)
                    {
                        var source = ProjectMatch.SourceCaption(package, multiple);
                        if (source.Length > 0 && source != previous)
                            body.Children.Add(InspectorHeading(source, 14));
                        previous = source;
                        var kind = package.Flag("loose") ? "名前とサイズ" : "固有 GUID";
                        var count = package.Number("uniqueTotal") > 0
                            ? $"　{kind} {package.Number("uniqueMatched")} / {package.Number("uniqueTotal")}" : "";
                        body.Children.Add(InspectorNote(state.Label(package.Text("verdict")) + "　" +
                            InspectionDisplay.Label(package.Text("name")) + count));
                    }
                }
            }
            var dialog = new ContentDialog
            {
                Title = unconfirmed == null ? "渡した商品の導入状況" : "プロジェクトの導入状況",
                Content = new ScrollViewer { Content = body, MaxHeight = 340 },
                PrimaryButtonText = AddInterruptedSetGuide(body, receipt) ? "セットを開く" : "",
                XamlRoot = XamlRoot, CloseButtonText = "閉じる", SecondaryButtonText = "調べ直す"
            };
            var action = await dialog.ShowAsync();
            if (!IsLoaded || client != owner) return;
            if (action == ContentDialogResult.Primary) ReturnToInterruptedSet(owner, receipt);
            if (action != ContentDialogResult.Secondary) return;
            LiveMessage("導入状況を照合しています…", InfoBarSeverity.Informational);
        }
    }

    private sealed record TransferItem(JsonElement Report, string? Product, UnitySelection.Package? Source = null,
        string? ArchivePath = null)
    {
        internal string Label => Source != null ? InspectionDisplay.Label(Source.Title) + " ／ " + SetPackageLabel(Source) :
            ArchivePath ?? InspectionDisplay.Label(
            (string.IsNullOrEmpty(Product) ? "" : Product + " ／ ") + Report.Text("name"));
    }

    private StackPanel RemainingPackages(string destination, TransferItem[] items, int sent, long until, TextBlock note)
    {
        var body = new StackPanel { Spacing = 8, MinWidth = 330 };
        body.Children.Add(InspectorNote("渡す先　" + destination));
        if (sent > 0)
            body.Children.Add(InspectorHeading($"{sent} / {items.Length} 件目を渡しました　{items[sent - 1].Label}", 15));
        body.Children.Add(note);
        body.Children.Add(ImportDivider());
        body.Children.Add(InspectorHeading($"残り {items.Length - sent} 件"));
        body.Children.Add(InspectorNote(sent == 0 ? "キャンセルすると送信を中止します。" :
            $"キャンセルすると残りの送信を中止します。すでに渡した {sent} 件は Unity 側に残ります。"));
        if (until > 0) body.Children.Add(InspectorNote(ReviewLimit(until)));
        AppendBatch(body, Enumerable.Range(sent, items.Length - sent).ToArray(), i =>
            InspectorLine(Paragraph($"{i + 1}. {items[i].Label}"), InspectorNote(FormatSize(items[i].Report.Number("size")))));
        return body;
    }

    private async Task<bool> RetryBusy(string destination, TransferItem[] items, int sent, long until)
    {
        var note = Paragraph("次のパッケージはまだ渡していません。Unity の処理が終わってから、もう一度お試しください。");
        var body = RemainingPackages(destination, items, sent, until, note);
        var dialog = Prompt("Unity が処理中です", new ScrollViewer { Content = body, MaxHeight = 350 }, "もう一度渡す", true);
        return await ShowReviewDialog(dialog, until) == ContentDialogResult.Primary;
    }

    private async Task<bool> WaitForImport(DesktopHost.ReviewSession channel, string operation, string destination,
        TransferItem[] reports, int sent, int nextIndex, long until)
    {
        async Task<string> Status()
        {
            var value = await channel.Send(new JsonObject { ["op"] = "importStatus", ["id"] = operation, ["nextIndex"] = nextIndex });
            return value.ValueKind == JsonValueKind.String ? value.GetString() ?? "" : "";
        }
        return await WaitForImportDialog(destination, reports, sent, until, Status);
    }

    private async Task<bool> WaitForImportDialog(string destination, TransferItem[] reports, int sent, long until, Func<Task<string>> status)
    {
        const string automatic = "Unity 拡張から完了通知が届くと、次のパッケージを自動で渡します。";
        var note = Paragraph(automatic);
        var body = RemainingPackages(destination, reports, sent, until, note);
        var dialog = Prompt("Import の完了を待っています", new ScrollViewer { Content = body, MaxHeight = 350 }, "", true);
        dialog.CloseButtonText = "残りを取り消す";
        void EnableManual(bool delayed)
        {
            note.Text = (delayed ? automatic + "\n通知が届かない場合は、" : "") +
                "Unity で Import とコンパイルが完了したことを確認してから次へ進んでください。キャンセルや失敗の場合はここで中止してください。";
            dialog.PrimaryButtonText = "完了を確認して次へ";
        }
        bool closing = false;
        dialog.Closing += (_, _) => closing = true;
        async Task<bool> Show() => await ShowReviewDialog(dialog, until) == ContentDialogResult.Primary;
        var open = Show();
        try
        {
            return await ProjectTransfer.WaitForReceipt(open, () => closing, status, EnableManual,
                Task.Delay(TimeSpan.FromSeconds(15)), TimeSpan.FromMilliseconds(850));
        }
        finally
        {
            if (!closing && !open.IsCompleted) dialog.Hide();
            await open;
        }
    }
}
