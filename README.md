<h1 align="center">
  <img src="docs/images/libmanor-wordmark.svg" width="360" alt="LibManor">
</h1>

<p align="center">
  <strong>VRChat 向けに BOOTH で集めたアバター・衣装・小物・ワールドを、<br>手元の ZIP や <code>.unitypackage</code> ごと整理できる無料・オープンソースのデスクトップアプリ</strong>
</p>

<p align="center">
  <a href="https://apps.microsoft.com/detail/9NSVWXFJN8ZS"><strong>Microsoft Store（Windows 11）</strong></a> ·
  <a href="https://github.com/KeisXR/LibManor/releases">GitHub Releases（Windows / Mac）</a> ·
  <a href="https://chromewebstore.google.com/detail/libmanor/gngehcinnoepbclfdenmnicbdbhpchol">Chrome / Edge 拡張機能</a> ·
  <a href="how-to-use.md">使い方ガイド</a>
</p>

<p align="center">
  <a href="how-to-use.md#操作デモ">
    <img src="docs/images/libmanor-cover.webp" alt="LibManor の画面（アセット一覧と右プレビューパネル）" width="880">
  </a>
</p>

<p align="center">
  <sub>ライブラリ管理と自動分類はすべて PC 内で完結します。<a href="how-to-use.md#操作デモ">字幕付きデモを見る（39秒）</a> · <a href="docs/introduction.md">画面付きで詳しく見る</a></sub>
</p>

## こんな困りごとを解決します

- **「このアバターに着せられる衣装、何を持っていたっけ？」**  
  BOOTH の購入リストを取り込むだけで、アバター・衣装・髪・小物・ワールドと対応アバターを自動で分類します。アバターを選ぶと対応商品がジャンル別に並び、共通素体向けの衣装や汎用アセットもまとめて探せます。
- **「落とした ZIP や `.unitypackage` がフォルダの中で迷子」**  
  PC に保存済みのファイルをスキャンして商品と自動で紐づけます。商品ごとに「ローカル」「リモート」「未ダウンロード」がひと目で分かり、必要なファイルだけを 1 件ずつダウンロードして整理できます（NAS・共有フォルダ対応）。
- **「BOOTH で持っている商品をまた買いそうになる」**  
  Chrome / Edge 拡張機能をつなぐと、普段のブラウザで BOOTH を見ながら所持状況や対応アバターを確認できます。検索結果・ショップ・欲しいものリストを**所持アバターで絞り込む**機能や、画面横から自分のライブラリを探せるサイドパネルも使えます。
- **「Unity プロジェクトに何を入れたか・怪しいファイルがないか不安」**  
  ALCOM / VCC のプロジェクトを読み込み、導入済み商品や古い版・未導入の対応アセットを確認できます。ZIP から必要な `.unitypackage` だけを選び、**Import 前の静的セキュリティ検査**（スクリプト・DLL・配置先の確認、Windows AMSI 連携）を通して Unity へ渡せます。Unity 内から検索・導入できるエディタ拡張（`Tools > LibManor`）も用意しています。
- **「前の改変で使った組み合わせを再現したい・更新を見逃したくない」**  
  保存済みのシーンや Prefab から改変に使った商品を調べて**マイセット**にまとめ、別の改変で順番に Unity へ渡せます。所持商品の **BOOTH 更新確認**、アバター別の**購入履歴・もらったギフト集計**、外部 **AI エージェント連携（MCP）** にも対応しています。
