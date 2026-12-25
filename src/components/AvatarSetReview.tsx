import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, isTauri } from "../api";
import type { AvatarSetDraft, AvatarSetSelection, SetController, SetTool } from "../assetSetTypes";
import { matchesSearchTokens, searchTokens } from "../searchUtils";
import { Thumb, errorText } from "../ui";
import { projectDetailHref } from "../unityProjects";
import { SetDialogFrame } from "./SetDialogFrame";
import "../avatarSetReview.css";

const PENDING_EVENT = "avatar-set-pending";
const GENERIC = "__generic__";
const PAGE = 40;
const BLOCKER = 'dialog[open], [aria-modal="true"], .preview-overlay, .setup-screen';
type Candidate = AvatarSetDraft["items"][number];

// Unity sends only a wake-up event. Fetch the complete list after subscribing, so
// requests that arrived while the main window was loading are also recovered.
export function useAvatarSetInbox(fail: (message: string) => void, blocked: boolean) {
  const [drafts, setDrafts] = useState<AvatarSetDraft[]>([]);
  const [readyId, setReadyId] = useState("");
  const [preferred, prefer] = useState("");
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const pending = await api.pendingAvatarSets();
      if (request !== revision.current) return;
      prefer(id => id && pending.some(d => d.id === id) ? id : "");
      setDrafts(previous => {
        // Keep the active review first, including its original selection and name.
        const byId = new Map(pending.map(d => [d.id, d]));
        const retained = previous.filter(d => byId.delete(d.id));
        if (!byId.size && retained.length === previous.length) return previous;
        return [...retained, ...byId.values()];
      });
      return pending;
    } catch (e) {
      if (request === revision.current) {
        prefer("");
        fail(errorText(e));
      }
    }
  }, [fail]);

  useEffect(() => {
    let live = true;
    let stop: (() => void) | undefined;
    const wake = () => { if (live) void refresh(); };
    if (isTauri()) {
      void import("@tauri-apps/api/event").then(({ listen }) => listen(PENDING_EVENT, wake)).then(unlisten => {
        if (live) stop = unlisten;
        else unlisten();
      }).catch(e => { if (live) fail(errorText(e)); }).finally(wake);
    } else {
      window.addEventListener(PENDING_EVENT, wake);
      wake();
    }
    window.addEventListener("focus", wake);
    return () => {
      live = false;
      revision.current++;
      stop?.();
      window.removeEventListener("focus", wake);
      window.removeEventListener(PENDING_EVENT, wake);
    };
  }, [fail, refresh]);

  // A request from the editor might have arrived while the user was picking a
  // saved avatar. Open exactly the draft they just asked for before that queue.
  const prepared = (id: string) => {
    prefer(id);
    void refresh();
  };
  const first = preferred ? drafts.find(d => d.id === preferred) : drafts[0];
  useEffect(() => {
    if (!first || blocked) return;
    if (!document.querySelector(BLOCKER)) {
      setReadyId(first.id);
      return;
    }
    // Do not take focus from a Unity import, setup, or another set dialog.
    const observer = new window.MutationObserver(() => {
      if (document.querySelector(BLOCKER)) return;
      observer.disconnect();
      setReadyId(first.id);
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "aria-modal"] });
    return () => observer.disconnect();
  }, [first, blocked]);

  const done = (id: string, dismissError?: string) => {
    revision.current++;
    prefer("");
    setDrafts(previous => previous.filter(d => d.id !== id));
    // A failed dismissal should not trap the user in a re-opening modal.
    if (dismissError) return fail(dismissError);
    void refresh();
  };
  const checkFailure = async (message: string) => {
    const pending = await refresh();
    // An expired review disappears, so surface its error outside the dialog.
    if (pending && !pending.some(d => d.id === readyId)) fail(message);
  };
  return { draft: first?.id === readyId ? first : null, waiting: drafts.length - 1, done, checkFailure, prepared };
}

export function toolRelation(tool: SetTool): string {
  switch (tool.relation) {
    case "both": return "この子向けの設定と出力があります";
    case "target": return "この子向けの設定があります。出力は未確認です";
    case "output": return "同じ出力を参照しています。この子向けの設定は未確認です";
  }
}

