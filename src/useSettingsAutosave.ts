import { createContext, useContext, useEffect, useState, type RefObject } from "react";
import { api } from "./api";
import { createSettingsAutosave } from "./settingsAutosave";
import { clearRemoteProbeCache } from "./remoteProductProbe";
import type { Settings } from "./types";

type OnApplied = (settings: Settings, patch: Partial<Settings>) => void;

function createSession(onApplied: OnApplied) {
  const session = {
    onApplied,
    controller: createSettingsAutosave(
      (patch) => api.updateSettings(patch),
      (settings, patch) => {
        if (patch.remoteLibraryFolder !== undefined || patch.libraryFolder !== undefined) {
          clearRemoteProbeCache();
        }
        session.onApplied(settings, patch);
      },
    ),
  };
  return session;
}

export interface PendingSettingsSave {
  session: ReturnType<typeof createSession>;
  result: Promise<Settings | null>;
}

export const SettingsSaveContext = createContext<RefObject<PendingSettingsSave | null> | null>(null);

export function useSettingsAutosave(onApplied: OnApplied) {
  const settingsSaveRef = useContext(SettingsSaveContext);
  const [session] = useState(() => settingsSaveRef?.current?.session ?? createSession(onApplied));
  useEffect(() => { session.onApplied = onApplied; }, [session, onApplied]);
  const current = session.controller;
  const [state, setState] = useState(current.snapshot);
  useEffect(() => {
    // 戻った画面で未保存の下書きを引き継ぎ、以降はこの画面の flush で保存する。
    if (settingsSaveRef) settingsSaveRef.current = null;
    const unsubscribe = current.subscribe(setState);
    return () => {
      unsubscribe();
      const pending = { session, result: current.flush() };
      if (settingsSaveRef) settingsSaveRef.current = pending;
      // 保存に失敗したら、再起動を止めるために結果と下書きを残す。
      void pending.result.then(() => {
        if (settingsSaveRef?.current === pending) settingsSaveRef.current = null;
      }, () => {});
    };
  }, [current, session, settingsSaveRef]);
  return {
    ...state,
    hydrate: current.hydrate,
    ticket: current.ticket,
    change: current.change,
    flush: current.flush,
  };
}
