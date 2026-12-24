import { createContext, createElement, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { appUpdater, isTauri, listenUpdaterChanged } from "./api";
import type { AppUpdateStatus } from "./types";
import { SettingsSaveContext, type PendingSettingsSave } from "./useSettingsAutosave";
import { isStore } from "./distribution";

function acceptStatus(current: AppUpdateStatus | null, next: AppUpdateStatus): AppUpdateStatus {
  return !current || next.revision >= current.revision ? next : current;
}

function useAppUpdaterState() {
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  // 設定画面を表示中は、サイドバーからの更新でも同じ保存処理を待つ。
  const beforeInstallRef = useRef<(() => Promise<unknown>) | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (isStore()) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    void appUpdater.status().then(
      (next) => {
        if (alive) setStatus(next);
      },
      () => undefined,
    );
    void listenUpdaterChanged((next) => {
      if (alive) setStatus((current) => acceptStatus(current, next));
    }).then((stop) => {
      if (!alive) stop();
      else unlisten = stop;
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  const run = useCallback(async (operation: () => Promise<AppUpdateStatus>) => {
    // Guard synchronously without changing the callbacks used by the startup effect.
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError("");
    try {
      const next = await operation();
      setStatus((current) => acceptStatus(current, next));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }, []);

  const check = useCallback((manual = true) => run(() => appUpdater.check(manual)), [run]);

  return { status, pending, error, setError, run, check, beforeInstallRef };
}

type UpdaterValue = ReturnType<typeof useAppUpdaterState>;

const UpdaterContext = createContext<UpdaterValue | null>(null);

export function AppUpdaterProvider({ children }: { children: ReactNode }) {
  const value = useAppUpdaterState();
  // 設定画面はダウンロードの進捗を購読せず、保存状態だけを画面間で共有する。
  const settingsSave = useRef<PendingSettingsSave | null>(null);
  return createElement(SettingsSaveContext.Provider, { value: settingsSave },
    createElement(UpdaterContext.Provider, { value }, children));
}

export function useAppUpdater(): UpdaterValue {
  const value = useContext(UpdaterContext);
  if (!value) throw new Error("AppUpdaterProvider が見つかりません");
  return value;
}

export function useStartupUpdateCheck(enabled: boolean) {
  const { status, check } = useAppUpdater();
  const checked = useRef(false);
  useEffect(() => {
    if (isStore() || !enabled || !isTauri() || checked.current || status?.phase !== "idle") return;
    checked.current = true;
    void check(false);
  }, [enabled, status?.phase, check]);
}
