"""Microsoft Store MSIX updates. No command publishes, deletes a draft or resumes one."""
import argparse
import hashlib
import io
import json
import os
import re
import sys
import time
from copy import deepcopy
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree
from zipfile import ZipFile

API = "https://manage.devcenter.microsoft.com"
ROOT = Path(__file__).resolve().parents[1]
PRODUCT = "9NSVWXFJN8ZS"
IDENTITY = "KeisXR.LibManor"
APPS = f"{API}/v1.0/my/applications"
APP = f"{APPS}/{PRODUCT}"
GUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
STATES = {
    "None", "Canceled", "PendingCommit", "CommitStarted", "CommitFailed",
    "PreProcessing", "PreProcessingFailed", "Certification", "CertificationFailed",
    "Release", "ReleaseFailed", "PendingPublication", "Publishing", "Published", "PublishFailed",
}


class Stop(Exception):
    """Only messages safe to print in Actions."""


def require(ok, reason):
    if not ok:
        raise Stop(reason)


def report(message):
    print(message, flush=True)
    if path := os.getenv("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as out:
            print(message, file=out, end="\n\n")


def version(value):
    require(isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,4}(?:\.(?:0|[1-9][0-9]{0,4})){3}", value),
            "MSIX の版番号を確認してください。")
    parts = tuple(map(int, value.split(".")))
    require(max(parts) <= 65535, "MSIX の版番号が範囲外です。")
    return parts


def package_name(app_version):
    version(app_version + ".0")
    return f"LibManor-{app_version}-msstore-x64.msix"


# These are the six files in the verified sources.py distribution manifest.
# The submit job receives an MSIX alone, so never trust hashes supplied by that MSIX.
HISTORY_RUNTIME = {
    "git.exe": "425cb3091b25d1324a8d311db419fcdbda5006bc7299f4e2a94b20c6c100d609",
    "libiconv-2.dll": "7a282a854e01be726c6cccfe46f548c716aa45b3014818468253aaa4efbcd067",
    "libintl-8.dll": "0537c3dd2378218508ebe3cc416d72a99ee2d24ae1c5525e23458f32544ef861",
    "libpcre2-8-0.dll": "a499fb8a7eff453d6e4f0842576bc5171d40a1505d8f7f13fff6cee51b738a62",
    "zlib1.dll": "93e9243a44c29200eeacaf9658efe2558581770e4b11ca4b500e18e424a6e3b5",
    "libwinpthread-1.dll": "851f61482ad5b6aac7c6abc54bbe31d24f89e0ca683a75fcec2d47f86b2d2242",
}


def check_history(package, names):
    binaries = {name for name in names if name.lower().endswith((".exe", ".dll"))}
    expected = {"LibManor.exe"} | {"git/" + name for name in HISTORY_RUNTIME}
    require(binaries == expected, "MSIX の実行ファイルまたは DLL の構成が一致しません。")
    for name, digest in HISTORY_RUNTIME.items():
        require(hashlib.sha256(package.read("git/" + name)).hexdigest() == digest,
                "改変履歴の Git または DLL が配布用の固定版と一致しません。")
    for name in ("git/NOTICE.txt", "git/licenses/Git-GPLv2.txt", "git/licenses/retention.patch",
                 "git/manifest.json", "unity-package/app.vrclibman.unity/Editor/VisualHistorySync.cs"):
        require(name in names and package.getinfo(name).file_size > 0, "改変履歴の同梱物が不足しています。")
    exe = package.read("LibManor.exe")
    require(all(marker in exe for marker in (b"refs/libmanor/catalog", b"unity-migration-pending.json")),
            "改変履歴エンジンを確認できません。")


