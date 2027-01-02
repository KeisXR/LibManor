// Both the desktop bundle and the VPM zip consume this same package.
import { cpSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const packageId = "app.vrclibman.unity";
const source = join(root, "src-tauri", "unity-package", packageId);

export function stageUnity(channel, output = join(root, "dist-artifacts")) {
  if (!["libmanor", "preview", "trial"].includes(channel)) throw new Error("Unknown Unity package channel");
  const directory = join(output, channel + "-unity");
  const dest = join(directory, packageId);
  mkdirSync(output, { recursive: true });
  for (const path of [output, directory, dest]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Unsafe Unity staging path: " + path);
  }
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  const bridge = readFileSync(join(source, "Editor", "Bridge.cs"), "utf8");
  const marker = 'internal const string ProductName = "VRCLibMan";';
  if (manifest.name !== packageId || manifest.displayName !== "VRCLibMan" ||
      bridge.split(marker).length !== 2) throw new Error("Unexpected Unity package source");

  manifest.displayName = "LibManor";
  manifest.description = manifest.description.replaceAll("VRCLibMan", "LibManor");
  manifest.author.name = "LibManor";
  manifest.author.url = "https://github.com/KeisXR/LibManor";
  manifest.documentationUrl = manifest.author.url + "/blob/main/how-to-use.md";
  manifest.changelogUrl = manifest.author.url + "/releases";

  rmSync(dest, { recursive: true, force: true });
  cpSync(source, dest, {
    recursive: true,
    filter(path) {
      const stat = lstatSync(path);
      if (!stat.isDirectory() && !stat.isFile()) throw new Error("Unexpected Unity package entry: " + path);
      return true;
    },
  });
  // Unity warns about the orphaned LICENSE.meta if this is missing.
  cpSync(join(root, "LICENSE"), join(dest, "LICENSE"));
  writeFileSync(join(dest, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  let code = bridge.replace(marker, marker.replace("VRCLibMan", "LibManor"));
  if (channel === "trial") {
    // This editor package must never discover a 2.x token or honor a profile
    // override. The trial keeps its own token only while the user opts in.
    const from = code.indexOf("        const string LegacyIdentifier");
    const to = code.indexOf("        /// 認証コードのファイルが存在するか", from);
    const invocation = 'TokenPath(DataRoot(), Environment.GetEnvironmentVariable("VRCLIBMAN_IDENTIFIER"))';
    if (from < 0 || to < 0 || code.split(invocation).length !== 3) throw new Error("Unexpected Unity token lookup");
    const constants = code.slice(code.indexOf("        const int TimeoutMs", from), code.indexOf("        // A committed library", from));
    if (!constants.includes("internal const int ImportProtocol")) throw new Error("Unexpected Unity protocol");
    code = (code.slice(0, from) + constants + `        static string TrialTokenPath()
        {
            var root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return string.IsNullOrEmpty(root) ? null :
                Path.Combine(root, "app.libmanor.uno.trial", "uno-live", "unity-token");
        }

` + code.slice(to)).replaceAll(invocation, "TrialTokenPath()");
    manifest.displayName = "LibManor (Windows Trial)";
  }
  writeFileSync(join(dest, "Editor", "Bridge.cs"), code);
  return dest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  stageUnity(process.argv[2]);
}
