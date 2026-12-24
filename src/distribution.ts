declare global {
  interface Window {
    __LIBMANOR_DISTRIBUTION__?: "github" | "msstore";
  }
}

// Set by the native window before the first script. Never infer it from a shared setting.
export function distribution(): "github" | "msstore" {
  return typeof window !== "undefined" && window.__LIBMANOR_DISTRIBUTION__ === "msstore"
    ? "msstore"
    : "github";
}

export const isStore = () => distribution() === "msstore";
export const distributionLabel = () => isStore() ? "Microsoft Store" : "GitHub";