function CandidateList({ rows, items, selected, toggle, body = false }: {
  rows: Candidate[];
  items: SetController["items"];
  selected: ReadonlySet<string>;
  toggle: (id: string) => void;
  body?: boolean;
}) {
  const [limit, show] = useState(PAGE);
  return <>
    <ul className="avatar-set-candidates">
      {rows.slice(0, limit).map(row => {
        const item = items[row.boothId];
        const title = row.title;
        return <li key={row.boothId}>
          <label className="avatar-set-choice">
            <input type="checkbox" checked={selected.has(row.boothId)} onChange={() => toggle(row.boothId)}
              aria-label={body ? "本体の商品も含める " + title : title} />
            <Thumb path={item?.thumbnailPath ?? null} url={item?.thumbnailUrl ?? null} name={title} small />
            <span className="avatar-set-description">
              <strong>{body && "本体の商品も含める　"}{title}</strong>
              <span className="meta">{row.reason}</span>
              <span className="avatar-set-files">
                {row.files.map(file => <span className="badge" key={file}>{file}</span>)}
                {(row.fileHint || !row.files.length) && <span className="meta">{row.fileHint || "ファイル指定なし"}</span>}
              </span>
            </span>
          </label>
          {row.evidence.length > 0 && <details className="avatar-set-evidence">
            <summary>見つけた場所</summary>
            <ul>{row.evidence.map((text, index) => <li key={index}>{text}</li>)}</ul>
          </details>}
        </li>;
      })}
    </ul>
    {limit < rows.length && <button type="button" className="button secondary" onClick={() => show(limit + PAGE)}>
      さらに表示 <span className="label-detail">残り {rows.length - limit} 点</span>
    </button>}
  </>;
}

function MatchDetails({ draft, onRescan }: { draft: AvatarSetDraft; onRescan: () => void }) {
  if (draft.items.length && !draft.unmatched && !draft.warnings.length) return null;
  const kinds = draft.unmatchedByKind;
  const describe = (rows: Array<[keyof NonNullable<typeof kinds>, string]>) =>
    rows.filter(([key]) => kinds?.[key]).map(([key, label]) => `${label} ${kinds?.[key]}件`).join("、");
  const assets = describe([["prefab", "Prefab"], ["mesh", "メッシュ"], ["material", "マテリアル"], ["texture", "テクスチャ"]]);
  const animation = describe([["clip", "アニメーションクリップ"], ["controller", "コントローラー"]]);
  return <details className="avatar-set-notice" open={!draft.items.length}>
    <summary>商品が見つからないとき</summary>
    {draft.unmatched > 0 && <>
      <p>所持商品と照合できなかった素材を、重複を除いて表示しています。</p>
      {assets && <p><strong>モデル・素材</strong>　{assets}</p>}
      {animation && <p><strong>動き・表情</strong>　{animation}</p>}
      {!assets && !animation && <p>素材 {draft.unmatched}件</p>}
      {animation && <p className="meta">1つのギミックや表情ツールから、多数のアニメーションが作られることがあります。</p>}
    </>}
    <p>{draft.items.length > 0 && "選んだ商品だけで作成できます。"}探している商品がない場合は「導入済みアセット」で「再スキャン」を押し、
      {draft.savedSource ? "「アバターからセット作成」からもう一度選んでください。" : "Unity からもう一度アバターを選んでください。"}</p>
    <button type="button" className="button secondary" onClick={onRescan}>確認を閉じて導入済みアセットへ</button>
  </details>;
}

function toggled(previous: Set<string>, id: string) {
  const next = new Set(previous);
  if (!next.delete(id)) next.add(id);
  return next;
}

