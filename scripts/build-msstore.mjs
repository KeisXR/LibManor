// Build the Store payload from the same LibManor sources as NSIS. Partner Center signs it.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageStoreGit } from "./local-history/installer.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const icons = { StoreLogo: 50, Square44x44Logo: 44, Square150x150Logo: 150 };

export function storeIdentity(env) {
  function required(key) {
    const value = env[key]?.trim();
    if (!value || /[\x00-\x1f]/.test(value)) throw new Error(`Partner Center の ${key} を指定してください`);
    return value;
  }
  const name = required("MSSTORE_IDENTITY_NAME");
  const publisher = required("MSSTORE_PUBLISHER");
  const display = required("MSSTORE_PUBLISHER_DISPLAY_NAME");
  const productId = required("MSSTORE_PRODUCT_ID");
  if (!/^[A-Za-z0-9.-]{3,50}$/.test(name) || !publisher.startsWith("CN=") ||
      !/^[a-zA-Z0-9]+$/.test(productId) || /OID\.2\.25\.311729368913984317654407730594956997722/i.test(publisher)) {
    throw new Error("Store の製品 ID、パッケージ名、発行元を確認してください。試験用の未署名 ID は使えません。");
  }
  return { name, publisher, display, productId };
}

export function storeConfig({ productId }) {
  // Tauri merges this patch into the default config. The Store build grants image access only under LocalState at runtime.
  return {
    app: { security: { assetProtocol: { scope: [] } } },
    bundle: { createUpdaterArtifacts: false },
    plugins: { updater: null, "libmanor-store": { productId } },
  };
}

