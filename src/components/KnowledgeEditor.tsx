import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { api } from "../api";
import { KNOWLEDGE_JUMP_EVENT, consumePendingKnowledgeJump, type KnowledgeJumpRequest } from "../knowledgeJump";
import type { NoticeAction, NotifyOptions } from "../notice";
import { matchesSearch } from "../searchUtils";
import type { AvatarInput, AvatarRecord, BaseBody, Knowledge } from "../types";
import { errorText } from "../ui";
import { confirmAction } from "../confirm";
import { copyWithFeedback } from "../clipboard";
import { contextMenuProps, useContextMenu } from "./ContextMenu";
import { tabKeyTarget } from "../keyboard";

/** 一覧に一度に並べる件数。同梱の対応表は 900 件を超えるので、段階的に追加表示する。 */
const LIST_LIMIT = 200;
const KNOWLEDGE_MODES: readonly Mode[] = ["avatars", "bodies"];

type Mode = "avatars" | "bodies";
type AvatarFilter = "all" | "owned" | "custom" | "nobody";

interface AvatarDraft {
  id: string;
  displayName: string;
  baseBody: string;
  aliases: string[];
  notes: string;
  builtin: boolean;
}

interface BodyDraft {
  id: string;
  displayName: string;
  note: string;
}

const NEW_AVATAR: AvatarDraft = { id: "", displayName: "", baseBody: "", aliases: [], notes: "", builtin: false };
const NEW_BODY: BodyDraft = { id: "", displayName: "", note: "" };

function avatarDraft(record: AvatarRecord): AvatarDraft {
  return {
    id: record.id,
    displayName: record.displayName,
    baseBody: record.baseBody ?? "",
    aliases: [...record.aliases],
    notes: record.notes,
    builtin: record.isBuiltin,
  };
}

function bodyDraft(record: BaseBody): BodyDraft {
  return { id: record.id, displayName: record.displayName, note: record.note };
}

function sameAvatar(a: AvatarDraft, b: AvatarDraft) {
  return a.displayName.trim() === b.displayName.trim()
    && a.baseBody === b.baseBody
    && a.notes === b.notes
    && a.aliases.join("\n") === b.aliases.join("\n");
}

function sameBody(a: BodyDraft, b: BodyDraft) {
  return a.displayName.trim() === b.displayName.trim() && a.note === b.note;
}

/** 区切り（カンマ・読点・改行）で分け、空を除く。 */
function splitAliases(text: string) {
  return text.split(/[,、，\n]/).map((item) => item.trim()).filter(Boolean);
}

function matches(needle: string, ...values: (string | null | undefined)[]) {
  return matchesSearch(values.join(" "), needle);
}

/**
 * 「元に戻す」で素体だけを差し替える。× を押した後に保存した別名・メモを古い値で消さないよう、
 * その時点の対応表を読み直して、素体以外は最新の値のまま保存する。
 */
export async function restoreAvatarBody(
  store: { knowledge: () => Promise<Knowledge>; saveAvatar: (avatar: AvatarInput) => Promise<string> },
  avatarId: string,
  baseBody: string | null,
  displayName: string,
): Promise<void> {
  const latest = (await store.knowledge()).avatars.find((item) => item.id === avatarId);
  if (!latest) throw new Error(`「${displayName}」が対応表に見つからないため、元に戻せませんでした`);
  await store.saveAvatar({
    id: latest.id,
    displayName: latest.displayName,
    baseBody,
    aliases: latest.aliases,
    notes: latest.notes,
  });
}

