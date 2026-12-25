import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { confirmAction } from "../confirm";
import { productName } from "../desktopProduct";
import type { AgentChange, AgentClient } from "../types";
import { errorText } from "../ui";
import type { NotifyOptions } from "../notice";
import { SettingRow } from "./SettingRow";

function configText(config: AgentClient["config"]): string {
  switch (config) {
    case "none":
      return "未設定";
    case "current":
      return "設定済み";
    case "otherPath":
      return `別の場所の ${productName} を指しています`;
    case "unreadable":
      return "設定ファイルを読めません（手動で設定してください）";
    case "manual":
      return "手動で設定します";
    case "unknown":
      return "確認できません";
  }
}

const SKILL_TEXT: Record<AgentClient["skill"], string> = {
  unsupported: "AI 向けの手順書（SKILL）には対応していません",
  none: "AI 向けの手順書（SKILL）は入っていません",
  current: "AI 向けの手順書（SKILL）は入っています",
  outdated: "AI 向けの手順書（SKILL）が古くなっています",
  foreign: "同じ名前の別の手順書（SKILL）があります",
};

/** エージェントを並べる順：見つかったもの、確かめたもの、名前。 */
export function sortAgents(agents: AgentClient[]): AgentClient[] {
  return [...agents].sort((a, b) =>
    Number(b.installed) - Number(a.installed) || Number(b.verified) - Number(a.verified) || a.label.localeCompare(b.label));
}

/** 「見つかったエージェントすべてに設定」の対象。 */
export function agentsToConfigure(agents: AgentClient[]): AgentClient[] {
  return agents.filter((agent) => agent.installed && agent.automatic && (agent.config === "none" || agent.config === "otherPath"));
}

/** 一括設定ボタンの文言。0 件・手動対応のみ・設定を確かめられない状態を「設定済み」と誤記しない。 */
export function configureAllLabel(agents: AgentClient[] | null): string {
  if (!agents) return "確認中…";
  const pending = agentsToConfigure(agents);
  if (pending.length > 0) return `見つかった ${pending.length} 件に設定`;
  const installed = agents.filter((agent) => agent.installed);
  if (installed.length === 0) return "見つかったエージェントはありません";
  const autoInstalled = installed.filter((agent) => agent.automatic);
  if (autoInstalled.length === 0) return "自動設定できるエージェントはありません";
  if (autoInstalled.some((agent) => agent.config === "unreadable" || agent.config === "unknown")) return "手動で設定してください";
  return "見つかったエージェントは設定済み";
}

function optionLabel(agent: AgentClient): string {
  const marks = [!agent.installed && "見つかりません", !agent.verified && "試験対応"].filter(Boolean);
  return marks.length ? `${agent.label}（${marks.join("・")}）` : agent.label;
}

/** 操作の結果の文。`done` は「{名前}に設定しました」の「に設定しました」の部分。 */
export function changeMessage(change: AgentChange, done: string, unchanged: string): string {
  if (!change.changed.length) return `${change.label}${unchanged}`;
  const backup = change.backups.length ? `。元の設定は ${change.backups.join("、")} に残しました` : "";
  return `${change.label}${done}${backup}`;
}

type AgentRunResult = string | { message: string; persist?: boolean };

