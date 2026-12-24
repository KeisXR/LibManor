import { memo } from "react";
import { useAppUpdater } from "../useAppUpdater";
import { SetDialogFrame } from "./SetDialogFrame";
import { UpdateAction, UpdateFeedback, UpdateProgress } from "./UpdateAction";
import "../updateNotes.css";

function releaseChanges(notes: string | null, version: string) {
  // 配布用の本文にはダウンロード手順も含まれる。見出しがない版は全文を残す。
  const lines = notes?.trim().split(/\r?\n/) ?? [];
  const heading = lines.findIndex((line) => line.trim() === `## v${version} の変更`);
  if (heading < 0) return lines.join("\n");
  const changes = lines.slice(heading + 1);
  const end = changes.findIndex((line) => line.startsWith("## "));
  return changes.slice(0, end < 0 ? undefined : end).join("\n").trim();
}

const Changes = memo(function Changes({ version, notes }: { version: string; notes: string | null }) {
  const changes = releaseChanges(notes, version);
  return (
    <div className="update-changes" tabIndex={0}>
      {changes ? changes.split(/\n\s*\n/).map((block, index) => {
        // 見出しと箇条書きだけを整え、配信される文字列は HTML として解釈しない。
        if (/^### [^\n]+$/.test(block)) return <h3 key={index}>{block.slice(4)}</h3>;
        const lines = block.split("\n");
        if (lines.every((line) => line.startsWith("- "))) {
          return <ul key={index}>{lines.map((line, i) => <li key={i}>{line.slice(2)}</li>)}</ul>;
        }
        return <p key={index}>{block}</p>;
      }) : <p>このバージョンの変更点は掲載されていません。</p>}
    </div>
  );
});

export function UpdateNotesDialog({ onClose, workInProgress }: {
  onClose: () => void;
  workInProgress: boolean;
}) {
  const { status, pending } = useAppUpdater();
  if (!status?.version) return null;
  const installing = status.phase === "installing" || (status.phase === "ready" && pending);
  return (
    <SetDialogFrame className="update-notes-dialog" title={`v${status.version} の変更点`} onClose={onClose} closeDisabled={installing}>
      <Changes version={status.version} notes={status.notes} />
      <div className="update-notes-status">
        <UpdateProgress />
        {status.phase === "ready" && !pending && <p role="status">更新の準備ができました。</p>}
        {installing && <p role="status">再起動の準備中…</p>}
        <UpdateFeedback workInProgress={workInProgress} />
      </div>
      <footer>
        <button type="button" className="button secondary" onClick={onClose} disabled={installing}>
          {status.phase === "downloading" ? "閉じて続ける" : "あとで"}
        </button>
        <UpdateAction workInProgress={workInProgress} />
      </footer>
    </SetDialogFrame>
  );
}
