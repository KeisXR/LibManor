import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const management = read("ImportManagement");
const local = management.split("private void ImportLocalFiles(")[1].split("private static StackPanel ImportCaption(")[0];
const view = read("ImportView");
const live = read("LiveLibrary").split("private async Task ImportJson(")[1].split("\n    }")[0];

test("a clean smoke run creates both Windows app data layouts before starting its private host", () => {
  const smoke = read("DesktopHost").split('info.Environment.Remove("LIBMANOR_UNO_TEST_NAME");')[1];
  assert.match(smoke, /#if LIBMANOR_TRIAL_SMOKE[^]*?"Roaming", "Local"[^]*?CreateDirectory\(Path.Combine\(profile, folder\)\)[^]*?CreateDirectory\(Path.Combine\(profile, "AppData", folder\)\)[^]*?#endif[^]*?Process.Start\(info\)/);
});

test("matching the configured folder uses the review in place with no second picker or copy", () => {
  const files = read("LiveFiles").split("private Button MatchLibraryFiles")[1].split("private async Task UnlinkedFiles")[0];
  assert.match(local, /!choose && status.Number\("products"\) > 0[^]*?Review\(MatchLibraryFiles\(status.Text\("folder"\)\)\)/);
  assert.match(read("ExtensionPanel"), /products > 0 \? ImportButtons\(ImportPrimary\(MatchLibraryFiles\(liveFolder\)\)/);
  assert.match(files, /inLibrary: true[^]*?inLibrary && folder != path[^]*?"previewFiles"[^]*?await PickExistingFiles[^]*?choice == null[^]*?Request\("status"\)\).Text\("folder"\) != folder[^]*?copying = !inLibrary && choice.Copy;[^]*?"registerFiles"[^]*?\["copy"\] = copying/);
  const review = read("ExistingFileReview");
  assert.match(review, /if \(!inLibrary\) body.Children.Add\(mode\)[^]*?dialog.ShowAsync\(\) == ContentDialogResult.Primary/);
  assert.match(review, /mode.IsEnabled = available[^]*?pick.Visibility = If\(folder == ""\)/);
  assert.match(review, /!inLibrary && folder != "" && !ExistingFileSelection.UnderFolder\(path, folder\)\s+\? LocalImportMode.Copy : LocalImportMode.Register/);
  assert.doesNotMatch(review, /Host.Send|Request\("scan"|UnityImport/);
});

test("one-page reviews show manual editions alongside matches without bulk-changing a manual pick", () => {
  const review = read("ExistingFileReview");
  assert.match(review, /matched.Length \+ review.Length <= pageSize[^]*?matched.Concat\(review\)/);
  assert.match(review, /bulk.Click[^]*?SetMatched\(selection.CanAddMatches\)[^]*?一致を[^]*?すべて選ぶ[^]*?すべて外す/);
  assert.match(review, /row == review\[0\][^]*?商品・版を選んでください[^]*?item.Content = .*option.Label/);
  assert.match(review, /offsets\[page\] = start[^]*?Show\(offsets.GetValueOrDefault\(page\)\)/);
  assert.match(review, /lastResult\?\.Mode \?\? initial/);
});

test("a single verified registration offers Unity only on user action, rechecking the current edition and destination", () => {
  const files = read("LiveFiles");
  assert.match(files, /Registered: 1, Errors.Length: 0 \} && candidates is \[var option\][^]*?Request\("files", option.BoothId\)[^]*?option.RegisteredSource\(files\)/);
  assert.match(files, /new\("Unityで開く", \(\) => LiveWork\("Unityで開く", \(\) => OpenRegisteredFile/);
  assert.match(files, /OpenRegisteredFile\(string title[^]*?ResolvePanelFile\(source.Product, source.DiskPath, source\)[^]*?UnityImport\(source.Product, source.DiskPath, source.Stamp, allowDirect: false[^]*?edition: FileEdition.From\(title, match\)/);
  assert.match(read("ExistingFileReview"), /receipt.UnityFile is \{ \} saved[^]*?Operation\("Unityで開く", \(\) => OpenRegisteredFile/);
});

test("moving originals requires explicit confirmation and cancelling returns to the same review", () => {
  const review = read("ExistingFileReview");
  assert.match(review, /while \(await dialog.ShowAsync[^]*?action == LocalImportMode.Move[^]*?移動元[^]*?移動先[^]*?!await ConfirmLive[^]*?"移動する"\)\) continue;[^]*?return new\(action/);
});

test("copies and moves require every stamp before changing folders and always request placements", () => {
  const review = read("ExistingFileReview");
  assert.match(review, /missingStamp = action != LocalImportMode.Register && selection.Count > 0 && !selection.CanCopyOrMove;[^]*?dialog.IsPrimaryButtonEnabled = [^\n]*!missingStamp;[^]*?if \(missingStamp\)[^]*?更新時刻を確認できない/);
  assert.match(review, /while \(await dialog.ShowAsync[^]*?action != LocalImportMode.Register && !selection.CanCopyOrMove\) return null/);
  assert.match(read("LiveFiles"), /moving = !inLibrary && choice.Move;\s*bool copying = !inLibrary && choice.Copy;\s*var selections = selection.Selections\(requireStamp: moving \|\| copying\);[^]*?if \(choice.NewFolder != ""\)[^]*?moving \? "moveFiles" : "registerFiles"[^]*?if \(moving \|\| copying\)[^]*?request\["folder"\] = destination;[^]*?request\["placementReceipts"\] = true;\s*if \(moving\) request\["confirmed"\] = true[^]*?owner.Send\(request\)/);
});

test("local import reviews sources by status and preserves all errors for a fresh scan", () => {
  const review = read("ExistingFileReview");
  const files = read("LiveFiles").split("private async Task ReviewExistingFiles")[1].split("private async Task UnlinkedFiles")[0];
  for (const label of ["一致", "要確認", "対象外", "選ばない", "同じ商品の候補をすべて外す", "残りの候補をすべて外す", "フルパスをコピー"])
    assert.ok(review.includes(label), label);
  assert.match(review, /picker.SelectionChanged[^]*?selection.Choose\(row,[^]*?selection.BlockedReason\(index, changingChoice: true\)/);
  assert.match(review, /row.Registered.Length > 0[^]*?登録済み[^]*?row.Registered[^]*?line.Children.Add\(picker\)/);
  assert.match(review, /if \(location == ""\) hint.Text \+= .*保存先を指定/);
  assert.match(files, /while \(Current\(\)\)[^]*?"previewFiles"[^]*?"registerFiles"[^]*?report.Rows\("errors"\).Select[^]*?view.LocalResult = receipt[^]*?await ReloadLive[^]*?同じフォルダーを再照合[^]*?ContentDialogResult.Primary\) return/);
  assert.match(review, /string.Join\("\\n\\n", receipt.Errors\)/);
  assert.match(management, /LocalReceipt\(card, view\)/);
  assert.match(read("ExtensionPanel"), /LocalReceipt\(files, view\)/);
});

test("existing file menus share the picker selection and rebuild for the current product", () => {
  const review = read("ExistingFileReview");
  assert.match(review, /menu.Opening \+= .*FillExistingFileMenu\(menu, selection, row, source, Update\)/);
  assert.match(review, /more.Flyout = menu;[^]*?entry.ContextFlyout = menu/);
  assert.match(review, /selection.Set\(index, !selected\); update\(\);[^]*?selection.BlockedReason\(index\)/);
  assert.match(review, /selection.Choose\(row, choice\); update\(\);[^]*?紐付け先を選ぶ[^]*?selection.BlockedReason\(choice, changingChoice: true\)/);
  assert.match(review, /selection.ProductId\(row\)[^]*?BoothProductUrl\(product\) != null[^]*?OpenBoothProduct\(product\)/);
  assert.doesNotMatch(review, /open_local_path|Process\.Start/);
});

test("a completed match batch can lead to one fresh review without replaying the registration", () => {
  const files = read("LiveFiles").split("private async Task ReviewExistingFiles")[1].split("private async Task ManageExclusions")[0];
  assert.match(files, /previous != null && folder != expectedFolder[^]*?"previewFiles"[^]*?RefreshReviews\(entries, remaining\)/);
  assert.match(files, /choice == null[^]*?Success\(previous\);\s+return;[^]*?Request\("status"\)[^]*?owner.Send\(request\)/);
  assert.match(files, /receipt.Errors.Length == 0[^]*?remaining.Count > 0 && receipt.Registered == selections.Count[^]*?expectedFolder = choice.NewFolder != "" \? choice.NewFolder : folder;\s+continue;/);
  assert.match(read("ExistingFileReview"), /lastResult != null[^]*?残りのファイルを確認[^]*?ここまでで終了[^]*?lastResult.Summary/);
});

test("the JSON review keeps its input on cancel and imports the previewed content with the selected mode", () => {
  assert.match(view, /ExtractAfter = true/);
  assert.match(management, /読み込み後に未分類の商品を分類する[^]*?view.ExtractAfter = extract.IsChecked == true/);
  assert.match(live, /extractAfter = view.ExtractAfter[^]*?"jsonPreview"[^]*?ConfirmLive[^]*?\|\| !Current\(\)\) return;[^]*?"json", \["json"\] = input, \["extractAfter"\] = extractAfter[^]*?view.Json = ""/);
  assert.equal(live.match(/ReadImport\(/g).length, 1);
});

test("the first import keeps its report below local actions and only links to populated destinations", () => {
  assert.match(view, /view.Empty = status.Number\("products"\) == 0/);
  assert.match(live, /firstLibrary && result.Number\("inserted"\) > 0[^]*?view.Go\("import-existing-files"\)[^]*?view.Target = "import-json"/);
  assert.match(local, /ImportCard\(body, "import-existing-files"\)[^]*?LocalReceipt\(card, view\)[^]*?card.Children.Add\(commands\);[^]*?if \(view.GuideAfterJson\)[^]*?JsonReceipt\(card, view\)/);
  assert.match(local, /workspace.State.Avatars.Any\(a => a.Owned\)[^]*?アバター一覧を見る[^]*?new\(Screen.Avatars\)/);
  assert.match(local, /workspace.State.Items.Length > 0[^]*?アセット一覧を見る[^]*?new\(Screen.Assets\)/);
  assert.match(local, /workspace.State.Worlds.Length > 0[^]*?ワールド一覧を見る[^]*?new\(Screen.Worlds\)/);
  assert.match(local, /ClassificationWork.Read\(status\).Unclassified > 0[^]*?go\("import-classification"\)/);
  assert.match(management, /JsonReceipt\(data, view\)[^]*?読み込み結果の詳細/);
  for (const field of ["unnamedDownloads", "variations", "downloads", "warnings", "boothSettled", "ruleFilled", "cancelled"])
    assert.ok(live.includes('"' + field + '"'), field);
});

test("the first JSON without a library folder leads to the same review as the initial extension guide", () => {
  assert.match(read("ExtensionPanel"), /var browse = Operation\("別のフォルダから取り込む", RegisterFiles\);[^]*?products > 0 && liveFolder == ""\) ImportPrimary\(browse\)/);
  assert.match(local, /bool choose = status.Text\("folder"\) == "";[^]*?bool guided = view.GuideAfterJson && status.Number\("products"\) > 0/);
  assert.match(local, /if \(guided && view.LocalResult == null\)[^]*?商品と版を確認して取り込むと[^]*?「Unityで開く」/);
  assert.match(local, /var scan = Operation\([^]*?ScanLibraryFolder\(choose\)[^]*?var browse = Operation\(guided && choose \? "フォルダを選んで照合" : "別のフォルダから取り込む", RegisterFiles\);/);
  assert.match(local, /: guided \? ImportButtons\(Review\(browse\), scan\) : ImportButtons\(scan, browse\)/);
  const pick = read("LiveFiles").split("private async Task RegisterFiles(")[1].split("private Button MatchLibraryFiles(")[0];
  assert.match(pick, /PickImportPath\(true\) is not \{ Length: > 0 \} path\) return;\s*await ReviewExistingFiles\(LocalImportPath\(path\), inLibrary: false\)/);
  assert.doesNotMatch(local + pick, /Host.Send|UnityImport\(|Request\("scan"|RegisterFiles\(\)/);
});

test("a new local receipt returns to the first JSON card once, with the Unity action taking priority", () => {
  assert.match(view, /localResult = value;[^]*?if \(value != null && GuideAfterJson && !First && !Manage && Target == ""\)\s*Target = "import-existing-files";/);
  assert.match(view, /var target = view.Target;\s*view.Target = "";[^]*?ImportAnchor\(contents, target\)/);
  assert.match(local, /Button Review\(Button button\) => guided && \(view.LocalResult\?\.UnityFile != null \|\| view.LocalResult\?\.CanPick == true\)\s*\? button : ImportPrimary\(button\)/);
  assert.match(read("LiveFiles"), /view != null && view == importView\) view.LocalResult = receipt;\s*await ReloadLive\(\)/);
});
