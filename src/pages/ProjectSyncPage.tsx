import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useOptionalShell } from "../App";
import { api } from "../api";
import { confirmAction } from "../confirm";
import { productName } from "../desktopProduct";
import { SettingRow } from "../components/SettingRow";
import { SettingsLink } from "../components/SettingsLink";
import { ProjectSyncWorkspace } from "../components/projectSync/ProjectSyncWorkspace";
import {
  checkHasAttention,
  checkLines,
  connectedText,
  pairedText,
  tokenStateText,
  transportText,
  type ProjectSyncEnvironment,
  type ProjectSyncTokenState,
} from "../projectSync";
import { errorText } from "../ui";

function withNote(text: string, note: string | null | undefined): string {
  return note ? `${text} ${note}` : text;
}

/**
 * 「プロジェクト同期」（docs/project-sync.md）。設定でオンにしたときだけサイドバーに出る。
 * プロジェクトの一覧・同期・受け取り・同期の設定（`components/projectSync/`）と、環境の確認、
 * サーバーへの登録（ペアリングコード・接続文字列）と、その状態の確認。
 * ペアリングコードと接続文字列は送ったらすぐ入力欄から消し、保存もログもしない。結果の文はエンジンの文のまま、
 * 上部のポップアップ帯に出す。
 * `focus` は通知などから開いた行のパス（`#/project-sync/item/<パス>`）。`focusRequest` は同じ行き先が
 * もう一度届いた回数（OS の通知を続けて押したとき）。
 */
