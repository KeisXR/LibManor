import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const about = read("AboutSettings");
const page = read("SettingsPage");

test("the app info page identifies the local build without using the regular updater", () => {
  assert.match(page, /\.\. AboutSettings\(\)/);
  assert.match(about, /assembly.GetName\(\).Version!.ToString\(3\)/);
  assert.match(about, /GetCustomAttributes<AssemblyMetadataAttribute>\(\)[\s\S]*?"LibManorTrialBuild"[\s\S]*?IsTrial && !string.IsNullOrWhiteSpace\(build\)[^\n]*: version;/);
  assert.match(about, /if \(IsTrial\)\s*yield return new\("app-update", "アプリ情報", "アプリの更新"[\s\S]*?未署名[\s\S]*?2\.x[\s\S]*?アセット用/);
  assert.doesNotMatch(about, /HttpClient|https?:\/\/|Updater|OpenExternal|Launcher\.|StartReceiver|EnableExtension|Pair\(/);
  assert.deepEqual([...about.matchAll(/Request\("([^"]+)"/g)].map(m => m[1]), ["status"]);
});

test("only an exact Classic match displays local release notes, and unlisted builds keep the switch guide", () => {
  const notes = about.slice(about.indexOf("private static string[] TrialReleaseNotes"), about.indexOf("private Border TrialUpdateRow"));
  assert.match(about, /return \(display, IsTrial \? build : null\);/);
  const classic170 = notes.match(/"Classic 170" =>\s*\[([^\]]+)\]/)?.[1] ?? "";
  assert.match(classic170, /"[^"]*Unity[^"]*"/);
  assert.doesNotMatch(classic170, /更新内容と切り替え手順|分類・名前照合・マイセット/);
  assert.match(notes, /"Classic 169" =>\s*\[\s*"アプリ情報で更新内容と切り替え手順を確認できるようになりました。",\s*"通常版と試用版の分類・名前照合・マイセットの処理を共通化しました。"\s*\]/);
  assert.match(notes, /_ => \[\]/);
  assert.doesNotMatch(notes, /StartsWith|Contains|AboutVersion.Display|Parse\(/);
  const row = about.slice(about.indexOf("private Border TrialUpdateRow"), about.indexOf("private Border AboutDetails"));
  assert.match(row, /TrialReleaseNotes\(AboutVersion.TrialBuild\);\s*if \(notes.Length > 0\)[\s\S]*?更新内容　\{AboutVersion.Display\}[\s\S]*?\}\s*body.Children.Add\(InspectorHeading\("新しい Windows 試用版に切り替えるには"/);
  assert.match(row, /Header = notes.Length > 0 \? "更新内容と切り替え手順" : "試用版の切り替え手順"/);
  assert.match(row, /通常版（2\.x）と今の試用版は上書きせず[\s\S]*別の空のフォルダー[\s\S]*トレイの「終了」[\s\S]*新しいフォルダーの LibManor.exe/);
  assert.doesNotMatch(row, /Request\(|\.Send\(|Navigate\(|LiveWork|ExportTransfer|\.Run\(|Process\.|File\.|Launcher\./);
});

test("search expands the trial guide and its optional handoff only selects the existing export setting", () => {
  const target = page.slice(page.indexOf('if (setting.Key == "app-update"'), page.indexOf('if (setting.Key is "extension-version"'));
  assert.match(target, /"app-update" && IsTrial[\s\S]*?entries.FirstOrDefault\(item => item.Key == "trial-transfer-export"\)/);
  assert.match(target, /transfer == null \? null : \(\) => Select\(transfer.Category, transfer\)/);
  assert.doesNotMatch(target, /LiveWork|ExportTransfer|\.Run|\.Invoke|Request\(/);
  assert.match(about, /if \(showTransfer != null\)[\s\S]*LiveButton\("配布版の引き継ぎ設定を開く", showTransfer\)/);
  assert.match(about, /var details = new Expander[\s\S]*?action = details;/);
  assert.match(page, /if \(action is Expander expander\) expander.IsExpanded = true/);
});

test("opening version details reads only the last extension contact with source-aware guidance", () => {
  assert.match(about, /if \(client.Host != null\)\s*yield return new\("extension-version"/);
  assert.match(about, /section.Expanding \+= async[\s\S]*?await Request\("status"\)[\s\S]*?GetProperty\("integration"\)[\s\S]*?ticket == revision && client.Host == owner/);
  assert.deepEqual([...about.matchAll(/info.Text\("([^"]+)"/g)].map(m => m[1]).sort(),
    ["expectedExtensionVersion", "extensionLastSeenAt", "extensionSource", "extensionVersion"]);
  assert.match(about, /if \(seen.Length == 0\) return [^\n]*未確認/);
  assert.match(about, /"chromeWebStore" => "Chrome Web Store 版"[\s\S]*?"manual" => "手動版"[\s\S]*?バージョン未確認/);
  assert.match(about, /actual == expected\) return detail;[\s\S]*?"chromeWebStore" => "ストア版はブラウザが更新[\s\S]*?"manual" => .*インポート画面/);
});

test("search opens privacy and extension details and explains shared files versus trial data", () => {
  assert.match(page, /"extension-version" or "privacy"\) return AboutDetails\(setting, out action\)/);
  assert.match(page, /if \(setting.Key != target\?\.Key\) continue;\s*if \(action is Expander expander\) expander.IsExpanded = true/);
  assert.match(read("LibrarySearch"), /"アプリ情報"\] = ".*アップデート.*プライバシー/);
  for (const notice of ["試用版専用データ", "元の場所を参照", "BOOTH", "セキュリティ製品", "リモートフォルダー", "プロジェクト同期"])
    assert.ok(about.includes(notice), notice);
});

test("the trial's app info checks one user-selected transfer ZIP without restoring the open library", () => {
  const check = read("TrialTransfer");
  assert.match(about, /if \(IsTrial && client.Host != null\)\s*\{[^}]*?yield return new\("trial-transfer", "アプリ情報", "引き継ぎ用 ZIP の検査"[\s\S]*?現在のライブラリは変更しません[\s\S]*?LiveWork\("引き継ぎ用 ZIP を検査", InspectTransferInSettings\)/);
  assert.match(check, /FileTypeFilter\.Add\("\.zip"\)[\s\S]*?InitializeWithWindow\.Initialize\(picker, pickerOwner\)[\s\S]*?PickSingleFileAsync/);
  assert.match(check, /await PickTrialTransferZip\(\) is not \{ Length: > 0 \} path \|\| !Current\(\)\) return;[\s\S]*?TrialTransferReview\.InspectRequest\(path\)[\s\S]*?TrialTransferReview\.Parse\(await SendSettingsTransfer\(owner, request, \(\) => stopping = true\)\)/);
  assert.match(check, /TrialTransferReview\.Parse\([\s\S]*?if \(!Current\(\)\) return;[\s\S]*?review.Summary[\s\S]*?現在のライブラリは変更していません/);
  assert.doesNotMatch(check, /RestoreRequest|trialTransferRestore|trialStart|Preferences|Clipboard|File\.Read/);
});

test("trial export requires a local folder and a separate confirmation before sending", () => {
  const check = read("TrialTransfer").split("Task ExportTransferInSettings()")[1].split("Task InspectTransferInSettings()")[0];
  assert.match(about, /if \(IsTrial && client.Host != null\)\s*\{\s*yield return new\("trial-transfer-export", "アプリ情報", "配布版の引き継ぎ"[\s\S]*?Command: "引き継ぎ用 ZIP を作る"[\s\S]*?ExportTransferInSettings/);
  assert.match(page, /"trial-transfer-export" or "trial-transfer" => -3/);
  assert.match(check, /PickImportPath\(folder: true\)[\s\S]*?アカウント情報[\s\S]*?暗号化されません[\s\S]*?同期しない[\s\S]*?Label\(folder\)[\s\S]*?上書きしません[\s\S]*?接続鍵[\s\S]*?Prompt\([\s\S]*?"ZIP を作る", destructive: true\)[\s\S]*?await confirm\.ShowAsync\(\);\s*if \(!Current\(\)\) return;[\s\S]*?if \(decision != ContentDialogResult\.Primary\) return;/);
  assert.match(check, /TrialTransferReview\.ExportRequest\(folder\)[\s\S]*?TrialTransferReview\.ParseExport\(await SendSettingsTransfer\(owner, request\)\)[\s\S]*?復元検査に成功[\s\S]*?receipt\.Summary[\s\S]*?Path\.Combine\(folder, receipt.Filename\)/);
  assert.equal(check.match(/SendSettingsTransfer\(/g)?.length, 1);
  assert.match(check, /catch \(Exception error\)[\s\S]*?ZIP があれば[\s\S]*?やり直せます[\s\S]*?return;/);
  assert.doesNotMatch(check, /File\.|Directory\.|Clipboard|RestoreRequest|Launch/);
});

test("transfer inspection and export cancel only the pending host request and clear their own button", () => {
  const check = read("TrialTransfer");
  assert.match(check, /Task<JsonElement> SendSettingsTransfer[\s\S]*?var pending = owner\.Send\(request\);/);
  assert.match(check, /transferId = request\["transferId"\][\s\S]*?pending.IsCompleted \|\| client.Host != owner\) return;[\s\S]*?owner.CancelTransfer\(transferId\)/);
  assert.match(check, /Notice.ActionButton = stop;[\s\S]*?finally\s*\{\s*if \(Notice.ActionButton == stop\) Notice.ClearValue\(InfoBar.ActionButtonProperty\)/);
  assert.doesNotMatch(check, /\.Cancel\(\)/);
});