def check_package(data, app_version, publisher):
    with ZipFile(io.BytesIO(data)) as package:
        names = package.namelist()
        require(len({name.casefold() for name in names}) == len(names)
                and "AppxManifest.xml" in names and all("\\" not in name
                and not set(name.split("/")).intersection({"", ".", ".."}) for name in names)
                and package.testzip() is None, "MSIX が破損しています。")
        check_history(package, names)
        require("resources.pri" in names and package.getinfo("resources.pri").file_size > 0,
                "タスクバーアイコンのリソース索引がありません。")
        for size in (16, 24, 32, 44, 48, 64, 128, 256):
            for form in ("unplated", "lightunplated"):
                name = f"Assets/Square44x44Logo.targetsize-{size}_altform-{form}.png"
                require(name in names and package.getinfo(name).file_size > 0,
                        "タスクバー用の背景なしアイコンが不足しています。")
        raw = package.read("AppxManifest.xml")
        root = ElementTree.fromstring(raw)
        base = "http://schemas.microsoft.com/appx/manifest/"
        uris = {"": base + "foundation/windows10", "uap": base + "uap/windows10",
                "uap5": base + "uap/windows10/5", "uap10": base + "uap/windows10/10",
                "desktop": base + "desktop/windows10",
                "rescap": base + "foundation/windows10/restrictedcapabilities"}
        declared = [pair for _, pair in ElementTree.iterparse(io.BytesIO(raw), events=["start-ns"])]
        require(sorted(declared) == sorted(uris.items())
                and sorted(root.get("IgnorableNamespaces", "").split()) == sorted(set(uris) - {""})
                and all("virtualiz" not in key.lower() and "ExcludedDirector" not in key
                        and "ExcludedKey" not in key for node in root.iter() for key in (node.tag, *node.attrib)),
                "MSIX の名前空間または仮想化の設定が変わりました。")
        ns = "{" + uris[""] + "}"
        identity = root.find(ns + "Identity")
        require(identity is not None and root.findall(".//{*}Identity") == [identity]
                and identity.get("Name") == IDENTITY
                and publisher.startswith("CN=") and identity.get("Publisher") == publisher
                and identity.get("Version") == app_version + ".0"
                and identity.get("ProcessorArchitecture") == "x64", "MSIX の製品・発行元・版・CPU が一致しません。")
        cap = "{http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities}Capability"
        groups = root.findall(".//{*}Capabilities")
        require(root.tag == ns + "Package" and groups == [root.find(ns + "Capabilities")]
                and len(groups[0]) == 1 and groups[0][0].tag == cap
                and groups[0][0].attrib == {"Name": "runFullTrust"}
                and root.findall(".//{*}Capability") == [groups[0][0]],
                "制限付き機能は runFullTrust のみ許可します。")
        apps = root.findall(f"{ns}Applications/{ns}Application")
        require(len(apps) == 1 and apps[0].get("Id") == "LibManor"
                and apps[0].get("Executable") == "LibManor.exe"
                and apps[0].get("EntryPoint") == "Windows.FullTrustApplication",
                "MSIX の起動先が一致しません。")
        extensions = apps[0].findall(f"{ns}Extensions/{{*}}Extension")
        visual = apps[0].find("uap:VisualElements", uris)
        require(visual is not None and visual.get("BackgroundColor") == "transparent"
                and visual.get("Square44x44Logo") == r"Assets\Square44x44Logo.png",
                "タスクバーアイコンの指定が一致しません。")
        protocols = apps[0].findall(".//uap:Extension[@Category='windows.protocol']/uap:Protocol", uris)
        aliases = apps[0].findall(".//uap5:Extension[@Category='windows.appExecutionAlias']/"
                                  "uap5:AppExecutionAlias/uap5:ExecutionAlias", uris)
        startup = apps[0].findall(".//desktop:Extension[@Category='windows.startupTask']", uris)
        task = startup[0].find("desktop:StartupTask", uris) if len(startup) == 1 else None
        require(len(extensions) == 4 and root.findall(".//{*}Extension") == extensions
                and len(protocols) == 2 and {p.get("Name") for p in protocols} == {"libmanor", "vrclibman"}
                and [a.get("Alias") for a in aliases] == ["LibManor.exe"] and task is not None
                and task.get("TaskId") == "LibManorStartup" and task.get("Enabled") == "false"
                and startup[0].get("Executable") == "LibManor.exe"
                and startup[0].get("EntryPoint") == "Windows.FullTrustApplication"
                and startup[0].get("{" + uris["uap10"] + "}Parameters") == "--vrclibman-autostart",
                "URL、実行エイリアスまたは自動起動の宣言が一致しません。")
        for name in ("LibManor.exe", "LICENSE", "THIRD_PARTY_NOTICES.md", "agent-skill/vrclibman/SKILL.md",
                     "unity-package/app.vrclibman.unity/Editor/Bridge.cs"):
            require(package.getinfo(name).file_size > 0, "MSIX に必要な同梱物がありません。")
        for name in ("extension/manifest.json", "unity-package/app.vrclibman.unity/package.json"):
            require(json.loads(package.read(name))["version"] == app_version, "同梱物の版が一致しません。")
    return hashlib.sha256(data).hexdigest()


