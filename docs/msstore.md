# Microsoft Store への自動提出と手動公開

LibManor の Windows 11 x64 版が対象です。初期状態では Microsoft に接続せず、[release](../.github/workflows/release.yml) で MSIX を生成・検査して Artifacts に保存します。自動提出を有効にすると、正式タグのビルド後、GitHub Release が下書きの段階で審査に出せます。**公開するには Partner Center で「Publish now」を押します。** GitHub Release の公開とは独立しています。

v2.3.0 の MSIX は手動で提出し、公開済みです。v2.3.1 は正式タグからの自動提出を試します。事前に Microsoft Store status で公開版と進行中の提出を確認します。手動提出した版のタグを push する場合は `MSSTORE_AUTO_SUBMIT` をオフにしてください。

## 改変履歴を含む MSIX の検査

Store 版 v2.3.0 には改変履歴がありません。v2.3.1 以降では、Windows x64 の GitHub 版と同じ履歴エンジンと Git を組み込みます。

Windows SDK の MakeAppx.exe と同じディレクトリに MakePri.exe が必要です。タスクバー用には既存の透過ロゴから 8 サイズずつの `unplated` と `lightunplated` を用意し、`resources.pri` に登録します。更新前後にタスクバーを確認し、Windows のアクセント色の四角い背景が付かないことを確かめます。