export function AvatarSetReview({ draft, waiting, avatars, items, save, onDone, onFailure }: {
  draft: AvatarSetDraft;
  waiting: number;
  avatars: SetController["avatars"];
  items: SetController["items"];
  save: (selection: AvatarSetSelection) => Promise<string>;
  onDone: (id: string, dismissError?: string) => void;
  onFailure: (message: string) => void;
}) {
  const [name, setName] = useState(draft.name);
  const [target, setTarget] = useState(draft.avatarId ?? "");
  const [chosen, choose] = useState(() => new Set(draft.items.filter(row => row.selected && !row.body).map(row => row.boothId)));
  const [tools, record] = useState(() => new Set(draft.tools.filter(t => t.relation === "both").map(t => t.kind)));
  const [query, search] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"creating" | "closing" | null>(null);
  const submitting = useRef(false);
  const { body, recommended, other } = useMemo(() => ({
    body: draft.items.filter(row => row.body),
    recommended: draft.items.filter(row => !row.body && row.selected),
    other: draft.items.filter(row => !row.body && !row.selected),
  }), [draft]);
  const matches = useMemo(() => {
    const tokens = searchTokens(query);
    return tokens.length
      ? draft.items.filter(row => !row.body && matchesSearchTokens([row.title, row.boothId, ...row.files].join(" "), tokens))
      : null;
  }, [draft, query]);
  const hidden = matches ? chosen.size - [...matches, ...body].filter(row => chosen.has(row.boothId)).length : 0;
  const hasTarget = target === GENERIC || avatars.some(a => a.id === target);
  const canSave = !busy && hasTarget && name.trim() !== "" && chosen.size > 0;
  const list = { items, selected: chosen, toggle: (id: string) => choose(previous => toggled(previous, id)) };

  async function finish(create: boolean, project = false) {
    if (submitting.current || (create && !canSave)) return;
    submitting.current = true;
    setBusy(create ? "creating" : "closing");
    try {
      if (create) {
        const id = await save({
          id: draft.id, name: name.trim(), avatarId: target === GENERIC ? null : target,
          boothIds: draft.items.filter(item => chosen.has(item.boothId)).map(item => item.boothId),
          toolKinds: [...tools],
        });
        location.hash = "#/sets/" + encodeURIComponent(id);
      } else {
        await api.dismissAvatarSet(draft.id);
        if (project) location.hash = projectDetailHref(draft.projectId, "assets");
      }
      onDone(draft.id);
    } catch (e) {
      const message = errorText(e);
      if (!create) return onDone(draft.id, message);
      submitting.current = false;
      setBusy(null);
      setError(message);
      onFailure(message);
    }
  }
  const close = () => void finish(false);
  return <SetDialogFrame title={draft.savedSource ? "保存済みアバターからマイセットを作る" : "Unity からマイセットを作る"}
    className="avatar-set-review" onClose={close}>
    <p className="avatar-set-source meta">
      {draft.projectName}　/　{draft.name}
      {waiting > 0 && <span className="badge">ほかに {waiting}件の確認待ち</span>}
      {draft.savedSource && <span className="avatar-set-saved-source" title={draft.savedSource}>{draft.savedSource}</span>}
    </p>
    <div className="avatar-set-body">
      <fieldset disabled={!!busy}>
        <div className="avatar-set-fields">
          <label className="field"><span>セット名</span>
            <input maxLength={120} required value={name} onChange={e => setName(e.target.value)} />
          </label>
          <label className="field"><span>対象アバター</span>
            <select className="select-control" required value={hasTarget ? target : ""} onChange={e => setTarget(e.target.value)}>
              <option value="" disabled>対象を選んでください</option>
              <option value={GENERIC}>汎用</option>
              {avatars.map(a => <option value={a.id} key={a.id}>{a.displayName}</option>)}
            </select>
          </label>
        </div>
        {body.length > 0 && <CandidateList {...list} rows={body} body />}
        {(draft.warnings.length > 0 || !draft.items.length) && <div className="avatar-set-notice">
          {draft.warnings.map((text, index) => <p key={index} className="warn-text">{text}</p>)}
          {!draft.items.length && <p>所持商品を特定できませんでした。</p>}
        </div>}
        {recommended.length + other.length > 12 && <input type="search" aria-label="候補を検索"
          placeholder="商品名・ファイル名で検索" value={query} onChange={e => search(e.target.value)} />}
        {matches ? <>
          <h3>検索結果 <span className="count">{matches.length}点</span></h3>
          {hidden > 0 && <p className="meta">検索結果のほかに {hidden}点を選択しています。</p>}
          <CandidateList key={query} {...list} rows={matches} />
        </> : <>
          {recommended.length > 0 && <>
            <h3>確認できた商品 <span className="count">{recommended.length}点</span></h3>
            <CandidateList {...list} rows={recommended} />
          </>}
          {other.length > 0 && <details className="avatar-set-extra" open={!recommended.length}>
            <summary>ほかの候補 <span className="count">{other.length}点</span></summary>
            <CandidateList {...list} rows={other} />
          </details>}
        </>}
        {draft.tools.length > 0 && <details className="avatar-set-extra">
          <summary>使用ツール <span className="count">{tools.size} / {draft.tools.length}件を記録</span></summary>
          <p className="meta">商品とは別に記録します。Unity への一括 Import には含めません。</p>
          {draft.tools.map(tool => <label key={tool.kind} className="avatar-set-choice">
            <input type="checkbox" checked={tools.has(tool.kind)} onChange={() => record(previous => toggled(previous, tool.kind))} />
            <span className="avatar-set-description"><strong>{tool.name}</strong><span className="meta">{toolRelation(tool)}</span></span>
          </label>)}
        </details>}
        <MatchDetails draft={draft} onRescan={() => void finish(false, true)} />
      </fieldset>
    </div>
    {error && <p className="error-text" role="alert">{error}</p>}
    <footer>
      <span className="meta" role="status">
        {!name.trim() ? "セット名を入力してください" : !hasTarget ? "対象または汎用を選んでください"
          : !chosen.size ? "商品を1点以上選んでください" : `商品 ${chosen.size}点・使用ツール ${tools.size}件`}
      </span>
      <button className="button secondary" disabled={!!busy} onClick={close}>キャンセル</button>
      <button className="button primary" disabled={!canSave} onClick={() => void finish(true)}>
        {busy === "creating" ? "作成しています…" : `${chosen.size}商品で作成`}
      </button>
    </footer>
  </SetDialogFrame>;
}