def notes_for(app_version):
    version(app_version + ".0")
    path = ROOT / ".github" / "msstore-notes" / (app_version + ".txt")
    require(path.is_file(), "この版の Microsoft Store 用更新内容がありません。")
    notes = path.read_text(encoding="utf-8").strip()
    require(0 < len(notes.encode("utf-16-le")) <= 3000, "Store 用更新内容は 1〜1500 文字で記入してください。")
    return notes


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(method, url, headers, body=None, *, upload=False):
    try:
        req = Request(url, data=body, headers=headers, method=method)
        with build_opener(NoRedirect()).open(req, timeout=90) as response:
            if upload:
                require(response.status == 201, "MSIX のアップロードに失敗しました。")
                return
            return json.load(response)
    except HTTPError as exc:
        exc.close()
        if method == "GET" and exc.code == 403:
            headers = exc.headers or {}
            kind = headers.get("Content-Type", "").lower()
            response_type = "JSON" if "json" in kind else "HTML" if "text/html" in kind else "その他"
            # Correlate a denied read with Microsoft support without logging the body or arbitrary headers.
            trace = " ".join(f"{key}={headers[key]}" for key in
                             ("MS-CorrelationId", "MS-RequestId", "x-ms-request-id", "request-id")
                             if GUID.fullmatch(headers.get(key, "")))
            message = f"Microsoft API GET HTTP 403（{response_type}）。"
            if trace:
                message += f"問い合わせ用 ID {trace}"
            raise Stop(message) from None
        raise Stop(f"Microsoft API {method} HTTP {exc.code}。再実行前に提出状況を確認してください。") from None
    except (ValueError, OSError):
        raise Stop("Microsoft API の通信・応答エラー。再実行前に提出状況を確認してください。") from None


def diagnose_access(token):
    # Only probe the first page. Do not log other apps or follow response URLs with the bearer.
    try:
        page = request("GET", APPS + "?top=100", {"Authorization": "Bearer " + token})
        require(isinstance(page, dict) and isinstance(page.get("value"), list),
                "一覧の応答形式を確認できません。")
        if any(isinstance(item, dict) and item.get("id") == PRODUCT for item in page["value"]):
            report("アプリ一覧の取得成功。対象の製品 ID を確認しました。")
        elif page.get("@nextLink"):
            report("アプリ一覧の取得成功。先頭ページに対象の製品 ID はありません。")
        else:
            report("アプリ一覧の取得成功。対象の製品 ID はありません。")
    except Stop as exc:
        report(f"アプリ一覧の取得失敗。{exc}")


def compare_id(label, configured, expected):
    if not expected:
        return
    require(re.fullmatch(r"[a-fA-F0-9]{64}", expected), f"{label} の照合値が不正です。")
    require(hashlib.sha256(configured.lower().encode("ascii")).hexdigest() == expected.lower(),
            f"GitHub の{label} が指定の ID と一致しません。")
    report(f"GitHub の{label} は指定の ID と一致しました。")


def authenticate(*, diagnose=False):
    tenant = os.environ["MSSTORE_TENANT_ID"]
    client = os.environ["MSSTORE_CLIENT_ID"]
    secret = os.environ["MSSTORE_CLIENT_SECRET"]
    require(secret and GUID.fullmatch(tenant) and GUID.fullmatch(client), "Microsoft Entra ID の認証設定を確認してください。")
    if diagnose:
        compare_id("テナント ID", tenant, os.getenv("MSSTORE_EXPECTED_TENANT_SHA256"))
        compare_id("クライアント ID", client, os.getenv("MSSTORE_EXPECTED_CLIENT_SHA256"))
    form = urlencode(dict(grant_type="client_credentials", resource=API, client_id=client,
                          client_secret=secret)).encode()
    token = request("POST", f"https://login.microsoftonline.com/{tenant}/oauth2/token",
                    {"Content-Type": "application/x-www-form-urlencoded"}, form)["access_token"]
    require(isinstance(token, str) and token, "アクセストークンを取得できませんでした。")
    if diagnose:
        report("Microsoft Entra ID の認証成功。")
        diagnose_access(token)

    def call(method, path="", obj=None):
        headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
        data = json.dumps(obj).encode() if obj is not None else None
        return request(method, APP + path, headers, data)

    return call


