import { useEffect, useRef, useState } from "react";
import { api, isTauri } from "../api";
import { errorText } from "../ui";

export type RepairTarget = Awaited<ReturnType<typeof api.localHistoryRestoreTargets>>[number] & {
  storePath: string;
};

export function useRestoreTargets(stores: (string | null | undefined)[]) {
  const [targets, setTargets] = useState<RepairTarget[]>([]);
  // A failed target may be omitted while Unity is open or its identity has
  // changed. Only fresh, validated rows can enable an install.
  const failed = useRef(new Map<string, RepairTarget>());
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const key = JSON.stringify([...new Set(stores.filter(Boolean))]);

  useEffect(() => {
    let current = true;
    setTargets([]);
    setError("");
    if (!isTauri()) return;
    const paths: string[] = JSON.parse(key);
    // An unrelated import can add/remove a store while a failed target is missing.
    for (const [id, target] of failed.current) {
      if (!paths.includes(target.storePath)) failed.current.delete(id);
    }
    void Promise.all(paths.map(async (storePath) => {
      try {
        const rows = await api.localHistoryRestoreTargets(storePath);
        return (rows ?? []).map((row) => ({ ...row, storePath }));
      } catch (err) {
        if (current) setError("VPM 取得先を確認できません。" + errorText(err));
        return [];
      }
    })).then((results) => {
      if (!current) return;
      const rows = results.flat();
      for (const row of rows) failed.current.delete(row.exportId);
      setTargets([...failed.current.values(), ...rows]);
    });
    return () => { current = false; };
  }, [key, revision]);

  function retainFailure(target: RepairTarget, message: string) {
    failed.current.set(target.exportId, { ...target, editorVersion: undefined, blockedReason: message });
    refresh();
  }
  function refresh() { setRevision((v) => v + 1); }
  function remove(id: string) {
    failed.current.delete(id);
    setTargets((prev) => prev.filter((t) => t.exportId !== id));
  }
  return { targets, refresh, retainFailure, remove, error };
}
