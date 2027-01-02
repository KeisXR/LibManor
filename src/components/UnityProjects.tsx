import { useCallback, useEffect, useRef, useState } from "react";
import { api, onUnityIndexChanged, onUnityProjectsChanged } from "../api";
import { useShell } from "../App";
import { confirmAction } from "../confirm";
import { productName, unityProductName } from "../desktopProduct";
import type { UnityProject, UnityProjectList } from "../types";
import { errorText } from "../ui";
import { canOpenProject, linkableProjects, markProjectId, projectDetailHref, projectStateNote } from "../unityProjects";

/** プロジェクトの一覧を読む。変更系の呼び出しは新しい一覧を返すので、それを `apply` で受ける。 */
export function useUnityProjects() {
  const [list, setList] = useState<UnityProjectList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const reload = useCallback(() => {
    const mine = ++generation.current;
    setLoading(true);
    api.unityProjects().then(
      (value) => {
        if (mine !== generation.current) return;
        setList(value);
        setError(null);
        setLoading(false);
      },
      (err: unknown) => {
        if (mine !== generation.current) return;
        setError(errorText(err));
        setLoading(false);
      },
    );
  }, []);
  useEffect(reload, [reload]);
  useEffect(() => {
    const stopProjects = onUnityProjectsChanged(reload);
    const stopIndex = onUnityIndexChanged(reload);
    return () => {
      stopProjects();
      stopIndex();
    };
  }, [reload]);
  const apply = useCallback((value: UnityProjectList) => {
    generation.current += 1;
    setList(value);
    setError(null);
    setLoading(false);
  }, []);
  return { list, loading, error, reload, apply };
}

/** 「開く」。版の合う Unity で開き、開いていれば知らせるだけ。 */
export function useOpenUnityProject() {
  const { notify, fail } = useShell();
  const [opening, setOpening] = useState<string | null>(null);
  const open = useCallback(
    async (project: UnityProject) => {
      setOpening(project.id);
      try {
        const result = await api.openUnityProject(project.id);
        notify(
          result.alreadyOpen
            ? `${project.name} はすでに Unity で開いています`
            : `${project.name} を Unity で開いています。起動には少し時間がかかります`,
        );
      } catch (err) {
        fail(errorText(err));
      } finally {
        setOpening(null);
      }
    },
    [notify, fail],
  );
  return { open, opening };
}

/**
 * アバター詳細の「Unity プロジェクト」。結び付けたプロジェクトを開き、結び付けを足し外しする。
 * 商品カードの「導入済み」の印は、結び付けたプロジェクトのうち 1 つ（`markId`）について出す。
 * 2 つ以上あるときは、ここで選ぶ（選択は画面の中だけで、保存しない）。
 */
