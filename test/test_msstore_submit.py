"""Offline fixtures only. Unexpected network traffic fails the test."""
import hashlib
import io
import json
import os
import tempfile
import unittest
from contextlib import ExitStack, redirect_stdout
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from zipfile import ZipFile

from scripts import msstore_submit as ms

PUBLISHER = "CN=Test"
SAS = "https://test.blob.core.windows.net/ingestion/test?sig=private"
NAME = "LibManor-2.2.2-msstore-x64.msix"
APP = {"id": ms.PRODUCT, "packageIdentityName": ms.IDENTITY, "publisherName": PUBLISHER,
       "lastPublishedApplicationSubmission": {"id": "101"}, "pendingApplicationSubmission": None}
LIVE = {
    "id": "101", "status": "Published", "targetPublishMode": "Immediate",
    "targetPublishDate": "1601-01-01T00:00:00Z",
    "pricing": {"priceId": "Free", "marketSpecificPricings": {}}, "visibility": "Public",
    "listings": {"ja-JP": {"baseListing": {"releaseNotes": "旧版", "images": [{"id": "5"}]}},
                 "en-us": {"baseListing": {"description": "Keep me"}}},
    "applicationPackages": [{"fileName": "old.msix", "fileStatus": "Uploaded", "architecture": "X64",
                             "version": "2.2.1.0", "minimumDirectXVersion": "None", "minimumSystemRam": "None"}],
}


def msix(architecture="x64", embedded="2.2.2", capability="runFullTrust", extra="", alias="LibManor.exe", change=None, files=None):
    data = io.BytesIO()
    with ZipFile(data, "w") as archive:
        manifest = f"""<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
          xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
          xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
          xmlns:uap5="http://schemas.microsoft.com/appx/manifest/uap/windows10/5"
          xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10"
          xmlns:desktop="http://schemas.microsoft.com/appx/manifest/desktop/windows10"
          IgnorableNamespaces="uap uap5 uap10 desktop rescap">
          <Identity Name="{ms.IDENTITY}" Publisher="{PUBLISHER}" Version="2.2.2.0"
           ProcessorArchitecture="{architecture}"/>
          <Applications><Application Id="LibManor" Executable="LibManor.exe" EntryPoint="Windows.FullTrustApplication">
            <uap:VisualElements BackgroundColor="transparent" Square44x44Logo="Assets\\Square44x44Logo.png"/>
            <Extensions>
              <uap:Extension Category="windows.protocol"><uap:Protocol Name="libmanor"/></uap:Extension>
              <uap:Extension Category="windows.protocol"><uap:Protocol Name="vrclibman"/></uap:Extension>
              <uap5:Extension Category="windows.appExecutionAlias">
                <uap5:AppExecutionAlias><uap5:ExecutionAlias Alias="{alias}"/></uap5:AppExecutionAlias>
              </uap5:Extension>
              <desktop:Extension Category="windows.startupTask" Executable="LibManor.exe"
                EntryPoint="Windows.FullTrustApplication" uap10:Parameters="--vrclibman-autostart">
                <desktop:StartupTask TaskId="LibManorStartup" Enabled="false"/>
              </desktop:Extension>
            </Extensions>
          </Application></Applications>
          <Capabilities><rescap:Capability Name="{capability}"/>{extra}</Capabilities>
        </Package>"""
        if change:
            before, after = change
            assert before in manifest
            manifest = manifest.replace(before, after, 1)
        archive.writestr("AppxManifest.xml", manifest)
        payload = {"LibManor.exe": b"refs/libmanor/catalog unity-migration-pending.json"}
        for name in ("LICENSE", "THIRD_PARTY_NOTICES.md", "agent-skill/vrclibman/SKILL.md",
                     "unity-package/app.vrclibman.unity/Editor/Bridge.cs",
                     "unity-package/app.vrclibman.unity/Editor/VisualHistorySync.cs",
                     "git/manifest.json", "git/licenses/Git-GPLv2.txt", "git/NOTICE.txt",
                     "git/licenses/retention.patch"):
            payload[name] = b"content"
        payload.update({"git/" + name: name.encode() for name in ms.HISTORY_RUNTIME})
        payload["resources.pri"] = b"index"
        for size in (16, 24, 32, 44, 48, 64, 128, 256):
            for form in ("unplated", "lightunplated"):
                payload[f"Assets/Square44x44Logo.targetsize-{size}_altform-{form}.png"] = b"icon"
        payload.update(files or {})
        for name, content in payload.items():
            if content is not None:
                archive.writestr(name, content)
        for name in ("extension/manifest.json", "unity-package/app.vrclibman.unity/package.json"):
            archive.writestr(name, json.dumps({"version": embedded}))
    return data.getvalue()


class StoreTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.out = stack.enter_context(redirect_stdout(io.StringIO()))
        self.opener = stack.enter_context(patch.object(ms, "build_opener", side_effect=AssertionError("Network")))
        stack.enter_context(patch.object(ms.time, "sleep"))
        stack.enter_context(patch.dict(ms.HISTORY_RUNTIME, {
            name: hashlib.sha256(name.encode()).hexdigest() for name in ms.HISTORY_RUNTIME
        }))
        self.data = msix()
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(ms, "ROOT", self.root))
        (self.root / "package.json").write_text('{"version":"2.2.2"}')
        package = self.root / "dist-artifacts/msstore" / NAME
        package.parent.mkdir(parents=True)
        package.write_bytes(self.data)
        self.notes = self.root / ".github/msstore-notes/2.2.2.txt"
        self.notes.parent.mkdir(parents=True)
        self.notes.write_text("更新内容\n", encoding="utf-8")
        stack.enter_context(patch.dict(os.environ, {
            "MSSTORE_IDENTITY_NAME": ms.IDENTITY, "MSSTORE_PRODUCT_ID": ms.PRODUCT,
            "MSSTORE_PUBLISHER": PUBLISHER, "MSSTORE_AUTO_SUBMIT": "true",
            "LIBMANOR_CHANNEL": "libmanor", "GITHUB_ACTIONS": "true",
            "GITHUB_REPOSITORY": "KeisXR/LibManor", "GITHUB_EVENT_NAME": "push",
            "GITHUB_REF": "refs/tags/v2.2.2", "MSIX_SHA256": ms.check_package(self.data, "2.2.2", PUBLISHER),
        }, clear=True))
        self.draft = dict(deepcopy(LIVE), id="102", status="PendingCommit", fileUploadUrl=SAS)
        self.saved = dict(ms.prepare(self.draft, NAME, "更新内容"), id="102", status="PendingCommit")
        self.responses = [deepcopy(APP), deepcopy(LIVE), self.draft, self.saved, deepcopy(self.saved),
                          {"status": "CommitStarted"}, {"status": "Certification"}]

    def run_flow(self):
        self.call = Mock(side_effect=self.responses)
        with patch.object(ms, "authenticate", return_value=self.call), patch.object(ms, "request") as http:
            self.http = http
            ms.main(["submit"])

    def test_full_submission_and_azure_isolation(self):
        self.run_flow()
        self.assertEqual([c.args[:2] for c in self.call.call_args_list], [
            ("GET",), ("GET", "/submissions/101"), ("POST", "/submissions"),
            ("PUT", "/submissions/102"), ("GET", "/submissions/102"),
            ("POST", "/submissions/102/commit"), ("GET", "/submissions/102/status")])
        update = self.call.call_args_list[3].args[2]
        self.assertEqual(update["targetPublishMode"], "Manual")
        self.assertNotIn("targetPublishDate", update)
        self.assertNotIn("fileUploadUrl", update)
        self.assertNotIn("statusDetails", update)
        self.assertEqual(update["pricing"], LIVE["pricing"])
        self.assertEqual(update["listings"]["en-us"], LIVE["listings"]["en-us"])
        self.assertEqual(ms.japanese(update), {"releaseNotes": "更新内容", "images": [{"id": "5"}]})
        old, new = update["applicationPackages"]
        self.assertEqual(old["fileStatus"], "PendingDelete")
        self.assertEqual(new, {"fileName": NAME, "fileStatus": "PendingUpload",
                               "minimumDirectXVersion": "None", "minimumSystemRam": "None"})
        self.assertEqual(self.draft["applicationPackages"], LIVE["applicationPackages"])
        self.http.assert_called_once()
        method, url, headers, body = self.http.call_args.args
        self.assertEqual((method, url), ("PUT", SAS))
        self.assertNotIn("Authorization", headers)
        with ZipFile(io.BytesIO(body)) as archive:
            self.assertEqual(archive.namelist(), [NAME])
            self.assertEqual(archive.read(NAME), self.data)
        self.assertNotIn("private", self.out.getvalue())

    def test_check_never_authenticates_even_when_enabled(self):
        ms.main(["check"])
        self.assertIn(os.environ["MSIX_SHA256"], self.out.getvalue())
        self.opener.assert_not_called()

    def test_disabled_or_untrusted_context_never_authenticates(self):
        with patch.object(ms, "authenticate") as auth:
            for key, value in [("MSSTORE_AUTO_SUBMIT", ""), ("MSSTORE_AUTO_SUBMIT", "TRUE"),
                               ("GITHUB_REF", "refs/tags/v2.2.3"), ("GITHUB_EVENT_NAME", "workflow_dispatch"),
                               ("LIBMANOR_CHANNEL", "legacy"), ("GITHUB_REPOSITORY", "fork/LibManor"),
                               ("GITHUB_ACTIONS", "false"), ("MSIX_SHA256", "wrong"),
                               ("MSSTORE_PRODUCT_ID", "Other"), ("MSSTORE_IDENTITY_NAME", "Other")]:
                with self.subTest(key=key), patch.dict(os.environ, {key: value}), self.assertRaises(ms.Stop):
                    ms.main(["submit"])
            auth.assert_not_called()

    def test_missing_or_invalid_notes_block_before_auth(self):
        with patch.object(ms, "authenticate") as auth:
            for text in ("", " " * 12, "a" * 1501):
                self.notes.write_text(text)
                with self.assertRaises(ms.Stop):
                    ms.main(["submit"])
            self.notes.unlink()
            with self.assertRaises(ms.Stop):
                ms.main(["submit"])
            auth.assert_not_called()

    def test_history_requires_pinned_git_and_enabled_engine(self):
        for name, content in [("git/git.exe", None), ("git/git.exe", b"other"),
                              ("git/zlib1.dll", b"other"), ("git/NOTICE.txt", None),
                              ("git/licenses/Git-GPLv2.txt", b""), ("extra.EXE", b"extra"),
                              ("extra.dll", b"extra"), ("LibManor.exe", b"stub")]:
            with self.subTest(name=name), self.assertRaises(ms.Stop):
                ms.check_package(msix(files={name: content}), "2.2.2", PUBLISHER)

    def test_taskbar_requires_index_and_unplated_icons(self):
        for name in ("resources.pri", "Assets/Square44x44Logo.targetsize-24_altform-unplated.png",
                     "Assets/Square44x44Logo.targetsize-32_altform-lightunplated.png"):
            with self.subTest(name=name), self.assertRaises(ms.Stop):
                ms.check_package(msix(files={name: None}), "2.2.2", PUBLISHER)
        with self.assertRaises(ms.Stop):
            ms.check_package(msix(change=("transparent", "blue")), "2.2.2", PUBLISHER)

    def test_wrong_msix(self):
        for data, version, publisher in [(self.data, "2.2.3", PUBLISHER), (self.data, "2.2.2", "CN=Other"),
                                         (msix("arm64"), "2.2.2", PUBLISHER),
                                         (msix(embedded="2.2.1"), "2.2.2", PUBLISHER),
                                         (msix(extra='<rescap:Capability Name="unvirtualizedResources"/>'), "2.2.2", PUBLISHER),
                                         (msix(extra='<FileSystemWriteVirtualization/>'), "2.2.2", PUBLISHER),
                                         (msix(alias="Other.exe"), "2.2.2", PUBLISHER),
                                         (msix(capability="other"), "2.2.2", PUBLISHER)]:
            with self.assertRaises(ms.Stop):
                ms.check_package(data, version, publisher)

    def test_rejects_manifest_namespace_and_launch_drift(self):
        for before, after in [
            ('xmlns:rescap=', 'xmlns:old="http://schemas.microsoft.com/appx/manifest/virtualization/windows10" xmlns:rescap='),
            ('uap uap5 uap10', 'uap uap uap5 uap10'),
            ('/restrictedcapabilities"', '/wrong"'),
            ('<Identity ', '<Identity FileSystemWriteVirtualization="disabled" '),
            ('<Capabilities>', '<Capabilities><rescap:Capability Name="runFullTrust"/>'),
            ('<Capabilities>', '<Capabilities/><Capabilities>'),
            ('Name="libmanor"', 'Name="libmanor-preview"'),
            ('Name="vrclibman"', 'Name="libmanor"'),
            ('--vrclibman-autostart', '--other'),
        ]:
            with self.subTest(before=before, after=after), self.assertRaises(ms.Stop):
                ms.check_package(msix(change=(before, after)), "2.2.2", PUBLISHER)

    def test_existing_submission_no_publication_or_other_app_blocks_creation(self):
        for change in ({"pendingApplicationSubmission": {"id": "103"}}, {"lastPublishedApplicationSubmission": None},
                       {"id": "Other"}, {"packageIdentityName": "Other"}, {"publisherName": "Other"}):
            self.responses[0] = dict(APP, **change)
            with self.assertRaises(ms.Stop):
                self.run_flow()
            self.assertEqual(self.call.call_count, 1)

    def test_duplicate_older_or_ambiguous_package_blocks_creation(self):
        for change in ({"version": "2.2.2.0"}, {"version": "2.2.10.0"}, {"architecture": "x86"},
                       {"fileStatus": "PendingUpload"}, {"version": "bad"}):
            self.responses[1]["applicationPackages"] = [dict(LIVE["applicationPackages"][0], **change)]
            with self.assertRaises(ms.Stop):
                self.run_flow()
            self.assertEqual(self.call.call_count, 2)
        self.responses[1]["applicationPackages"] = LIVE["applicationPackages"] * 2
        with self.assertRaises(ms.Stop):
            self.run_flow()
        self.assertEqual(self.call.call_count, 2)

    def test_unsafe_saved_draft_never_committed(self):
        for stage in (3, 4):
            for change in ({"targetPublishMode": "Immediate"}, {"targetPublishMode": None},
                           {"id": "999"}, {"status": "Certification"}, {"applicationPackages": []},
                           {"pricing": {}}, {"listings": {}}, {"statusDetails": {"errors": [{}]}}):
                with self.subTest(stage=stage, change=change):
                    self.responses[stage] = dict(self.saved, **change)
                    with self.assertRaises(ms.Stop):
                        self.run_flow()
                    self.assertEqual(self.call.call_count, stage + 1)
                    self.responses[stage] = self.saved

    def test_blob_origin_or_failed_upload_blocks_commit(self):
        for url in ("http://test.blob.core.windows.net/x?sig=x", SAS.replace(".net/", ".net.evil/"),
                    SAS.replace("test.", "other@"), "https://example.org/?sig=private"):
            self.draft["fileUploadUrl"] = url
            with self.assertRaises(ms.Stop):
                self.run_flow()
            self.http.assert_not_called()
            self.assertEqual(self.call.call_count, 4)
        call = Mock(side_effect=self.responses)
        with patch.object(ms, "upload", side_effect=ms.Stop("upload")), self.assertRaises(ms.Stop):
            ms.submit(call, "2.2.2", self.data, "更新内容")
        self.assertEqual(call.call_count, 4)

    def test_commit_error_or_timeout_does_not_post_again(self):
        for status in ("CommitFailed", "CertificationFailed", "Unknown", "Publishing", "CommitStarted"):
            self.responses[6:] = [{"status": status}] * 12
            with self.assertRaises(ms.Stop):
                self.run_flow()
            self.assertEqual(sum(c.args[0] == "POST" for c in self.call.call_args_list), 2)
            self.assertLessEqual(self.call.call_count, 18)

    def test_versioned_certification_notes_are_verified_before_commit(self):
        self.notes.with_suffix(".certification.txt").write_text("History\nGit\n", encoding="utf-8")
        self.responses[3]["notesForCertification"] = "History\r\nGit"
        self.responses[4]["notesForCertification"] = "Old notes"
        with self.assertRaisesRegex(ms.Stop, "審査用メモ"):
            self.run_flow()
        self.assertEqual(self.call.call_args_list[3].args[2]["notesForCertification"], "History\nGit")
        self.assertEqual(self.call.call_count, 5)
        self.assertNotIn("notesForCertification", self.draft)

    def test_status_is_read_only(self):
        app = dict(APP, pendingApplicationSubmission={"id": "102"})
        call = Mock(side_effect=[app, LIVE, dict(self.saved, status="PendingPublication")])
        with patch.object(ms, "authenticate", return_value=call), patch.dict(os.environ, {"LATEST_RELEASE": "v2.2.2"}):
            ms.main(["status"])
        self.assertIn("Publish now", self.out.getvalue())
        self.assertIn("版に差", self.out.getvalue())
        self.assertTrue(all(c.args[0] == "GET" for c in call.call_args_list))

    def test_http_errors_hide_secrets_and_redirects_are_disabled(self):
        self.opener.side_effect = None
        self.opener.return_value.open.side_effect = HTTPError(SAS, 403, "private", {}, None)
        with self.assertRaises(ms.Stop) as err:
            ms.upload(SAS, NAME, self.data)
        self.assertNotIn("private", str(err.exception))
        self.assertIsNone(self.opener.call_args.args[0].redirect_request())

    def test_manual_status_checks_access_even_if_listing_is_forbidden(self):
        guid = "00000000-0000-0000-0000-000000000001"
        tenant = "abcdef01-0000-0000-0000-000000000002"
        with patch.dict(os.environ, {"MSSTORE_TENANT_ID": tenant.upper(), "MSSTORE_CLIENT_ID": guid,
                                     "MSSTORE_EXPECTED_TENANT_SHA256": hashlib.sha256(tenant.encode()).hexdigest(),
                                     "MSSTORE_EXPECTED_CLIENT_SHA256": hashlib.sha256(guid.encode()).hexdigest(),
                                     "MSSTORE_CLIENT_SECRET": "fake", "GITHUB_EVENT_NAME": "workflow_dispatch"}), \
                patch.object(ms, "request", side_effect=[{"access_token": "private-token"}, ms.Stop("403"),
                                                         APP, LIVE]) as http:
            ms.main(["status"])
        self.assertEqual([c.args[:2] for c in http.call_args_list[1:]], [
            ("GET", ms.APPS + "?top=100"), ("GET", ms.APP), ("GET", ms.APP + "/submissions/101")])
        self.assertIn("403", self.out.getvalue())
        self.assertIn("テナント ID は指定の ID と一致しました", self.out.getvalue())
        self.assertIn("クライアント ID は指定の ID と一致しました", self.out.getvalue())
        self.assertNotIn(tenant, self.out.getvalue().lower())
        self.assertNotIn(guid, self.out.getvalue())
        self.assertIn("Published", self.out.getvalue())
        self.assertNotIn("private-token", self.out.getvalue())

    def test_manual_id_mismatch_or_invalid_digest_stops_before_authentication(self):
        guid = "00000000-0000-0000-0000-000000000001"
        for field in ("TENANT", "CLIENT"):
            for value, reason in [("0" * 64, "一致しません"), ("invalid", "不正")]:
                with self.subTest(field=field, value=value), patch.dict(os.environ, {
                    "MSSTORE_TENANT_ID": guid, "MSSTORE_CLIENT_ID": guid,
                    "MSSTORE_CLIENT_SECRET": "fake", "GITHUB_EVENT_NAME": "workflow_dispatch",
                    f"MSSTORE_EXPECTED_{field}_SHA256": value,
                }), patch.object(ms, "request") as http, self.assertRaisesRegex(ms.Stop, reason):
                    ms.main(["status"])
                http.assert_not_called()

    def test_forbidden_read_reports_only_known_request_ids(self):
        trace = "12345678-0000-0000-0000-000000000001"
        headers = {"MS-CorrelationId": trace, "request-id": SAS, "Set-Cookie": "private"}
        self.opener.side_effect = None
        self.opener.return_value.open.side_effect = HTTPError(ms.APP, 403, "private", headers, None)
        with self.assertRaises(ms.Stop) as err:
            ms.request("GET", ms.APP, {"Authorization": "Bearer private"})
        self.assertIn(trace, str(err.exception))
        self.assertNotIn("private", str(err.exception))

    def test_listing_does_not_print_other_products_or_follow_links(self):
        page = {"value": [{"id": "private-product"}, {"id": ms.PRODUCT}], "@nextLink": SAS}
        with patch.object(ms, "request", return_value=page) as http:
            ms.diagnose_access("private-token")
        self.assertEqual(http.call_count, 1)
        self.assertIn("製品 ID を確認", self.out.getvalue())
        self.assertNotIn("private", self.out.getvalue())

    def test_authentication_and_api_hosts(self):
        guid = "00000000-0000-0000-0000-000000000001"
        with patch.dict(os.environ, {"MSSTORE_TENANT_ID": guid, "MSSTORE_CLIENT_ID": guid,
                                     "MSSTORE_EXPECTED_TENANT_SHA256": "ignored-outside-manual-status",
                                     "MSSTORE_CLIENT_SECRET": "fake+only"}), \
                patch.object(ms, "request", side_effect=[{"access_token": "mock"}, APP]) as http:
            ms.application(ms.authenticate())
        token, app = http.call_args_list
        self.assertEqual(token.args[1], f"https://login.microsoftonline.com/{guid}/oauth2/token")
        self.assertIn(b"fake%2Bonly", token.args[3])
        self.assertEqual(app.args[:2], ("GET", ms.APP))
        self.assertEqual(app.args[2]["Authorization"], "Bearer mock")
