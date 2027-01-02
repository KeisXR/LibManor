import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { checkNotices } from "./notices.mjs";
import { verifyTrialExtension } from "./trial-extension.mjs";

const required = [
  "LibManor.exe", "LibManor.dll", "LibManor.pri", "LibManor.Host.exe",
  "LibManor.runtimeconfig.json", "LibManor.deps.json",
  "coreclr.dll", "hostpolicy.dll", "hostfxr.dll", "System.Private.CoreLib.dll",
  "Microsoft.WindowsAppRuntime.dll", "Microsoft.WinUI.dll", "Microsoft.ui.xaml.dll",
  "Assets/LibManor.png", "LICENSE", "THIRD_PARTY_NOTICES.md", "WINUI_NOTICES.txt",
];

function binaryVersion(file) {
  // Read the version resource without running the application or host.
  const script = '$item = Get-Item -LiteralPath $env:LIBMANOR_TRIAL_FILE -ErrorAction Stop; ' +
    '$item.VersionInfo.FileVersion';
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, LIBMANOR_TRIAL_FILE: file },
  }).trim();
}

function checkAmd64(file) {
  const fd = openSync(file, "r");
  try {
    const header = Buffer.alloc(64);
    if (readSync(fd, header, 0, 64, 0) !== 64 || header.readUInt16LE() !== 0x5a4d ||
        readSync(fd, header, 0, 6, header.readUInt32LE(60)) !== 6 ||
        header.readUInt32LE() !== 0x4550 || header.readUInt16LE(4) !== 0x8664) {
      throw new Error(`Windows x64 実行ファイルを確認できません。 ${file}`);
    }
  } finally {
    closeSync(fd);
  }
}

export function verifyTrial(output, version, getVersion = binaryVersion) {
  const path = name => resolve(output, name);
  for (const name of ["agent-skill/vrclibman/SKILL.md", "agent-skill/vrclibman/references/workflow.md"]) {
    if (!lstatSync(path(name), { throwIfNoEntry: false })?.isFile() ||
        !readFileSync(path(name)).equals(readFileSync(new URL("../../src-tauri/" + name, import.meta.url)))) {
      throw new Error(`AI エージェント用の手順書を確認できません。 ${name}`);
    }
  }
  for (const name of required) {
    const stat = lstatSync(path(name), { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error(`試用版の同梱物を確認できません。 ${name}`);
  }
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    if (!readFileSync(path(name)).equals(readFileSync(new URL("../../" + name, import.meta.url)))) {
      throw new Error(`同梱文書がソースと一致しません。 ${name}`);
    }
  }
  const options = JSON.parse(readFileSync(path("LibManor.runtimeconfig.json"), "utf8")).runtimeOptions;
  if (options?.configProperties?.["LibManor.Trial"] !== true ||
      options.framework || options.frameworks ||
      !options.includedFrameworks?.some(f => f.name === "Microsoft.NETCore.App" && f.version.startsWith("10."))) {
    throw new Error("試用版の設定と .NET 10 の同梱を確認してください。");
  }
  const deps = JSON.parse(readFileSync(path("LibManor.deps.json"), "utf8"));
  const target = deps.runtimeTarget?.name;
  if (!target?.endsWith("/win-x64") || !deps.targets?.[target]?.["LibManor/" + version]) {
    throw new Error(`試用版の依存関係が Windows x64 版 ${version} と一致しません。`);
  }
  checkNotices(output, deps, options);
  for (const name of ["LibManor.exe", "LibManor.Host.exe"]) {
    checkAmd64(path(name));
    const actual = getVersion(path(name));
    if (actual !== version && actual !== version + ".0") {
      throw new Error(`${name} の版 ${actual} が ${version} と一致しません。`);
    }
  }
  const unity = name => path("trial-unity/app.vrclibman.unity/" + name);
  const manifest = JSON.parse(readFileSync(unity("package.json"), "utf8"));
  const bridge = readFileSync(unity("Editor/Bridge.cs"), "utf8");
  if (manifest.name !== "app.vrclibman.unity" || manifest.version !== version ||
      !bridge.includes('"app.libmanor.uno.trial", "uno-live", "unity-token"') ||
      /VRCLIBMAN_IDENTIFIER|app\.(?:libmanor|vrclibman)\.desktop/.test(bridge) ||
      !readFileSync(unity("LICENSE")).equals(readFileSync(path("LICENSE"))) ||
      !lstatSync(unity("Editor/AvatarSetTransfer.cs")).isFile()) {
    throw new Error("試用版の Unity 拡張と接続先を確認してください。");
  }
  const stamp = verifyTrialExtension(output, version);
  if (!readFileSync(path("LibManor.Host.exe")).includes(stamp))
    throw new Error("試用版のホストがブラウザ拡張の同梱内容と一致しません。");
}
