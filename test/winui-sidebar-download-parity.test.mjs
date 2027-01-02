import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const sidebar = read("SidebarDownloads");
const recovery = read("DownloadRecovery");
const files = read("LiveFiles");
const section = (source, from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
};

test("checking saved files from the open download list never resends a transfer", () => {
  const check = section(sidebar, "async Task CheckSaved(", "downloadsFlyout = flyout;");
  const resolve = section(recovery, "private async Task ResolveDownloads(", "private async Task RecoverDownload(");
  assert.match(sidebar, /FileLink\("保存状況を再確認"\)[\s\S]*?if \(!CurrentFlyout\(\) \|\| checking \|\| busy\) return;\s*await CheckSaved\(true\)/);
  assert.match(check, /saved.Clear\(\)[\s\S]*?checking = !busy;[\s\S]*?if \(checking\)[\s\S]*?await ResolveDownloads\(Current, saved: saved, rowChecked: RowChecked, priority: returnTo\)/);
  assert.match(resolve, /await Request\("files", group.Key\)[\s\S]*?entry.Target.Resolve\(files, out var file\)[\s\S]*?DownloadMatch.Saved && entry.Succeeded == false[\s\S]*?entry.Outcome = DownloadOutcome.Done/);
  assert.doesNotMatch(check + resolve, /RecoverDownload\(|DownloadSelectedFile\(|Host.Send\(|"download"|"moveStaged"/);
});

test("only the current flyout publishes a recheck count and restores its scroll position", () => {
  assert.match(sidebar, /bool CurrentFlyout\(\) => host != null && host == client.Host && downloadsFlyout == flyout && refreshDownloads == Refresh/);
  assert.match(sidebar, /bool Current\(\) => ticket == revision && CurrentFlyout\(\);[\s\S]*?await ResolveDownloads\(Current, saved: saved, rowChecked: RowChecked, priority: returnTo\);\s*if \(!Current\(\)\) return;[\s\S]*?if \(!manual \|\| busy\) return;[\s\S]*?double offset = scroll.VerticalOffset;[\s\S]*?downloads.Count\(saved.ContainsKey\)[\s\S]*?scroll.ChangeView\(null, offset, null, true\)/);
});

test("a slow check leaves navigation and dismissal usable and hands unfinished checks back on close", () => {
  assert.doesNotMatch(sidebar, /list\.IsHitTestVisible\s*=|list\.IsEnabled\s*=/);
  assert.match(sidebar, /checkedRows\.Clear\(\)[\s\S]*?KeepVisibleRow\(Draw\);[\s\S]*?await ResolveDownloads\(Current, saved: saved, rowChecked: RowChecked, priority: returnTo\)/);
  assert.match(recovery, /rowChecked != null && current\(\)[\s\S]*?group.Where\(downloads.Contains\)\) rowChecked\(entry\)/);
  assert.match(sidebar, /void RowChecked[\s\S]*?checkedRows.Add\(entry\)[\s\S]*?line.Tag != entry[\s\S]*?BuildRow\(entry, i == 0\)/);
  assert.match(sidebar, /flyout.Closed[\s\S]*?refreshDownloads = null;[\s\S]*?if \(checking && host == client.Host\) ScheduleDownloadCheck\(\)/);
  assert.match(sidebar, /CopyLibraryText\("エラー内容", statusText\)/);
});

test("dismissing history leaves the other buttons and active progress in place", () => {
  const prune = section(sidebar, "void RemoveClearedRows()", "void Draw()");
  assert.match(sidebar, /redrawDownloads = \(\) => KeepVisibleRow\(RemoveClearedRows\)/);
  assert.match(prune, /if \(downloadHistoryError[\s\S]*?Draw\(\);\s*return;/);
  assert.match(prune, /i--\)[\s\S]*?downloads\.Contains\(entry\)\) continue;\s*checkedRows\.Remove\(entry\);\s*saved\.Remove\(entry\);\s*list\.Children\.RemoveAt\(i\);/);
  assert.match(prune, /first\.BorderThickness = new\(0\);\s*DrawHeader\(\)/);
  assert.doesNotMatch(prune, /Children\.Clear|BuildRow|activeDownload|RecoverDownload|\.Send\(/);
});

test("history anchors a visible surviving entry on each late check unless an explicit return takes priority", () => {
  const anchor = section(sidebar, "void KeepVisibleRow(", "void RemoveClearedRows()");
  assert.match(anchor, /scroll\.VerticalOffset > 0 && returnTo == null/);
  assert.match(anchor, /!downloads\.Contains\(entry\)\) continue;[\s\S]*?y >= scroll\.ViewportHeight[\s\S]*?y \+ panel\.ActualHeight <= 0[\s\S]*?anchor = entry;/);
  assert.match(anchor, /change\(\);[\s\S]*?scroll\.UpdateLayout\(\);[\s\S]*?p\.Tag == anchor[\s\S]*?Top\(current\) - y[\s\S]*?Math\.Clamp\(scroll\.VerticalOffset \+ delta, 0, scroll\.ScrollableHeight\)/);
  assert.match(sidebar, /KeepVisibleRow\(\(\) => list\.Children\[i\] = BuildRow\(entry, i == 0\), line\)/);
  assert.doesNotMatch(anchor, /Focus\(|RecoverDownload|\.Send\(|StartBringIntoView/);
});

test("a replaced file offers a confirmed full reread and returns to all current files, never the vanished ID", () => {
  const review = section(recovery, "private async Task ReviewReplacedDownload", "private async Task<bool> DownloadReady");
  const live = read("LiveLibrary");
  assert.match(files, /FinishDownload\(entry, DownloadJournal.Failure[\s\S]*?entry.Outcome == DownloadOutcome.Gone[\s\S]*?await ReviewReplacedDownload\(entry\);\s*return;/);
  assert.match(recovery, /entry.Outcome == DownloadOutcome.Gone && match != DownloadMatch.CheckStorage[\s\S]*?await ReviewReplacedDownload\(entry\);\s*return;/);
  assert.match(review, /owner == client && !downloadChecksStopped && downloads.Contains\(entry\)/);
  assert.match(review, /!entry.LibraryReread[\s\S]*?extensionBridgeConnected[\s\S]*?このアセットを更新しますか？[\s\S]*?ContentDialogResult.None\) return;[\s\S]*?ContentDialogResult.Primary[\s\S]*?if \(!connected\)[\s\S]*?import-pairing-code[\s\S]*?return;[\s\S]*?OfferJobCancellation\(\);[\s\S]*?!await Walk\(true, confirmed: true\) \|\| !Current\(\)\) return;/);
  assert.match(live, /"op"\] = "library"[\s\S]*?full && !incomplete && !result.Flag\("stoppedEarly"\)[\s\S]*?DownloadOutcome.Gone[\s\S]*?entry.LibraryReread = true/);
  assert.match(review, /FirstOrDefault\(a => a.Id == entry.Id\)[\s\S]*?ShowPanelProduct\(item, Panel.Files, file: ""\)/);
  assert.doesNotMatch(review, /DownloadSelectedFile|Host\.Send|BeginDownload|DownloadReady|RecoverDownload|Download: entry.Target/);
});

test("interrupted rows offer product-specific staging and connection settings, independently of retry", () => {
  const links = section(sidebar, "void RecoveryLink(", "if (menu.Items.Count > 0");
  assert.match(links, /FileLink\(text, Run\)[\s\S]*?ActionItem\(menu, text, Run, link.IsEnabled\)/);
  assert.match(links, /DownloadOutcome.Connection or DownloadOutcome.Interrupted\s*or DownloadOutcome.Placement or DownloadOutcome.Unknown/);
  assert.match(links, /if \(uncertain && ExtensionEnabled\)[\s\S]*?RecoveryLink\("この商品の整理待ち"[\s\S]*?StagedDownloadsFor\(entry.Id\)/);
  assert.match(links, /if \(entry.Outcome is DownloadOutcome.Connection or DownloadOutcome.Interrupted \|\|\s*!ExtensionEnabled && \(uncertain \|\| entry.Outcome == DownloadOutcome.Routing\)\)\s*RecoveryLink\("接続を確認", \(\) => OpenDownloadSetup\(entry.Target, new\(Screen.Import, "import-pairing-code"\)\)\)/);
  assert.match(links, /DownloadOutcome.Folder\)\s*RecoveryLink\("保存先の設定", \(\) => OpenDownloadSetup\(entry.Target, new\(Screen.Settings, "library"\)\)\)/);
  assert.match(links, /DownloadOutcome.Routing && ExtensionEnabled\)\s*RecoveryLink\("自動整理の設定", \(\) => OpenDownloadSetup\(entry.Target, new\(Screen.Settings, "routing"\)\)\)/);
  assert.match(recovery, /void OpenDownloadSetup\(DownloadIdentity target, Route destination\)[^]*?importView\?\.Go\(destination.Key\);[^]*?Navigate\(destination, destination == route \? Reopen : null, journalRow: target\)/);
  assert.doesNotMatch(links, /RecoverDownload\(|DownloadSelectedFile\(|Host.Send\(|Pair\(/);
  const staged = section(files, "private async Task StagedDownloadsFor(", "private static JsonObject TransferRequest(");
  assert.match(staged, /f.Text\("boothId"\) == productId[\s\S]*?if \(productId == null && ready.Length > 1\)[\s\S]*?await PickOne\([\s\S]*?await ConfirmLive\([\s\S]*?"moveStaged"/);
});

test("an interrupted transfer or blocked retry offers the relevant settings and the original history row without another prompt", () => {
  const react = readFileSync(new URL("../src/useDownloads.tsx", import.meta.url), "utf8");
  assert.match(react, /downloadBlocker\(settings[^]*?openSettingsSection\(section\)[^]*?persist: true/);
  const retry = section(recovery, "private async Task RecoverDownload(", "private void OpenDownloadSetup(");
  assert.match(retry, /entry.Target.Resolve\(rows[^]*?await HasStagedDownload\(entry.Id, ReturnAfterCancel\)[^]*?DownloadSetup.Check\([^]*?if \(requirement != DownloadRequirement.Ready\)[^]*?DownloadRecoveryNotice\(entry, requirement\);\s*return;\s*\}\s*await DownloadSelectedFile\(/);
  const send = section(files, "private async Task DownloadSelectedFile(", "private async Task DownloadCompletedNotice(");
  assert.match(send, /FinishDownload\(entry, DownloadJournal.Failure[^]*?DownloadRecoveryNotice\(entry\)/);
  assert.doesNotMatch(send, /PickOne\("ダウンロードを確認"|Navigate\(new\(Screen.Import\)\)|ShowDownloads\(\)/);
  const warning = section(recovery, "private void DownloadRecoveryNotice(", "private async Task ReviewReplacedDownload(");
  assert.match(warning, /!downloads.Contains\(entry\) \|\| entry.Succeeded != false[^]*?DownloadRequirement.Folder[^]*?DownloadRequirement.Routing[^]*?DownloadRequirement.Connection[^]*?DownloadDestination\(requirement\)/);
  assert.match(warning, /OpenDownloadSetup\(entry.Target, destination\)[^]*?"ダウンロード履歴を見る", ReturnToDownload\(entry.Target\)[^]*?if \(!blocked.HasValue && ExtensionEnabled\)[^]*?StagedDownloadsFor\(entry.Id\)[^]*?InfoBarSeverity.Warning, actions.ToArray\(\), Download: entry/);
  assert.doesNotMatch(warning, /BeginDownload|DownloadSelectedFile|RecoverDownload\(|ConfirmLive|\.Send\(|Pair\(|Walk\(|Request\(/);
  const ready = section(recovery, "private async Task<bool> DownloadReady(", "private async Task<bool> HasStagedDownload(");
  assert.match(ready, /disconnected = !config.Flag\("listening"\) \|\| !config.GetProperty\("integration"\).Flag\("extensionBridgeConnected"\)[^]*?var requirement = disconnected \? DownloadRequirement.Connection :\s*changedFolder \? DownloadRequirement.Folder : DownloadRequirement.Routing;[^]*?DownloadRecoveryNotice\(previous, requirement\);\s*return false;/);
  assert.doesNotMatch(ready, /BeginDownload|\.Send\(|Pair\(/);
});

test("the same interrupted edition selected from a product keeps its history link if setup changes before handoff", () => {
  const ready = section(recovery, "private async Task<bool> DownloadReady(", "private async Task<bool> HasStagedDownload(");
  assert.match(ready, /var previous = downloads.Find\(e => e.Target == target && e.Succeeded == false\);/);
  assert.match(ready, /!retry \|\| previous != null && downloads.Contains\(previous\) && previous.Succeeded == false/);
  const blocked = section(ready, "if (disconnected ||", "if (await HasStagedDownload(");
  assert.match(blocked, /if \(previous != null\)\s*\{\s*DownloadRecoveryNotice\(previous, requirement\);\s*return false;/);
  assert.match(blocked, /DownloadDestination\(requirement\)[^]*?ダウンロードは開始していません。[^]*?InfoBarSeverity.Warning[^]*?ShowConnectionSettings\(\);\s*else Navigate\(destination\);[^]*?return false;/);
  assert.doesNotMatch(blocked, /if \(retry|BeginDownload|Host.Send|SaveDownloads|throw new/);
  assert.match(ready, /await Request\("files", target.Id\)[^]*?if \(!Current\(\)\) return false;[^]*?target.Resolve\(files[^]*?履歴で保存状況を確認", ReturnToDownload\(previous.Target\)/);
});

test("cancelling a history retry or a preflight choice returns to the exact live attempt without resending", () => {
  const retry = section(recovery, "private async Task RecoverDownload(", "private void OpenDownloadSetup(");
  assert.match(retry, /client.Host == owner && navigation == productNavigation &&\s*downloads.Contains\(entry\) && entry.Succeeded == false/);
  assert.match(retry, /RecoverDownload\(DownloadEntry entry, bool fromHistory = true\)/);
  assert.match(retry, /void ReturnAfterCancel\(\) => QueueDownloadReturn\(\(\) =>\s*\{\s*if \(fromHistory && Current\(\)\) ShowDownloads\(entry.Target\);\s*\}\);/);
  assert.match(retry, /await PickOne\([^]*?if \(!Current\(\)\) return;[^]*?else ReturnAfterCancel\(\);/);
  assert.match(retry, /retry: true, returnToDownloads: \(target, saved\) =>\s*\{\s*if \(!saved && target == entry.Target\) ReturnAfterCancel\(\);\s*\}\);/);
  const staging = section(recovery, "private async Task<bool> HasStagedDownload(", "private async Task ReconcilePlacement(");
  assert.match(staging, /if \(count == 0\) return false;[^]*?await StagedDownloadsFor\(productId\);\s*else cancelled\?\.Invoke\(\);\s*return true;/);
  assert.equal(retry.match(/DownloadSelectedFile\(/g)?.length, 1);
  assert.doesNotMatch(retry + staging, /BeginDownload|Host.Send|SaveDownloads/);
});

test("BOOTH login and age prompts lead with the validated product page unless a fresh blocker takes priority", () => {
  const warning = section(recovery, "private void DownloadRecoveryNotice(", "private async Task ReviewReplacedDownload(");
  const react = readFileSync(new URL("../src/components/SidebarDownloads.tsx", import.meta.url), "utf8");
  assert.match(react, /label: "BOOTH の商品ページを開く"[^]*?openBoothLink/);
  assert.match(sidebar, /DownloadOutcome.Login => "ブラウザで BOOTH のログイン状態[^]*?DownloadOutcome.Age => "ブラウザで BOOTH の年齢確認/);
  assert.match(warning, /verifyBooth = !blocked.HasValue && entry.Outcome is DownloadOutcome.Login or DownloadOutcome.Age;/);
  assert.match(warning, /verifyBooth\s*\? entry.Status \+ "　拡張機能を接続したブラウザで確認後、ダウンロード履歴から「再試行」/);
  assert.match(warning, /if \(verifyBooth && entry.Target.Valid\)\s*actions.Insert\(0, new\("BOOTH の商品ページを開く", \(\) =>[^]*?downloads.Contains\(entry\) && entry.Succeeded == false\) OpenBoothProduct\(new Asset \{ Id = entry.Id \}\);[^]*?else if \(!blocked.HasValue && ExtensionEnabled\)/);
  assert.doesNotMatch(warning, /https?:|LaunchUriAsync|downloadables|BeginDownload|Host.Send/);
});

test("a late save, dismissal or new attempt retires only expired download warnings", () => {
  assert.match(read("Notices"), /NoticePayload\([^)]*?DownloadEntry\? Download = null[,)]/);
  assert.match(sidebar, /private void UpdateDownloadCount\(\)\s*\{\s*RetireDownloadWarnings\(\);/);
  const retire = section(recovery, "private void RetireDownloadWarnings(", "private void DownloadRecoveryNotice(");
  assert.match(retire, /value.Download is \{ \} row &&\s*\(value.Owner != client \|\| row.Succeeded != false \|\| !downloads.Contains\(row\)\);/);
  assert.match(retire, /notices.RemoveWhere\(Expired\);\s*if \(currentNotice is \{ \} current && Expired\(current.Value\)\) Notice.IsOpen = false;/);
  assert.doesNotMatch(retire, /notices.Clear|ResetNotices|\.Target ==/);
});

test("retry and recovery reject removed or stale rows and cannot run beside a transfer", () => {
  const actions = section(sidebar, "bool CanRecover()", "if (menu.Items.Count > 0");
  assert.match(actions, /CurrentFlyout\(\) && !busy && \(!checking \|\| checkedRows.Contains\(entry\)\) && entry.Succeeded == false &&\s*downloads.Contains\(entry\) && downloads.All\(e => e.Succeeded.HasValue\)/);
  assert.equal(actions.match(/if \(!line.IsLoaded \|\| !CanRecover\(\)\) return;/g)?.length, 2);
  assert.equal(sidebar.match(/RecoverDownload\(entry\)/g)?.length, 1);
  assert.doesNotMatch(sidebar, /DownloadSelectedFile\(|"download"|BeginDownload\(/);
});

test("Back from setup restores only the originating journal row after a fresh local check", () => {
  const routes = read("Routes"), explorer = read("ExplorerCommands");
  assert.match(routes, /browseStates\[.*\] = previous;[\s\S]*?previous = previous with \{ JournalRow = journalRow \};[\s\S]*?history.Push\(previous\)/);
  assert.match(routes, /from == history && entry.JournalRow is \{ \} targetDownload\)\s*QueueDownloadReturn\(\(\) => ShowDownloads\(targetDownload\)\)/);
  assert.match(explorer, /prior.JournalRow != null \? "← ダウンロード履歴に戻る"[\s\S]*?ReferenceEquals\(prior, top\)\) Back\(\)/);
  assert.match(explorer, /owner != client.Host \|\| navigation != productNavigation\) return;\s*if \(busy\) \{ pendingDownloadReturn = Resume; return; \}\s*show\(\)/);
  assert.match(sidebar, /returnTo != null && !downloads.Any\(d => d.Target == returnTo\)\) return/);
  const restored = section(sidebar, "void RowChecked(", "async void Refresh()");
  assert.match(restored, /BuildRow\(entry, i == 0\)[\s\S]*?returnTo == entry.Target[\s\S]*?returnTo = null;[\s\S]*?CurrentFlyout\(\) && restored.IsLoaded && downloads.Contains\(entry\)[\s\S]*?StartBringIntoView/);
  assert.doesNotMatch(restored, /RecoverDownload|BeginDownload|Focus\(|\.Send\(/);
});

test("a stale Unity or folder shortcut and desktop notifications return to that edition without replaying the action", () => {
  const open = section(sidebar, "private async Task OpenSavedDownload(", "private Action ReturnToDownload(");
  assert.match(open, /saved\.Recheck\(files\.EnumerateArray\(\), unity\)[\s\S]*?catch \(InvalidOperationException\)[\s\S]*?"履歴で保存状況を確認", ReturnToDownload\(entry.Target\)[\s\S]*?return;\s*\}\s*if \(unity\)/);
  assert.match(sidebar, /NotifyDesktop\(entry.Succeeded[\s\S]*?ReturnToDownload\(entry.Target\)\);/);
  const locate = section(sidebar, "private Action ReturnToDownload(", "private void ShowDownloads()");
  assert.match(locate, /owner != client.Host \|\| !IsLoaded\) return;[\s\S]*?!downloads.Any\(d => d.Target == target\)[\s\S]*?return;[\s\S]*?locateDownload\?\.Invoke\(target\);\s*else ShowDownloads\(target\)/);
  assert.doesNotMatch(locate, /SavedDownload|\.Path|\.Stamp|UnityImport|\.Send\(|RecoverDownload|OpenSavedDownload/);
  assert.match(sidebar, /locateDownload = target =>[\s\S]*?!CurrentFlyout\(\)\) return;\s*returnTo = target;\s*Refresh\(\);[\s\S]*?if \(downloadsFlyout == flyout\)[\s\S]*?locateDownload = null/);
});

test("targeted history checks resolve the requested product first, while actions still require the exact edition", () => {
  const resolve = section(recovery, "private async Task ResolveDownloads(", "private async Task ReviewDownloadFiles(");
  assert.match(resolve, /\.GroupBy\(e => e.Id\)\.OrderByDescending\(group => group.Key == priority\?\.Id\)\.ToArray\(\);[\s\S]*?foreach \(var group in groups\)[\s\S]*?await Request\("files", group.Key\)[\s\S]*?entry.Target.Resolve\(files, out var file\)/);
  assert.doesNotMatch(resolve, /downloads\.(?:Sort|Remove|Insert)|Task.WhenAll/);
  assert.match(sidebar, /returnTo == entry.Target[\s\S]*?restored.StartBringIntoView/);
});

test("a missing completed file opens its edition review and a recovered file offers rechecked shortcuts", () => {
  const review = section(recovery, "private async Task ReviewDownloadFiles(", "private void AlreadySaved(");
  assert.match(sidebar, /entry.Succeeded == true && checkedRows.Contains\(entry\) && entry.Warning.Length > 0[\s\S]*?ReviewDownloadFiles\(entry\)/);
  assert.match(review, /Request\("files", entry.Id\)[\s\S]*?entry.Target.Resolve\(files, out var file\)[\s\S]*?DownloadMatch.Changed[\s\S]*?return;\s*\}\s*await FileActions\(entry.Id, entry.Title, \[file\], journalRow: entry.Target\)/);
  assert.doesNotMatch(review, /RecoverDownload|BeginDownload|DownloadSelectedFile|\.Send\(/);
  assert.match(recovery, /SavedDownload.From\(entry.Target, file\) is not \{ \} saved[\s\S]*?return;[\s\S]*?entry.Outcome = DownloadOutcome.Done;[\s\S]*?SavedDownloadNotice\(entry, saved,/);
  assert.match(files, /private void SavedDownloadNotice[\s\S]*?OpenSavedDownload\(entry, saved, unity\)/);
});
