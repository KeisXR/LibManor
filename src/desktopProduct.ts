import { getName } from "@tauri-apps/api/app";
import { isTauri } from "./api";
import chromeWebStoreId from "./chromeWebStoreId.txt?raw";

export const CHROME_WEB_STORE_URL = `https://chromewebstore.google.com/detail/libmanor/${chromeWebStoreId.trim()}`;

// The browser demo follows the default desktop build. Tauri supplies the
// actual product (including legacy and Preview) before the shell mounts.
export let productName = "LibManor";
export const isLibManor = () => productName === "LibManor" || productName === "LibManor Preview";
export const unityProductName = () => (isLibManor() ? "LibManor" : "VRCLibMan");
export const repositoryUrl = () => `https://github.com/KeisXR/${isLibManor() ? "LibManor" : "VRCLibMan"}`;

export function syncDocumentIcon(href: string) {
  if (typeof document === "undefined") return;
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (icon) icon.href = href;
}

export async function loadProductName() {
  if (!isTauri()) return;
  const name = await getName().catch(() => null);
  if (name === "LibManor" || name === "LibManor Preview") {
    productName = name;
    document.title = productName;
    syncDocumentIcon("/libmanor.svg");
  } else if (name === "VRCLibMan") {
    productName = name;
    document.title = productName;
    syncDocumentIcon("/vrclibman.svg");
  }
}
