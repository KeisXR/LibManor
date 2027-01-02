import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const copy = read("PairingCode");
const pair = read("LiveLibrary").split("private async Task Pair(bool renew)")[1].split("private void OfferJobCancellation")[0];

test("the first import and management screens offer a direct copy alongside the existing display dialog while listening", () => {
  const first = read("ExtensionPanel").split("private void ImportFirst(")[1].split("AddExtensionVersion(")[0];
  const manage = read("ImportManagement").split('Tag = "import-pairing-code"')[1].split("var instructions")[0];
  assert.match(first, /if \(!listening\)[^]*?else if \(!connected\)[^]*?CopyPairingCodeButton\(\)/);
  assert.match(manage, /if \(listening\)[^]*?CopyPairingCodeButton\(\)[^]*?"コードを作り直す"[^]*?Pair\(true\)/);
  for (const section of [first, manage])
    assert.match(section, /ImportButtons\(CopyPairingCodeButton\(\), Operation\("ペアリングコードを表示", \(\) => Pair\(false\)\)/);
  assert.match(pair, /if \(renew && !await ConfirmLive\([^]*?return;[^]*?var info = await Request\(renew \? "renew" : IsTrial \|\| ExtensionEnabled \? "pairingCode" : "connect"\)/);
  assert.match(read("SettingsPage"), /setting.Key == "pair" && ExtensionEnabled[^]*?var shortcut = CopyPairingCodeButton\(\);\s*action = shortcut;[^]*?ImportButtons\(shortcut, show\)/);
});

test("the setup-safe shortcut reads only on click and ignores stale or disconnected replies", () => {
  assert.deepEqual([...copy.matchAll(/Request\("([^"]+)"\)/g)].map(m => m[1]), ["pairingCode"]);
  assert.match(copy, /copy.Unloaded \+= [^]*?\+\+revision;[^]*?copy.Click \+= async [^]*?if \(!copy.IsLoaded \|\| !copy.IsEnabled\) return;/);
  assert.match(copy, /copy.IsLoaded && revision == request && host == client.Host &&\s+host\?\.Listening == true && \(active == null \|\| active\(\)\)/);
  assert.match(copy, /copy.IsEnabled = false;[^]*?if \(Current\(\)\)\s*\{\s*var reply = await Request\("pairingCode"\);\s*copied = Current\(\) && CopyProtectedPairingCode\(reply.Text\("code"\)\)/);
  assert.match(copy, /"コードをコピー"[^]*?"コピーしました" : "コピーできません"[^]*?if \(revision == request\) copy.Content = label/);
  assert.doesNotMatch(copy, /"connect"|"renew"|"enableExtension"|LiveWork\(|LiveMessage\(|Present\(|Pair\(|extension_key|\.Message\b/);
});

test("both pairing copy paths use the short display code without clipboard history, roaming or an unprotected retry", () => {
  assert.match(pair, /if \(!IsPairingCode\(info.Text\("code"\)\)\)[^]*?CopyProtectedPairingCode\(code.Text\)[^]*?code.SelectAll\(\)/);
  assert.match(copy, /value.Length != 9 \|\| value\[4\] != '-'[^]*?char.IsAsciiLetterOrDigit/);
  assert.match(copy, /if \(!IsPairingCode\(value\)\) return false;[^]*?data.SetText\(value\);[^]*?IsAllowedInHistory = false, IsRoamable = false[^]*?Clipboard.SetContentWithOptions\(data, options\)/);
  assert.match(copy, /#else\s*return new Button \{ Visibility = Visibility.Collapsed \};/);
  assert.doesNotMatch(pair + copy, /Clipboard\.SetContent\(|Clipboard\.Flush|CopyLibraryText\(/);
});
