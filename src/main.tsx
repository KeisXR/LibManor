import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import "./libmanorShell.css";
import "./assetSets.css";
import { installIpcRecovery } from "./ipcRecovery";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { loadProductName, productName } from "./desktopProduct";

installIpcRecovery(window);

const browserParams = new URLSearchParams(location.search);
const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);

// Dedicated windows load only their own controls, not the main app shell.
if (browserParams.get("libraryMigration") === "1") {
  document.title = "LibManor への引き継ぎ";
  void import("./components/LibraryMigration").then(({ LibraryMigration }) => {
    root.render(
      <React.StrictMode>
        <LibraryMigration />
      </React.StrictMode>,
    );
  });
} else if (browserParams.get("browserToolbar") === "1") {
  void import("./components/BrowserChrome").then(({ BrowserChrome }) => {
    root.render(
      <React.StrictMode>
        <BrowserChrome hostId={browserParams.get("browserHost") ?? undefined} />
      </React.StrictMode>,
    );
  });
} else {
  void Promise.all([import("./App"), loadProductName()]).then(([{ default: App }]) => {
    if (productName === "LibManor" || window.__LIBMANOR_FRAME__) {
      const rootElement = document.documentElement;
      rootElement.dataset.product = "libmanor";
      if (window.__LIBMANOR_FRAME__) rootElement.dataset.frame = window.__LIBMANOR_FRAME__;
      if (window.__LIBMANOR_BACKDROP__) rootElement.dataset.backdrop = "true";
    }
    root.render(
      <React.StrictMode>
        <AppErrorBoundary>
          <App />
        </AppErrorBoundary>
      </React.StrictMode>,
    );
  });
}
