"""Compare the CWS package with the live version. Only the release workflow can submit."""
import argparse
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, HTTPRedirectHandler, build_opener
from zipfile import ZipFile

from scripts.cws_zip import require, validate

REPO = "KeisXR/LibManor"
ITEM = Path("src/chromeWebStoreId.txt").read_text(encoding="utf-8").strip()
GITHUB = f"https://api.github.com/repos/{REPO}"
GOOGLE = "https://chromewebstore.googleapis.com"
POLICY = ("permissions", "host_permissions", "optional_permissions",
          "optional_host_permissions", "content_scripts", "externally_connectable",
          "web_accessible_resources", "content_security_policy")
VERSION = r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}"


def number(version):
    require(isinstance(version, str) and re.fullmatch(VERSION, version), "Unexpected version")
    return tuple(map(int, version.split(".")))


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fingerprint(files):
    manifest = json.loads(files["manifest.json"])
    version = manifest.pop("version")
    number(version)
    require("key" not in manifest and manifest["name"] == "LibManor", "Expected a store ZIP")
    # Include filenames and content, independent of ZIP metadata and member order.
    entries = [(name, digest(canonical(manifest) if name == "manifest.json" else files[name]))
               for name in sorted(files)]
    policy = {key: manifest[key] for key in POLICY if key in manifest}
    return version, digest(canonical(entries)) + ":" + digest(canonical(policy))


def read_package(path, expected=None):
    with ZipFile(path) as archive:
        names = archive.namelist()
        require(len(set(names)) == len(names), "Duplicate ZIP entry")
        files = {name: archive.read(name) for name in names}
    # Historical packages may predate the current allowlist. Only validate the candidate against it.
    if expected is not None:
        validate(files, expected)
    return fingerprint(files)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(url, token, body=None):
    headers = {"Authorization": "Bearer " + token}
    if isinstance(body, bytes):
        headers["Content-Type"] = "application/zip"
    elif body is not None:
        headers["Content-Type"] = "application/json"
        body = canonical(body)
    try:
        with build_opener(NoRedirect).open(Request(url, data=body, headers=headers), timeout=60) as res:
            return json.load(res)
    except HTTPError as err:
        # Never print response bodies, request headers or credentials.
        raise ValueError(f"{url.split('/')[2]} HTTP {err.code}. Check the dashboard before retrying.") from None
    except (URLError, TimeoutError):
        raise ValueError("API connection failed. Check the dashboard before retrying.") from None


def github(path, body=None):
    return request(GITHUB + path, os.environ["GITHUB_TOKEN"], body)


def context(version):
    return f"Chrome Web Store / submitted v{version}"


def receipt(version):
    rows = github(f"/commits/v{version}/statuses?per_page=100")
    return next((row["description"] for row in rows if row["context"] == context(version)
                 and row["state"] == "success" and row["creator"]["login"] == "github-actions[bot]"), "")


def baseline(version, seed):
    # Only fetchStatus selects the baseline. A successful submit does not imply approval.
    if seed.startswith(version + ":"):
        value = seed.split(":", 1)[1]
    else:
        value = receipt(version)
    require(value and re.fullmatch(r"[a-f0-9]{64}:[a-f0-9]{64}", value),
            f"Missing fingerprint for published v{version}. Set CWS_BASELINE from its submitted ZIP.")
    return value


def published(status):
    require(not status.get("takenDown") and not status.get("warned"), "Check the CWS policy dashboard")
    live = status.get("publishedItemRevisionStatus", {})
    channels = live.get("distributionChannels", [])
    require(live.get("state") == "PUBLISHED" and len(channels) == 1
            and channels[0].get("deployPercentage") == 100, "Expected one fully published channel")
    version = channels[0].get("crxVersion")
    number(version)
    return version


def decide(status, version, fingerprint_value, seed, reviewed, *, check_only=False):
    live = published(status)
    print(f"Chrome Web Store v{live}, candidate v{version}")
    if number(version) < number(live):
        if check_only:
            previous = baseline(live, seed)
            difference = "No extension changes apart from version" if fingerprint_value == previous else "Content changed"
            return f"{difference}. Candidate v{version} is older than published v{live}. Check only, no upload."
        return "Older release, skipped"
    previous = baseline(live, seed)
    if fingerprint_value == previous:
        return "No extension changes apart from version, skipped"
    require(version != live, "Content changed at the same version. Bump the release version.")
    pending = status.get("submittedItemRevisionStatus")
    if pending:
        state = pending["state"]
        require(state in ("REJECTED", "CANCELLED"),
                "Another submission is active or staged. Check the dashboard, then rerun the latest release.")
        for channel in pending.get("distributionChannels", []):
            require(number(version) > number(channel["crxVersion"]), "Use a new version after rejection/cancellation")
    require(status.get("lastAsyncUploadState") in (None, "SUCCEEDED", "NOT_FOUND", "FAILED"),
            "Another upload is in progress or its state is unknown")
    if pending or fingerprint_value.split(":")[1] != previous.split(":")[1]:
        require(reviewed == version + ":" + fingerprint_value,
                "Manual review required for permissions or a previous rejection/cancellation. See CWS_REVIEWED.")
    return None


