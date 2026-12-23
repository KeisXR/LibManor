# LibManor への移行実装

このページは開発・配布担当者向けです。インストールやコピー元の選び方は [利用者向けの引き継ぎガイド](libmanor-migration-guide.md) を参照してください。

通常の開発と検証は LibManor を使う。[ビルドの分離](#ビルドの分離)と[配布とアプリ内更新](updater.md)を参照。以下の移行試験の記述は 2026-12-18 時点の記録を含む。

## しばらく起動しなかった人の更新経路

| 対象 | 開くファイル | 内容 |
| --- | --- | --- |
| VRCLibMan 旧版と中継版 B の通常更新 | `latest.json` | VRCLibMan の最終中継版 B に固定 |
| B の「LibManor への移行」 | `migration-v1.json` | 引き継ぎを検証した LibManor の版 M に固定 |
| 移行後の通常更新、新規の LibManor | `libmanor-latest.json` | LibManor 最新安定版 N |

**B は公開済みのすべての VRCLibMan 安定版より新しくする。** 同じ番号では更新にならない。公開直前に旧版の最新番号を再確認する。[Windows の導入と更新試験](verification.md#libmanor-のインストールとアプリ内更新2026-12-18windows-x64) では 1.1.0 と 1.2.0 の両方から、仮の B = 1.3.0、M = 2.0.0、N = 2.2.0 を使った。

B < M ≤ N を満たす別々の安定版を使う。最初は M = N とし、後続のリリースでは N だけを進める。B と M のタグ付き実体と署名を保全し、毎回の Latest に3ファイルを載せる。古いアプリが読むのは旧リポジトリの URL だけなので、改名後の GitHub の転送と、古いクライアントによる追従の実測が公開条件になる。旧名のリポジトリを新しく作らない。

中継版のサイドバーと「設定 → アプリ情報 → アプリの更新」に移行の入口を表示する。自動更新の設定に関係なく、利用者が操作するまで移行用の通信は行わない。Windows x64 は M の版・公式タグ URL・署名を検証し、インストーラを新規作成する。ZoneId=3 を確認し、再検証後に通常の対話モードで起動して B を終了する。Apple Silicon Mac は対象版の公式ページを開く。DMG の導入と旧アプリの終了は利用者が行う。

## 切り替え時の外観

`feat/libmanor-migration` に `feat/libmanor-shell` の外観と検索欄の修正（`a7b2731` まで）を取り込んだ。版番号と公開先の切り替えは配布時に別途行う。旧版と中継版は従来のアイコンと外観を使う。引き継ぎ専用の窓は LibManor のアイコンと OS 標準の枠を使い、引き継ぎ後に通常画面で新しい外観に切り替わる。

- 通常画面のタイトルバーと左列には Windows 11 で標準 Mica に背景色を 32% 重ね、Windows 10 と macOS では同じ不透明な背景色を使う。本文の左上を 8px 丸める。macOS の信号ボタンと Linux の標準の枠を維持する。詳細は [デザインガイド](design/README.md#libmanor-の通常画面) を参照。
- アプリ名、トレイ、ブラウザ別窓、案内と配布用拡張の表記を製品ごとに切り替える。ロゴ原本は [07F の無地版](../public/libmanor.svg)。ファイルの実際の保存場所、Unity の既存メニュー、通信ヘッダー、署名検証や拡張の識別子は表示名の置換対象から外す。
- LibManor の Tauri 設定は起動・ビルドの前に `dist-artifacts/bundled-extension` へ配布用と同じ拡張を生成する。作業用の `extension/` は従来名を保つ。

## Windows の日常利用テスト版

`npm run build:preview` で Windows x64 用の NSIS インストーラーを生成する。ローカル専用で配布 CI の切り替えには使わない。製品名は LibManor Preview、識別子は `app.libmanor.preview`、実行ファイルは `LibManorPreview.exe`。同梱の拡張と Windows 通知は専用の `libmanor-preview` スキームで起動する。旧版と正式版の URL 関連付けを引き取らず、署名鍵も更新先も設定しない。

- VRCLibMan をトレイからも終了し、初回画面でコピーを選ぶ。旧 DB がなければ通常の初期設定が開く。データは `%APPDATA%\app.libmanor.preview` に保存する。旧 DB を編集した場合の確認は正式版と同じ。
- コピー先では常駐・ログイン起動、プロジェクト同期、リモート自動コピー、ダウンロードの自動配置、内蔵ブラウザの自動登録、起動時の更新確認をオフにする。拡張の接続鍵、MCP と Unity の認証コードと有効設定を持ち込まない。起動時にはダウンロード待機フォルダを整理しない。
- 外部のライブラリ、ダウンロード先、Unity プロジェクト自体は複製しない。手動のファイル配置や同期を行えば実際のファイルに反映される。連携の受信ポートとブラウザ拡張の ID は共通なので、トレイを含めて片方ずつ起動する。普段の拡張の再ペアリングを避けたい場合は別のブラウザプロファイルを使う。

## ビルドの分離

`npm run tauri dev` と `npm run tauri build` は [tauri.conf.json](../src-tauri/tauri.conf.json) の LibManor を使う。旧版と中継版は次の設定を `--config` で指定する。配布 CI の `LIBMANOR_CHANNEL` は別に指定し、公開先との照合を維持する。

| `LIBMANOR_CHANNEL`（配布 CI） | ローカルの追加設定 | 製品と保存先 |
| --- | --- | --- |
| `legacy` | [tauri.legacy.conf.json](../src-tauri/tauri.legacy.conf.json) | VRCLibMan、`app.vrclibman.desktop` |
| `bridge` | [tauri.bridge.conf.json](../src-tauri/tauri.bridge.conf.json) | 旧製品の名前、ID、通常更新先を維持し、移行機能を有効化 |
| `libmanor` | なし（既定） | LibManor、`app.libmanor.desktop`。旧 NSIS のレジストリ削除フックを外す |

従来の `--config src-tauri/tauri.libmanor.conf.json` も互換用に残している。署名鍵を使わずにビルドした B は移行先のインストーラを起動しない。生成物のインストールや起動には隔離した OS ユーザーまたは VM を使う。

```sh
npm run tauri dev -- --config src-tauri/tauri.legacy.conf.json
npm run tauri build -- --debug --config src-tauri/tauri.bridge.conf.json --bundles nsis --ci
npm run tauri build -- --debug --bundles nsis --ci
```

CI は [configure-updater.mjs](../scripts/configure-updater.mjs) が配布設定と更新署名設定を合わせる。B は `KeisXR/VRCLibMan`、新系列は `KeisXR/LibManor` を想定する。改名後にチャンネルが未設定のままなら停止する。中継版を旧名で準備してから改名する順序が前提。改名後に B の修正版を作る経路は別途整備が必要。

## 3つの更新ファイルを準備する

1. 配布に使う鍵は従来と同じものを使う。B の署名済み Windows、Mac 成果物に対応する承認済みの `latest.json` を `.github/libmanor-pins/` に置く。実際のファイルのハッシュと署名、タグ、ダウンロード先を照合する。
2. 初回の M では下書きの両 OS の成果物と署名が揃ってから、下記の手順で固定候補を作る。下書きの `assets.json`、署名ファイル群、本文は [finalize-updater.yml](../.github/workflows/finalize-updater.yml) と同じ入力を使う。バージョンは先頭の v を除く。例の引数は実際の値に置き換える。
3. `migration-v1.json` と `pins.sha256` を B と合わせて独立にレビューする。比較対象のタグ付き実体、署名、更新用の公開鍵は別途確認する。ハッシュファイルはバイト列の取り違えを検出するもので、署名やレビューの代わりにはならない。固定ファイル未準備の初回下書きでは更新情報の添付が停止する。承認済みファイルを反映した時点で下書きの再生成手順を使う。
4. [release.yml](../.github/workflows/release.yml) と再生成の両方が [release-feeds.mjs](../scripts/release-feeds.mjs) を通る。旧版はタグの生成スクリプトを従来どおり呼ぶ。新系列は固定2ファイルの SHA-256、対象 OS、リポジトリ、版順、署名内の版、M = N の場合の URL と署名の一致を確認してから下書きへ添付する。未承認・不一致時は公開しない。再実行前に既存の下書きの添付物も確認する。

```sh
node scripts/create-updater-manifest.mjs --product LibManor <version> KeisXR/LibManor <assets.json> <signatures-dir> <notes.md> <current.json>
node scripts/libmanor-feeds.mjs --prepare-initial-pin .github/libmanor-pins <current.json>
node scripts/libmanor-feeds.mjs .github/libmanor-pins <current.json> <empty-output-dir>
```

初回の固定操作は手動で一度だけ行う。後続版では既存の固定ファイルを使い、最後のコマンドでオフライン検査ができる。テスト用の更新ファイルや鍵を本番用の固定フォルダに置かない。

## Preview から正式版に引き継ぐ

1. VRCLibMan と LibManor Preview をトレイからも終了し、正式版の LibManor を初めて起動する。
2. 両方のライブラリがある場合は、ファイル数と必要な空き容量を確認し、正式版で使いたい方を選ぶ。最初はどちらも選択されていない。Preview だけがある場合もコピーには「データを引き継ぐ」の操作が必要。「終了」なら次の起動で選び直せる。
3. コピーが終わったら「再起動する」を押す。元のデータは両方とも残る。正式版の DB が作られた後は切り替えや上書きを行わない。

Preview を選ぶと、Preview での編集、設定、管理画像をコピーする。VRCLibMan だけにある変更や連携設定を混ぜない。Preview でオフの連携は必要に応じて正式版で設定する。外部ファイルは引き続き同じ場所を参照する。

旧版から作った Preview は、完了記録を DB と照合し、作業用コピー上でのみ正式版用の新しい記録に置き換える。単独で初期設定した Preview にも対応する。正式版の DB 設定 `.libmanor-origin-v1` に `preview` を保存し、以後の変更確認は Preview を対象とする。従来の完了記録は VRCLibMan 由来として扱う。選んだ DB がなくなっても別のライブラリに自動で切り替えない。

## ライブラリの安全条件

- B と LibManor はプロセス間のファイルロックを共有する。B は通常起動前に、更新が必要な旧スキーマのバックアップを旧フォルダへ上書き禁止で作る。中断後の再試行でも以前のバックアップを残す。
- LibManor は通常画面、DB 作成、画像整理、連携鍵の出力、HTTP 受信、同期処理より先に保存先を確認する。旧 DB だけがある場合は件数と容量を示し、操作を待つ。「終了」で新しい DB は作られない。移行時には旧版の単一起動機構とポート 17321 も確認する。
- SQLite Backup API で WAL 込みのコピーを同一ボリュームの作業フォルダへ作り、コピー上でスキーマを更新する。旧 DB や外部ライブラリを移動しない。`thumbs`、`previews`、`hero_images`、`project_thumbs` だけを複製する。リンクや特殊ファイルを拒否する。商品・アバター・Unity プロジェクトの管理画像と `asset-set.v1:*` の `coverPath` を旧管理フォルダ配下に限定して変換する。
- 整合性・外部キーと、ID、手動ロック、ファイル・アカウント・注文・拡張の関連付けを照合する。v19 は移行元と比較し、旧スキーマはスキーマ更新後のコピーを基準にする。未割当の注文は未割当のまま残す。
- 検査後にディレクトリ単位で確定する。完了記録とコピー先 DB の識別値が一致すれば、次回起動から新 DB を使い、B の旧 DB 編集を止める。両方の DB があり対応を確認できない場合は自動結合も削除もせず停止する。失敗時は旧データと既存の新データを保全する。異常終了で残った作業フォルダは自動採用しない。
- BOOTH の WebView セッション、Unity 索引、検査キャッシュ、認証ファイルはフォルダごと複製しない。再ログインが必要な場合がある。既存の外部ツールの登録先や Unity プロジェクトは自動編集しない。

## 最新版の直接導入と旧版での再編集

中継版を通らず LibManor 最新版 N を入れた場合も初回起動で同じ引き継ぎ処理を通る。移行前の VRCLibMan は完了記録を認識できず、LibManor 終了中に旧 DB を編集できる。引き継ぎ画面でも、以後は LibManor を使うよう案内する。

- コピー直後、スキーマ更新やパス変換の前に SQLite の各テーブルの定義と行から SHA-256 を計算し、新 DB の設定 `.libmanor-source-v1` に保存する。旧 DB が残る間は起動ごとに読み取り専用で照合する。WAL 内で確定した変更も含み、チェックポイントだけでは警告しない。ファイル本体だけの差し替えや外部のフォルダは比較の対象外。
- 変更があるとき、または以前の移行で比較記録がないときは、通常起動の前に確認を求める。「終了」では記録を更新しない。「LibManor のデータで再起動」では旧 DB の内容、コピー先の完了記録、前回の比較値を再確認し、新 DB の比較値だけを更新する。旧データの再コピーや自動結合は行わない。再編集があれば改めて確認する。
- Windows ではコピー中、確認の確定中、引き継ぎ済み LibManor の通常起動中に旧 DB 本体への書き込みを共有モードで拒否する。既に旧版が動作中なら LibManor 側で終了を案内する。旧版を後から起動した場合、旧版自身は移行理由を説明できない。旧 DB を削除済みなら比較は不要だが、DB のない場所に WAL などが残っていれば停止する。

## マイセットと Unity 連携

- Unity への受け渡しや連続 Import の確認待ち、MCP 経由の受け渡し、アバターからマイセットを受信・照合・確認している間は B で移行を開始できない。先に保存・完了するか中止する。移行中は新しい受け渡しとマイセットの受信開始も断る。
- マイセットは表紙パスの変換を除き、各設定のキー、商品、選択ファイル、フォルダ、ツールなどの内容が一致してからコピーを確定する。複製したセットが共有する表紙、同じシーンの別個体に紐付く自動撮影画像と手動画像も引き継ぐ。
- 移行対応の Unity 拡張は LibManor の DB または完了記録があれば新しい保存先で認証する。連携がオフの場合や受信口の確認に失敗した場合は旧認証ファイルを試さない。別 OS の管理パスを検出する際は新旧のアプリ ID を認識する。
- パッケージ名は `app.vrclibman.unity` のまま。既存のプロジェクトや VPM 登録先は書き換えない。古い拡張を直接参照し続けるプロジェクトでは、移行対応版への更新や参照先の確認が必要になる。
- 旧版と中継版は `src-tauri/unity-package/` を使う。LibManor と Preview は `scripts/stage-unity.mjs` が同じソースから製品別のコピーを作る。正式版はそのコピーをアプリと VPM の両方に使い、メニューと表示名を LibManor に揃える。アセンブリ名、`.meta` の GUID、処理中の Import のキー、`Assets/VRCLibMan/` は共通。

## 公開前に残る検証

- Windows と Apple Silicon Mac で合成データ 1 万商品までの移行・旧 DB 照合を計測した。拡張・Unity・MCP の引き継ぎ試験と合わせて[検証記録](verification.md)を参照。配布ビルドで起動から操作できるまでの時間も確認する。
- Windows の専用領域での試験に続き、使い捨て VM または隔離ユーザーで通常の登録先を使う配布ビルドを試す。旧版 → B → M → N、M と N の直接導入、旧版のアンインストール、再起動、トレイ、ログイン起動、関連付け、容量不足と中断復旧を通す。
- Apple Silicon Mac で試験用 DMG の隔離導入とローカル更新は確認済み。通常のインストール先で、保存領域の重複、同時起動、署名・公証、キーチェーン、公開経路での別バージョンへの更新と GUI の再起動を確認する。
- 旧 URL の転送、固定タグ実体、署名、下書きと Latest、既存の VPM 一覧・ZIP の継続を検証する。旧 URL で登録済みの VCC / ALCOM での更新確認、拡張・Unity・MCP の外部登録先、同期の認証情報の切り替えは別途作業が必要。
- 開発中の本体へ統合するときは、DB のスキーマ、アセットセットの JSON、画像の管理領域、リリース手順を再照合する。