- **「改変前の状態に戻したい・いつ何を変えたか見比べたい」**  
  **[改変履歴（Beta・Windows）](how-to-use.md#改変履歴を使うbetawindows)** をオンにすると、選んだ Unity プロジェクトを自動バックアップします。アバターの全身・顔の自動撮影（Modular Avatar / NDMF 反映後も可）、スライダーでの見た目比較、マテリアル・テクスチャ・BOOTH 商品単位の変更差分確認、元のプロジェクトを壊さない別フォルダへの復元ができます。

## 対応環境

**Windows 11 なら Microsoft Store 版が手軽です**（初回起動時の警告が出ず、更新も自動）。Windows 10 や通常のインストーラーを使いたい場合は **GitHub 版** を選んでください。

| 環境 | 配布物・特徴 |
| --- | --- |
| Windows 11 x64・Microsoft Store 版 | [Microsoft Store で「LibManor」](https://apps.microsoft.com/detail/9NSVWXFJN8ZS)を入手（製品 ID `9NSVWXFJN8ZS`）。更新はストアで自動管理 |
| Windows x64・GitHub 版 | [GitHub Releases](https://github.com/KeisXR/LibManor/releases) の `LibManor_<version>_x64-setup.exe`。アプリ内で更新可能 |
| Apple Silicon Mac（macOS 14 以降） | [GitHub Releases](https://github.com/KeisXR/LibManor/releases) の `LibManor_<version>_aarch64.dmg` |
| Chrome / Edge 拡張機能（推奨） | [Chrome Web Store](https://chromewebstore.google.com/detail/libmanor/gngehcinnoepbclfdenmnicbdbhpchol)（[手動インストール](docs/browser-extension.md#手動インストール)も可能） |
| Unity エディタ拡張（Unity 2022.3） | アプリから直接追加、または [VCC / ALCOM で導入・更新](how-to-use.md#vpm-で導入する) |

- **Windows 版の補足**: GitHub 版と Microsoft Store 版はどちらも引き続き更新します。**今お使いの版を続ける場合、移行は不要です。** 同じ Windows ユーザーにはどちらか一方だけを入れてください（切り替える場合は[配布版を切り替える](how-to-use.md#配布版を切り替える)を参照）。
- **初回起動時の警告**: GitHub 版（Windows インストーラー未署名／Mac 版未公証）は、初回起動時に OS の警告が出ることがあります（[警告が出たときの開き方](how-to-use.md#初回の起動で警告が出たとき)）。
- **旧版からの引き継ぎ**: 旧 VRCLibMan・LibManor Preview をお使いの方は、[引き継ぎガイド](docs/libmanor-migration-guide.md)をご覧ください。
- **非対応環境**: Intel Mac は非対応です。Windows 10 では WebView2 が別途必要になる場合があります。Linux は公式配布の対象外です（[セルフビルド手順](docs/linux.md)）。

## 使い始める流れ

1. 上の表から環境に合う本体を 1 つ選んで[インストール](how-to-use.md#1-インストールと初回起動)します。
2. 初回セットアップで「拡張機能」を選び、Chrome / Edge で [Chrome Web Store](https://chromewebstore.google.com/detail/libmanor/gngehcinnoepbclfdenmnicbdbhpchol) から LibManor を追加します。
3. 拡張機能を開いて本体のペアリングコードを貼り付け、「接続する」を押します。保存先などを選んでセットアップを完了します。
4. 同じブラウザで BOOTH にログインしたまま、本体の「インポート」画面で **「すべて取り込んで分類する」** を押します。自動分類と保存先フォルダの照合が終わったら、別フォルダのファイルも紐づけられます。

> 商品情報の取り込みと、ファイル本体のダウンロードは別です。取り込みだけでファイルが自動ダウンロードされることはありません。  
> 詳しい操作や手動版拡張機能からの切り替えは [画面付きの使い方ガイド](how-to-use.md) ・ [拡張機能の使い方](docs/browser-extension.md) をご覧ください。

### 拡張機能と内蔵ブラウザの選び方

- **Chrome / Edge 拡張機能（推奨）**: アプリ本体に BOOTH のログイン状態を保存せず、普段のブラウザのログイン状態を使って商品や購入履歴を取り込めます。BOOTH のページ上で所持状況・対応アバター表示や所持アバター絞り込み、サイドパネルも利用できます（商品カードからのダウンロード時はブラウザで確認を求められる場合があります）。[拡張機能の使い方](docs/browser-extension.md)
- **内蔵ブラウザ（代替手段）**: アプリの中で BOOTH にログインし、最大 5 アカウントの切り替え・取り込み・購入履歴・ダウンロードまで完結します。[使い方](how-to-use.md#内蔵ブラウザで読み込む)

どちらを選んでも、あとから「設定 → BOOTH」で切り替え・併用できます。

## プライバシーとアカウントに関する注意

- **データの扱い**: ライブラリの保存と自動分類はすべて手元の PC 内で完結します。BOOTH との通信、任意の外部連携、保存データの削除手順は [LibManor プライバシーポリシー](PRIVACY.md) および [ブラウザ拡張機能のプライバシーポリシー](docs/chrome-web-store/privacy.md) をご覧ください。
- **非公式アプリです**: LibManor は BOOTH / pixiv / VRChat の非公式アプリです。ログイン状態を使った一覧・購入履歴の読み込みやファイル取得について、**利用規約への適合やアカウントの安全は保証できません**。利用前に [BOOTH ガイドライン](https://booth.pm/guidelines) と [pixiv / BOOTH 利用規約](https://policies.pixiv.net/) を確認してください。
- **自動でやらないこと**: 商品の購入代行、一括・無人の自動ダウンロード、年齢確認の自動通過、Unity プロジェクトへの自動配置は行いません。アクセス速度は既定の **「通常」**（推奨）のまま使うことをおすすめします。
- **共有 PC での注意**: 内蔵ブラウザのログイン状態は端末内に残ります。共有 PC では使用後に「設定 → BOOTH → 内蔵ブラウザの閲覧データを削除」で消してください。

データ保存場所・バックアップは [使い方ガイド](how-to-use.md#データの保存とバックアップ)、通信や Cookie の詳しい仕組みは [開発ガイド](docs/development.md#通信と受信口) を参照してください。

## 既知の制限

- BOOTH のページ構造やログイン仕様の変更により、読み込みが動かなくなる場合があります。
- 自動分類や対応アバターの判定は誤ることがあります。商品カードの「⋯ → 分類を編集」や「ログ → 分類記録」から手動で修正できます（手動修正は再取り込みで上書きされません）。
- 非公開・公開終了・年齢制限のある商品は詳細を取得できない場合があります。

## アプリの更新

- **Microsoft Store 版**: 「Microsoft Store で開く」から製品ページで更新します（GitHub のインストーラーは使いません）。
- **GitHub 版**: 「設定 → アプリ情報 → アプリの更新」で確認・更新できます（既定で起動時に自動確認）。
- **ブラウザ拡張機能**: Chrome Web Store 版はブラウザが自動更新します。手動版は本体更新後の起動時に更新されます。

## 開発・技術ドキュメント

`npm ci` の後、`npm run tauri dev` で LibManor を起動し、`npm run tauri build` でビルドできます。インストール済みの GitHub 版と同じライブラリを使うため、事前に[開発実行の注意点](docs/development.md#開発実行と画面見本)を確認してください。

- [開発ガイド（ビルド・テスト・通信と保存の仕組み）](docs/development.md)
- [配布とアプリ内更新](docs/updater.md) / [アセットの事前検査（技術仕様）](docs/asset-security.md)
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
