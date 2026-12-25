import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useShell } from "./App";
import { api } from "./api";
import { extractSetMetadata } from "./assetSetImport";
import { mediaSrc } from "./media";
import { errorText } from "./ui";
import { SetDialogFrame } from "./components/SetDialogFrame";
import { AvatarSetReview, useAvatarSetInbox } from "./components/AvatarSetReview";
import { SavedAvatarPicker } from "./components/SavedAvatarPicker";
import { comparePinnedSets } from "./assetSetPanel";
import { confirmAction } from "./confirm";
import type { AssetSet, SetAction, SetController, SetDiff, SetEntry, SetMutation, SetTarget } from "./assetSetTypes";
import type { ItemView, UnityProject } from "./types";

const Context = createContext<SetController | null>(null);
const UndoContext = createContext<{ title: string; run: () => void } | null>(null);
export const useAssetSets = () => useContext(Context);

function entriesOf(set: AssetSet) {
  return [...set.entries, ...set.folders.flatMap(f => f.entries)];
}

export function SetCover({ set, size, className = "" }: { set: AssetSet; size?: number; className?: string }) {
  const items = useAssetSets()?.items;
  const cover = mediaSrc(set.coverPath, null);
  const images = new Set<string>();
  if (cover) images.add(cover);
  else for (const entry of entriesOf(set)) {
    const item = items?.[entry.boothId];
    const src = item && mediaSrc(item.thumbnailPath, item.thumbnailUrl);
    if (src) images.add(src);
    if (images.size === 4) break;
  }
  return <span className={`set-mosaic tiles-${images.size} ${className}`} aria-hidden="true"
    style={size ? { width: size, height: size } : undefined}>
    {images.size ? Array.from(images, src => <img key={src} loading="lazy" src={src} alt="" />)
      : <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M3 5h7l2 2h9v12H3z" /></svg>}
  </span>;
}

type DialogState =
  | { kind: "form"; setId?: string; avatarId?: string; item?: ItemView }
  | { kind: "choose"; item: ItemView }
  | { kind: "renameFolder"; setId: string; folderId: string }
  | { kind: "sync"; setId: string; folderId: string };

export function AssetSetsProvider({ children }: { children: ReactNode }) {
  const { revision, notify, fail, openSetInUnity } = useShell();
  const [sets, setSets] = useState<AssetSet[]>([]);
  const [items, setItems] = useState<SetController["items"]>({});
  const [avatars, setAvatars] = useState<SetController["avatars"]>([]);
  const [editing, start] = useState<SetTarget | null>(null);
  const [undo, setUndo] = useState<{ title: string; run: () => void } | null>(null);
  const [dialog, show] = useState<DialogState | { kind: "saved"; project?: UnityProject } | null>(null);
  const { draft, waiting, done, checkFailure, prepared } = useAvatarSetInbox(fail, dialog !== null);
  const queue = useRef(Promise.resolve());
  const loaded = useRef(new Set<string>());
  const generation = useRef(0);

  useEffect(() => {
    let live = true;
    queue.current = queue.current.then(async () => {
      if (!live) return;
      const initial = await api.assetSets();
      if (live) setSets([...initial].sort(comparePinnedSets));
    }).catch(e => { if (live) fail(errorText(e)); });
    return () => { live = false; };
  }, [fail]);

  useEffect(() => {
    let live = true;
    loaded.current.clear();
    setItems({});
    void api.avatars().then(value => { if (live) setAvatars(value); })
      .catch(e => { if (live) fail(errorText(e)); });
    return () => { live = false; generation.current++; };
  }, [revision, fail]);

  // Only fetch new references. Reordering, pinning or editing a file selection needs no snapshot.
  useEffect(() => {
    const current = generation.current;
    const missing = new Set<string>();
    for (const { boothId } of draft?.items ?? []) {
      if (!loaded.current.has(boothId)) missing.add(boothId);
    }
    for (const s of sets) for (const { boothId } of entriesOf(s)) {
      if (!loaded.current.has(boothId)) missing.add(boothId);
    }
    if (!missing.size) return;
    missing.forEach(id => loaded.current.add(id));
    void api.assetSetItems([...missing]).then(rows => {
      if (generation.current !== current) return;
      setItems(previous => ({ ...previous, ...Object.fromEntries(rows.map(row => [row.boothId, row])) }));
    }).catch(e => {
      if (generation.current !== current) return;
      missing.forEach(id => loaded.current.delete(id));
      fail(errorText(e));
    });
  }, [revision, sets, draft, fail]);

  const mutate = useCallback((run: () => Promise<SetMutation>, clearUndo: boolean) => {
    const result = queue.current.then(async () => {
      const { id, changed, deleted } = await run();
      if (clearUndo) setUndo(null);
      const updates = new Map(changed.map(set => [set.id, set]));
      setSets(previous => [...changed, ...previous.filter(s => s.id !== deleted && !updates.has(s.id))]
        .sort(comparePinnedSets));
      start(target => {
        if (!target || target.setId === deleted) return null;
        const set = updates.get(target.setId);
        return set && target.folderId && !set.folders.some(f => f.id === target.folderId) ? null : target;
      });
      return id;
    });
    queue.current = result.then(() => {}, () => {});
    return result;
  }, []);

  const dispatch = useCallback((action: SetAction) =>
    mutate(() => api.changeAssetSet(action), action.type !== "touch")
      .catch(e => { fail(errorText(e)); return null; }), [mutate, fail]);

  const controller = useMemo<SetController>(() => {
    function feedback(target: SetTarget, title: string, inverse: SetAction) {
      const run = () => { void dispatch(inverse); };
      if (editing?.setId === target.setId && editing.folderId === target.folderId) {
        setUndo({ title, run });
      } else {
        notify(title, { label: "元に戻す", run });
      }
    }

    function destination(target: SetTarget) {
      const set = sets.find(s => s.id === target.setId);
      return target.folderId ? set?.folders.find(f => f.id === target.folderId) : set;
    }

    function remove(target: SetTarget, entry: SetEntry) {
      const dest = destination(target);
      if (!dest) return;
      const { boothId } = entry;
      const restoreAt = dest.entries.findIndex(e => e.boothId === boothId);
      if (restoreAt < 0) return;
      void dispatch({ type: "remove", ...target, boothId }).then(id => {
        if (!id) return;
        const title = items[boothId]?.title ?? "商品 #" + boothId;
        feedback(target, `「${title}」を「${dest.name}」から外しました`,
          { type: "put", ...target, entry, restoreAt });
      });
    }

    async function drop(target: SetTarget, boothId: string, title?: string) {
      const dest = destination(target);
      if (!boothId) return false;
      if (dest?.entries.some(e => e.boothId === boothId)) {
        notify("この商品は追加済みです");
        return false;
      }
      const id = await dispatch({ type: "put", ...target, entry: { boothId, files: [] }, onlyIfMissing: true });
      if (!id) return false;
      const name = dest?.name ?? "新規セット";
      const product = items[boothId]?.title || title;
      feedback(target, product ? `「${product}」を「${name}」に追加しました` : `「${name}」に追加しました`,
        { type: "remove", ...target, boothId });
      return true;
    }

    return {
      sets, items, avatars, editing, dispatch, remove, drop,
      start: target => { setUndo(null); start(target); },
      finish: () => { setUndo(null); start(null); },
      choose: item => show({ kind: "choose", item }),
      openSavedAvatars: project => show({ kind: "saved", project }),
      form: options => show({ kind: "form", ...options }),
      renameFolder: (setId, folderId) => show({ kind: "renameFolder", setId, folderId }),
      sync: (setId, folderId) => show({ kind: "sync", setId, folderId }),
      openUnityImport: openSetInUnity
        ? (set) => {
            const meta = extractSetMetadata(set);
            void openSetInUnity({
              setId: set.id,
              setName: set.name,
              avatarIds: set.avatarIds,
              ...meta,
            });
          }
        : undefined,
      toggle: (item, target) => {
        const { boothId } = item;
        const entry = destination(target)?.entries.find(e => e.boothId === boothId);
        if (entry) return remove(target, entry);
        loaded.current.add(boothId);
        setItems(previous => ({ ...previous, [boothId]: item }));
        void drop(target, boothId, item.title);
      },
    };
  }, [sets, items, avatars, editing, dispatch, notify, openSetInUnity]);

  return <Context.Provider value={controller}>
    <UndoContext.Provider value={undo}>{children}</UndoContext.Provider>
    {dialog?.kind === "saved"
      ? <SavedAvatarPicker initialProject={dialog.project} avatars={avatars} close={() => show(null)}
          onPrepared={async (id, cancelled) => {
            if (cancelled) {
              try {
                await api.dismissAvatarSet(id);
                done(id);
              } catch (e) {
                done(id, errorText(e));
              }
            } else {
              prepared(id);
            }
            show(null);
          }} />
      : dialog && <SetDialog key={dialog.kind} state={dialog} controller={controller} show={show} />}
    {draft && <AvatarSetReview key={draft.id} draft={draft} waiting={waiting} avatars={avatars} items={items}
      save={selection => mutate(() => api.createAvatarSet(selection), false)}
      onDone={done}
      onFailure={checkFailure}
    />}
  </Context.Provider>;
}

export function AssetSetIndicator() {
  const c = useAssetSets();
  const undo = useContext(UndoContext);
  const set = c?.sets.find(s => s.id === c.editing?.setId);
  if (!c || !set) return null;
  const folder = set.folders.find(f => f.id === c.editing?.folderId);
  return <div className="set-indicator">
    <SetCover set={set} size={26} />
    <span>編集中</span>
    <a href={"#/sets/" + encodeURIComponent(set.id)} title={set.name + "の詳細を開く"}>{set.name}</a>
    {set.folders.length > 0 && <select aria-label="編集中の追加先" value={folder?.id ?? ""}
      onChange={e => c.start({ setId: set.id, folderId: e.target.value || undefined })}>
      <option value="">セット直下　{set.entries.length} 点</option>
      {set.folders.map(f => <option key={f.id} value={f.id}>{f.name}　{f.entries.length} 点</option>)}
    </select>}
    {undo && <>
      <span role="status" title={undo.title}>{undo.title}</span>
      <button className="button secondary" title={undo.title + "（取り消す）"} onClick={undo.run}>元に戻す</button>
    </>}
    <button className="button secondary" onClick={c.finish}>完了</button>
  </div>;
}

function SetDialog({ state, controller: c, show }: {
  state: DialogState; controller: SetController; show: (value: DialogState | null) => void;
}) {
  const set = (state.kind === "form" || state.kind === "renameFolder") && c.sets.find(s => s.id === state.setId);
  const folder = set && state.kind === "renameFolder" && set.folders.find(f => f.id === state.folderId);
  const [name, setName] = useState(folder ? folder.name : set ? set.name : "");
  const [ids, select] = useState(set ? set.avatarIds : state.kind === "form" && state.avatarId ? [state.avatarId] : []);
  const [filter, search] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const matches = (text: string) => text.toLowerCase().includes(filter.trim().toLowerCase());
  const close = () => { if (!busy) show(null); };
  const title = state.kind === "sync" ? "差分・同期" : state.kind === "choose" ? "追加先を選ぶ"
    : state.kind === "renameFolder" ? "フォルダ名を変更" : set ? "名前・対象を変更" : "新規セット";
  async function save(openDetail = false) {
    if (busy || (state.kind !== "form" && state.kind !== "renameFolder")) return;
    setBusy(true);
    const id = await c.dispatch(state.kind === "renameFolder"
      ? { type: "renameFolder", setId: state.setId, folderId: state.folderId, name }
      : state.setId ? { type: "rename", setId: state.setId, name, avatarIds: ids }
      : { type: "create", name, avatarIds: ids });
    setBusy(false);
    if (!id) return setError("保存できませんでした。入力内容を確認してください。");
    show(null);
    if (state.kind === "renameFolder" || state.setId) return;
    if (state.item) {
      await c.drop({ setId: id }, state.item.boothId, state.item.title);
    } else if (openDetail) {
      location.hash = "#/sets/" + encodeURIComponent(id);
    } else {
      c.start({ setId: id });
      location.hash = ids.length === 1 ? "#/avatar/" + encodeURIComponent(ids[0]) : "#/assets";
    }
  }
  return <SetDialogFrame title={title} onClose={close} className={"set-dialog-" + state.kind}>
    {state.kind === "renameFolder" && <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <label>フォルダ名<input value={name} onChange={e => setName(e.target.value)} maxLength={120} required /></label>
      {folder && folder.parentId && <p>親セットの名前は変わりません。</p>}
      {error && <p role="alert">{error}</p>}
      <footer><button disabled={busy || !name.trim()} className="button primary">保存</button></footer>
    </form>}
    {state.kind === "form" && <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <label>セット名<input value={name} onChange={e => setName(e.target.value)} placeholder="無題のセット" maxLength={120} /></label>
      <div className="set-dialog-row">対象アバター　{ids.length ? ids.length + "体" : "汎用"}
        {ids.length > 0 && <button type="button" className="button secondary" onClick={() => select([])}>汎用に戻す</button>}
      </div>
      {c.avatars.length > 0 && <input type="search" aria-label="アバターを検索" placeholder="アバターを検索" value={filter} onChange={e => search(e.target.value)} />}
      <div className="set-options">
        {c.avatars.filter(a => matches([a.displayName, ...a.aliases].join(" "))).map(a =>
          <label key={a.id}><input type="checkbox" checked={ids.includes(a.id)}
            onChange={e => select(e.target.checked ? [...ids, a.id] : ids.filter(id => id !== a.id))} />{a.displayName}</label>)}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        {!set && !state.item && <button type="button" className="button secondary" disabled={busy}
          onClick={() => void save(true)}>作成して詳細を開く</button>}
        <button disabled={busy} className="button primary">{set ? "保存" : state.item ? "作成して追加" : "作成して商品を追加"}</button>
      </footer>
    </form>}
    {state.kind === "choose" && <>
      <p>{state.item.title}</p>
      <input type="search" aria-label="追加先を検索" placeholder="セット名・フォルダ名・アバター名で検索" value={filter} onChange={e => search(e.target.value)} />
      <div className="set-options set-destinations">
        {c.sets.flatMap(s => {
          const avatars = s.avatarIds.map(id => c.avatars.find(a => a.id === id)?.displayName ?? id).join("、") || "汎用";
          return [undefined, ...s.folders].map(folder => {
            if (!matches([s.name, folder?.name, avatars].join(" "))) return null;
            const added = (folder ?? s).entries.some(e => e.boothId === state.item.boothId);
            return <button key={s.id + (folder?.id ?? "")} disabled={added} className={folder ? "set-subfolder" : ""}
              onClick={() => { c.toggle(state.item, { setId: s.id, folderId: folder?.id }); close(); }}>
              {folder ? <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 5h7l2 2h9v12H3z" /></svg> : <SetCover set={s} size={34} />}
              <span>{folder ? folder.name : s.name}
                {!folder && s.pinned && <svg aria-label="ピン留め" viewBox="0 0 24 24"><path d="m13 3 8 8-2 2-2-1-5 5-1 4-8-8 4-1 5-5-1-2zM7 17l-5 5" /></svg>}
                <small>{folder ? s.name + " ／ " : ""}{avatars}</small>
              </span>
              {added && <span className="set-added">追加済み</span>}
            </button>;
          });
        })}
      </div>
      <footer><button className="button secondary" onClick={() => show({ kind: "form", item: state.item })}>＋ 新規セット</button></footer>
    </>}
    {state.kind === "sync" && <SyncForm {...state} controller={c} close={close} />}
  </SetDialogFrame>;
}

function describe(entry: SetEntry | null) {
  return entry ? entry.files.join("、") || "ファイル指定なし" : "未登録";
}

// Rows are already keyed by product. Compare only the ordered file choices, not object key order.
export function syncRows(diff: SetDiff, pull: boolean) {
  return diff.changes.map(({ boothId, parent, child, base }) => {
    const [before, after] = pull ? [child, parent] : [parent, child];
    const overwrite = JSON.stringify(before?.files) !== JSON.stringify(base?.files);
    const conflict = overwrite && JSON.stringify(after?.files) !== JSON.stringify(base?.files);
    const safe = !!after && !overwrite;
    const operation = !after ? (pull ? "このフォルダから外す" : "親セットから外す")
      : before ? "使用ファイルを変更" : pull ? "このフォルダに追加" : "親セットに追加";
    return { boothId, before, after, safe, overwrite, conflict, operation };
  });
}

function SyncForm({ setId, folderId, controller: c, close }: {
  setId: string; folderId: string; controller: SetController; close: () => void;
}) {
  const [diff, setDiff] = useState<SetDiff>();
  const [error, setError] = useState("");
  const [direction, setDirection] = useState<"pull" | "push">("pull");
  const [checked, select] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void api.assetSetDiff(setId, folderId).then(setDiff).catch(e => setError(errorText(e)));
  }, [setId, folderId]);
  if (error) return <p role="alert">{error}</p>;
  if (!diff) return <p>差分を確認中…</p>;
  const pull = direction === "pull";
  const set = c.sets.find(s => s.id === setId);
  const folder = set?.folders.find(f => f.id === folderId);
  const destination = pull ? set?.name + " ／ " + folder?.name : diff.parentName;
  const rows = syncRows(diff, pull);
  const safe = rows.filter(r => r.safe);
  const risks = rows.filter(r => !r.safe);
  const selected = new Set(checked);
  const confirmed = risks.filter(r => selected.has(r.boothId));
  const title = (id: string) => c.items[id]?.title ?? "商品 #" + id;
  async function apply(revision: SetDiff["revision"]) {
    if (busy || !checked.length) return;
    setBusy(true);
    const warning = confirmed.slice(0, 5).map(r =>
      (r.after ? "上書き" : "削除") + "　" + title(r.boothId));
    if (confirmed.length > 5) warning.push("ほか " + (confirmed.length - 5) + " 件");
    const message = [`「${destination}」に選んだ ${checked.length} 件の変更を反映しますか？`,
      ...warning, "選んでいない商品はそのままです。"].join("\n");
    if (await confirmAction(message)) {
      const result = await c.dispatch({ type: "sync", setId, folderId, direction, boothIds: checked,
        confirmRisks: confirmed.map(r => r.boothId), revision });
      if (result) close();
      else setError("反映できませんでした。差分を開き直してください。");
    }
    setBusy(false);
  }
  function renderRow({ boothId, before, after, overwrite, conflict, operation }: typeof rows[number]) {
    return <label key={boothId}>
      <input type="checkbox" disabled={busy} checked={selected.has(boothId)}
        onChange={e => select(e.target.checked ? [...checked, boothId] : checked.filter(id => id !== boothId))} />
      <span>{title(boothId)}
        <small>{describe(before)} → <strong className={!after ? "set-sync-remove" : ""}>{operation}</strong>
          {after && "（" + describe(after) + "）"}</small>
        {overwrite && <small className="set-sync-warn">{conflict ? "両方で変更あり" : pull ? "このフォルダだけで変更" : "親セットだけで変更"} ・ 反映先の変更を上書き</small>}
      </span>
    </label>;
  }
  return <>
    <p>親セット　{diff.parentName}<br />フォルダ　{set?.name} ／ {folder?.name}</p>
    <div className="tabs">{(["pull", "push"] as const).map(d =>
      <button className={"tab" + (direction === d ? " active" : "")} key={d} aria-pressed={direction === d}
        disabled={busy} onClick={() => { if (d !== direction) { setDirection(d); select([]); } }}>
        {d === "pull" ? "親から取り込む" : "親に反映する"}</button>)}</div>
    {!rows.length ? <p>差分はありません。</p> : <>
      <div className="set-sync-select">
        <button className="button secondary" disabled={busy || !safe.length}
          onClick={() => select(safe.map(row => row.boothId))}>安全な変更をすべて選択 <span className="label-detail">{safe.length}</span></button>
        <button className="button secondary" disabled={busy || !checked.length} onClick={() => select([])}>選択解除</button>
      </div>
      <div className="set-options" key={direction}>
        {safe.length > 0 && <h3>{pull ? "親セット" : "このフォルダ"}での変更</h3>}
        {safe.map(renderRow)}
        {risks.length > 0 && <h3>削除・上書きは個別に確認 <span className="label-detail">{risks.length} 件</span></h3>}
        {risks.map(renderRow)}
      </div>
      <footer>
        {confirmed.length > 0 && <span className="set-sync-warn">削除 {confirmed.filter(r => !r.after).length}件 ／ 上書き {confirmed.filter(r => r.overwrite).length}件</span>}
        <button className="button primary" disabled={!checked.length || busy} onClick={() => void apply(diff.revision)}>
          {checked.length} 件を{pull ? "取り込む" : "親に反映"}</button>
      </footer>
    </>}
  </>;
}