interface Props {
  knowledge: Knowledge;
  onChanged: () => void;
  notify: (message: string, action?: NoticeAction | (() => void), options?: NotifyOptions) => void;
  fail: (message: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  discardRef?: { current: (() => void) | null };
}

/** 設定の「対応表を編集」。アバターと素体を切り替えて、一覧から選んだ 1 件を右で編集する。 */
export function KnowledgeEditor({ knowledge, onChanged, notify, fail, onDirtyChange, discardRef }: Props) {
  const menu = useContextMenu();
  const [mode, setMode] = useState<Mode>("avatars");
  const [filter, setFilter] = useState("");
  const [avatarFilter, setAvatarFilter] = useState<AvatarFilter>("all");
  const [avatarBase, setAvatarBase] = useState<AvatarDraft>(NEW_AVATAR);
  const [avatar, setAvatar] = useState<AvatarDraft>(NEW_AVATAR);
  const [aliasInput, setAliasInput] = useState("");
  const [bodyBase, setBodyBase] = useState<BodyDraft>(NEW_BODY);
  const [body, setBody] = useState<BodyDraft>(NEW_BODY);
  const [memberQuery, setMemberQuery] = useState("");
  const [avatarLimit, setAvatarLimit] = useState(LIST_LIMIT);
  const [bodyLimit, setBodyLimit] = useState(LIST_LIMIT);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);

  const bodies = knowledge.baseBodies;
  const bodyName = useMemo(() => new Map(bodies.map((record) => [record.id, record.displayName])), [bodies]);
  const membersOf = useMemo(() => {
    const map = new Map<string, AvatarRecord[]>();
    for (const record of knowledge.avatars) {
      if (!record.baseBody) continue;
      const list = map.get(record.baseBody) ?? [];
      list.push(record);
      map.set(record.baseBody, list);
    }
    return map;
  }, [knowledge.avatars]);

