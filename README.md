<h1 align="center">
  <img src="docs/images/libmanor-wordmark.svg" width="360" alt="LibManor">
</h1>

BOOTH で購入したアバターや衣装、ワールドを、手元の ZIP や `.unitypackage` と一緒に管理するデスクトップアプリです。旧版の VRCLibMan からお使いの方は[引き継ぎガイド](docs/libmanor-migration-guide.md)をご覧ください。

アバターを選ぶと、手持ちの対応衣装や髪が一覧で見られます。Unity プロジェクトへの導入状況を確認して、必要なファイルを Import 画面に渡せます。改変に使った商品は、アバターの Prefab から[マイセットにまとめて保存](docs/asset-sets-guide.md#プロジェクトで見比べてから保存する)できます。

**[LibManor でできること](docs/introduction.md) · [ダウンロード（GitHub Releases）](https://github.com/KeisXR/LibManor/releases) · [字幕付きデモ](how-to-use.md#操作デモ) · [使い方ガイド](how-to-use.md)**

## 対応環境

| 環境 | 配布物 |
| --- | --- |
| Windows x64 | `LibManor_<version>_x64-setup.exe` |
| Apple Silicon Mac（macOS 14 以降） | `LibManor_<version>_aarch64.dmg` |
| Chrome / Edge 拡張（推奨） | アプリに同梱（手動導入用 `vrclibman-booth-export-<version>.zip`） |
| Unity エディタ拡張（Unity 2022.3） | アプリから直接追加、または [VCC / ALCOM で導入・更新](how-to-use.md#vpm-で導入する) |

- Windows 版・Mac 版ともコード署名・公証をしていないため、初回起動時に OS の警告が出ることがあります（[警告が出たときの開き方](how-to-use.md#初回の起動で警告が出たとき)）。
- Intel Mac は非対応です。Windows 10 では WebView2 が別途必要になる場合があります。
- Linux は公式配布の対象外です（セルフビルド手順は [Linux でのビルド](docs/linux.md) を参照）。

## 使い始める流れ

1. [GitHub Releases](https://github.com/KeisXR/LibManor/releases) からインストーラーを入れて起動します（Mac は「アプリケーション」へ移動）。
2. 初回セットアップで、**BOOTH の読み込み方**・**ファイルの保存先**・**Unity に渡す前の確認レベル**・**終了と起動の設定**を選びます。
3. 拡張機能を接続した Chrome / Edge（推奨）、または内蔵ブラウザで BOOTH にログインします。アプリのインポート画面で **「すべて取り込んで分類する」** を押します。
4. 取り込みが終わると、自動分類と保存先フォルダ内のファイル照合まで完了します。別フォルダ（Downloads 等）にあるファイルも同じ画面から結び付けられます。

> 商品情報の読み込みと、ファイル本体のダウンロードは別です。取り込みだけでファイルが自動ダウンロードされることはありません。  
> 詳しい操作は [画面付きの使い方ガイド](how-to-use.md) をご覧ください。

### 拡張機能と内蔵ブラウザの選び方

- **Chrome / Edge 拡張機能（推奨）**: アプリ本体に BOOTH のログイン状態を保存せず、普段のブラウザのログイン状態を使ってアプリから商品や購入履歴を取り込めます。商品カードからダウンロードするときは、ブラウザで確認を求められる場合があります。BOOTH のページ上では所持状況や対応アバターを確認できます。[拡張機能の使い方](docs/browser-extension.md)
- **内蔵ブラウザ（代替手段）**: アプリの中で BOOTH にログインし、商品取り込み・購入履歴の読み込み・商品カードからのダウンロードまで完結します。[使い方](how-to-use.md#内蔵ブラウザで読み込む)

どちらを選んでも、あとから「設定 → BOOTH」で切り替えられます（両方使うこともできます）。

## プライバシーとアカウントに関する注意

[ブラウザ拡張機能のプライバシーポリシー](docs/chrome-web-store/privacy.md) では、注文の自動登録、未送信の情報、利用の制限と削除方法を説明しています。

- **データの扱い**　ライブラリの保存と商品分類は手元の PC で行います。BOOTH との通信、任意の外部連携、保存した情報の削除については [LibManor プライバシーポリシー](PRIVACY.md) をご覧ください。
- **非公式アプリです**: LibManor は BOOTH / pixiv / VRChat の非公式アプリです。ログイン状態を使った一覧・購入履歴の読み込みやファイル取得について、**利用規約への適合やアカウントの安全は保証できません**。利用前に [BOOTH ガイドライン](https://booth.pm/guidelines) と [pixiv / BOOTH 利用規約](https://policies.pixiv.net/) を確認してください。
- **自動でやらないこと**: 商品の購入代行、一括・無人の自動ダウンロード、年齢確認の自動通過、Unity プロジェクトへの自動配置は行いません。アクセス速度は既定の **通常（推奨）** のまま使うことをおすすめします。
- **共有 PC での注意**: 内蔵ブラウザのログイン状態は端末内に残ります。共有 PC では使用後に「設定 → BOOTH → 内蔵ブラウザの閲覧データを削除」で消してください。

データ保存場所・バックアップは [使い方ガイド](how-to-use.md#データの保存とバックアップ)、通信や Cookie の詳しい仕組みは [開発ガイド](docs/development.md#通信と受信口) を参照してください。

## 既知の制限

- BOOTH のページ構造やログイン仕様の変更により、読み込みが動かなくなる場合があります。
- 自動分類や対応アバターの判定は誤ることがあります。商品カードの「⋯ → 分類を編集」や「ログ → 分類記録」から手動で修正できます。
- 非公開・公開終了・年齢制限のある商品は詳細を取得できない場合があります。

## アプリの更新

「設定 → アプリ情報 → アプリの更新」から最新版を確認し、アプリ内で更新できます（ライブラリと設定は引き継ぎます）。  
アプリのフォルダから読み込んだ Chrome / Edge 拡張は、アプリ更新に合わせて自動で新しくなります。

## 開発・技術ドキュメント

`npm ci` の後、`npm run tauri dev` で LibManor を起動し、`npm run tauri build` でビルドできます。インストール版とデータを共有するため、事前に[開発実行の注意点](docs/development.md#開発実行と画面見本)を確認してください。

- [開発ガイド（ビルド・テスト・通信と保存の仕組み）](docs/development.md)
- [配布とアプリ内更新](docs/updater.md) / [検証記録](docs/verification.md)
- [Unity プロジェクト連携（技術仕様）](docs/unity-projects.md) / [AI エージェント連携（MCP）](docs/mcp.md)

## ライセンス

LibManor は [Mozilla Public License 2.0](LICENSE)（MPL-2.0）で公開しています。MPL-2.0 のファイルを改変して配布する場合は、改変したファイルのソースコードも MPL-2.0 で公開してください（v0.6.3 以前の配布版は当時の MIT ライセンスが適用されます）。

```text
This Source Code Form is subject to the terms of the Mozilla Public License,
v. 2.0. If a copy of the MPL was not distributed with this file, You can
obtain one at https://mozilla.org/MPL/2.0/.
```

同梱データの権利表記は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) および [対応表の出典](src-tauri/knowledge/mochifitter-profiles.SOURCE.md) を参照してください。

[使い方ガイドの操作デモ](how-to-use.md#操作デモ)には、開発中の画面と見本データを使っています。VRChat 向けアバター[「水無ひより」](https://booth.pm/ja/items/6120660)（ひみこ/HENGE）と[「シャペル」](https://booth.pm/ja/items/1349366)（lowteq shop）の CC0 モデルとテクスチャを使い、色や表情を変えて描画しました。各モデルに付属する衣装や小物は、説明用に架空の個別商品として表示しています。

使い方ガイドで手順を示す画像には、[説明用のアイコン](public/samples/)を使っています。
