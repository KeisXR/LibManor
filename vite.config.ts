import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [
    react(),
    {
      name: "libmanor:ssr-tests",
      apply: "serve",
      config(config) {
        if (!process.env.NODE_TEST_CONTEXT || config.appType !== "custom" || !config.server?.middlewareMode) return;
        // These tests load modules via ssrLoadModule. Clear the React plugin's
        // client includes after its pre hook so Vite never starts a browser bundle.
        config.optimizeDeps = { ...config.optimizeDeps, noDiscovery: true, include: [] };
      },
    },
  ],

  // Scan only this checkout's app and browser fixtures. An archived worktree
  // in dist-artifacts can otherwise supply a second React to the same page.
  optimizeDeps: { entries: ["index.html", "test/fixtures/*.html"] },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // The WinUI SDK, NuGet cache and published archives live under dist-artifacts.
      // Watching a ZIP while it is being written also fails with EBUSY on Windows.
      ignored: ["**/src-tauri/**", "**/dist-artifacts/**", "**/native/**/bin/**", "**/native/**/obj/**", "**/native/core/target/**"],
    },
  },
}));