export function ProjectSyncPage({ focus = null, focusRequest = 0 }: { focus?: string | null; focusRequest?: number } = {}) {
  const shell = useOptionalShell();
  const [environment, setEnvironment] = useState<ProjectSyncEnvironment | null>(null);
  const [environmentError, setEnvironmentError] = useState<string | null>(null);
  const [token, setToken] = useState<ProjectSyncTokenState | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [connection, setConnection] = useState("");
  const [allowPlainHttp, setAllowPlainHttp] = useState(false);
  const [serverOnlyUser, setServerOnlyUser] = useState("");
  // 登録・登録を消すを始めるたびに進める。最初の読み込みの答えが後から届いても、新しい状態を戻さない。
  const generation = useRef(0);
  // 最初の読み込みは、利用者がまだ触っていない欄だけを埋める。
  const serverUrlEdited = useRef(false);
  const allowPlainHttpEdited = useRef(false);
  const forgetting = useRef(false);

  const reportResult = useCallback(
    (ok: boolean, text: string, lines: string[] = [], persist = false) => {
      if (!shell) return;
      const body = [text, ...lines].filter(Boolean).join("\n");
      if (!body) return;
      if (ok) {
        shell.notify(body, undefined, persist ? { persist: true } : undefined);
      } else {
        shell.fail(body);
      }
    },
    [shell],
  );

  const showToken = useCallback((state: ProjectSyncTokenState, initial = false) => {
    setToken(state);
    setTokenError(null);
    if (state.server_url && !(initial && serverUrlEdited.current)) setServerUrl(state.server_url);
    if (!(initial && allowPlainHttpEdited.current)) setAllowPlainHttp(Boolean(state.plain_http_allowed));
  }, []);

  useEffect(() => {
    let live = true;
    const started = generation.current;
    api.projectSyncEnvironment().then(
      (next) => { if (live) setEnvironment(next); },
      (err: unknown) => { if (live) setEnvironmentError(errorText(err)); },
    );
    api.projectSyncTokenState().then(
      (next) => { if (live && generation.current === started) showToken(next, true); },
      (err: unknown) => { if (live && generation.current === started) setTokenError(errorText(err)); },
    );
    return () => { live = false; };
  }, [showToken]);

  async function pair(event: FormEvent) {
    event.preventDefault();
    const secret = passphrase;
    // 送ったら、うまくいってもいかなくても入力欄から消す。
    setPassphrase("");
    generation.current += 1;
    setBusy(true);
    try {
      const outcome = await api.projectSyncPair(serverUrl.trim(), username.trim() || null, secret, allowPlainHttp);
      showToken(outcome);
      reportResult(
        true,
        withNote(pairedText(outcome), outcome.unencrypted_note),
        checkLines(outcome.check),
        Boolean(outcome.unencrypted_note) || checkHasAttention(outcome.check),
      );
    } catch (err) {
      reportResult(false, errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function connect(event: FormEvent) {
    event.preventDefault();
    const secret = connection;
    setConnection("");
    generation.current += 1;
    setBusy(true);
    try {
      const state = await api.projectSyncConnect(secret, allowPlainHttp);
      showToken(state);
      reportResult(
        true,
        withNote(connectedText(state), state.unencrypted_note),
        checkLines(state.check),
        Boolean(state.unencrypted_note) || checkHasAttention(state.check),
      );
    } catch (err) {
      reportResult(false, errorText(err));
    } finally {
      setBusy(false);
    }
  }

  /** トークンなしで URL とユーザー名だけ保存する（ブラウザでサインインする PC）。 */
  async function saveServerOnly(event: FormEvent) {
    event.preventDefault();
    generation.current += 1;
    setBusy(true);
    try {
      showToken(await api.projectSyncSetServer(serverUrl.trim(), serverOnlyUser.trim(), allowPlainHttp));
      reportResult(true, "サーバーの URL とユーザー名を保存しました（トークンは保存していません）。");
    } catch (err) {
      reportResult(false, errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function forget() {
    // 確認の答えから画面が「処理中」になるまでの間に、もう 1 回押されても 2 回は走らせない。
    if (forgetting.current) return;
    forgetting.current = true;
    try {
      if (!await confirmAction("この PC に登録したトークンを、OS の資格情報ストアから消します。サーバーに作られたトークンは残ります（サーバーの設定 → アプリケーション から消せます）。")) return;
      generation.current += 1;
      setBusy(true);
      showToken(await api.projectSyncTokenForget());
      reportResult(true, "登録を消しました。");
    } catch (err) {
      reportResult(false, errorText(err));
    } finally {
      forgetting.current = false;
      setBusy(false);
    }
  }

  // 確認に失敗したときは「確認中」のままにしない。
  const checking = environmentError ? "確認失敗" : "確認中";

  const transport = token ? transportText(token.transport) : null;
  const stateLines = token ? checkLines(token.check) : [];

  return (
    <section className="import-page project-sync-page" aria-busy={busy || undefined}>
      <div className="page-head">
        <div>
          <h1>プロジェクト同期</h1>
          <p>
            Unity プロジェクトを、自分で用意したサーバー（Forgejo）を通して PC の間で同期するための試験的な機能です。
            初めて使うときは、下の「サーバーに登録」でこの PC を登録してから、プロジェクトを取り込むか、サーバーから受け取ってください。
          </p>
        </div>
      </div>
      <div className="settings-sections">
        <ProjectSyncWorkspace focus={focus} focusRequest={focusRequest} />
        <section className="settings-section" aria-labelledby="project-sync-environment">
          <header>
            <h2 id="project-sync-environment">環境の確認</h2>
            <p>同期には Git と Git LFS が要ります。</p>
          </header>
          {environmentError && <p className="note-strong error-text" role="alert">{environmentError}</p>}
          <SettingRow
            id="project-sync-git"
            label="Git"
            note={environment === null ? (environmentError ? undefined : "確認中…") : environment.git ?? "見つかりません。Git をインストールしてください。"}
          >
            <span className={environment === null || environment.git ? "badge" : "badge attention"}>{environment === null ? checking : environment.git ? "あり" : "なし"}</span>
          </SettingRow>
          <SettingRow
            id="project-sync-git-lfs"
            label="Git LFS"
            note={environment === null ? (environmentError ? undefined : "確認中…") : environment.gitLfs ?? "見つかりません。Git LFS をインストールしてください。"}
          >
            <span className={environment === null || environment.gitLfs ? "badge" : "badge attention"}>{environment === null ? checking : environment.gitLfs ? "あり" : "なし"}</span>
          </SettingRow>
          {token?.helper_problem && (
            <p className="note-strong error-text" id="project-sync-helper-problem">{token.helper_problem}</p>
          )}
        </section>

        <section className="settings-section" aria-labelledby="project-sync-register">
          <header>
            <h2 id="project-sync-register">サーバーに登録</h2>
            <p>
              サーバーで setup.sh pair（Windows のサーバーは setup.ps1 pair）を実行すると、アドレスとペアリングコードが表示されます。ペアリングコードは1回だけ、10 分だけ使えます。
              登録すると、この PC 専用のトークンが OS の資格情報ストアに入り、ペアリングコードはもう要りません。ペアリングコードはこのアプリに保存しません。
            </p>
          </header>
          <form className="project-sync-card" id="project-sync-pair" onSubmit={(event) => void pair(event)}>
            <h3>アドレスとペアリングコードで登録</h3>
            <label className="field">
              <span>サーバーのアドレス</span>
              <input
                type="text"
                spellCheck={false}
                autoComplete="off"
                placeholder="http://forgejo.example.test:3000/"
                value={serverUrl}
                disabled={busy}
                onChange={(event) => {
                  serverUrlEdited.current = true;
                  setServerUrl(event.target.value);
                }}
              />
            </label>
            <label className="field">
              <span>ペアリングコード</span>
              <input
                type="password"
                spellCheck={false}
                autoComplete="off"
                placeholder="ABCDE-FGHJK"
                value={passphrase}
                disabled={busy}
                onChange={(event) => setPassphrase(event.target.value)}
              />
            </label>
            <label className="field">
              <span>ユーザー名</span>
              <small className="meta">サーバーに表示された場合のみ入力します。空欄の場合は vcc を使用します。</small>
              <input
                type="text"
                spellCheck={false}
                autoComplete="off"
                placeholder="vcc"
                value={username}
                disabled={busy}
                onChange={(event) => setUsername(event.target.value)}
              />
            </label>
            <div>
              <button className="button primary" type="submit" disabled={busy || serverUrl.trim() === "" || passphrase === ""}>
                {busy ? "登録しています…" : "ペアリングコードで登録"}
              </button>
            </div>
          </form>
          <details className="settings-details" id="project-sync-connect">
            <summary>接続文字列で登録</summary>
            <form className="project-sync-card" onSubmit={(event) => void connect(event)}>
              <label className="field">
                <span>接続文字列</span>
                <small className="meta">サーバーの初回起動ログか登録済みの PC から、vccsync1: で始まる 1 行をコピーしてください。</small>
                <input
                  type="password"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="vccsync1:…"
                  value={connection}
                  disabled={busy}
                  onChange={(event) => setConnection(event.target.value)}
                />
              </label>
              <p className="meta">接続文字列はトークンを含むので、パスワードと同じく秘密です。</p>
              <div>
                <button className="button secondary" type="submit" disabled={busy || connection.trim() === ""}>
                  {busy ? "登録しています…" : "接続文字列で登録"}
                </button>
              </div>
            </form>
          </details>
          <details className="settings-details" id="project-sync-server-only">
            <summary>URL とユーザー名だけ保存</summary>
            <p className="meta">ブラウザでサインインする場合に使用します。</p>
            <form className="project-sync-card" onSubmit={(event) => void saveServerOnly(event)}>
              <p className="meta">上の「サーバーのアドレス」と、このユーザー名を保存します。トークンは保存しません。</p>
              <label className="field">
                <span>ユーザー名</span>
                <input
                  type="text"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="alice"
                  value={serverOnlyUser}
                  disabled={busy}
                  onChange={(event) => setServerOnlyUser(event.target.value)}
                />
              </label>
              <div>
                <button className="button secondary" type="submit" disabled={busy || serverUrl.trim() === "" || serverOnlyUser.trim() === ""}>
                  {busy ? "保存しています…" : "URL とユーザー名を保存"}
                </button>
              </div>
            </form>
          </details>
          <label className="check-row" id="project-sync-allow-http">
            <input
              type="checkbox"
              checked={allowPlainHttp}
              disabled={busy}
              onChange={(event) => {
                allowPlainHttpEdited.current = true;
                setAllowPlainHttp(event.target.checked);
              }}
            />
            <span>このサーバーに限って、暗号化されていない http:// でペアリングコードやトークンを送ることを許可する。LAN・VPN 内のアドレスや名前の場合は不要です。</span>
          </label>
        </section>

        <section className="settings-section" aria-labelledby="project-sync-state">
          <header>
            <h2 id="project-sync-state">登録の状態</h2>
            <p>トークン自体は表示しません。</p>
          </header>
          {tokenError && <p className="note-strong error-text" role="alert">{tokenError}</p>}
          {token === null && !tokenError && <p className="meta" role="status">読み込み中…</p>}
          {token && (
            <>
              <SettingRow id="project-sync-server" label="サーバー">
                <span className="meta">{token.server_url || "まだありません"}</span>
              </SettingRow>
              <SettingRow id="project-sync-user" label="ユーザー名">
                <span className="meta">{token.username || "まだありません"}</span>
              </SettingRow>
              <SettingRow
                id="project-sync-registered"
                label="登録"
                help={transport ? `接続：${transport}` : undefined}
                note={withNote(tokenStateText(token), token.unencrypted_note)}
              >
                <button className="button secondary" type="button" disabled={busy || !token.registered} onClick={() => void forget()}>
                  登録を消す
                </button>
              </SettingRow>
              {stateLines.map((line) => <p key={line} className="meta">{line}</p>)}
            </>
          )}
        </section>

        <section className="settings-section" aria-labelledby="project-sync-later">
          <header>
            <h2 id="project-sync-later">制限事項・機能の無効化</h2>
            <p>
              同期は {productName} が動いている間だけ行います。設定の「バックグラウンドで動作」がオンなら、ウィンドウを閉じても続き、ログイン時の起動でも始まります。
              競合と、手を入れるまで同期が止まるエラーは OS の通知でもお知らせします（ロック待ち・オフラインはこのタブの「通知」だけ）。
              Unity エディタ拡張からの同期操作には現在対応していません。
            </p>
          </header>
          <SettingRow
            id="project-sync-switch"
            label="この機能を止める"
            help="オフにすると同期を止めます（ファイル、.git、サーバーのデータは消しません）。プロジェクト画面の「開く」は、開く前に同期しません。この機能は設定の「Unity」→「プロジェクト同期」でオフにできます。"
          >
            <SettingsLink section="settings-unity">設定を開く</SettingsLink>
          </SettingRow>
        </section>
      </div>
    </section>
  );
}