def upload(url, name, data):
    # The SAS authorizes only the blob PUT. Never forward the Store bearer or follow redirects.
    parts = urlsplit(url)
    require(parts.scheme == "https" and re.fullmatch(r"[a-z0-9]+\.blob\.core\.windows\.net", parts.netloc)
            and parts.path.startswith("/") and parts.query and not parts.fragment, "アップロード先が不正です。")
    buffer = io.BytesIO()
    with ZipFile(buffer, "w") as archive:
        archive.writestr(name, data)
    request("PUT", url, {"x-ms-blob-type": "BlockBlob", "Content-Type": "application/zip"},
            buffer.getvalue(), upload=True)


def submission_id(ref):
    sid = ref.get("id")
    require(isinstance(sid, str) and re.fullmatch("[0-9]+", sid), "提出番号が不正です。")
    return sid


def state(record):
    status = record.get("status")
    require(status in STATES, "提出状態を判定できません。")
    return status


def application(call):
    app = call("GET")
    require(app.get("id") == PRODUCT and app.get("packageIdentityName") == IDENTITY
            and app.get("publisherName") == os.environ["MSSTORE_PUBLISHER"],
            "Partner Center の製品 ID・パッケージ名・発行元が一致しません。")
    return app


def get_submission(call, sid):
    result = call("GET", f"/submissions/{sid}")
    require(submission_id(result) == sid, "異なる提出番号の応答です。")
    return result


def single_package(record):
    packages = record["applicationPackages"]
    require(len(packages) == 1, "単一の x64 MSIX 以外は手動で確認してください。")
    old = packages[0]
    require(old["fileStatus"] == "Uploaded" and old["architecture"].lower() == "x64"
            and old["fileName"].lower().endswith(".msix"), "公開パッケージの種類・状態が想定と異なります。")
    version(old["version"])
    return old


def japanese(record):
    keys = [key for key in record["listings"] if key.lower() == "ja-jp"]
    require(len(keys) == 1, "日本語の掲載情報がありません。")
    return record["listings"][keys[0]]["baseListing"]


def prepare(draft, name, notes, certification=None):
    # POST returns a copy of the published submission. Preserve all other locales and fields.
    update = deepcopy(draft)
    update["targetPublishMode"] = "Manual"
    for key in ("id", "status", "statusDetails", "fileUploadUrl", "friendlyName", "targetPublishDate"):
        update.pop(key, None)
    japanese(update)["releaseNotes"] = notes
    if certification is not None:
        update["notesForCertification"] = certification
    old = single_package(update)
    old["fileStatus"] = "PendingDelete"
    update["applicationPackages"].append(dict(fileName=name, fileStatus="PendingUpload",
                                              minimumDirectXVersion="None", minimumSystemRam="None"))
    return update


def verify_saved(record, sid, update):
    require(submission_id(record) == sid and state(record) == "PendingCommit"
            and record.get("targetPublishMode") == "Manual", "手動公開の下書きを確認できないため、提出を中止します。")
    for field in ("listings", "pricing", "visibility", "applicationCategory", "packageDeliveryOptions"):
        require(record.get(field) == update.get(field), "掲載情報や配布設定が想定と異なります。")

    def files(item):
        return sorted((p["fileName"], p["fileStatus"]) for p in item["applicationPackages"])

    require(files(record) == files(update), "保存されたパッケージ情報が一致しません。")
    if "notesForCertification" in update:
        require((record.get("notesForCertification") or "").splitlines()
                == (update["notesForCertification"] or "").splitlines(), "審査用メモが一致しません。")
    require(not record.get("statusDetails", {}).get("errors"), "下書きにエラーがあります。")


def submit(call, app_version, data, notes):
    name = package_name(app_version)
    path = ROOT / ".github" / "msstore-notes" / (app_version + ".certification.txt")
    certification = None
    if path.is_file():
        certification = path.read_text(encoding="utf-8").strip()
        require(certification, "審査用メモが空です。")
    app = application(call)
    require(app.get("pendingApplicationSubmission") is None,
            "既存の下書き・審査・公開待ちの提出があります。上書きしません。")
    published = app.get("lastPublishedApplicationSubmission")
    require(published, "初回公開が完了していません。")
    previous = get_submission(call, submission_id(published))
    require(state(previous) == "Published", "前回の公開が完了していません。")
    old = single_package(previous)
    japanese(previous)
    require(version(app_version + ".0") > version(old["version"]), "同じ版または古い版は提出できません。")

    draft = call("POST", "/submissions")
    sid = submission_id(draft)
    report(f"作成した下書き {sid}。中断時はこの提出を確認してください。")
    require(sid != published["id"] and state(draft) == "PendingCommit"
            and single_package(draft)["version"] == old["version"], "下書きの元の版が一致しません。")
    path = f"/submissions/{sid}"
    update = prepare(draft, name, notes, certification)
    verify_saved(call("PUT", path, update), sid, update)
    upload(draft["fileUploadUrl"], name, data)
    # Read back the server's decision just before the only irreversible operation.
    verify_saved(get_submission(call, sid), sid, update)
    status = state(call("POST", path + "/commit"))
    for _ in range(12):
        if status != "CommitStarted":
            break
        time.sleep(10)
        status = state(call("GET", path + "/status"))
    report(f"提出 {sid} / {status} / 手動公開")
    require(status in {"PreProcessing", "Certification", "Release", "PendingPublication"},
            "審査受付を確認できません。再提出せず、状態を確認してください。")


