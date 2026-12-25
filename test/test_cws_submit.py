"""Offline tests only. No real network, release or credential required."""
import json
import io
import os
import tempfile
import unittest
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch
from zipfile import ZipFile

from scripts import cws_submit as cws


def files(version="1.2.3", **overrides):
    manifest = {"manifest_version": 3, "name": "LibManor", "version": version,
                "permissions": ["storage"], **overrides}
    return {"manifest.json": json.dumps(manifest).encode(), "a.js": b"code", "icon.png": b"image"}


def revision(version, state="PUBLISHED"):
    return {"state": state, "distributionChannels": [{"crxVersion": version, "deployPercentage": 100}]}


def status():
    return {"publishedItemRevisionStatus": revision("1.2.3")}


LIVE = cws.fingerprint(files())[1]
NEXT = cws.fingerprint({**files("1.2.4"), "a.js": b"updated"})[1]
SEED = "1.2.3:" + LIVE


class Submission(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(redirect_stdout(io.StringIO()))
        self.github = stack.enter_context(patch.object(cws, "github", return_value=[]))
        stack.enter_context(patch.dict(os.environ, {"GITHUB_SHA": "1" * 40}))
        stack.enter_context(patch.object(cws.time, "sleep"))
        stack.enter_context(patch.object(cws, "build_opener", side_effect=AssertionError("Unexpected network")))
        self.archive = Mock()
        self.archive.read_bytes.return_value = b"unchanged bytes"

    def test_zip_hash_ignores_only_version_and_container_metadata(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "old.zip"
            for version in ("1.2.3", "1.2.9"):
                with ZipFile(path, "w") as z:
                    for name, data in reversed(list(files(version).items())):
                        z.writestr(name, data)
                self.assertEqual(cws.read_package(path), (version, LIVE))
        for candidate in (files(description="x"), files(permissions=["tabs"]), files(manifest_version=2),
                          {**files(), "a.js": b"changed"}, {**files(), "icon.png": b"new icon"},
                          {**files(), "new.css": b"style"}, {"manifest.json": files()["manifest.json"]}):
            self.assertNotEqual(cws.fingerprint(candidate)[1], LIVE)
        with self.assertRaises(ValueError):
            cws.fingerprint(files(key="bundled"))

    def test_no_change_dry_run_and_older_release_never_upload(self):
        for version, value, mode in [("1.2.4", LIVE, "submit"), ("1.2.3", LIVE, "submit"),
                                     ("1.1.9", NEXT, "submit"), ("1.2.4", NEXT, "check")]:
            call = Mock(return_value=status())
            cws.submit(call, self.archive, version, value, mode, SEED)
            call.assert_called_once_with("fetchStatus")
        self.archive.read_bytes.assert_not_called()
        self.github.assert_not_called()

    def test_check_compares_older_candidate_without_uploading(self):
        for value, result in [(LIVE, "No extension changes"), (NEXT, "Content changed")]:
            call = Mock(return_value=status())
            message = cws.submit(call, self.archive, "1.2.1", value, "check", SEED)
            self.assertIn(result, message)
            self.assertIn("older than published v1.2.3", message)
            call.assert_called_once_with("fetchStatus")
        self.archive.read_bytes.assert_not_called()
        self.github.assert_not_called()

    def test_select_only_the_published_record_and_require_provenance(self):
        row = {"context": cws.context("1.2.3"), "state": "success",
               "description": LIVE, "creator": {"login": "github-actions[bot]"}}
        self.github.return_value = [{**row, "context": cws.context("1.2.4"), "description": NEXT}, row]
        self.assertEqual(cws.baseline("1.2.3", "1.2.4:" + NEXT), LIVE)
        self.github.assert_called_once_with("/commits/v1.2.3/statuses?per_page=100")
        for rows in ([], [{**row, "creator": {"login": "someone"}}], [{**row, "description": "x"}]):
            self.github.return_value = rows
            with self.assertRaises(ValueError):
                cws.baseline("1.2.3", "")

    def test_manual_gate_and_active_review(self):
        changed = cws.fingerprint(files(permissions=["downloads"]))[1]
        for state in ("PENDING_REVIEW", "STAGED", "PUBLISHED_TO_TESTERS", "UNEXPECTED"):
            current = {**status(), "submittedItemRevisionStatus": revision("1.2.4", state)}
            with self.assertRaises(ValueError):
                cws.decide(current, "1.2.5", NEXT, SEED, "1.2.5:" + NEXT)
        for state in ("REJECTED", "CANCELLED"):
            current = {**status(), "submittedItemRevisionStatus": revision("1.2.4", state)}
            with self.assertRaises(ValueError):
                cws.decide(current, "1.2.4", NEXT, SEED, "1.2.4:" + NEXT)
            with self.assertRaises(ValueError):
                cws.decide(current, "1.2.5", NEXT, SEED, "")
            self.assertIsNone(cws.decide(current, "1.2.5", NEXT, SEED, "1.2.5:" + NEXT))
        for approval in ("", "1.2.4:" + NEXT, "1.2.5:" + changed):
            with self.assertRaises(ValueError):
                cws.decide(status(), "1.2.4", changed, SEED, approval)
        self.assertIsNone(cws.decide(status(), "1.2.4", changed, SEED, "1.2.4:" + changed))

    def test_submission_receipt_blocks_a_retry_even_if_the_store_has_not_caught_up(self):
        self.github.return_value = [{"context": cws.context("1.2.4"), "state": "success",
                                     "description": NEXT, "creator": {"login": "github-actions[bot]"}}]
        call = Mock(return_value=status())
        with self.assertRaisesRegex(ValueError, "submitted already"):
            cws.submit(call, self.archive, "1.2.4", NEXT, "submit", SEED)
        call.assert_called_once_with("fetchStatus")

    def test_fail_closed(self):
        partial = status()
        partial["publishedItemRevisionStatus"]["distributionChannels"][0]["deployPercentage"] = 10
        for current in ({}, partial, {**status(), "warned": True}, {**status(), "takenDown": True},
                        {**status(), "lastAsyncUploadState": "IN_PROGRESS"}):
            call = Mock(return_value=current)
            with self.assertRaises(ValueError):
                cws.submit(call, self.archive, "1.2.4", NEXT, "submit", SEED)
            call.assert_called_once_with("fetchStatus")
        with self.assertRaises(ValueError):
            cws.decide(status(), "1.2.3", NEXT, SEED, "")

    def test_success_sync_and_async(self):
        for upload in ([{"uploadState": "SUCCEEDED", "crxVersion": "1.2.4"}],
                       [{"uploadState": "IN_PROGRESS"}, {"lastAsyncUploadState": "IN_PROGRESS"},
                        {"lastAsyncUploadState": "SUCCEEDED"}]):
            call = Mock(side_effect=[status(), *upload, status(), {"state": "PENDING_REVIEW"}])
            cws.submit(call, self.archive, "1.2.4", NEXT, "submit", SEED)
            self.assertEqual(call.call_args_list[1].args, ("upload", b"unchanged bytes"))
            call.assert_called_with("publish", {"publishType": "DEFAULT_PUBLISH", "blockOnWarnings": True})
            self.assertEqual(self.github.call_args.args[1]["context"], cws.context("1.2.4"))
            self.assertEqual(self.github.call_args.args[1]["description"], NEXT)

    def test_upload_errors_or_concurrent_submissions_do_not_publish(self):
        done = {"uploadState": "SUCCEEDED", "crxVersion": "1.2.4"}
        for replies in ([{**done, "crxVersion": "1.2.5"}], [{"uploadState": "FAILED"}],
                        [{"uploadState": "IN_PROGRESS"}, {"lastAsyncUploadState": "FAILED"}],
                        [{"uploadState": "IN_PROGRESS"}] + [{"lastAsyncUploadState": "IN_PROGRESS"}] * 24,
                        [done, {**status(), "submittedItemRevisionStatus": revision("1.2.5", "STAGED")}]):
            call = Mock(side_effect=[status(), *replies])
            with self.assertRaises(ValueError):
                cws.submit(call, self.archive, "1.2.4", NEXT, "submit", SEED)
            self.assertNotIn("publish", [entry.args[0] for entry in call.call_args_list])
        call = Mock(side_effect=[status(), done, status(), ValueError("blocked warning")])
        with self.assertRaises(ValueError):
            cws.submit(call, self.archive, "1.2.4", NEXT, "submit", SEED)
        self.assertTrue(all(entry.args[0].startswith("/commits/") for entry in self.github.call_args_list))

    def test_real_release_path_with_mocked_endpoints(self):
        version = json.loads(Path("package.json").read_bytes())["version"]
        tag = "v" + version
        item = "gngehcinnoepbclfdenmnicbdbhpchol"
        resource = "publishers/example/items/" + item
        identity = {"name": resource, "itemId": item}
        current = {**identity, **status()}
        event = {"action": "published", "release": {"id": 42, "tag_name": tag, "draft": False, "prerelease": False}}
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "event.json"
            path.write_text(json.dumps(event), encoding="utf8")
            env = {"GITHUB_REPOSITORY": cws.REPO, "GITHUB_EVENT_NAME": "release", "LIBMANOR_CHANNEL": "libmanor",
                   "GITHUB_EVENT_PATH": str(path), "GITHUB_REF": "refs/tags/" + tag, "CWS_MODE": "submit",
                   "CWS_PUBLISHER_ID": "example", "CWS_BASELINE": SEED, "CWS_TOKEN": "mock"}
            with patch.dict(os.environ, env), patch.object(cws, "request") as request, \
                    patch.object(cws, "read_package", return_value=(version, NEXT)), \
                    patch.object(Path, "read_bytes", autospec=True, side_effect=Path.read_bytes) as read:
                original = read.side_effect
                read.side_effect = lambda p: b"zip" if p.suffix == ".zip" else original(p)
                self.github.side_effect = [event["release"], [], {}]
                request.side_effect = [current, {**identity, "uploadState": "SUCCEEDED", "crxVersion": version},
                                       current, {**identity, "state": "PENDING_REVIEW"}]
                cws.release()
                self.assertEqual([entry.args[0] for entry in request.call_args_list],
                                 [cws.GOOGLE + route + resource + method for route, method in
                                  [("/v2/", ":fetchStatus"), ("/upload/v2/", ":upload"),
                                   ("/v2/", ":fetchStatus"), ("/v2/", ":publish")]])
                request.reset_mock()
                self.github.side_effect = None
                for invalid in ({"GITHUB_EVENT_NAME": "push"}, {"GITHUB_EVENT_NAME": "workflow_dispatch"},
                                {"LIBMANOR_CHANNEL": "preview"}, {"GITHUB_REF": "refs/tags/v0.1.1"}):
                    with patch.dict(os.environ, invalid), self.assertRaises(ValueError):
                        cws.release()
                request.assert_not_called()
                self.github.return_value = {**event["release"], "id": 999}
                with self.assertRaises(ValueError):
                    cws.release()
                for flag in ("draft", "prerelease"):
                    path.write_text(json.dumps({**event, "release": {**event["release"], flag: True}}))
                    with self.assertRaises(ValueError):
                        cws.release()
                request.assert_not_called()
                with patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_dispatch",
                                GITHUB_REF="refs/heads/main", CWS_MODE="check"):
                    request.side_effect = [current]
                    cws.release()
                    self.assertEqual(request.call_count, 1)
                    request.side_effect = [{**current, "itemId": "other"}]
                    with self.assertRaises(ValueError):
                        cws.release()