def submit(call, archive, version, value, mode, seed="", reviewed=""):
    status = call("fetchStatus")
    reason = decide(status, version, value, seed, reviewed, check_only=mode == "check")
    if reason:
        return reason
    if mode == "check":
        return "Content changed. Check only, no upload."
    require(mode == "submit", "Invalid CWS_MODE")
    # Also prevent duplicate submits during propagation delays or after a store rollback.
    require(not receipt(version), "This release was submitted already. Check the dashboard.")
    result = call("upload", archive.read_bytes())
    state = result["uploadState"]
    if state == "IN_PROGRESS":
        for _ in range(24):
            time.sleep(5)
            result = call("fetchStatus")
            state = result.get("lastAsyncUploadState")
            if state != "IN_PROGRESS":
                break
    else:
        require(result.get("crxVersion") == version, "Wrong uploaded version or upload failed")
    require(state == "SUCCEEDED", "Upload failed or timed out. Check the dashboard.")
    # A concurrent dashboard submission or a changed live release must not be published here.
    current = call("fetchStatus")
    require(published(current) == published(status)
            and current.get("lastAsyncUploadState") not in ("IN_PROGRESS", "UPLOAD_IN_PROGRESS")
            and current.get("submittedItemRevisionStatus") == status.get("submittedItemRevisionStatus"),
            "CWS state changed during upload")
    result = call("publish", {"publishType": "DEFAULT_PUBLISH", "blockOnWarnings": True})
    require(result["state"] in ("PENDING_REVIEW", "PUBLISHED"), "Check the submission state in CWS")
    github("/statuses/" + os.environ["GITHUB_SHA"], {
        "state": "success", "context": context(version), "description": value,
    })
    return f"Submitted v{version} ({result['state']})"


def release():
    env = os.environ
    require(env["GITHUB_REPOSITORY"] == REPO
            and env["LIBMANOR_CHANNEL"] == "libmanor", "Only official LibManor releases can submit")
    version = json.loads(Path("package.json").read_bytes())["version"]
    number(version)
    if env["GITHUB_EVENT_NAME"] == "workflow_dispatch":
        require(env["GITHUB_REF"] == "refs/heads/main" and env["CWS_MODE"] == "check",
                "Manual runs are check-only on main")
    else:
        require(env["GITHUB_EVENT_NAME"] == "release", "Expected release event")
        event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
        tag = "v" + version
        require(event["action"] == "published" and not event["release"]["prerelease"]
                and not event["release"]["draft"] and event["release"]["tag_name"] == tag
                and env["GITHUB_REF"] == "refs/tags/" + tag, "Expected a stable release tag")
        latest = github("/releases/latest")
        require(latest["id"] == event["release"]["id"] and latest["tag_name"] == tag,
                "Only the latest stable GitHub Release can submit")
    publisher = env["CWS_PUBLISHER_ID"]
    require(re.fullmatch(r"[A-Za-z0-9_-]+", publisher) and re.fullmatch("[a-p]{32}", ITEM),
            "Invalid publisher or extension ID")
    resource = f"publishers/{publisher}/items/{ITEM}"

    def call(method, body=None):
        prefix = "/upload" if method == "upload" else ""
        reply = request(f"{GOOGLE}{prefix}/v2/{resource}:{method}", env["CWS_TOKEN"], body)
        require(reply.get("itemId") == ITEM and reply.get("name") == resource, "Unexpected CWS item")
        return reply

    archive = Path(f"dist-artifacts/cws/LibManor-{version}-chrome.zip")
    version, value = read_package(archive, version)
    print(f"Candidate fingerprint: {version}:{value}", flush=True)
    return submit(call, archive, version, value, env["CWS_MODE"],
                  env.get("CWS_BASELINE", "").strip(), env.get("CWS_REVIEWED", "").strip())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--fingerprint", type=Path, metavar="SUBMITTED_ZIP")
    group.add_argument("--release", action="store_true")
    args = parser.parse_args()
    try:
        if args.fingerprint:
            print(":".join(read_package(args.fingerprint)))
        else:
            message = release()
            print(message)
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
                print(message, file=summary)
    except (ValueError, KeyError, OSError) as err:
        sys.exit(str(err))