def show_status(call, github_tag):
    report("LibManor の製品情報を確認します。")
    app = application(call)
    report("製品 ID・パッケージ名・発行元が一致しました。")
    live = app.get("lastPublishedApplicationSubmission")
    if live:
        sid = submission_id(live)
        report("公開済みの提出を確認します。")
        record = get_submission(call, sid)
        current = single_package(record)["version"]
        report(f"Store 公開版 {current} / 提出 {sid} / {state(record)}")
        if github_tag:
            require(github_tag.startswith("v"), "GitHub のタグが不正です。")
            github = version(github_tag[1:] + ".0")
            diff = "同じ版" if github[:3] == version(current)[:3] else "版に差があります"
            report(f"GitHub {github_tag} / {diff}")
    else:
        report("公開済みの提出はありません。")
    pending = app.get("pendingApplicationSubmission")
    if pending is None:
        report("進行中の提出はありません。")
        return
    sid = submission_id(pending)
    report("進行中の提出を確認します。")
    record = get_submission(call, sid)
    status = state(record)
    report(f"提出 {sid} / {status}")
    for package in record.get("applicationPackages", []):
        if package.get("fileStatus") != "PendingDelete" and package.get("version"):
            version(package["version"])
            report(f"申請パッケージ {package['version']}")
    require(record.get("targetPublishMode") == "Manual", "手動公開の設定を確認できません。")
    require(not status.endswith("Failed") and status != "Canceled", "Partner Center の提出結果を確認してください。")
    if status == "PendingPublication":
        report("公開保留中です。公開する場合は Partner Center で Publish now を選択してください。")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["check", "submit", "status"])
    args = parser.parse_args(argv)
    env = os.environ
    require(env.get("MSSTORE_PRODUCT_ID") == PRODUCT and env.get("MSSTORE_IDENTITY_NAME") == IDENTITY
            and env.get("MSSTORE_PUBLISHER", "").startswith("CN="), "LibManor の Store 設定を確認してください。")
    if args.mode == "status":
        show_status(authenticate(diagnose=env.get("GITHUB_EVENT_NAME") == "workflow_dispatch"),
                    env.get("LATEST_RELEASE"))
        return

    app_version = json.loads((ROOT / "package.json").read_bytes())["version"]
    name = package_name(app_version)
    data = (ROOT / "dist-artifacts/msstore" / name).read_bytes()
    digest = check_package(data, app_version, env["MSSTORE_PUBLISHER"])
    report(f"{name} / SHA-256 {digest}")
    if output := env.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as out:
            print("msix_sha256=" + digest, file=out)
    if args.mode == "check":
        if env.get("MSSTORE_AUTO_SUBMIT") == "true":
            notes_for(app_version)
        report("MSIX の検証が完了しました。Microsoft への通信はありません。")
        return

    require(env.get("GITHUB_ACTIONS") == "true" and env.get("GITHUB_REPOSITORY") == "KeisXR/LibManor"
            and env.get("GITHUB_EVENT_NAME") == "push" and env.get("GITHUB_REF") == "refs/tags/v" + app_version
            and env.get("LIBMANOR_CHANNEL") == "libmanor" and env.get("MSSTORE_AUTO_SUBMIT") == "true",
            "自動提出を有効にした正式タグのビルドだけが提出できます。")
    require(env.get("MSIX_SHA256") == digest, "ビルド時と MSIX が一致しません。")
    notes = notes_for(app_version)
    submit(authenticate(), app_version, data, notes)


if __name__ == "__main__":
    try:
        main()
    except Stop as exc:
        sys.exit(str(exc))
    except Exception:
        # Exceptions can contain the SAS query, tokens or Partner Center response data.
        sys.exit("MSIX・環境設定または Microsoft API の応答が想定外です。再実行前に提出状況を確認してください。")