export function AvatarUnityProjects({
  avatarId,
  markId,
  onMark,
}: {
  avatarId: string;
  markId: string | null;
  onMark: (projectId: string | null) => void;
}) {
  const { fail, notify } = useShell();
  const { list, apply } = useUnityProjects();
  const { open, opening } = useOpenUnityProject();
  const [busy, setBusy] = useState(false);
  const linked = list ? list.projects.filter((project) => project.avatars.some((avatar) => avatar.id === avatarId)) : [];
  const wanted = list ? markProjectId(linked, markId) : markId;
  useEffect(() => {
    if (wanted !== markId) onMark(wanted);
  }, [wanted, markId, onMark]);
  if (!list) return null;
  const candidates = linkableProjects(list.projects, avatarId);
  if (linked.length === 0 && candidates.length === 0) return null;

  const link = async (projectId: string, linkedNow: boolean, projectName?: string, restored = false) => {
    setBusy(true);
    try {
      apply(await api.linkUnityProjectAvatar(projectId, avatarId, linkedNow));
      if (!linkedNow && projectName) {
        notify(`「${projectName}」の結び付けを外しました`, () => {
          void link(projectId, true, projectName, true);
        });
      } else if (restored && projectName) {
        notify(`「${projectName}」の結び付けを元に戻しました`);
      }
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="avatar-projects" aria-label="Unity プロジェクト">
      <span className="avatar-projects-label">Unity プロジェクト</span>
      {linked.map((project) => {
        const note = projectStateNote(project);
        return (
          <span className="avatar-project" key={project.id}>
            <span className="avatar-project-name" title={project.path}>{project.name}</span>
            {note && project.running !== "open" && <span className="meta">{note}</span>}
            <button
              className="button secondary"
              type="button"
              disabled={!canOpenProject(project) || opening === project.id}
              onClick={() => void open(project)}
            >
              {project.running === "open" ? "開いています" : "開く"}
            </button>
            {project.state === "ok" && (
              <button className="button secondary" type="button" onClick={() => (window.location.hash = projectDetailHref(project.id))}>
                中身を見る
              </button>
            )}
            <button
              className="icon-button"
              type="button"
              aria-label={`${project.name} の結び付けを外す`}
              title="結び付けを外す"
              disabled={busy}
              onClick={() => void link(project.id, false, project.name)}
            >
              ×
            </button>
          </span>
        );
      })}
      {candidates.length > 0 && (
        <select
          className="avatar-project-add"
          aria-label="プロジェクトを結び付ける"
          value=""
          disabled={busy}
          onChange={(event) => {
            if (event.target.value) void link(event.target.value, true);
          }}
        >
          <option value="">{linked.length === 0 ? "プロジェクトを結び付ける…" : "ほかのプロジェクトも結び付ける…"}</option>
          {candidates.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
              {project.avatars.length > 0 ? `（${project.avatars.map((avatar) => avatar.name).join("・")}）` : ""}
            </option>
          ))}
        </select>
      )}
      {linked.length >= 2 && (
        <label className="avatar-project-mark">
          <span className="meta">「導入済み」の印:</span>
          <select value={wanted ?? ""} onChange={(event) => onMark(event.target.value || null)}>
            {linked.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

/** 既存の参照の変更は一覧のメニューと詳細画面から、確認した 1 件に限る。 */
export async function repairUnityBridge(
  project: UnityProject,
  apply: (next: UnityProjectList) => void,
  notify: (message: string) => void,
) {
  if (!project.bridgeNeedsRepair || project.state !== "ok") return;
  const confirmed = await confirmAction(
    `「${project.name}」の Packages/manifest.json で、${productName} の Unity エディタ拡張の参照先だけをこの PC の同梱版に変更します。\n\n` +
      "「Unity の中から使う」をオンにします。このプロジェクトを別の PC で使うときは、そちらでも参照先の再設定が必要です。\n\n参照を修復しますか？",
  );
  if (!confirmed) return;
  apply(await api.installUnityBridgeToProject(project.id, true));
  notify(`${project.name} の Unity 拡張の参照を修復しました`);
}

/** 一覧では未導入のプロジェクトに追加できる。詳細では既存の参照の修復も案内する。 */
export function UnityBridgePrompt({
  scope,
  projects,
  installedCount = 0,
  onInstalled,
  onDismiss,
}: {
  scope: "list" | "project";
  /** 未導入のプロジェクトの一覧。詳細では修復対象の 1 件も渡せる。 */
  projects: UnityProject[];
  /** 一覧全体ですでに導入済みのプロジェクト数（文言の出し分けに使う）。 */
  installedCount?: number;
  onInstalled: (next: UnityProjectList) => void;
  onDismiss?: () => void;
}) {
  const { notify, fail } = useShell();
  const [selectedId, setSelectedId] = useState(projects[0]?.id ?? "");
  const [busy, setBusy] = useState<"one" | "all" | null>(null);

  useEffect(() => {
    if (!projects.some((project) => project.id === selectedId)) {
      setSelectedId(projects[0]?.id ?? "");
    }
  }, [projects, selectedId]);

  const target = projects.find((project) => project.id === selectedId) ?? projects[0];
  if (!target) return null;
  const repair = scope === "project" && target.bridgeNeedsRepair;

  const installOne = async () => {
    if (
      !repair &&
      !(await confirmAction(
        `「${target.name}」の Packages/manifest.json に ${productName} の Unity エディタ拡張を追加します。続けますか？`,
      ))
    ) {
      return;
    }
    setBusy("one");
    try {
      if (repair) {
        await repairUnityBridge(target, onInstalled, notify);
        return;
      }
      const next = await api.installUnityBridgeToProject(target.id);
      onInstalled(next);
      notify(`${target.name} に Unity エディタ拡張を追加しました。Unity を開くと「Tools > ${unityProductName()}」が使えます`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const installAll = async () => {
    if (
      !(await confirmAction(
        `未導入の ${projects.length} 件のプロジェクトの Packages/manifest.json に ${productName} の Unity エディタ拡張を追加します。続けますか？`,
      ))
    ) {
      return;
    }
    setBusy("all");
    try {
      const result = await api.installUnityBridgeToAllProjects();
      onInstalled(result.list);
      if (result.failed.length > 0) {
        const names = result.failed.map((item) => item.name).join("・");
        fail(
          result.added > 0
            ? `${result.added} 件に追加しましたが、${result.failed.length} 件（${names}）には追加できませんでした`
            : `${result.failed.length} 件（${names}）に追加できませんでした: ${result.failed[0].error}`,
        );
      } else if (result.added > 0) {
        notify(`${result.added} 件のプロジェクトに Unity エディタ拡張を追加しました`);
      }
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const oneLabel = repair
    ? "Unity 拡張の参照を修復"
    : scope === "list" ? `「${target.name}」に追加` : "このプロジェクトに追加";
  const busyLabel = repair ? "修復しています…" : "追加しています…";
  const text = repair
    ? `このプロジェクトは、別の環境の Unity エディタ拡張を参照しています。この PC の ${productName} に合わせて参照先を変更できます。`
    : scope === "project"
      ? `このプロジェクトには ${productName} の Unity エディタ拡張が入っていません。追加すると、Unity の中からアセットの確認・取り込みや、サムネイルの撮影・自動取得ができます。`
      : installedCount > 0
        ? `まだ Unity エディタ拡張が入っていないプロジェクトが ${projects.length} 件あります。1 件ずつ選んで追加するか、まとめてすべてに追加できます。`
        : `${productName} の Unity エディタ拡張を追加すると、Unity の中からアセットの取り込みや、シーンのサムネイル撮影・アップロード時の自動取得ができます。`;

  return (
    <div className="project-bridge-banner" role="region" aria-label={repair ? "Unity 拡張の参照切れ" : "Unity エディタ拡張の導入案内"}>
      <p className="note-strong">{text}</p>
      <div className="project-bridge-banner-actions">
        {scope === "list" && projects.length > 1 ? (
          <>
            <div className="project-bridge-pick-group">
              <select
                className="project-bridge-select"
                aria-label="Unity エディタ拡張を追加するプロジェクト"
                value={target.id}
                disabled={busy !== null}
                onChange={(event) => setSelectedId(event.target.value)}
              >
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
              <button className="button secondary" type="button" disabled={busy !== null} onClick={() => void installOne()}>
                {busy === "one" ? "追加しています…" : "選んで追加"}
              </button>
            </div>
            <button className="button primary" type="button" disabled={busy !== null} onClick={() => void installAll()}>
              {busy === "all" ? "追加しています…" : <>すべてに追加 <span className="label-detail">{projects.length} 件</span></>}
            </button>
          </>
        ) : (
          <button className="button primary" type="button" disabled={busy !== null} onClick={() => void installOne()}>
            {busy === "one" ? busyLabel : oneLabel}
          </button>
        )}
        {onDismiss && (
          <button className="button secondary" type="button" disabled={busy !== null} onClick={onDismiss}>
            閉じる
          </button>
        )}
      </div>
    </div>
  );
}
