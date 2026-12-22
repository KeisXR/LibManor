import { useEffect, useState } from "react";
import { api, isTauri } from "../api";
import { errorText } from "../ui";

export type RepairTarget = {
  storePath: string;
  exportId: string;
  destination: string;
  registrationFailed?: boolean;
};

export function useRestoreTargets(stores: (string | null | undefined)[]) {
  const [targets, setTargets] = useState<RepairTarget[]>([]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const key = JSON.stringify([...new Set(stores.filter(Boolean))]);
  useEffect(() => {
    let current = true;
    setTargets([]);
    setError("");
    if (!isTauri()) return;
    const paths: string[] = JSON.parse(key);
    void Promise.all(paths.map(async (storePath) => {
      try {
        const rows = await api.localHistoryRestoreTargets(storePath);
        return (rows ?? []).map((row) => ({ ...row, storePath }));
      } catch (err) {
        if (current) setError("VPM 取得先を確認できません。" + errorText(err));
        return [];
      }
    })).then((results) => {
      if (current) setTargets(results.flat());
    });
    return () => { current = false; };
  }, [key, revision]);

  function refresh() { setRevision((v) => v + 1); }
  function remove(id: string) { setTargets((prev) => prev.filter((t) => t.exportId !== id)); }
  return { targets, refresh, remove, error };
}
