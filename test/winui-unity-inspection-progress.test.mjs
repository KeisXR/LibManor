import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/components/UnityOpenDialog.tsx");
const flow = read("native/LibManor/UnityImport.cs");
const dialog = read("native/LibManor/UnityPreparationDialog.cs");

test("Unity inspection names the preparation step for sets, loose assets, archives and single packages", () => {
  assert.match(flow, /var importPath = data.Text\("destination"\)/);
  assert.match(flow, /kind == "zip" \? entries : null/);
  const phase = flow.match(/string phase = set != null \? "([^"]+)" :\s*importPath.Length > 0 \? "([^"]+)" :\s*fileReview\?\.ArchivePaths != null \? "([^"]+)" :\s*"([^"]+)";/);
  assert.ok(phase);
  assert.deepEqual(phase.slice(1), [
    "セットのパッケージを取り出して検査しています",
    "Unity パッケージにして検査しています",
    "圧縮ファイルから取り出して検査しています",
    "パッケージを検査しています",
  ]);
  for (const label of phase.slice(1)) assert.ok(react.includes('"' + label + '"'));
});

test("the same phase labels the notice, preparation dialog, and live counts without changing destination checks", () => {
  assert.match(flow, /Notice.Message = \$"\{phase\}…（\{count:N0\} 件）"/);
  assert.match(flow, /AwaitUnityPreparation\(owner, channel.Send\(command\), canBack,\s*[^;]*requestId, set != null, channel, phase\)/);
  assert.match(dialog, /string phase = "渡す先と必要なファイルを確認しています"/);
  assert.match(dialog, /WaitForPreparation\(owner, request, operation, source, count, reviewId != null, set, phase\)/);
  assert.match(dialog, /AutomationProperties.SetName\(bar, phase\)/);
  assert.match(dialog, /status.Text = \$"\{phase\}　\{current:N0\} \/ \{total:N0\}"/);
});
