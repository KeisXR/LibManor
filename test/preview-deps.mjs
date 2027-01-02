// Keep ReactDOM and lazy routes on one React instance during first paint.
// With a cold, isolated Vite cache, discovering a new dependency mid-load
// can change the chunk graph while Chromium is still navigating.
export function previewDependencies() {
  return {
    noDiscovery: true,
    include: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client",
      "@tauri-apps/api/app", "@tauri-apps/api/core", "@tauri-apps/api/event", "@tauri-apps/api/window",
      "@tauri-apps/plugin-dialog", "@tauri-apps/plugin-opener"],
  };
}