`--test-history` では GitHub 版の履歴の引き継ぎも検査します。破損画像や重複先があるときの中断、元データを切り離した後の作業中バックアップの復元、同じ履歴への追加記録が対象です。配布前には [GitHub 版から Store 版へ引き継ぐ](local-history-recovery.md#github-版から-store-版へ引き継ぐ) の操作も確認します。

1. [Windows 用のビルド環境](development.md#windows-x64-通常版の改変履歴入りインストーラー)を用意し、[配布用の環境変数](updater.md#microsoft-store-版の作成windows-11-x64)を設定し、`npm run build:msstore -- --test-history` で作成します。MSIX を再展開し、同梱の Git で一時プロジェクトを記録します。アプリ内データを空にした状態で標準の保存先を再検出し、別フォルダへの復元結果と元ファイルを照合します。
2. `python -X utf8 -B -m scripts.msstore_submit check` で実行ファイル、Git と DLL 5 点の固定ハッシュ、ライセンス、Unity 拡張、起動宣言を検査します。Git の版を変更する場合は `scripts/local-history/sources.py` が検証した対応ソース ZIP 内の `manifest.json` と `HISTORY_RUNTIME` を照合してください。
3. `git/NOTICE.txt` から案内する同じ版の `LibManor-git-sources.zip` が取得可能な状態で Store 版を公開します。Store の自動提出を有効にする必要はありません。
4. 本番配布前に、登録済みのパッケージからの起動、既存のライブラリと設定の維持、初回記録、Unity 終了時の記録、画像の表示、別フォルダへの復元を確認します。標準の保存先は `%USERPROFILE%\LibManor Store Backups` です。管理情報は Store 専用領域、表示用キャッシュは `project_thumbs` 配下に置きます。

## いつ何が動くか

| 操作 | 条件 | 結果 |
| --- | --- | --- |
| release を main で手動実行 | [ビルド用の変数](updater.md#配布チャンネル)を設定済み | 提出しない。MSIX の検査と SHA-256 の記録まで |
| 正式タグ `vX.Y.Z` を push | 自動提出がオフ | 従来どおり下書き Release と MSIX を作成 |
| 正式タグ `vX.Y.Z` を push | `MSSTORE_AUTO_SUBMIT=true` | MSIX と両 OS の更新情報の生成成功後、審査に提出。合格後は公開保留 |
| Microsoft Store status を main で手動実行 | `MSSTORE_STATUS_CHECK=true` または自動提出がオン | Microsoft の提出と GitHub 公開版の確認のみ |
| 6 時間ごと | 自動提出がオン | 同じ状態確認を実行。結果は Actions の Summary に表示 |

`release` の再実行も元のイベントで動きます。過去のタグの再実行時にも、現在の設定と提出状況を確認してください。GitHub の通常の push や Pull Request、Release の公開操作からは提出しません。

## 初期設定

1. 初回の製品登録、年齢区分と制限付き機能の申告、初回公開は Partner Center で済ませます。初回審査中は自動提出をオフのままにします。対象は製品 ID `9NSVWXFJN8ZS`、パッケージ名 `KeisXR.LibManor`、日本語の掲載情報（ja-JP）、既存の単一 x64 MSIX です。
2. [Microsoft の認証手順](https://learn.microsoft.com/en-us/windows/uwp/monetize/create-and-manage-submissions-using-windows-store-services)に沿って Partner Center と Microsoft Entra ID を関連付け、提出専用アプリを Manager として登録します。この権限でアクセスできる範囲を確認します。
3. GitHub の Settings → Environments で `microsoft-store` を作成します。Deployment branches and tags を Selected branches and tags にし、ブランチ `main` とタグ `v*` に限定します。タグ作成・変更権限もリリース担当者に絞ります。下表の 3 件をこの Environment の Secrets に登録し、更新署名用の `release-signing` と分けます。

   | Environment Secret | 登録する値 |
   | --- | --- |
   | `MSSTORE_TENANT_ID` | ディレクトリ（テナント）ID |
   | `MSSTORE_CLIENT_ID` | アプリケーション（クライアント）ID |
   | `MSSTORE_CLIENT_SECRET` | クライアントシークレットの値。期限前に更新 |

4. ビルド用の既存のリポジトリ変数を確認します。リポジトリ変数 `MSSTORE_STATUS_CHECK` だけを `true` にして [Microsoft Store status](../.github/workflows/msstore-status.yml) を main で手動実行し、製品・発行元・公開版・進行中の提出を照合します。このジョブは認証後に Store の GET だけを使います。手動実行時はアプリ一覧の先頭ページにも対象の製品 ID があるか調べます。他の製品情報は出力しません。一覧の取得に失敗しても LibManor の直接照会を試みます。認証に使うアプリ自体には Manager 権限が必要です。
5. 今後、自動提出へ切り替える場合に限り、リポジトリ変数 `MSSTORE_AUTO_SUBMIT` を小文字の `true` にします。main で release を手動実行してからタグを作成します。新規の自動提出と定期確認を止めるにはこの変数を削除します。実行中の処理や提出済みの審査は取り消されません。

認証情報や署名付きアップロード URL をソース、ログ、問い合わせに貼らないでください。API が非対応の設定で 409 を返す場合は、進行中の提出を確認し、運用を手動に戻します。

### 接続確認で 403 が返る場合

Partner Center の「アカウント設定 → テナント」で開発者アカウントのテナント ID を、「ユーザー管理 → Microsoft Entra アプリケーション」で提出用アプリの Windows ロールとクライアント ID を確認します。Microsoft Store status の手動実行時に、`tenant_id_sha256` と `client_id_sha256` で各 ID を GitHub の設定と照合できます。どちらも任意です。各 ID を小文字、ハイフンあり、改行なしで SHA-256 に変換し、64 桁の 16 進数で指定します。入力値は実行履歴に残るので、シークレットやトークンは入力しないでください。不一致なら認証前に停止します。照合は定期確認や自動提出には適用しません。

両方の ID が一致しても 403 が続く場合は、認証、一覧取得、製品の直接照会のどこまで成功したかを確認します。Microsoft への問い合わせには失敗した処理の UTC 時刻と、応答に含まれていればログの「問い合わせ用 ID」を添えます。

## 版ごとの準備と公開

- [版番号と同梱物](updater.md#版を公開する)を揃え、`.github/msstore-notes/<版>.txt` に日本語の変更点をプレーンテキストで用意します。[2.2.2 の例](../.github/msstore-notes/2.2.2.txt)を参照してください。上限は UTF-16 で 1,500 コード単位です。GitHub 更新の説明は含めません。改変履歴の初回提供時には、既定でオフであることと記録の開始方法を記載します。
- [提出スクリプト](../scripts/msstore_submit.py)は同じ実行の MSIX を取得し、ハッシュ、製品、版、発行元、CPU、制限付き機能、同梱物を確認します。公開版より新しい版だけを扱い、下書き・審査中・公開待ちの提出があると停止します。別の提出は削除しません。
- [MSIX の提出 API](https://learn.microsoft.com/en-us/windows/uwp/monetize/manage-app-submissions)で公開版を複製し、日本語の更新内容と x64 パッケージを差し替えます。`.github/msstore-notes/<版>.certification.txt` があれば審査担当者向けメモも更新します。公開リポジトリなので認証情報や個人情報を記載しないでください。既存パッケージの `PendingDelete` は新しい下書き内だけの指定です。価格、掲載画像、配布設定などは引き継ぎます。公開設定を `Manual` にして保存し、アップロード後に再取得します。設定を確認できなければ審査に送りません。
- Actions の Summary に表示された MSIX の SHA-256、提出番号、実行番号を控えます。提出ジョブの成功は審査の受付を示します。審査結果は状態確認で追跡します。
- `PendingPublication` になったら、対象の提出番号・版を照合し、GitHub 版の公開に合わせて [Partner Center で公開を開始](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/manage-submission-options)します。公開処理には時間差があります。Store 公開後は実機で旧版からの更新、設定の配布元、既存ライブラリの保持を確認します。

## 途中で止まった場合

| 状況 | 対応 |
| --- | --- |
| 既存の提出あり | 状態確認で番号と進行状況を確認します。手動申請や審査中の提出には触れません。先の版の公開後に次のタグの失敗ジョブを再実行できます。 |
| 下書き作成後の中断、`PendingCommit` | 自動で再利用・削除しません。作成した提出番号と対象版を確認します。API が作った未送信の下書きは画面で編集せず、[Microsoft の注意事項](https://learn.microsoft.com/en-us/windows/uwp/monetize/manage-app-submissions)に従って復旧します。不要と確認した下書きを担当者が取り消した後で再実行します。 |
| `CommitStarted` が続く、通信エラー | 重複を避けるため再送せず、状態確認を手動実行します。受付後ならそのまま審査を待ちます。 |
| `CertificationFailed` などの失敗 | Partner Center の認定レポートを確認します。アプリを修正する場合は版を上げます。自動で再提出しません。 |

## オフライン検証

Python 3.11 以降の標準ライブラリで動きます。リポジトリ直下で実行します。

```sh
python -B -m unittest discover -s test -p 'test_msstore*.py'
node --test test/msstore.test.mjs test/updater-release.test.mjs
```

ビルド用の変数と現在の版の MSIX が揃っていれば `python -X utf8 -B -m scripts.msstore_submit check` で検査できます。自動提出がオンの設定では版別の更新内容も確認します。検査は Microsoft に接続しません。
