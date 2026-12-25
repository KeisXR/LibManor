import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { SavedAvatar, SetController } from "../assetSetTypes";
import { getRecentSavedAvatars } from "../projectAvatars";
import { matchesSearchTokens, searchTokens } from "../searchUtils";
import type { UnityProject } from "../types";
import { errorText } from "../ui";
import { filterProjects, modifiedLabel, projectStateNote, resolveProjectThumb } from "../unityProjects";
import { SetDialogFrame } from "./SetDialogFrame";
import "../savedAvatarPicker.css";

const PAGE = 50;

// Each stage is mounted for one project only. Ignore late results after Back,
// reload or dismissal, including StrictMode's first pass.
function useList<T>(load: () => Promise<T>) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void Promise.resolve().then(async () => {
      if (!live) return;
      try {
        const result = await load();
        if (live) setValue(result);
      } catch (e) {
        if (live) setError(errorText(e));
      }
    });
    return () => { live = false; };
  }, [load]);
  return { value, error };
}

function LoadState({ error, hint, reload }: { error: string; hint: string; reload: () => void }) {
  return <div className="saved-picker-list saved-picker-state">
    {error ? <>
      <p role="alert" className="error-text">{error}</p>
      <button type="button" className="button secondary" onClick={reload}>もう一度読み込む</button>
    </> : <p role="status" className="meta">{hint}</p>}
  </div>;
}

function More({ remaining, show }: { remaining: number; show: () => void }) {
  return remaining > 0 ? <button type="button" className="button secondary saved-picker-more" onClick={show}>
    さらに表示 <span className="label-detail">残り {remaining} 件</span>
  </button> : null;
}

function ProjectPicker({ avatars, query, search, choose, reload, close }: {
  avatars: SetController["avatars"];
  query: string;
  search: (text: string) => void;
  choose: (project: UnityProject) => void;
  reload: () => void;
  close: () => void;
}) {
  const { value, error } = useList(api.unityProjects);
  const [limit, show] = useState(PAGE);
  const cards = useMemo(() => new Map(avatars.map(a => [a.id, a])), [avatars]);
  const rows = useMemo(() => filterProjects(value?.projects ?? [], query, false), [value, query]);
  return <>
    <p className="meta">保存済みのシーンや Prefab から選びます。Unity の起動やエディタ拡張の追加は不要です。</p>
    <input type="search" aria-label="プロジェクトを検索" placeholder="プロジェクト名・フォルダ・アバター名で検索"
      value={query} onChange={e => { search(e.target.value); show(PAGE); }} />
    {!value ? <LoadState error={error} hint="プロジェクトを読み込んでいます…" reload={reload} /> :
      <div className="saved-picker-list" key={query}>
        {rows.slice(0, limit).map(project => {
          const thumb = resolveProjectThumb(project, cards);
          const names = project.avatars.map(a => a.name).join("・");
          return <button type="button" className="saved-picker-row" key={project.id} disabled={project.state !== "ok"}
            title={project.path} onClick={() => choose(project)}>
            {thumb.src ? <img alt="" loading="lazy" src={thumb.src} /> :
              <span aria-hidden="true" className="saved-picker-icon">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d="M3 5h7l2 2h9v12H3z" strokeLinejoin="round" />
                </svg>
              </span>}
            <span className="saved-picker-name">
              <strong>{project.name}</strong>
              <span className="meta">{[names, project.path].filter(Boolean).join("　")}</span>
            </span>
            {project.state === "ok" ? <>
              <span className="meta">{modifiedLabel(project.modified)}</span>
              <span aria-hidden="true">›</span>
            </> : <span className="meta">{projectStateNote(project)}</span>}
          </button>;
        })}
        <More remaining={rows.length - limit} show={() => show(limit + PAGE)} />
        {!rows.length && <div className="saved-picker-state">
          {query.trim() ? <>
            <p>一致するプロジェクトはありません。</p>
            <button className="button secondary" onClick={() => search("")}>検索をクリア</button>
          </> : <>
            <p>表示できるプロジェクトがありません。</p>
            <a href="#/projects" className="button secondary" onClick={close}>プロジェクト一覧へ</a>
          </>}
        </div>}
      </div>}
    <footer>
      <span className="meta" role="status">{value && `${rows.length}件のプロジェクト`}</span>
      <button type="button" className="button secondary" onClick={close}>キャンセル</button>
    </footer>
  </>;
}