  const avatarDirty = !sameAvatar(avatar, avatarBase) || aliasInput.trim() !== "";
  const bodyDirty = !sameBody(body, bodyBase);
  const dirty = mode === "avatars" ? avatarDirty : bodyDirty;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);

  useEffect(() => {
    if (!discardRef) return;
    discardRef.current = () => {
      setAvatar(avatarBase);
      setAliasInput("");
      setBody(bodyBase);
    };
    return () => { discardRef.current = null; };
  }, [discardRef, avatarBase, bodyBase]);

  // 対応表を読み直したとき（素体の出し入れや別画面の変更）、未編集なら開いている項目を新しい値にそろえる。
  useEffect(() => {
    if (avatar.id && !avatarDirty) {
      const record = knowledge.avatars.find((item) => item.id === avatar.id);
      const next = record ? avatarDraft(record) : NEW_AVATAR;
      setAvatar(next);
      setAvatarBase(next);
    }
    if (body.id && !bodyDirty) {
      const record = bodies.find((item) => item.id === body.id);
      const next = record ? bodyDraft(record) : NEW_BODY;
      setBody(next);
      setBodyBase(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [knowledge]);

  const applyJump = useCallback(
    (jump: KnowledgeJumpRequest) => {
      setMode("avatars");
      setAvatarFilter("all");
      if (jump.avatarId) {
        const record = knowledge.avatars.find((item) => item.id === jump.avatarId);
        if (record) {
          const next = avatarDraft(record);
          setAvatar(next);
          setAvatarBase(next);
          setAliasInput("");
          setFilter("");
          return;
        }
      }
      if (jump.query !== undefined) {
        setFilter(jump.query);
      }
    },
    [knowledge.avatars],
  );

  useEffect(() => {
    const pending = consumePendingKnowledgeJump();
    if (pending) applyJump(pending);
    const onJump = (event: Event) => {
      consumePendingKnowledgeJump();
      const detail = (event as CustomEvent<KnowledgeJumpRequest>).detail;
      if (detail) applyJump(detail);
    };
    window.addEventListener(KNOWLEDGE_JUMP_EVENT, onJump);
    return () => window.removeEventListener(KNOWLEDGE_JUMP_EVENT, onJump);
  }, [applyJump]);
  useEffect(() => {
    setAvatarLimit(LIST_LIMIT);
    setBodyLimit(LIST_LIMIT);
  }, [filter, avatarFilter, mode]);

  /**
   * 1 列の縦積み（CSS の幅の条件は設定ページのコンテナ幅と窓幅の 2 つ）のときは、選択後に下の編集欄が
   * 見える位置へ送る。幅の数値で推し量らず、編集欄が一覧と同じ左端から始まっている（右の列でない）かで判断する。
   */
  function scrollToEditorIfStacked() {
    const root = rootRef.current;
    const editor = editorRef.current;
    if (!root || !editor) return;
    const list = root.querySelector(".knowledge-browser");
    if (!list) return;
    const listBox = list.getBoundingClientRect();
    const stacked = Math.abs(editor.getBoundingClientRect().left - listBox.left) < 1;
    if (listBox.width > 0 && stacked) {
      const reduced =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.requestAnimationFrame(() => {
        editor.scrollIntoView?.({ behavior: reduced ? "auto" : "smooth", block: "start" });
      });
    }
  }

  async function leaveAllowed() {
    return !dirty || await confirmAction("保存していない変更があります。破棄して移動しますか？");
  }

  async function openAvatar(next: AvatarDraft) {
    if (!await leaveAllowed()) return;
    setMode("avatars");
    setAvatar(next);
    setAvatarBase(next);
    setAliasInput("");
    scrollToEditorIfStacked();
  }

  async function openBody(next: BodyDraft) {
    if (!await leaveAllowed()) return;
    setMode("bodies");
    setBody(next);
    setBodyBase(next);
    setMemberQuery("");
    scrollToEditorIfStacked();
  }

  async function switchMode(next: Mode): Promise<boolean> {
    if (next === mode || !await leaveAllowed()) return false;
    if (mode === "avatars") { setAvatar(avatarBase); setAliasInput(""); } else setBody(bodyBase);
    setMode(next);
    setFilter("");
    return true;
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const target = tabKeyTarget(event.key, index, KNOWLEDGE_MODES.length);
    if (target === null) return;
    event.preventDefault();
    const nextMode = KNOWLEDGE_MODES[target]!;
    void switchMode(nextMode).then((switched) => {
      if (switched) document.getElementById(`knowledge-tab-${nextMode}`)?.focus();
    });
  }

  function onEditorKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== "s") return;
    event.preventDefault();
    if (busy) return;
    if (mode === "avatars") {
      if (avatar.displayName.trim() && (!avatar.id || avatarDirty)) saveAvatar();
    } else if (body.displayName.trim() && (!body.id || bodyDirty)) {
      saveBody();
    }
  }

  function addAliases(text: string) {
    const added = splitAliases(text);
    if (!added.length) { setAliasInput(""); return; }
    const seen = new Set(avatar.aliases.map((item) => item.toLowerCase()));
    const fresh = added.filter((item) => {
      const key = item.toLowerCase();
      if (seen.has(key) || key === avatar.displayName.trim().toLowerCase()) return false;
      seen.add(key);
      return true;
    });
    setAvatar({ ...avatar, aliases: [...avatar.aliases, ...fresh] });
    setAliasInput("");
  }

  function aliasKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" || event.key === "," || event.key === "、") {
      event.preventDefault();
      addAliases(aliasInput);
    } else if (event.key === "Backspace" && !aliasInput && avatar.aliases.length) {
      setAvatar({ ...avatar, aliases: avatar.aliases.slice(0, -1) });
    }
  }

  async function run(task: () => Promise<void>) {
    setBusy(true);
    try { await task(); } catch (err) { fail(errorText(err)); } finally { setBusy(false); }
  }

  function saveAvatar() {
    const aliases = [...avatar.aliases];
    for (const alias of splitAliases(aliasInput)) if (!aliases.includes(alias)) aliases.push(alias);
    void run(async () => {
      const id = await api.saveAvatar({
        id: avatar.id || null,
        displayName: avatar.displayName,
        baseBody: avatar.baseBody || null,
        aliases,
        notes: avatar.notes,
      });
      const saved = { ...avatar, id, displayName: avatar.displayName.trim(), aliases };
      setAvatar(saved);
      setAvatarBase(saved);
      setAliasInput("");
      notify(avatar.id ? "対応表を保存し、紐づけを再計算しました" : "アバターを追加し、紐づけを再計算しました");
      onChanged();
    });
  }

  async function removeAvatarRecord(record: { id: string; displayName: string; isBuiltin: boolean }) {
    if (!record.id || record.isBuiltin) return;
    if (!await confirmAction("「" + record.displayName + "」を対応表から削除します。このアバターに結び付いた商品の対応は計算し直します。元に戻せません。続けますか？")) return;
    void run(async () => {
      await api.deleteAvatar(record.id);
      if (avatar.id === record.id) {
        setAvatar(NEW_AVATAR);
        setAvatarBase(NEW_AVATAR);
        setAliasInput("");
      }
      notify("アバターを削除し、紐づけを再計算しました");
      onChanged();
    });
  }

  async function removeAvatar() {
    if (!avatar.id || avatar.builtin) return;
    if (!await confirmAction("「" + avatarBase.displayName + "」を対応表から削除します。このアバターに結び付いた商品の対応は計算し直します。元に戻せません。続けますか？")) return;
    void run(async () => {
      await api.deleteAvatar(avatar.id);
      setAvatar(NEW_AVATAR);
      setAvatarBase(NEW_AVATAR);
      setAliasInput("");
      notify("アバターを削除し、紐づけを再計算しました");
      onChanged();
    });
  }

  function saveBody() {
    void run(async () => {
      const id = await api.saveBaseBody({ id: body.id || null, displayName: body.displayName, note: body.note });
      const saved = { ...body, id, displayName: body.displayName.trim() };
      setBody(saved);
      setBodyBase(saved);
      notify(body.id ? "素体を保存しました" : "素体を追加しました。続けてアバターを入れられます");
      onChanged();
    });
  }

  async function removeBodyRecord(record: { id: string; displayName: string }) {
    if (!record.id) return;
    if (!await confirmAction("素体「" + record.displayName + "」を削除します。この素体に入っているアバターは素体なしになり、共通素体を通した衣装の表示が無くなります。初期データの素体は「設定 → アプリ情報 → デバッグ・メンテナンス」の「初期データを追加」で戻せます。続けますか？")) return;
    void run(async () => {
      await api.deleteBaseBody(record.id);
      if (body.id === record.id) {
        setBody(NEW_BODY);
        setBodyBase(NEW_BODY);
      }
      notify("素体を削除しました");
      onChanged();
    });
  }

  async function removeBody() {
    if (!body.id) return;
    if (!await confirmAction("素体「" + bodyBase.displayName + "」を削除します。この素体に入っているアバターは素体なしになり、共通素体を通した衣装の表示が無くなります。初期データの素体は「設定 → アプリ情報 → デバッグ・メンテナンス」の「初期データを追加」で戻せます。続けますか？")) return;
    void run(async () => {
      await api.deleteBaseBody(body.id);
      setBody(NEW_BODY);
      setBodyBase(NEW_BODY);
      notify("素体を削除しました");
      onChanged();
    });
  }

  /** 素体の側からアバターを出し入れする。アバターの保存と同じく、その場で紐づけを計算し直す。 */
  async function setMembership(record: AvatarRecord, baseBody: string | null) {
    const prevBody = record.baseBody ?? null;
    const prevName = prevBody ? (bodyName.get(prevBody) ?? prevBody) : null;
    const nextName = baseBody ? (bodyName.get(baseBody) ?? body.displayName) : null;
    if (baseBody !== null && prevBody !== null && prevBody !== baseBody) {
      if (
        !(await confirmAction(
          `「${record.displayName}」は現在「${prevName}」に入っています。「${nextName}」へ移動しますか？`,
        ))
      ) {
        return;
      }
    }
    const restore = (targetBody: string | null, label: string) => {
      void run(async () => {
        await restoreAvatarBody(api, record.id, targetBody, record.displayName);
        notify(label);
        onChanged();
      });
    };
    void run(async () => {
      await api.saveAvatar({
        id: record.id,
        displayName: record.displayName,
        baseBody,
        aliases: record.aliases,
        notes: record.notes,
      });
      setMemberQuery("");
      if (baseBody) {
        const message = prevBody && prevBody !== baseBody
          ? `「${record.displayName}」を「${prevName}」から「${nextName}」へ移しました`
          : `「${record.displayName}」を「${nextName}」に入れました`;
        notify(
          message,
          prevBody && prevBody !== baseBody
            ? () => restore(prevBody, `「${record.displayName}」を「${prevName}」に戻しました`)
            : undefined,
        );
      } else {
        notify(
          `「${record.displayName}」を「${prevName ?? body.displayName}」から外しました`,
          prevBody ? () => restore(prevBody, `「${record.displayName}」を「${prevName}」に戻しました`) : undefined,
        );
      }
      onChanged();
    });
  }

  const deferredFilter = useDeferredValue(filter);
  const deferredMemberQuery = useDeferredValue(memberQuery);
  const needle = deferredFilter.trim();
  const matchedAvatars = useMemo(
    () =>
      knowledge.avatars
        .filter((record) => {
          if (avatarFilter === "owned" && !record.owned) return false;
          if (avatarFilter === "custom" && record.isBuiltin) return false;
          if (avatarFilter === "nobody" && record.baseBody) return false;
          return matches(needle, record.displayName, ...record.aliases, record.baseBody ? bodyName.get(record.baseBody) : "");
        })
        .sort((a, b) => Number(b.owned) - Number(a.owned)),
    [knowledge.avatars, avatarFilter, needle, bodyName],
  );
  const shownAvatars = matchedAvatars.slice(0, avatarLimit);
  const matchedBodies = useMemo(
    () =>
      bodies.filter((record) =>
        matches(needle, record.displayName, record.note, ...(membersOf.get(record.id) ?? []).map((item) => item.displayName)),
      ),
    [bodies, needle, membersOf],
  );
  const shownBodies = matchedBodies.slice(0, bodyLimit);
  const shown = mode === "avatars" ? shownAvatars.length : shownBodies.length;
  const matchedCount = mode === "avatars" ? matchedAvatars.length : matchedBodies.length;
  const total = mode === "avatars" ? knowledge.avatars.length : bodies.length;

  const siblings = avatar.baseBody ? (membersOf.get(avatar.baseBody) ?? []).filter((item) => item.id !== avatar.id) : [];
  const members = body.id ? (membersOf.get(body.id) ?? []) : [];
  const memberNeedle = deferredMemberQuery.trim();
  const candidates = useMemo(
    () =>
      memberNeedle
        ? knowledge.avatars
            .filter((record) => record.baseBody !== body.id && matches(memberNeedle, record.displayName, ...record.aliases))
            .sort((a, b) => Number(b.owned) - Number(a.owned))
            .slice(0, 8)
        : [],
    [knowledge.avatars, body.id, memberNeedle],
  );

  return (
    <div className="knowledge" ref={rootRef} onKeyDown={onEditorKeyDown}>
      <div className="knowledge-browser">
        <div className="tabs knowledge-tabs" role="tablist" aria-label="編集する対象">
          <button
            id="knowledge-tab-avatars"
            type="button"
            role="tab"
            aria-selected={mode === "avatars"}
            aria-controls="knowledge-editor-panel"
            tabIndex={mode === "avatars" ? 0 : -1}
            className={"tab" + (mode === "avatars" ? " active" : "")}
            onClick={() => void switchMode("avatars")}
            onKeyDown={(event) => onTabKeyDown(event, 0)}
          >
            アバター <span className="tab-count">{knowledge.avatars.length}</span>
          </button>
          <button
            id="knowledge-tab-bodies"
            type="button"
            role="tab"
            aria-selected={mode === "bodies"}
            aria-controls="knowledge-editor-panel"
            tabIndex={mode === "bodies" ? 0 : -1}
            className={"tab" + (mode === "bodies" ? " active" : "")}
            onClick={() => void switchMode("bodies")}
            onKeyDown={(event) => onTabKeyDown(event, 1)}
          >
            素体 <span className="tab-count">{bodies.length}</span>
          </button>
        </div>
        <input
          className="search"
          type="search"
          value={filter}
          aria-label={mode === "avatars" ? "アバターを検索" : "素体を検索"}
          placeholder={mode === "avatars" ? "名前・別名・素体名で検索" : "素体名・アバター名で検索"}
          onChange={(event) => setFilter(event.target.value)}
        />
        {mode === "avatars" && (
          <select className="search knowledge-filter" aria-label="表示するアバター" value={avatarFilter} onChange={(event) => setAvatarFilter(event.target.value as AvatarFilter)}>
            <option value="all">すべてのアバター</option>
            <option value="owned">持っているアバター</option>
            <option value="custom">自分で追加したアバター</option>
            <option value="nobody">素体が未設定</option>
          </select>
        )}
        <div className="knowledge-list-head">
          <p className="meta">
            {/* 描画を区切った分は「さらに表示 残り N 件」が示すので、ここは絞り込みの結果だけを言う。 */}
            {`${total} 件中 ${matchedCount} 件を表示`}
          </p>
          <button className="button secondary" type="button" onClick={() => (mode === "avatars" ? openAvatar(NEW_AVATAR) : openBody(NEW_BODY))}>
            ＋ 追加
          </button>
        </div>
        <div className="list knowledge-list" aria-label={mode === "avatars" ? "アバター" : "素体"}>
          {mode === "avatars" && shownAvatars.map((record) => (
            <button
              key={record.id}
              type="button"
              aria-current={record.id === avatar.id || undefined}
              className={record.id === avatar.id ? "selected" : ""}
              onClick={() => openAvatar(avatarDraft(record))}
              {...contextMenuProps(
                menu,
                () => [
                  {
                    label: "編集を開く",
                    restoreFocus: false,
                    onSelect: () => void openAvatar(avatarDraft(record)),
                  },
                  record.owned && {
                    label: "アバター詳細へ移動",
                    restoreFocus: false,
                    onSelect: () => {
                      window.location.hash = `#/avatar/${encodeURIComponent(record.id)}`;
                    },
                  },
                  Boolean(record.baseBody) && {
                    label: "素体から外す",
                    disabled: busy,
                    onSelect: () => void setMembership(record, null),
                  },
                  { kind: "separator" },
                  {
                    label: "表示名をコピー",
                    onSelect: () => copyWithFeedback(record.displayName, "表示名をコピーしました", notify, fail),
                  },
                  {
                    label: "ID をコピー",
                    onSelect: () => copyWithFeedback(record.id, "ID をコピーしました", notify, fail),
                  },
                  !record.isBuiltin && { kind: "separator" },
                  !record.isBuiltin && {
                    label: "削除",
                    danger: true,
                    disabled: busy,
                    restoreFocus: false,
                    onSelect: () => void removeAvatarRecord(record),
                  },
                ],
                { label: `${record.displayName} の操作` },
              )}
            >
              <span className="knowledge-item-name">
                {record.displayName}
                {record.owned && <span className="badge recommend">所持</span>}
                {!record.isBuiltin && <span className="badge">追加</span>}
              </span>
              <span className="knowledge-item-sub">{record.baseBody ? bodyName.get(record.baseBody) ?? "素体なし" : "素体なし"}{record.aliases.length ? "・" + record.aliases.slice(0, 3).join("、") : ""}</span>
            </button>
          ))}
          {mode === "bodies" && shownBodies.map((record) => (
            <button
              key={record.id}
              type="button"
              aria-current={record.id === body.id || undefined}
              className={record.id === body.id ? "selected" : ""}
              onClick={() => openBody(bodyDraft(record))}
              {...contextMenuProps(
                menu,
                () => [
                  {
                    label: "編集を開く",
                    restoreFocus: false,
                    onSelect: () => void openBody(bodyDraft(record)),
                  },
                  { kind: "separator" },
                  {
                    label: "表示名をコピー",
                    onSelect: () => copyWithFeedback(record.displayName, "表示名をコピーしました", notify, fail),
                  },
                  {
                    label: "ID をコピー",
                    onSelect: () => copyWithFeedback(record.id, "ID をコピーしました", notify, fail),
                  },
                  { kind: "separator" },
                  {
                    label: "削除",
                    danger: true,
                    disabled: busy,
                    restoreFocus: false,
                    onSelect: () => void removeBodyRecord(record),
                  },
                ],
                { label: `${record.displayName} の操作` },
              )}
            >
              <span className="knowledge-item-name">{record.displayName}</span>
              <span className="knowledge-item-sub">{(membersOf.get(record.id) ?? []).length} 体：{(membersOf.get(record.id) ?? []).slice(0, 4).map((item) => item.displayName).join("、") || "まだ入っていません"}</span>
            </button>
          ))}
          {shown === 0 && <p className="meta knowledge-empty">見つかりません。</p>}
          {mode === "avatars" && matchedAvatars.length > shownAvatars.length && (
            <button
              type="button"
              className="button secondary knowledge-more"
              onClick={() => setAvatarLimit((value) => value + LIST_LIMIT)}
            >
              さらに表示 <span className="label-detail">残り {matchedAvatars.length - shownAvatars.length} 件</span>
            </button>
          )}
          {mode === "bodies" && matchedBodies.length > shownBodies.length && (
            <button
              type="button"
              className="button secondary knowledge-more"
              onClick={() => setBodyLimit((value) => value + LIST_LIMIT)}
            >
              さらに表示 <span className="label-detail">残り {matchedBodies.length - shownBodies.length} 件</span>
            </button>
          )}
        </div>
      </div>

      {mode === "avatars" ? (
        <div
          id="knowledge-editor-panel"
          role="tabpanel"
          aria-labelledby="knowledge-tab-avatars"
          className="panel knowledge-editor"
          ref={editorRef}
        >
          <header className="knowledge-editor-head">
            <h2>{avatar.id ? avatarBase.displayName : "アバターを追加"}</h2>
            {avatarDirty && <span className="knowledge-dirty">未保存の変更があります</span>}
          </header>
          <label className="field"><span>表示名</span><input value={avatar.displayName} maxLength={80} onChange={(event) => setAvatar({ ...avatar, displayName: event.target.value })} /></label>
          <div className="field">
            <span id="knowledge-alias-label">別名</span>
            <div className="alias-editor">
              {avatar.aliases.map((alias) => (
                <span className="alias-chip" key={alias}>
                  {alias}
                  <button type="button" aria-label={"別名「" + alias + "」を外す"} onClick={() => setAvatar({ ...avatar, aliases: avatar.aliases.filter((item) => item !== alias) })}>×</button>
                </span>
              ))}
              <input
                aria-labelledby="knowledge-alias-label"
                value={aliasInput}
                placeholder={avatar.aliases.length ? "別名を足す" : "例：Lime、らいむ"}
                onChange={(event) => setAliasInput(event.target.value)}
                onKeyDown={aliasKey}
                onBlur={() => { if (aliasInput.trim()) addAliases(aliasInput); }}
                onPaste={(event) => {
                  const pasted = event.clipboardData.getData("text");
                  if (/[,、，\n]/.test(pasted)) { event.preventDefault(); addAliases(aliasInput + pasted); }
                }}
              />
            </div>
            <p className="meta">商品名や説明にこの名前があると、このアバターに結び付けます。Enter か読点で区切って足します。</p>
          </div>
          <label className="field">
            <span>素体</span>
            <select value={avatar.baseBody} onChange={(event) => setAvatar({ ...avatar, baseBody: event.target.value })}>
              <option value="">なし</option>
              {bodies.map((record) => <option key={record.id} value={record.id}>{record.displayName}</option>)}
            </select>
          </label>
          {avatar.baseBody && (
            <div className="knowledge-siblings">
              <span className="meta">同じ素体</span>
              {siblings.map((record) => (
                <button key={record.id} type="button" className="alias-chip link" onClick={() => openAvatar(avatarDraft(record))}>{record.displayName}</button>
              ))}
              {!siblings.length && <span className="meta">ほかにありません</span>}
              <button type="button" className="text-link" onClick={() => { const record = bodies.find((item) => item.id === avatar.baseBody); if (record) openBody(bodyDraft(record)); }}>素体を開く</button>
            </div>
          )}
          <label className="field"><span>メモ</span><textarea value={avatar.notes} maxLength={400} onChange={(event) => setAvatar({ ...avatar, notes: event.target.value })} /></label>
          <div className="row-actions">
            <button className="button primary" type="button" disabled={busy || !avatar.displayName.trim() || (!!avatar.id && !avatarDirty)} title={`${avatar.id ? "保存" : "追加"}（Ctrl+S）`} onClick={saveAvatar}>{avatar.id ? "保存" : "追加"}</button>
            <button className="button secondary" type="button" disabled={busy || !avatarDirty} onClick={() => { setAvatar(avatarBase); setAliasInput(""); }}>変更を取り消す</button>
            {avatar.id && !avatar.builtin && <button className="button danger" type="button" disabled={busy} onClick={removeAvatar}>削除</button>}
            {avatar.id && avatar.builtin && <span className="meta">初期データのアバターは削除できません</span>}
          </div>
        </div>
      ) : (
        <div
          id="knowledge-editor-panel"
          role="tabpanel"
          aria-labelledby="knowledge-tab-bodies"
          className="panel knowledge-editor"
          ref={editorRef}
        >
          <header className="knowledge-editor-head">
            <h2>{body.id ? bodyBase.displayName : "素体を追加"} <span className="badge">保存で確定</span></h2>
            {bodyDirty && <span className="knowledge-dirty">未保存の変更があります</span>}
          </header>
          <p className="meta">同じ素体に入れたアバターどうしは、片方向けの衣装をもう片方の詳細にも出します。髪は対象外です。</p>
          <label className="field"><span>表示名</span><input value={body.displayName} maxLength={80} onChange={(event) => setBody({ ...body, displayName: event.target.value })} /></label>
          <label className="field"><span>根拠のメモ</span><textarea value={body.note} maxLength={400} placeholder="例：作者が共通素体と案内している" onChange={(event) => setBody({ ...body, note: event.target.value })} /></label>
          <div className="row-actions">
            <button className="button primary" type="button" disabled={busy || !body.displayName.trim() || (!!body.id && !bodyDirty)} title={`${body.id ? "保存" : "追加"}（Ctrl+S）`} onClick={saveBody}>{body.id ? "保存" : "追加"}</button>
            <button className="button secondary" type="button" disabled={busy || !bodyDirty} onClick={() => setBody(bodyBase)}>変更を取り消す</button>
            {body.id && <button className="button danger" type="button" disabled={busy} onClick={removeBody}>削除</button>}
          </div>
          <div className="knowledge-members">
            <h3>この素体のアバター <span className="badge">すぐ保存</span></h3>
            {body.id ? <>
              <p className="note-strong">アバターを入れる・外すと、その場で保存します（上の「保存」ボタンは不要です）。</p>
              <div className="knowledge-member-list">
                {members.map((record) => (
                  <span className="alias-chip" key={record.id}>
                    <button type="button" className="text-link" onClick={() => openAvatar(avatarDraft(record))}>{record.displayName}</button>
                    <button type="button" aria-label={"「" + record.displayName + "」を素体から外す"} disabled={busy} onClick={() => void setMembership(record, null)}>×</button>
                  </span>
                ))}
                {!members.length && <span className="meta">まだ入っていません。</span>}
              </div>
              <input className="search knowledge-member-search" type="search" value={memberQuery} aria-label="入れるアバターを検索" placeholder="入れるアバターを名前で探す" onChange={(event) => setMemberQuery(event.target.value)} />
              {candidates.length > 0 && (
                <div className="list knowledge-candidates">
                  {candidates.map((record) => (
                    <button key={record.id} type="button" disabled={busy} onClick={() => void setMembership(record, body.id)}>
                      <span className="knowledge-item-name">＋ {record.displayName}{record.owned && <span className="badge recommend">所持</span>}</span>
                      {record.baseBody && <span className="knowledge-item-sub">今は「{bodyName.get(record.baseBody)}」。入れるとこちらへ移ります</span>}
                    </button>
                  ))}
                </div>
              )}
              {memberNeedle && !candidates.length && <p className="meta">入れられるアバターが見つかりません。</p>}
            </> : <p className="meta">素体を追加すると、アバターを入れられます。</p>}
          </div>
        </div>
      )}
    </div>
  );
}
