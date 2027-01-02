// Small, local-only Unity fixtures for the desktop host. No Unity installation needed.
import { gzipSync } from "node:zlib";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const mesh = "b2111111111111111111111111111111";

export function unityPackage(guid, path, value) {
  const parts = [];
  function put(name, body) {
    const bytes = Buffer.from(body);
    const header = Buffer.alloc(512);
    const octal = (value, width) => value.toString(8).padStart(width - 1, "0") + "\0";
    header.write(guid + "/" + name);
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(bytes.length, 12), 124);
    header.write(octal(1, 12), 136);
    header.write("        0", 148);
    header.write("ustar\0" + "00", 257);
    header.write(octal(header.reduce((a,b)=>a+b,0), 7) + " ", 148);
    parts.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  put("asset", value);
  put("asset.meta", "fileFormatVersion: 2\nguid: " + guid + "\n");
  put("pathname", path);
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

export const savedScene = `--- !u!1 &1
GameObject:
  m_Name: Weekend
  m_IsActive: 1
--- !u!4 &2
Transform:
  m_GameObject: {fileID: 1}
  m_Father: {fileID: 0}
--- !u!114 &3
MonoBehaviour:
  m_GameObject: {fileID: 1}
  lipSync: 0
  baseAnimationLayers: []
--- !u!1 &31
GameObject:
  m_Name: Outfit
  m_IsActive: 1
--- !u!4 &32
Transform:
  m_GameObject: {fileID: 31}
  m_Father: {fileID: 2}
--- !u!137 &33
SkinnedMeshRenderer:
  m_GameObject: {fileID: 31}
  m_Mesh: {fileID: 5, guid: ${mesh}, type: 3}
--- !u!1 &60
GameObject:
  m_Name: Settings
  m_IsActive: 1
--- !u!4 &61
Transform:
  m_GameObject: {fileID: 60}
  m_Father: {fileID: 0}
--- !u!114 &62
MonoBehaviour:
  m_GameObject: {fileID: 60}
  AV3Setting: {fileID: 63}
--- !u!114 &63
MonoBehaviour:
  m_Script: {fileID: 11500000, guid: d2111111111111111111111111111111, type: 3}
  TargetAvatar: {fileID: 3}
  MARootObjectPrefab: {fileID: 0}
`;

export async function avatarFixture(project, dir) {
  const assets = join(project, "Assets");
  await writeFile(join(assets, "Dress.fbx"), "model");
  await writeFile(join(assets, "Dress.fbx.meta"), "fileFormatVersion: 2\nguid: " + mesh + "\n");
  await writeFile(join(assets, "Weekend.unity"), savedScene);
  await writeFile(join(assets, "Summer.prefab"), savedScene.replace("Weekend", "Summer").replace("m_IsActive: 1", "m_IsActive: 0"));
  await writeFile(join(assets, "Summer.prefab.meta"), "fileFormatVersion: 2\nguid: a2111111111111111111111111111111\n");
  await writeFile(join(dir, "Outfit.unitypackage"), unityPackage(mesh, "Assets/Dress.fbx", "model"));
}
