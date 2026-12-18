import { getName } from "@tauri-apps/api/app";
import { isTauri } from "./api";

// Read the bundled product once, before the application shell mounts. The preview
// and older desktop builds keep the legacy product name.
export let productName = "VRCLibMan";
export const isLibManor = () => productName === "LibManor";
export const repositoryUrl = () => `https://github.com/KeisXR/${productName}`;

export function syncDocumentIcon(href: string) {
  if (typeof document === "undefined") return;
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (icon) icon.href = href;
}

export async function loadProductName() {
  if (!isTauri()) return;
  if ((await getName().catch(() => null)) === "LibManor") {
    productName = "LibManor";
    document.title = productName;
    syncDocumentIcon("/libmanor.svg");
  }
}
