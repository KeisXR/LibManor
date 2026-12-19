import { useId } from "react";
import type { Settings } from "../types";

export const AV_SCAN_PRIVACY = "セキュリティ製品の設定によっては、外部への照会や、検査したファイルのサンプル提出が行われることがあります。";
export const CONFIRMATION_LIMITS = "どのレベルでも検査を行い、DLL・解析未完了・高リスクは必ず確認します。脅威の検出やパッケージの構造不正があれば渡せません。";

type Level = Settings["importConfirmation"];
const levels = [
  {
    value: "minimal", label: "最小限", summary: "通信やファイル操作だけなら確認を省略",
    help: "外部への送信やファイルの削除を見過ごす可能性があります。",
  },
  {
    value: "standard", label: "標準", summary: "通信やファイル操作があれば確認",
    help: "エディタ拡張や編集・ビルド時の処理（NDMF など）だけなら確認を省きます。",
  },
  {
    value: "strict", label: "厳格", summary: "要確認の所見が 1 件でもあれば確認",
    help: "エディタ拡張だけでも確認します。参考情報だけなら確認を省きます。",
  },
] as const;

function LevelShield({ level }: { level: Level }) {
  return (
    <svg className="confirmation-shield" viewBox="0 0 46 46" aria-hidden="true">
      <circle className="confirmation-thumb" cx="23" cy="23" r="22" fill="none" strokeWidth="2" />
      <circle className="confirmation-disc" cx="23" cy="23" r="17.5" />
      <svg x="13" y="13" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2.5c2.6 1.8 5.4 2.8 8 3.3v5.1c0 4.8-3.1 8.5-8 10.6-4.9-2.1-8-5.8-8-10.6V5.8c2.6-.5 5.4-1.5 8-3.3Z" />
        {level === "minimal" && <path d="M9 11.5h6" />}
        {level === "standard" && <path d="m8.6 11.6 2.3 2.3 4.7-5" />}
        {level === "strict" && <>
          <rect x="9" y="10.5" width="6" height="5" rx="1" strokeWidth="1.5" />
          <path d="M10 10.5V9a2 2 0 0 1 4 0v1.5" strokeWidth="1.5" />
        </>}
      </svg>
    </svg>
  );
}

// 表示用の代表例。確認を省けるかは検査ごとに Rust が決める。
const comparison = [
  ["参考情報のみ・所見なし", "省略", "省略", "省略"],
  ["エディタ拡張・NDMF のみ", "省略", "省略", "確認"],
  ["通信・ファイル操作", "省略", "確認", "確認"],
  ["外部アプリの起動・パッケージ導入", "確認", "確認", "確認"],
  ["DLL・解析未完了", "確認", "確認", "確認"],
  ["高リスクの所見", "手動選択", "手動選択", "手動選択"],
  ["パッケージの構造不正", "停止", "停止", "停止"],
] as const;

function LevelComparison({ current, windows }: { current: Level; windows: boolean }) {
  const rows = windows
    ? [...comparison, ["AMSI で脅威を検出・管理者が禁止", "停止", "停止", "停止"]]
    : comparison;
  return (
    <details className="confirmation-comparison">
      <summary>3段階の違いを見る</summary>
      <table aria-label="確認レベルごとのインポート前の動作">
        <thead>
          <tr>
            <th scope="col">検査結果の例</th>
            {levels.map(({ value, label }) => (
              <th key={value} scope="col" aria-current={current === value ? "true" : undefined}>
                {current === value && <span aria-hidden="true">✓ </span>}{label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, ...cells]) => (
            <tr key={name}>
              <th scope="row">{name}</th>
              {levels.map(({ value }, i) => (
                <td key={value} data-current={current === value || undefined} data-outcome={cells[i]}>{cells[i]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="meta">省略するのは確認画面だけです。複数の所見がある場合は、より厳しい条件を適用します。</p>
      <p className="meta">「手動選択」は初めからチェックが外れています。「停止」は Unity に渡せません。</p>
    </details>
  );
}

export function ImportConfirmation({ value, onChange, disabled, windows }: {
  windows: boolean;
  value: Level;
  onChange: (value: Level) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const index = levels.findIndex((level) => level.value === value);
  const active = levels[index] ?? levels[2];
  return (
    <div className="import-confirmation" data-level={active.value}>
      <div className="confirmation-scale">
        <div className="confirmation-rail" aria-hidden="true" />
        <input type="range" min={0} max={2} step={1} value={index < 0 ? 2 : index}
          aria-label="インポート時の確認レベル" aria-valuetext={active.label} aria-describedby={id}
          disabled={disabled} onChange={(e) => onChange(levels[Number(e.currentTarget.value)]!.value)} />
        {levels.map((level) => (
          <button type="button" key={level.value} aria-pressed={active === level} disabled={disabled}
            onClick={() => onChange(level.value)}>
            <LevelShield level={level.value} />
            <span className="confirmation-label">
              {level.label}{level.value === "standard" && <span className="confirmation-pick">推奨</span>}
            </span>
          </button>
        ))}
      </div>
      <div className="confirmation-detail" id={id} aria-live="polite" aria-atomic="true">
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
          strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {active.value === "minimal"
            ? <path d="M8.7 3.4a1.5 1.5 0 0 1 2.6 0l7 12a1.5 1.5 0 0 1-1.3 2.2H3a1.5 1.5 0 0 1-1.3-2.2zM10 8v3.5m0 3h.01" />
            : <><circle cx="10" cy="10" r="8" /><path d="M10 9v5m0-8h.01" /></>}
        </svg>
        <div>
          <strong>{active.summary}</strong>
          <p className="meta">{active.help}</p>
        </div>
      </div>
      <LevelComparison current={active.value} windows={windows} />
    </div>
  );
}
