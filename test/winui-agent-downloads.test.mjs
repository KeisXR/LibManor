import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const native = name => read("native/LibManor/" + name + ".cs");

test("desktop routes foreground and agent downloads separately, even with the old browser preference", () => {
  const app = read("src-tauri/src/uno_host.rs").split('"download" => {')[1].split('"editorStatus"')[0];
  const mcp = read("src-tauri/src/local_import.rs").split("Ok(mcp_api::Reply::Download(plan))")[1].split("match result")[0];
  const bridge = read("src-tauri/src/extension_bridge.rs");
  assert.match(app, /extension::check_download[^]*extension_bridge::download_one_file\([^]*Some\(file_id\),\s*crate::extension_bridge::DownloadSource::Screen/);
  assert.doesNotMatch(app, /api::download_booth_file/);
  assert.match(mcp, /allows_request\(app, "\/mcp\/download_file"\)[^]*builtin_on && app.try_state::<crate::changes::DesktopEvents>\(\).is_none\(\)[^]*DownloadSource::Agent/);
  assert.match(bridge, /Self::Agent[^]*AgentDownload::start[^]*if let Some\(agent\)[^]*agent.report\([^]*else \{\s*sink.download\([^]*app.emit\("booth-file-download"/);
  assert.match(bridge, /let emit_file_status = source.reporter\(&app\)/);
});

test("MCP progress never satisfies a pending UI request or changes an individual download", () => {
  const host = native("DesktopHost");
  const route = host.split('root.TryGetProperty("agentDownload"')[1].split('root.TryGetProperty("syncNotice"')[0];
  assert.match(route, /process != child \|\| disposed[^]*ReceiveAgentDownload\(agentDownload\);[^]*continue;/);
  assert.doesNotMatch(route, /activity|DownloadProgress\?|pending\??\./);
  assert.equal((host.match(/(?:child = null|disposed = true);\s*SetIndexProgress\(null\);\s*EndSyncNotices\(\);\s*ClearAgentDownloads\(\)/g) ?? []).length, 3);
  const events = native("LiveLibrary").split("host.AgentTransfersChanged +=")[1].split("host.DownloadProgress +=")[0];
  assert.match(events, /client.Host == host\) UpdateDownloadRail\(\)/);
  const rail = native("SidebarDownloads").split("private void UpdateDownloadRail()")[1].split("private void SetDownloadProgress")[0];
  assert.match(rail, /agents.Count \+ \(active != null \? 1 : 0\)/);
  assert.match(rail, /agents.Count == 0 \|\| agents.Total > 0[^]*active is not \{ Total: 0 \}/);
  assert.doesNotMatch(events + rail, /ReportDownloadProgress|CardDownloadsChanged|SaveDownloads|FinishDownload|refreshDownloads/);
});

test("concurrent progress sample stays in the isolated build and never sends a request", () => {
  const file = read("native/tests/TransferSamples.cs");
  assert.match(file, /^#if LIBMANOR_TRIAL_SMOKE[^]*if \(disposed \|\| listening\) return;[^]*ReceiveAgentDownload/);
  const run = file.split("private async Task ReplayCapeProgress")[1].split("private TaskCompletionSource")[0];
  assert.match(run, /InterruptedCape\(\) != interrupted[^]*ReplayAgentDownload\("queued"\)[^]*ReplayAgentDownload\("receiving"[^]*ReplayAgentDownload\("moving"\)[^]*finally[^]*ReplayAgentDownload\("end"\)/);
  assert.doesNotMatch(run, /Host\.Send|BeginDownload|DownloadSelectedFile|RecoverDownload/);
});
