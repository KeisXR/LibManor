import { useState } from "react";
import { useShell } from "../App";
import { api } from "../api";
import { useAssetSets } from "../assetSets";
import type { SetTarget } from "../assetSetTypes";
import { ASSET_GENRES, GENRE_LABEL, type ItemView } from "../types";
import { errorText } from "../ui";
import { SetDialogFrame } from "./SetDialogFrame";
import { isInSetTarget, resolveSetTarget, setTargetLabel } from "./AssetSetActions";
import { ItemCard } from "../pages/AvatarDetailPage";
import { missing } from "../assetExplorer";

export type BatchMode = "set" | "classify" | "download";

export function AssetBatchDialog({ mode, items, close }: {
  mode: BatchMode; items: ItemView[]; close: () => void;
}) {
  const c = useAssetSets()!;
  const { refresh, notify } = useShell();
  const targets: SetTarget[] = c.sets.flatMap(s => [{ setId: s.id }, ...s.folders.map(f => ({ setId: s.id, folderId: f.id }))]);
  const [target, setTarget] = useState<SetTarget | null>(c.editing ?? targets[0] ?? null);
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("");
  const [genre, setGenre] = useState("");
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);
  const [message, setMessage] = useState("");
  const [done, setDone] = useState("");
  const busy = progress !== null;
  const set = c.sets.find(s => s.id === done);
  const destination = resolveSetTarget(c.sets, target);
  const applicable = items.filter(item => mode === "classify"
    ? genre && (item.genre !== genre || !item.classificationPinned)
    : mode === "download" ? missing(item) : !isInSetTarget(c.sets, target, item.boothId));
  const title = mode === "set" ? "セットに追加" : mode === "classify" ? "ジャンルを変更" : "ダウンロードするファイルを選択";
  const targetKey = (t: SetTarget | null) => t ? JSON.stringify([t.setId, t.folderId]) : "";
  async function submit() {
    if (busy || !applicable.length) return;
    const total = applicable.length;
    setProgress({ current: 0, total });
    setMessage("");
    let count = 0;
    try {
      let output = target;
      if (mode === "set" && !output) {
        const setId = await c.dispatch({ type: "create", name, avatarIds: avatar ? [avatar] : [] });
        if (!setId) throw new Error("セットを作成できませんでした。");
        output = { setId };
        setTarget(output);
      }
      for (const { boothId } of applicable) {
        if (mode === "classify") await api.moveProductGenre(boothId, "asset", genre);
        else if (output && !await c.dispatch({ type: "put", ...output, entry: { boothId, files: [] }, onlyIfMissing: true })) {
          throw new Error("セットへの追加を中断しました。");
        }
        setProgress({ current: ++count, total });
      }
      if (mode === "set" && output) {
        setDone(output.setId);
        setMessage(count + "件を追加しました。");
      } else {
        notify(count + "件を「" + GENRE_LABEL[genre] + "」に移動しました。");
        close();
      }
    } catch (err) {
      setMessage(count + " / " + applicable.length + "件を処理しました。" + errorText(err));
    } finally {
      if (mode === "classify" && count) refresh();
      setProgress(null);
    }
  }
  return <SetDialogFrame title={set ? set.name : title} onClose={close} closeDisabled={busy} className="asset-batch">
    {set ? <>
      <p role="status">{message}</p>
      <p className="meta">固定すると左の「よく使う項目」から開けます。</p>
      <button className="button secondary" aria-pressed={set.pinned} disabled={busy} onClick={async () => {
        setProgress({ current: 0, total: 1 });
        try {
          await c.dispatch({ type: "pin", setId: set.id });
        } finally {
          setProgress(null);
        }
      }}>{set.pinned ? "固定を解除" : "セットを固定"}</button>
      <footer><a className="button secondary" href={"#/sets/" + encodeURIComponent(set.id)} onClick={close}>セットを開く</a>
        <button className="button" onClick={close}>一覧に戻る</button></footer>
    </> : mode === "download" ? <>
      <p>対象 {applicable.length}件から、ファイルごとにダウンロードできます。</p>
      {applicable.map(item => <section key={item.boothId}><h3>{item.title}</h3><ItemCard item={item} filesOnly /></section>)}
    </> : <>
      <p>選択中の {items.length}件</p>
      <ul className="asset-names">{items.map(item => <li key={item.boothId}>{item.title}
        {mode === "set" && isInSetTarget(c.sets, target, item.boothId) && "（追加済み）"}</li>)}</ul>
      <fieldset disabled={busy}>
        {mode === "set" ? <>
          <label>追加先<select value={targetKey(target)} onChange={e => setTarget(targets.find(t => targetKey(t) === e.target.value) ?? null)}>
            <option value="">新規セット</option>
            {targets.map(t => <option key={targetKey(t)} value={targetKey(t)}>{setTargetLabel(resolveSetTarget(c.sets, t)!)}</option>)}
          </select></label>
          {!target && <>
            <label>セット名<input placeholder="無題のセット" maxLength={120} value={name} onChange={e => setName(e.target.value)} /></label>
            <label>対象アバター<select value={avatar} onChange={e => setAvatar(e.target.value)}>
              <option value="">汎用</option>
              {c.avatars.map(a => <option key={a.id} value={a.id}>{a.displayName}</option>)}
            </select></label>
          </>}
          {target && <p className="meta">追加済みの商品はファイル指定も含めてそのまま残します。</p>}
        </> : <>
          <label>移動先<select value={genre} onChange={e => setGenre(e.target.value)}>
            <option value="">ジャンルを選択</option>
            {ASSET_GENRES.map(g => <option key={g} value={g}>{GENRE_LABEL[g]}</option>)}
          </select></label>
          <p>選んだ商品を手動分類に変更し、自動分類の対象から外します。</p>
        </>}
      </fieldset>
      {message && <p role="alert">{message}</p>}
      <footer><button className="button secondary" disabled={busy} onClick={close}>キャンセル</button>
        <button className="button" disabled={busy || !applicable.length || (mode === "set" && !!target && !destination)} onClick={() => void submit()}>
          {progress ? progress.current + " / " + progress.total : applicable.length + (mode === "set" ? "件を追加" : "件を移動")}
        </button></footer>
    </>}
  </SetDialogFrame>;
}
