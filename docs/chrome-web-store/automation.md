# Chrome Web Store への自動提出

対象は [LibManor の公開済みアイテム](https://chromewebstore.google.com/detail/libmanor/gngehcinnoepbclfdenmnicbdbhpchol) だけです。[提出用 Workflow](../../.github/workflows/chrome-web-store.yml) は既定で無効です。最初は `check` にして、結果を確認してから `submit` に切り替えます。

## いつ動くか

- タグを打って本体の下書きを作った段階では動きません。正式な GitHub Release の「Publish release」を押すと、独立した Workflow が起動します。本体の配布、Microsoft Store への提出、同梱版 ZIP の作成には影響しません。
- 対象は `KeisXR/LibManor` の `main` に含まれる `vX.Y.Z` タグで、最新の正式公開版だけです。プレリリース、旧版構成、Preview は対象外です。手動の「Run workflow」は `main` からの読み取り専用チェックです。
- ストア専用 ZIP に変更があるときだけ Google の審査に提出します。審査を通過すると既存の公開範囲で自動公開されます。審査の省略、公開保留の解除、申請の取り消しは行いません。
- ダッシュボードに未公開の編集や手動アップロードがある場合は、先に `CWS_MODE` を `check` にしてください。API の提出対象はその時点の下書きです。自動提出中に手動で下書きを変更しないでください。

## 1. Google Cloud を準備する

[Google Cloud Console](https://console.cloud.google.com/) で使用するプロジェクトを選びます。以下は **初回だけ** Cloud Shell の Bash で実行する例です。1 行目を実際のプロジェクト ID に置き換えます。既に同名のリソースがある場合は作り直さず、設定を照合してください。サービスアカウントにプロジェクトの管理権限は付けません。

```bash
PROJECT_ID='ここをプロジェクトIDに変更'
(
  set -euo pipefail
  PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
  SA="libmanor-cws@${PROJECT_ID}.iam.gserviceaccount.com"
  POOL="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/libmanor-cws"
  gcloud services enable chromewebstore.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com --project="$PROJECT_ID"
  gcloud iam service-accounts create libmanor-cws --project="$PROJECT_ID"
  gcloud iam workload-identity-pools create libmanor-cws --project="$PROJECT_ID" --location=global
  CONDITION="assertion.repository_id == '1450867814' && assertion.repository_owner_id == '254055564' && assertion.environment == 'chrome-web-store' && assertion.workflow_ref == 'KeisXR/LibManor/.github/workflows/chrome-web-store.yml@' + assertion.ref && ((assertion.event_name == 'release' && assertion.ref.startsWith('refs/tags/v')) || (assertion.event_name == 'workflow_dispatch' && assertion.ref == 'refs/heads/main'))"
  gcloud iam workload-identity-pools providers create-oidc github \
    --project="$PROJECT_ID" --location=global --workload-identity-pool=libmanor-cws \
    --issuer-uri='https://token.actions.githubusercontent.com' \
    --attribute-mapping='google.subject=assertion.sub,attribute.repository_id=assertion.repository_id' \
    --attribute-condition="$CONDITION"
  gcloud iam service-accounts add-iam-policy-binding "$SA" --project="$PROJECT_ID" \
    --role=roles/iam.workloadIdentityUser \
    --member="principalSet://iam.googleapis.com/${POOL}/attribute.repository_id/1450867814"
  echo "CWS_SERVICE_ACCOUNT=$SA"
  echo "CWS_WIF_PROVIDER=$POOL/providers/github"
)
```

最後に表示される 2 つの値を控えます。GitHub Actions は [Workload Identity Federation](https://cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines) と [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) を使います。秘密鍵 JSON、OAuth クライアントシークレット、リフレッシュトークンは不要です。リポジトリの移管や Workflow の改名時は上記の条件も見直してください。

## 2. Chrome Web Store で連携を許可する

1. [Developer Dashboard](https://chrome.google.com/webstore/devconsole/) で公開版を所有する KeisXR を選びます。
2. Account のサービスアカウント欄に、先ほどの `CWS_SERVICE_ACCOUNT` のメールアドレスを登録します。パブリッシャー配下のアイテムを管理できる権限なので、専用のアカウントを使用します。[Google の手順](https://developer.chrome.com/docs/webstore/service-accounts)
3. Publisher → Settings の **Publisher ID** を控えます。拡張機能 ID とは別の値です。現在の公開版番号と審査中の版も確認します。[Publisher ID の場所](https://developer.chrome.com/docs/webstore/using-api)

## 3. 公開済み ZIP の比較値を用意する

[fetchStatus](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/fetchStatus) で確認できるのは公開版の版番号と状態です。初回は、現在の公開に使ったストア提出用 ZIP から次のコマンドで 1 行の比較値を取得します。リポジトリ直下で実行し、パスは実際の版に合わせてください。

```powershell
python -B -m scripts.cws_submit --fingerprint dist-artifacts/cws/LibManor-2.2.2-chrome.zip
```

出力の `版番号:内容のSHA256:権限等のSHA256` を丸ごと `CWS_BASELINE` に設定します。未提出のビルド、同梱版 ZIP、ブラウザから抽出したものは使いません。公開 ZIP が不明なら自動提出を有効にせず、次の手動提出用 ZIP を保管して公開後に登録します。

## 4. GitHub を設定する

[Settings → Environments](https://github.com/KeisXR/LibManor/settings/environments) で `chrome-web-store` を作成します。Deployment branches and tags は Selected branches and tags を選び、ブランチ `main` とタグ `v*` を別々に許可します。タグ作成権限はリリース担当者に限定してください。

[Settings → Secrets and variables → Actions → Variables](https://github.com/KeisXR/LibManor/settings/variables/actions) で、次を **Repository variables** に登録します。最初の 2 つはジョブ開始前の判定に使うため必ずリポジトリ側に置きます。

| 変数 | 設定する値 |
| --- | --- |
| `LIBMANOR_CHANNEL` | 既存の本体配布設定が `libmanor` であることを確認。本体の配布経路にも影響するため、この作業だけを理由に変更しない |
| `CWS_MODE` | 最初は `check`。確認後に `submit`。削除または `off` で停止 |
| `CWS_SERVICE_ACCOUNT` | Cloud Shell の出力にあるサービスアカウントのメールアドレス |
| `CWS_WIF_PROVIDER` | Cloud Shell の出力にある `projects/数字/locations/global/workloadIdentityPools/libmanor-cws/providers/github` |
| `CWS_PUBLISHER_ID` | ストアの Publisher ID |
| `CWS_BASELINE` | 現在公開中の ZIP の比較値。通常の自動提出のたびに更新する必要はありません |

[Actions → Chrome Web Store](https://github.com/KeisXR/LibManor/actions/workflows/chrome-web-store.yml) で「Run workflow」を選び、`main` から実行します。ログの公開版番号と判定を確認します。手動実行は常に読み取り専用スコープで、アップロードしません。`check` で確認できるのは認証・状態取得と比較までです。問題なければ `CWS_MODE` を `submit` に変更します。既に公開した GitHub Release に遡って提出する処理はありません。

## 比較・停止・復旧

[提出スクリプト](../../scripts/cws_submit.py) はストア用 ZIP に含まれるファイルのパスと内容を比較します。manifest は JSON のキー順と整形を正規化し、トップレベルの `version` だけを外します。実際に送信する ZIP は変更しません。アイコンや生成処理による変更も検出し、テスト・文書・本体のみの変更では提出しません。

提出に成功したときだけ、[GitHub のコミットステータス](https://docs.github.com/en/rest/commits/statuses) に比較値を記録します。次回は Google が返した公開版 `X.Y.Z` に対応するタグ `vX.Y.Z` の記録を読みます。該当版の `CWS_BASELINE` がある場合はそちらを優先します。審査中や却下された版を公開版として扱いません。Git の履歴、Release 本文、配布ファイルへの書き込みはありません。

| 状況 | 対応 |
| --- | --- |
| `No extension changes` | 版番号以外は同じです。提出しません |
| `Content changed. Check only` | 差があります。読み取り専用で確認を終えました |
| `older than published` | 候補の版が公開版より古いため、`check` では内容の比較だけを行います。自動提出時はスキップします |
| 審査中・公開保留中 | 既存の申請を優先します。完了後、最新の正式 Release の提出ジョブが失敗していれば「Re-run all jobs」で再判定します |
| 版番号が同じで内容が違う | 版番号を上げた次の正式 Release で提出します |
| `This release was submitted already` | 同じタグに提出成功の記録があります。Google の反映待ちやロールバック後の再送を防ぐため停止します。現在の公開状態を確認します |
| 権限・ホスト・ページへの挿入条件などの変更、前回の取り消し・却下 | 所有者が変更・申告・却下理由を確認します。必要なら修正して版を上げ、対象版のログの `Candidate fingerprint` の値だけを一時的な変数 `CWS_REVIEWED` に設定して再実行し、終了後に削除します。ZIP 側の許可一覧の検査は省略できません |
| データの扱いや掲載内容の変更 | コードの意味は自動判定できません。事前に `check` に戻し、申告とポリシーを手動で更新してください |
| 公開版の記録がない、手動で提出した、公開後に記録が失敗した | Dashboard で公開版を照合し、その ZIP の比較値を `CWS_BASELINE` に登録します。ZIP が不明なら自動提出を停止します |
| API エラー、警告、タイムアウト、段階配信、公開範囲の変更 | Dashboard で既存の下書き・審査状況を確認します。自動で申請を取り消したり送信を繰り返したりしません。公開範囲を変更した場合はその設定で一度手動公開が必要です |

審査には [publish](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/publish) の `DEFAULT_PUBLISH` と `blockOnWarnings` を使います。公開前に[掲載原稿](listing.md)と申告内容を確認してください。