/** 設定 → Unity →「AI エージェント連携」の、エージェントごとの設定と SKILL。 */
export function AgentClients({ onNotify, onFail }: { onNotify: (message: string, action?: undefined, options?: NotifyOptions) => void; onFail: (message: string) => void }) {
  const [agents, setAgents] = useState<AgentClient[] | null>(null);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = sortAgents(await api.agentClients());
      setAgents(next);
      setSelected((current) => current || next[0]?.id || "");
    } catch (err) {
      onFail(errorText(err));
    }
  }, [onFail]);

  useEffect(() => { void load(); }, [load]);

  async function run(work: () => Promise<AgentRunResult>) {
    setBusy(true);
    try {
      const result = await work();
      if (typeof result === "string") onNotify(result);
      else onNotify(result.message, undefined, result.persist ? { persist: true } : undefined);
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
      await load();
    }
  }

  const agent = agents?.find((item) => item.id === selected);
  const pending = agents ? agentsToConfigure(agents) : [];
  const configPrimary = agent?.config === "none" || agent?.config === "otherPath";
  const skillPrimary = !configPrimary && (agent?.skill === "none" || agent?.skill === "outdated");
  const needsManual = Boolean(agent && (!agent.automatic || agent.config === "unreadable"));
  const [manualOpen, setManualOpen] = useState(false);

  useEffect(() => {
    setManualOpen(needsManual);
  }, [agent?.id, needsManual]);

  async function configureAll() {
    if (!pending.length) return;
    const names = pending.map((item) => item.label).join("、");
    if (
      !(await confirmAction(
        `${pending.length} 件の AI エージェント（${names}）の設定ファイルに ${productName} を追加します。書き換える前の内容は「.vrclibman-backup」として残します。続けますか？`,
      ))
    ) {
      return;
    }
    void run(async () => {
      const done: string[] = [];
      const failed: string[] = [];
      for (const target of pending) {
        try {
          await api.changeAgentConfig(target.id, true);
          done.push(target.label);
        } catch (err) {
          failed.push(`${target.label}：${errorText(err)}`);
        }
      }
      if (failed.length && !done.length) throw new Error(failed.join("\n"));
      return {
        message: [done.length ? `${done.length} 件に設定しました（${done.join("、")}）。各エージェントを起動し直すと使えます` : "", ...failed].filter(Boolean).join("\n"),
        persist: failed.length > 0,
      };
    });
  }

  async function updateConfig(target: AgentClient, enable: boolean) {
    const pathNote = target.configPath ? `\n対象: ${target.configPath}` : "";
    const message = enable
      ? `${target.label} の設定ファイルに ${productName} を追加します。書き換える前の内容は「.vrclibman-backup」として残します。${pathNote}\n続けますか？`
      : `${target.label} の設定ファイルから ${productName} を外します。書き換える前の内容は「.vrclibman-backup」として残します。${pathNote}\n続けますか？`;
    if (!(await confirmAction(message))) return;
    void run(async () =>
      changeMessage(
        await api.changeAgentConfig(target.id, enable),
        enable ? "に設定しました。エージェントを起動し直すと使えます" : "から外しました",
        enable ? "は、すでに設定済みです" : "には設定されていません",
      ),
    );
  }

  async function updateSkill(target: AgentClient, enable: boolean) {
    const message = enable
      ? `${target.label} に ${productName} の手順書（SKILL）を入れます。続けますか？`
      : `${target.label} から ${productName} の手順書（SKILL）を外します。続けますか？`;
    if (!(await confirmAction(message))) return;
    void run(async () =>
      changeMessage(
        await api.changeAgentSkill(target.id, enable),
        enable ? "に手順書（SKILL）を入れました" : "の手順書（SKILL）を外しました",
        enable ? "に手順書（SKILL）を入れました" : "には手順書（SKILL）が入っていません",
      ),
    );
  }

  return (
    <>
      <SettingRow id="settings-ai-agent-clients" label="AI エージェントへの登録" help={`選んだエージェントの設定ファイルに ${productName} を追加します。ほかの設定はそのまま残し、書き換える前の内容は「.vrclibman-backup」として隣に残します。`}>
        <div className="inline-control">
          <button className={pending.length ? "button primary" : "button secondary"} type="button" disabled={busy || !pending.length} onClick={() => void configureAll()}>
            {configureAllLabel(agents)}
          </button>
        </div>
      </SettingRow>
      <SettingRow id="settings-ai-agent-client" label="エージェント" help="入っていないものには「見つかりません」、この PC で動作を確認していないものには「試験対応」のバッジを付けています。">
        <select aria-label="エージェント" value={selected} disabled={!agents} onChange={(e) => setSelected(e.target.value)}>
          {agents?.map((item) => <option key={item.id} value={item.id}>{optionLabel(item)}</option>)}
        </select>
      </SettingRow>
      {agent && <div className="agent-client">
        <p className={`agent-state ${agent.config === "current" ? "ok" : agent.config === "otherPath" || agent.config === "unreadable" ? "warn" : ""}`} role="status" aria-live="polite">
          <span className="agent-dot" aria-hidden="true" />
          <span>{configText(agent.config)}{agent.skill !== "unsupported" && <span className="meta">・{SKILL_TEXT[agent.skill]}</span>}</span>
        </p>
        {agent.skill !== "unsupported" && (
          <p className="meta">AI 向けの手順書（SKILL）を入れると、AI エージェントが {productName} の操作手順を正確に把握できます。</p>
        )}
        {agent.automatic && <div className="inline-control">
          <button className={configPrimary ? "button primary" : "button secondary"} type="button" disabled={busy} onClick={() => void updateConfig(agent, true)}>{agent.config === "otherPath" ? `この ${productName} に直す` : "設定する"}</button>
          {(agent.config === "current" || agent.config === "otherPath") && <button className="button secondary" type="button" disabled={busy} onClick={() => void updateConfig(agent, false)}>外す</button>}
          {agent.skill !== "unsupported" && agent.skill !== "foreign" && <button className={skillPrimary ? "button primary" : "button secondary"} type="button" disabled={busy} onClick={() => void updateSkill(agent, true)}>{agent.skill === "none" ? "手順書（SKILL）を入れる" : "手順書（SKILL）を入れ直す"}</button>}
          {(agent.skill === "current" || agent.skill === "outdated") && <button className="button secondary" type="button" disabled={busy} onClick={() => void updateSkill(agent, false)}>手順書（SKILL）を外す</button>}
        </div>}
        <details className="settings-details" open={manualOpen} onToggle={(e) => setManualOpen(e.currentTarget.open)}>
          <summary>手動で設定する</summary>
          {agent.note && <p>{agent.note}</p>}
          {agent.configPath && <p className="meta unity-path">設定ファイル：{agent.configPath}</p>}
          <div className="inline-control"><button className="button secondary" type="button" onClick={() => void navigator.clipboard.writeText(agent.manual).then(() => onNotify("設定をコピーしました"), (err) => onFail(errorText(err)))}>コピー</button></div>
          <pre className="meta agent-config" aria-label="手動で設定する内容">{agent.manual}</pre>
        </details>
      </div>}
    </>
  );
}
