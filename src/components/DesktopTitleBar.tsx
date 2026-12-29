import { useEffect, useState, type ReactNode } from "react";
import { WindowControls } from "./BrowserTitleBar";
import { NavIcon } from "./navIcons";

type Frame = "windows" | "macos";

declare global {
  interface Window {
    __LIBMANOR_FRAME__?: Frame;
    __LIBMANOR_BACKDROP__?: boolean;
  }
}

// Keep browser history as the single source of truth for hash routing and
// unsaved-edit guards. Older WKWebView versions lack the Navigation API.
function HistoryButtons() {
  const navigation = window.navigation;
  const read = () => [navigation?.canGoBack, navigation?.canGoForward];
  const [[back, forward], setAvailable] = useState(read);
  useEffect(() => {
    const update = () => setAvailable(read());
    navigation?.addEventListener("currententrychange", update);
    return () => navigation?.removeEventListener("currententrychange", update);
  }, [navigation]);
  return (
    <>
      {(["戻る", "進む"] as const).map((label, i) => (
        <button
          key={label}
          type="button"
          className="rail-toggle"
          title={label}
          aria-label={label}
          disabled={(i ? forward : back) === false}
          onClick={() => i ? history.forward() : history.back()}
        >
          <svg width="18" height="18" viewBox="0 0 18 18" className="nav-icon" aria-hidden="true">
            <path d={i ? "M3 9h12m-5-5 5 5-5 5" : "M15 9H3m5-5-5 5 5 5"} />
          </svg>
        </button>
      ))}
    </>
  );
}

interface TitleBarProps {
  platform: Frame | "web";
  blocked: boolean;
  toggle: ReactNode;
  search: ReactNode;
  panel: ReactNode;
  onError: (message: string) => void;
}

export function DesktopTitleBar({ platform, blocked, toggle, search, panel, onError }: TitleBarProps) {
  return (
    <header className="desktop-titlebar" data-tauri-drag-region="">
      <div className="titlebar-navigation" inert={blocked} data-tauri-drag-region="">
        {toggle}
        <HistoryButtons />
        <span className="titlebar-brand" data-tauri-drag-region=""><img src="/libmanor.svg" alt="" />LibManor</span>
      </div>
      <div className="titlebar-search" inert={blocked}>
        <NavIcon name="search" />
        {search}
      </div>
      <div className="titlebar-actions" inert={blocked} data-tauri-drag-region="">
        {panel}
      </div>
      {platform === "windows" && <WindowControls onError={onError} />}
    </header>
  );
}