function groupSources(avatars: SavedAvatar[], query: string, kind: "all" | SavedAvatar["kind"]) {
  const groups = new Map<string, SavedAvatar[]>();
  const words = searchTokens(query);
  for (const avatar of avatars) {
    if (kind !== "all" && kind !== avatar.kind) continue;
    if (!matchesSearchTokens([avatar.name, avatar.source, avatar.active ? "" : "非表示"].join(" "), words)) continue;
    const rows = groups.get(avatar.source) ?? [];
    rows.push(avatar);
    groups.set(avatar.source, rows);
  }
  return [...groups.values()].sort((a, b) => Number(a[0].kind === "prefab") - Number(b[0].kind === "prefab"));
}

function AvatarPicker({ project, busy, cancelling, prepare, back, close, reload, error, reuseCached }: {
  project: UnityProject;
  busy: boolean;
  cancelling: boolean;
  prepare: (avatar: SavedAvatar) => void;
  back?: () => void;
  close: () => void;
  reload: () => void;
  error: string;
  reuseCached?: boolean;
}) {
  const load = useCallback(() => {
    if (reuseCached) {
      const cached = getRecentSavedAvatars(project.id, api.listSavedAvatars);
      if (cached) return cached;
    }
    return api.listSavedAvatars(project.id);
  }, [project.id, reuseCached]);
  const { value, error: loadError } = useList(load);
  const [query, search] = useState("");
  const [kind, setKind] = useState<"all" | SavedAvatar["kind"]>("all");
  const [chosen, choose] = useState<SavedAvatar | null>(null);
  const [limit, show] = useState(PAGE);
  const groups = useMemo(() => groupSources(value?.avatars ?? [], query, kind), [value, kind, query]);
  const count = groups.reduce((total, rows) => total + rows.length, 0);
  const sceneCount = value?.avatars.filter(a => a.kind === "scene").length ?? 0;
  const prefabCount = (value?.avatars.length ?? 0) - sceneCount;
  const filter = (text: string, source: typeof kind) => {
    search(text);
    setKind(source);
    choose(null);
    show(PAGE);
  };
  let left = limit;
  return <>
    <div className="saved-picker-head">
      <strong title={project.path}>{project.name}</strong>
      {value && <button type="button" disabled={busy} className="button secondary" onClick={reload}>再読み込み</button>}
    </div>
    <p className="meta">最後に保存した状態を確認します。編集中の未保存の変更は含まれません。</p>
    <div className="saved-picker-filter">
      <input type="search" aria-label="保存済みアバターを検索" placeholder="アバター名・シーン名・ファイル名で検索"
        value={query} disabled={busy} onChange={e => filter(e.target.value, kind)} />
      {sceneCount > 0 && prefabCount > 0 && <div className="segment-control" role="group" aria-label="保存場所">
        {(["all", "scene", "prefab"] as const).map(key =>
          <button key={key} type="button" className="segment-button" aria-pressed={key === kind}
            disabled={busy} onClick={() => filter(query, key)}>
            {key === "all" ? "すべて" : key === "scene" ? `シーン ${sceneCount}` : `Prefab ${prefabCount}`}
          </button>)}
      </div>}
    </div>
    {!value ? <LoadState error={loadError} hint="シーンと Prefab からアバターを探しています…" reload={reload} /> :
      <div className="saved-picker-list" key={kind + query}>
        {!!value.warnings.length && <details className="saved-picker-warnings" open={!value.avatars.length}>
          <summary className="warn-text">読み取り時の注意 <span className="label-detail">{value.warnings.length} 件</span></summary>
          {value.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
        </details>}
        {!value.avatars.length ? <div className="saved-picker-state">
          <p>保存済みのアバターが見つかりませんでした。</p>
          <p className="meta">Assets 内にアバターのあるシーンや Prefab が保存されているか確認してください。</p>
        </div> : !count ? <div className="saved-picker-state">
          <p>条件に一致するアバターはありません。</p>
          <button type="button" className="button secondary" onClick={() => filter("", "all")}>絞り込みを解除</button>
        </div> : groups.map(rows => {
          if (left <= 0) return null;
          const visible = rows.slice(0, left);
          left -= visible.length;
          const { kind, source } = rows[0];
          return <section key={source} className="saved-picker-group">
            <h3 title={source}>
              <span className="badge">{kind === "scene" ? "シーン" : "Prefab"}</span>
              <span>{source}</span>
              <span className="count">{rows.length}体</span>
            </h3>
            {visible.map(avatar => <button key={avatar.key} type="button" disabled={busy}
              className="saved-picker-row" aria-pressed={chosen?.key === avatar.key} onClick={() => choose(avatar)}>
              <span className="saved-picker-mark" aria-hidden="true" />
              <strong>{avatar.name}</strong>
              {!avatar.active && <span className="badge">非表示</span>}
            </button>)}
          </section>;
        })}
        <More remaining={count - limit} show={() => show(limit + PAGE)} />
      </div>}
    {error && <p role="alert" className="error-text">{error}</p>}
    <footer>
      {back && <button className="button secondary" type="button" disabled={busy} onClick={back}>プロジェクト選択へ</button>}
      <span className="meta" role="status" title={chosen?.source}>
        {cancelling ? "取り消しています…" : busy ? "所持商品と照合しています…" : chosen?.name ?? (value ? `${count}体` : "")}
      </span>
      <button className="button secondary" type="button" disabled={cancelling} onClick={close}>キャンセル</button>
      <button className="button primary" type="button" disabled={busy || !chosen} onClick={() => chosen && prepare(chosen)}>
        商品を確認
      </button>
    </footer>
  </>;
}

export function SavedAvatarPicker({ initialProject, avatars, close, onPrepared }: {
  initialProject?: UnityProject;
  avatars: SetController["avatars"];
  close: () => void;
  onPrepared: (id: string, cancelled: boolean) => Promise<void>;
}) {
  const [project, choose] = useState(initialProject);
  const [query, search] = useState("");
  const [pass, setPass] = useState(0);
  const [phase, setPhase] = useState<"preparing" | "cancelling" | null>(null);
  const [error, setError] = useState("");
  const operation = useRef<{ cancelled: boolean } | null>(null);
  const reload = () => { setError(""); setPass(p => p + 1); };
  const dismiss = () => {
    if (!operation.current) return close();
    // Keep the inbox blocked until we can discard this request's draft by ID.
    operation.current.cancelled = true;
    setPhase("cancelling");
  };
  const prepare = async (avatar: SavedAvatar) => {
    if (!project || operation.current) return;
    const request = { cancelled: false };
    operation.current = request;
    setPhase("preparing");
    setError("");
    try {
      const id = await api.prepareSavedAvatarSet(project.id, avatar.key);
      await onPrepared(id, request.cancelled);
    } catch (e) {
      if (request.cancelled) return close();
      operation.current = null;
      setPhase(null);
      setError(errorText(e));
    }
  };
  return <SetDialogFrame title={project ? "保存済みのアバターを選ぶ" : "プロジェクトを選ぶ"}
    onClose={dismiss} closeDisabled={phase === "cancelling"} className="saved-avatar-picker">
    {project
      ? <AvatarPicker key={pass} project={project} busy={!!phase} cancelling={phase === "cancelling"}
          prepare={prepare} error={error} close={dismiss} reuseCached={Boolean(initialProject) && pass === 0}
          reload={reload} back={initialProject ? undefined : () => { setError(""); choose(undefined); }} />
      : <ProjectPicker key={pass} avatars={avatars} query={query} search={search} choose={choose} reload={reload} close={dismiss} />}
  </SetDialogFrame>;
}
