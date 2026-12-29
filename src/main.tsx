import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import "./libmanorShell.css";
import "./assetSets.css";
import { installIpcRecovery } from "./ipcRecovery";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { isLibManor, loadProductName, productName, syncDocumentIcon } from "./desktopProduct";

installIpcRecovery(window);

const browserParams = new URLSearchParams(location.search);
const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);

// Dedicated windows load only their own controls, not the main app shell.
async function showEditionSetup() {
  document.title = "LibManor  •  データの確認";
  document.documentElement.dataset.product = "libmanor";
  syncDocumentIcon("/libmanor.svg");
  const { EditionSetup } = await import("./components/EditionSetup");
  root.render(<AppErrorBoundary><EditionSetup /></AppErrorBoundary>);
}

if (browserParams.get("editionSetup") === "1") {
  void showEditionSetup();
} else if (browserParams.get("libraryMigration") === "1") {
  document.title = "LibManor への引き継ぎ";
  void import("./components/LibraryMigration").then(({ LibraryMigration }) => {
    root.render(
      <React.StrictMode>
        <LibraryMigration />
      </React.StrictMode>,
    );
  });
} else if (browserParams.get("localHistoryRecovery") === "1") {
  document.title = "LibManor 履歴の独立復旧";
  void Promise.all([
    import("./components/LocalHistoryRecovery"),
    import("./components/ContextMenu"),
    loadProductName(),
  ]).then(([{ LocalHistoryRecovery }, { ContextMenuProvider }]) => {
    if (isLibManor()) {
      document.documentElement.dataset.product = "libmanor";
      syncDocumentIcon("/libmanor.svg");
    } else {
      syncDocumentIcon("/vrclibman.svg");
    }
    document.title = `${productName} 履歴の独立復旧`;
    root.render(
      <React.StrictMode>
        <AppErrorBoundary>
          <ContextMenuProvider>
            <LocalHistoryRecovery />
          </ContextMenuProvider>
        </AppErrorBoundary>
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
  if ("__LIBMANOR_TRANSFER__" in window) {
    void import("@tauri-apps/api/event").then(({ listen }) => listen("edition-blocked", showEditionSetup));
  }
  void Promise.all([import("./App"), loadProductName()]).then(([{ default: App }]) => {
    if (isLibManor() || window.__LIBMANOR_FRAME__) {
      const rootElement = document.documentElement;
      rootElement.dataset.product = "libmanor";
      if (window.__LIBMANOR_FRAME__) rootElement.dataset.frame = window.__LIBMANOR_FRAME__;
      else if (!("__TAURI_INTERNALS__" in window)) rootElement.dataset.frame = "web";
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
