import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const timeline = read("native/LibManor/ProjectHistoryVisuals.cs");
const avatar = read("native/LibManor/ProjectHistoryVisualAvatar.cs");
const settings = read("native/LibManor/ProjectHistoryVisualSettings.cs");
const panel = read("src/components/localHistory/VisualSettingsPanel.tsx");
const album = read("src/components/localHistory/HistoryAlbumView.tsx");

function ordered(text, ...parts) {
  let at = 0;
  for (const part of parts) {
    const next = text.indexOf(part, at);
    assert.notEqual(next, -1, part);
    at = next + part.length;
  }
}

test("visual tools do not replace the empty album, first-photo action or comparison view", () => {
  ordered(timeline, "VisualSettingsButton", "LibraryPages.Band(nav.Panel, VisualSettingsButton", "if (mode == PhotoMode.List)",
    "content.Children.Add(add)", "VisualCompare(content, scoped, ticket, attached)", "AlbumHeader(content, avatar, scoped",
    "if (scoped.Length == 0)", "PhotoBrowser(content");
  ordered(timeline, "var thumb = PhotoThumb", 'if (!item.Flag("uncapturedPoint"))', 'Action("写真を拡大", () => OpenFullPhoto(item), false)');
  assert.doesNotMatch(avatar + settings, /Send\("(?:automatic|enable|start|capture|protect|promote)"|\["(?:storePath|projectPath|historyRoot|trackingId)"\]\s*=|\b(?:File|Directory|Process)\./);
});

test("cover changes are restricted to photos of the selected avatar, including manually added photos", () => {
  for (const label of ["表紙に設定", "表紙に設定中", "未撮影の時点は表紙に設定できません"])
    assert.ok(album.includes(label) && timeline.includes(label), label);
  ordered(timeline, 'bool cover = album && id == avatar.Text("coverVisualId")', 'if (cover) status += "　表紙"',
    "SetCover(avatar, item)", 'pin.IsEnabled = !cover && !item.Flag("uncapturedPoint")');
  ordered(avatar, "Task SetCover", 'item.Flag("uncapturedPoint")', 'item.Text("avatarId") != photoAvatar',
    'id == avatar.Text("coverVisualId")', '["coverVisualId"] = id');
  ordered(avatar, 'avatar.Text("coverImagePath")', "HistoryVisualImage(path", "Task AvatarOptions",
    'patch["displayName"]', 'patch["setPrimary"]', 'patch["coverVisualId"] = ""', 'patch["resetFraming"]',
    "if (await dialog.ShowAsync() != ContentDialogResult.Primary", "await UpdateAvatar(avatar, Changes()");
});

test("Unity-only actions skip synthetic albums and distinguish a pending request from a capture", () => {
  ordered(avatar, 'is not ("" or "av_album" or "default")', 'i.Text("kind") == "auto_capture"',
    "bool camera = HasUnityAvatar", 'Action("アバター設定…"', "if (camera)", "Recapture(avatar)", "再撮影を予約中");
  ordered(avatar, 'ItemsSource = new[] { "保存済み素材', "隔離ビルド後", 'status.Flag("unityListening")',
    "Task Recapture", 'Send("status")', "再撮影で新しい復元点は作りません", '"post_build" : "saved_assets"',
    'status.Flag("automatic") && status.Text("state") == "active"', "ContentDialogResult.Primary", '["evalMode"] = Selected()');
  ordered(avatar, "Task UpdateAvatar", 'avatar.Text("avatarId") != photoAvatar', 'args["avatarId"] = photoAvatar',
    'args["confirmed"] = true', 'Send(recapture ? "visualRecapture" : "visualUpdateAvatar"',
    'saved.Text("avatarId") != photoAvatar', '!saved.Flag("recaptureRequested")', '"resetFraming" => "needsFramingReset"',
    '"evalMode" => "requestedEvalMode"', "CheckSavedField", "finally", "await Read()");
});

test("retention remains available with auto capture off and current non-default choices survive", () => {
  for (const label of ["作業中のバックアップの保持世代数", "無制限", "自動撮影を有効にする",
    "非表示のアバターも撮影する", "保存後の待機時間", "最小撮影間隔", "撮影時の停止時間の上限目安",
    "画像容量の警告値", "画像を整理する目安", "設定を保存"]) {
    assert.ok(panel.includes(label) && settings.includes(label), label);
  }
  for (const values of ["5, 10, 30, 50, 100, 300, 500, 1000", "3, 5, 10", "30, 60, 180, 300"])
    assert.ok(panel.includes(values) && settings.includes(values), values);
  ordered(settings, "options.Append(current).Distinct()", 'v == 0 ? "無制限"', "body.Children.Add(retention)",
    "body.Children.Add(enabled)", "inactive.IsEnabled = debounce.IsEnabled = interval.IsEnabled = enabled.IsOn");
  assert.doesNotMatch(settings, /retention\.IsEnabled|\["keepProtectedAndStarred"\]\s*=/);
});

test("capture preferences require a valid change and explicit save, with MiB converted to bytes", () => {
  ordered(settings, 'Send("visualSettings")', "CaptureForm(settings, saved, status", "await dialog.ShowAsync() != ContentDialogResult.Primary",
    "if (editing)", "if (patch is not { Count: > 0 }) return", 'Send("visualSettings", new JsonObject { ["patch"] = patch, ["confirmed"] = true })',
    "foreach (var change in patch) CheckSavedField");
  ordered(settings, "const long mib = 1024 * 1024", "decimal exact = value * mib", "decimal.Truncate(exact) != exact",
    "changed(null)", "ms is < 50 or > 60000", "lower > upper", "var patch = new JsonObject()", "changed(patch)");
  const edits = settings.slice(settings.indexOf("var patch = new JsonObject()"), settings.indexOf("changed(patch)"));
  const fields = ["enabled", "captureInactiveAvatars", "workingBackupLimit", "debounceSeconds", "minIntervalSeconds",
    "evalMode", "maxCaptureDurationMs", "warnBytes", "maxBytes"];
  for (const key of fields)
    assert.ok(edits.split("\n").some(line => line.includes("if (") && line.includes("!=") && line.includes('patch["' + key + '"]')), key);
});

test("clearing regenerable images requires consent and refreshes only read-only storage totals", () => {
  for (const key of ["historyBodyBytes", "autoCaptureBytes", "manualPhotoBytes", "cacheBytes", "reclaimableVisualOnlyBytes", "reclaimableVisualOnlyCount", "overMaxLimit", "overWarnLimit"])
    assert.ok(settings.includes('"' + key + '"') && panel.includes(key), key);
  ordered(settings, 'Action("保存先・容量・設定", () => VisualOptions(path), false)', '"保存先と使用容量", "自動撮影の設定・保持世代数"',
    'Send("visualStorage")', 'cache = usage.Number("cacheBytes")', "if (cache <= 0) return",
    'ConfirmLive("キャッシュのみクリアしますか？"', "元の画像、復元点、保護やお気に入りの設定は残ります",
    'Send("visualClearCache", new JsonObject { ["confirmed"] = true })', '"removedThumbBytes"', '"removedMirrorBytes"',
    '"removedFiles"', "await RefreshStorage(result)");
  assert.doesNotMatch(settings, /Send\("visuals"|LoadVisuals\(|await Read\(|OpenFullPhoto\(/);
});
