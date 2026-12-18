# LibManor への移行実装

2026-12-18 時点の `feat/libmanor-migration` での実装と検証範囲。`844a9d16` から作業を開始し、`f66105f`（v1.1.0、DB v19）まで取り込んだ。現行公開タグは `v1.2.0`（`807dbf2`）。このブランチの配布先と版番号はまだ切り替えていない。通常版の手順は [配布とアプリ内更新](updater.md) を参照。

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

統合ブランチ `feat/libmanor-shell` は v1.2.0 を土台に移行作業の差分と新しい外観を組み合わせる。版番号と公開先の切り替えは配布時に別途行う。旧版と中継版は従来のアイコンと外観を使う。引き継ぎ専用の窓は LibManor のアイコンと OS 標準の枠を使い、引き継ぎ後に通常画面で新しい外観に切り替わる。

- 通常画面では Windows 11 で Mica を使い、Windows 10 と macOS では同じ不透明な背景色を使う。macOS の信号ボタンと Linux の標準の枠を維持する。詳細は [デザインガイド](design/README.md#libmanor-の通常画面) を参照。
- アプリ名、トレイ、ブラウザ別窓、案内と配布用拡張の表記を製品ごとに切り替える。ロゴ原本は [07F の無地版](../public/libmanor.svg)。ファイルの実際の保存場所、Unity の既存メニュー、通信ヘッダー、署名検証や拡張の識別子は表示名の置換対象から外す。
- LibManor の Tauri 設定は起動・ビルドの前に `dist-artifacts/bundled-extension` へ配布用と同じ拡張を生成する。作業用の `extension/` は従来名を保つ。

## ビルドの分離

| `LIBMANOR_CHANNEL`（配布 CI） | Tauri の追加設定 | 製品と保存先 |
| --- | --- | --- |
| 未指定、`legacy` | なし | VRCLibMan、`app.vrclibman.desktop` |
| `bridge` | [tauri.bridge.conf.json](../src-tauri/tauri.bridge.conf.json) | 旧製品の名前、ID、通常更新先を維持し、移行機能を有効化 |
| `libmanor` | [tauri.libmanor.conf.json](../src-tauri/tauri.libmanor.conf.json) | LibManor、`app.libmanor.desktop`。旧 NSIS のレジストリ削除フックを外す |

ローカルの確認ビルドは追加設定を明示する。署名鍵を使わずにビルドした B は移行先のインストーラを起動しない。生成物のインストールや起動には隔離した OS ユーザーまたは VM を使う。

```sh
npm run tauri build -- --debug --config src-tauri/tauri.bridge.conf.json --bundles nsis --ci
npm run tauri build -- --debug --config src-tauri/tauri.libmanor.conf.json --bundles nsis --ci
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

## ライブラリの安全条件

- B と LibManor はプロセス間のファイルロックを共有する。B は通常起動前に、更新が必要な旧スキーマのバックアップを旧フォルダへ上書き禁止で作る。中断後の再試行でも以前のバックアップを残す。
- LibManor は通常画面、DB 作成、画像整理、連携鍵の出力、HTTP 受信、同期処理より先に保存先を確認する。旧 DB だけがある場合は件数と容量を示し、操作を待つ。「終了」で新しい DB は作られない。移行時には旧版の単一起動機構とポート 17321 も確認する。
- SQLite Backup API で WAL 込みのコピーを同一ボリュームの作業フォルダへ作り、コピー上でスキーマを更新する。旧 DB や外部ライブラリを移動しない。`thumbs`、`previews`、`hero_images`、`project_thumbs` だけを複製する。リンクや特殊ファイルを拒否する。商品・アバター・Unity プロジェクトの管理画像と `asset-set.v1:*` の `coverPath` を旧管理フォルダ配下に限定して変換する。
- 整合性・外部キーと、ID、手動ロック、ファイル・アカウント・注文・拡張の関連付けを照合する。v19 は移行元と比較し、旧スキーマはスキーマ更新後のコピーを基準にする。未割当の注文は未割当のまま残す。
- 検査後にディレクトリ単位で確定する。完了記録とコピー先 DB の識別値が一致すれば、次回起動から新 DB を使い、B の旧 DB 編集を止める。両方の DB があり対応を確認できない場合は自動結合も削除もせず停止する。失敗時は旧データと既存の新データを保全する。異常終了で残った作業フォルダは自動採用しない。
- BOOTH の WebView セッション、Unity 索引、検査キャッシュ、認証ファイルはフォルダごと複製しない。再ログインが必要な場合がある。既存の外部ツールの登録先や Unity プロジェクトは自動編集しない。

## マイセットと Unity 連携

- Unity への受け渡しや連続 Import の確認待ち、MCP 経由の受け渡し、アバターからマイセットを受信・照合・確認している間は B で移行を開始できない。先に保存・完了するか中止する。移行中は新しい受け渡しとマイセットの受信開始も断る。
- マイセットは表紙パスの変換を除き、各設定のキー、商品、選択ファイル、フォルダ、ツールなどの内容が一致してからコピーを確定する。複製したセットが共有する表紙、同じシーンの別個体に紐付く自動撮影画像と手動画像も引き継ぐ。
- 移行対応の Unity 拡張は LibManor の DB または完了記録があれば新しい保存先で認証する。連携がオフの場合や受信口の確認に失敗した場合は旧認証ファイルを試さない。別 OS の管理パスを検出する際は新旧のアプリ ID を認識する。
- パッケージ名は `app.vrclibman.unity` のまま。既存のプロジェクトや VPM 登録先は書き換えない。古い拡張を直接参照し続けるプロジェクトでは、移行対応版への更新や参照先の確認が必要になる。

## 公開前に残る検証

- Windows の専用領域での試験に続き、使い捨て VM または隔離ユーザーで通常の登録先を使う配布ビルドを試す。旧版 → B → M → N、M の直接導入、旧版のアンインストール、再起動、トレイ、ログイン起動、関連付け、容量不足と中断復旧を通す。B より古い版を再起動した場合の旧 DB 分岐の検出・案内は未実装。
- Apple Silicon Mac で保存領域の重複、同時起動、DMG 導入、署名・公証、キーチェーン、更新と再起動を確認する。
- 旧 URL の転送、固定タグ実体、署名、下書きと Latest、既存の VPM 一覧・ZIP の継続を検証する。VPM の新旧一覧分離、拡張・Unity・MCP の外部登録先、同期の認証情報の切り替えは別途作業が必要。
- 開発中の本体へ統合するときは、DB のスキーマ、アセットセットの JSON、画像の管理領域、リリース手順を再照合する。
