import { useEffect, useRef, useState, type FormEvent } from "react";
import { useOptionalShell } from "../../App";
import { api } from "../../api";
import type { ProjectSyncEngineSettings as Settings } from "../../projectSyncProjects";
import { errorText } from "../../ui";

interface Draft {
  debounce: string;
  pull: string;
  retry: string;
  cloneRoot: string;
  unityPath: string;
}

function draftOf(settings: Settings): Draft {
  return {
    debounce: String(settings.debounce_seconds),
    pull: String(settings.pull_interval_seconds),
    retry: String(settings.retry_seconds),
    cloneRoot: settings.clone_root || "",
    unityPath: settings.unity_path || "",
  };
}

const NUMBERS: { key: "debounce" | "pull" | "retry"; label: string }[] = [
  { key: "debounce", label: "変更を待つ時間" },
  { key: "pull", label: "取得の間隔" },
  { key: "retry", label: "失敗後の再試行" },
];

/** 秒の欄を整数に直す。空や整数でないときは、利用者に伝わる文を返す（何も送らない）。 */
function settingsSeconds(draft: Draft): { values: Record<"debounce" | "pull" | "retry", number> } | { error: string } {
  const values = { debounce: 0, pull: 0, retry: 0 };
  for (const { key, label } of NUMBERS) {
    const text = draft[key].trim();
    if (text === "") return { error: `「${label}」を秒数（整数）で入力してください。` };
    if (!/^\d+$/.test(text)) return { error: `「${label}」は 0 以上の整数（秒）で入力してください。` };
    values[key] = Number(text);
  }
  return { values };
}

/**
 * 同期エンジンの設定（同期エンジンの画面の「設定」から、自動起動を除いたもの）。値はエンジンの設定ファイルに入る。
 * 保存すると、動いている同期は新しい設定で始め直す。範囲外の数はエンジンの画面と同じ範囲に収める。
 * ほかの操作（行の操作・取り込み・clone）が動いている間は保存しない（`begin` が断る）。保存の間はそれらを止める。
 */
export function ProjectSyncEngineSettings({ disabled = false, begin, end }: {
  /** ほかの操作が動いている間は押せない。 */
  disabled?: boolean;
  /** 保存を始めてよいか（よければ、ほかの操作を止める）。 */
  begin?: () => boolean;
  /** 保存が終わった。 */
  end?: () => void;
} = {}) {
  const shell = useOptionalShell();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  // Enter を続けて押しても 1 回だけ保存する。
  const saving = useRef(false);
  const shellRef = useRef(shell);
  shellRef.current = shell;

  useEffect(() => {
    let live = true;
    api.projectSyncSettings().then(
      (next) => { if (live) { setSettings(next); setDraft(draftOf(next)); } },
      (err: unknown) => { if (live) shellRef.current?.fail(errorText(err)); },
    );
    return () => { live = false; };
  }, []);

  const update = (key: keyof Draft, value: string) => setDraft((current) => (current ? { ...current, [key]: value } : current));

  async function choose(key: "cloneRoot" | "unityPath") {
    try {
      const picked = key === "cloneRoot"
        ? await api.projectSyncChooseFolder("clone・コピー先の既定フォルダを選ぶ")
        : await api.projectSyncChooseUnity();
      if (picked) update(key, picked);
    } catch (err) {
      shell?.fail(errorText(err));
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings || !draft || saving.current || disabled) return;
    const seconds = settingsSeconds(draft);
    if ("error" in seconds) {
      shell?.fail(seconds.error);
      return;
    }
    if (begin && !begin()) return;
    saving.current = true;
    setBusy(true);
    try {
      const saved = await api.projectSyncSaveSettings({
        ...settings,
        debounce_seconds: seconds.values.debounce,
        pull_interval_seconds: seconds.values.pull,
        retry_seconds: seconds.values.retry,
        clone_root: draft.cloneRoot.trim(),
        unity_path: draft.unityPath.trim(),
      });
      setSettings(saved);
      setDraft(draftOf(saved));
      shell?.notify("設定を保存しました。");
    } catch (err) {
      shell?.fail(errorText(err));
    } finally {
      saving.current = false;
      setBusy(false);
      end?.();
    }
  }

  const locked = busy || disabled;

  return (
    <section className="settings-section" aria-labelledby="project-sync-settings-title" aria-busy={busy || undefined}>
      <header>
        <h2 id="project-sync-settings-title">同期の設定</h2>
        <p>同期エンジンの設定です。保存すると、動いている同期を新しい設定で始め直します。</p>
      </header>
      {draft && (
        <form className="project-sync-card" id="project-sync-settings" onSubmit={(event) => void save(event)}>
          <label className="field">
            <span>変更を待つ時間 <span className="label-detail">5〜3600 秒</span></span>
            <input id="project-sync-set-debounce" type="number" min={5} max={3600} required step={1} value={draft.debounce} disabled={locked} onChange={(event) => update("debounce", event.target.value)} />
          </label>
          <label className="field">
            <span>取得の間隔 <span className="label-detail">30〜86400 秒</span></span>
            <input id="project-sync-set-pull" type="number" min={30} max={86400} required step={1} value={draft.pull} disabled={locked} onChange={(event) => update("pull", event.target.value)} />
          </label>
          <label className="field">
            <span>失敗後の再試行 <span className="label-detail">10〜3600 秒</span></span>
            <input id="project-sync-set-retry" type="number" min={10} max={3600} required step={1} value={draft.retry} disabled={locked} onChange={(event) => update("retry", event.target.value)} />
          </label>
          <label className="field" htmlFor="project-sync-set-clone-root">
            <span>クローン・コピー先の既定フォルダ</span>
            <small className="meta">空欄の場合は ~/vcc-git-sync-projects を使用します。</small>
          </label>
          <div className="row-actions project-sync-inline">
            <input id="project-sync-set-clone-root" type="text" spellCheck={false} value={draft.cloneRoot} disabled={locked} onChange={(event) => update("cloneRoot", event.target.value)} />
            <button className="button secondary" type="button" disabled={locked} onClick={() => void choose("cloneRoot")}>選ぶ…</button>
          </div>
          <label className="field" htmlFor="project-sync-set-unity-path">
            <span>Unity の場所</span>
            <small className="meta">「同期してから Unity を開く」で使用します。空欄の場合は Unity Hub の標準フォルダで、プロジェクトと同じバージョンを探します。</small>
          </label>
          <div className="row-actions project-sync-inline">
            <input
              id="project-sync-set-unity-path"
              type="text"
              spellCheck={false}
              placeholder="Unity の実行ファイル、Unity.app、または Unity Hub のエディタのフォルダ"
              value={draft.unityPath}
              disabled={locked}
              onChange={(event) => update("unityPath", event.target.value)}
            />
            <button className="button secondary" type="button" disabled={locked} onClick={() => void choose("unityPath")}>選ぶ…</button>
          </div>
          <div>
            <button className="button primary" type="submit" id="project-sync-settings-save" disabled={locked}>
              {busy ? "保存しています…" : "設定を保存"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