function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function storeManifest(config, identity) {
  const { version, mainBinaryName, productName, identifier } = config;
  if (identifier !== "app.libmanor.desktop" || productName !== "LibManor" || mainBinaryName !== "LibManor") {
    throw new Error("LibManor 正式版の設定が必要です");
  }
  if (!/^[1-9]\d*\.\d+\.\d+$/.test(version) || version.split(".").some(n => Number(n) > 65535)) {
    throw new Error(`MSIX に使用できない版番号です: ${version}`);
  }
  const protocols = config.plugins["deep-link"].desktop.schemes.map(scheme =>
    `        <uap:Extension Category="windows.protocol"><uap:Protocol Name="${xml(scheme)}"/></uap:Extension>`
  ).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
 xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
 xmlns:uap5="http://schemas.microsoft.com/appx/manifest/uap/windows10/5"
 xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10"
 xmlns:desktop="http://schemas.microsoft.com/appx/manifest/desktop/windows10"
 xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
 IgnorableNamespaces="uap uap5 uap10 desktop rescap">
  <Identity Name="${xml(identity.name)}" Publisher="${xml(identity.publisher)}" Version="${version}.0" ProcessorArchitecture="x64"/>
  <Properties>
    <DisplayName>LibManor</DisplayName>
    <PublisherDisplayName>${xml(identity.display)}</PublisherDisplayName>
    <Logo>Assets\\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.22000.0" MaxVersionTested="10.0.26100.0"/>
  </Dependencies>
  <Resources><Resource Language="ja-jp"/></Resources>
  <Applications>
    <Application Id="LibManor" Executable="LibManor.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="LibManor" Description="${xml(config.bundle.shortDescription)}"
        BackgroundColor="transparent" Square150x150Logo="Assets\\Square150x150Logo.png" Square44x44Logo="Assets\\Square44x44Logo.png"/>
      <Extensions>
${protocols}
        <uap5:Extension Category="windows.appExecutionAlias">
          <uap5:AppExecutionAlias><uap5:ExecutionAlias Alias="LibManor.exe"/></uap5:AppExecutionAlias>
        </uap5:Extension>
        <desktop:Extension Category="windows.startupTask" Executable="LibManor.exe"
            EntryPoint="Windows.FullTrustApplication" uap10:Parameters="--vrclibman-autostart">
          <desktop:StartupTask TaskId="LibManorStartup" Enabled="false" DisplayName="LibManor"/>
        </desktop:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Capabilities>
    <rescap:Capability Name="runFullTrust"/>
  </Capabilities>
</Package>
`;
}

function makeAppx() {
  const bin = join(process.env["ProgramFiles(x86)"], "Windows Kits", "10", "bin");
  const tool = readdirSync(bin).filter(n => /^10\.\d+\.\d+\.\d+$/.test(n))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map(n => join(bin, n, "x64", "makeappx.exe")).find(path => existsSync(path));
  if (!tool) throw new Error("Windows SDK の MakeAppx.exe が必要です");
  return tool;
}

// Reuse the transparent PNG frames from the same ICO as the desktop app.
// BackgroundColor alone does not opt packaged app icons out of the accent plate.
export function storeLogos() {
  const dir = join(root, "src-tauri/icons/libmanor");
  const logos = new Map();
  function add(name, size, png) {
    if (!png || png.length < 26 || png.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
        png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size || png[25] !== 6) {
      throw new Error(name + " には指定サイズの透過 PNG が必要です");
    }
    logos.set(name + ".png", png);
  }
  for (const [name, size] of Object.entries(icons)) {
    add(name, size, readFileSync(join(dir, name + ".png")));
  }
  const ico = readFileSync(join(dir, "icon.ico"));
  const frames = new Map([[44, logos.get("Square44x44Logo.png")], [128, readFileSync(join(dir, "128x128.png"))]]);
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const start = ico.readUInt32LE(entry + 12);
    frames.set(ico.readUInt8(entry) || 256, ico.subarray(start, start + ico.readUInt32LE(entry + 8)));
  }
  for (const size of [16, 24, 32, 44, 48, 64, 128, 256]) {
    for (const form of ["unplated", "lightunplated"]) {
      add(`Square44x44Logo.targetsize-${size}_altform-${form}`, size, frames.get(size));
    }
  }
  return logos;
}

export function stageStoreLogos(stage, dest, tool = makeAppx()) {
  const pri = join(dirname(tool), "makepri.exe");
  const config = join(mkdtempSync(join(dest, "pri-")), "priconfig.xml");
  mkdirSync(join(stage, "Assets"));
  for (const [name, png] of storeLogos()) writeFileSync(join(stage, "Assets", name), png);
  // Index only the manifest and logos, before staging Git and other resources.
  execFileSync(pri, ["createconfig", "/cf", config, "/dq", "ja-JP"]);
  execFileSync(pri, ["new", "/pr", stage, "/cf", config, "/mn", join(stage, "AppxManifest.xml"),
    "/of", join(stage, "resources.pri")]);
}

function build() {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows x64 でビルドしてください");
  const identity = storeIdentity(process.env);
  const config = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"));
  const manifest = storeManifest(config, identity);
  const run = { cwd: root, stdio: "inherit" };
  execFileSync(process.execPath, ["scripts/check-release-version.mjs"], run);
  execFileSync(process.execPath, [process.env.npm_execpath, "run", "build"], run);
  const output = execFileSync(process.execPath, ["scripts/local-history/cargo.mjs", "msstore"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TAURI_CONFIG: JSON.stringify(storeConfig(identity)) },
  });
  const exe = output.trim().split("\n").map(line => JSON.parse(line))
    .find(item => item.target?.name === "tauri-app" && item.executable)?.executable;
  if (!exe || !exe.endsWith(".exe")) throw new Error("LibManor のビルド成果物が見つかりません");
  const { path, payload } = packageStore(exe, config, manifest);
  if (process.argv.includes("--test-history")) testHistory(identity, payload);
  console.log(path);
}

export function packageStore(exe, config, manifest) {
  const tool = makeAppx();
  const dest = join(root, "dist-artifacts/msstore");
  mkdirSync(dest, { recursive: true });
  const stage = mkdtempSync(join(dest, "package-"));
  const binary = readFileSync(exe);
  for (const marker of ["refs/libmanor/catalog", "unity-migration-pending.json"]) {
    if (!binary.includes(marker)) throw new Error("改変履歴エンジンが組み込まれていません");
  }
  writeFileSync(join(stage, "AppxManifest.xml"), manifest);
  stageStoreLogos(stage, dest, tool);
  cpSync(exe, join(stage, "LibManor.exe"));
  stageStoreGit(root, stage);
  for (const [source, target] of Object.entries(config.bundle.resources)) {
    cpSync(resolve(root, "src-tauri", source), join(stage, target), { recursive: true });
  }
  const path = join(dest, `LibManor-${config.version}-msstore-x64.msix`);
  execFileSync(tool, ["pack", "/o", "/d", stage, "/p", path], { cwd: root, stdio: "inherit" });
  return { path, payload: verifyPayload(stage, path, dest, tool) };
}

function testHistory(identity, payload) {
  const tests = ["store_history_survives_loss_of_package_state", "store_history_imports_github_without_changing_source"];
  const result = execFileSync(process.execPath, [
    "scripts/local-history/cargo.mjs", "test", "--lib", "store_history_",
  ], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, TAURI_CONFIG: JSON.stringify(storeConfig(identity)),
      VRCLIBMAN_LOCAL_HISTORY_GIT: join(payload, "git/git.exe"), LIBMANOR_TEST_MSIX: "1" },
  });
  console.log(result);
  for (const test of tests) {
    if (!result.includes(test + " ... ok")) throw new Error(`改変履歴の検査を実行できませんでした（${test}）`);
  }
}

export function verifyPayload(stage, path, dest, tool = makeAppx()) {
  const unpacked = join(mkdtempSync(join(dest, "verify-")), "payload");
  execFileSync(tool, ["unpack", "/p", path, "/d", unpacked], { stdio: "inherit" });
  for (const file of readdirSync(stage, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const name = relative(stage, join(file.parentPath, file.name));
    if (!readFileSync(join(stage, name)).equals(readFileSync(join(unpacked, name)))) {
      throw new Error("MSIX の展開内容がビルド元と一致しません: " + name);
    }
  }
  return unpacked;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build();
