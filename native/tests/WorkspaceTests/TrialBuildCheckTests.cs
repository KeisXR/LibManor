using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading;
using LibManor;

internal static class TrialBuildCheckTests
{
    internal static void Run()
    {
        static void Assert(bool condition)
        {
            if (!condition) throw new Exception("試用版の判定が一致しません。");
        }
        static void Reject(Action run)
        {
            try { run(); }
            catch (TrialBuildCheck.CheckFailed) { return; }
            catch (FileNotFoundException) { return; }
            throw new Exception("異なる試用版が候補として表示されました。");
        }

        var root = Directory.CreateTempSubdirectory("LibManor-BuildCheck-");
        var version = new Version(2, 3, 0);
        string Folder(int number) => Path.Combine(root.FullName, $"LibManor-{version}-WinUI-Classic-{number}-x64");
        var active = Directory.CreateDirectory(Folder(181));
        string path = Folder(182);
        string marker = Path.Combine(path, TrialBuildCheck.Marker);
        TrialBuildCheck? Find() => TrialBuildCheck.Nearby(active.FullName, version, 181, default);
        TrialBuildCheck Read() => TrialBuildCheck.Read(path, default);
        try
        {
            Assert(TrialBuildCheck.Number("0182") == 0 && TrialBuildCheck.Number("182 ") == 0 &&
                TrialBuildCheck.Number("+2") == 0 && TrialBuildCheck.Number("182") == 182);
            Directory.CreateDirectory(Folder(99));
            Directory.CreateDirectory(Folder(0));
            Assert(Find() == null);
            Directory.CreateDirectory(path);
            Reject(() => Find());
            var hashes = new JsonObject();
            void Add(string name, string text)
            {
                var full = Path.Combine(path, name);
                Directory.CreateDirectory(Path.GetDirectoryName(full)!);
                byte[] bytes = Encoding.UTF8.GetBytes(text);
                File.WriteAllBytes(full, bytes);
                hashes[name] = Convert.ToHexStringLower(SHA256.HashData(bytes));
            }
            // Dummy files are deliberately not executables.
            foreach (string name in new[] { "LibManor.exe", "LibManor.dll", "LibManor.Host.exe", "WINUI_NOTICES.txt" })
                Add(name, name);
            const string config = "LibManor.runtimeconfig.json";
            const string runtime = """{"runtimeOptions":{"configProperties":{"LibManor.Trial":true,"LibManor.TrialClassic":182}}}""";
            Add(config, runtime);
            const string deps = "LibManor.deps.json";
            const string target = """{"runtimeTarget":{"name":"test/win-x64"},"targets":{"test/win-x64":{"LibManor/2.3.0":{}}}}""";
            Add(deps, target);
            Add("trial-extension/manifest.json", """{"name":"LibManor","version":"2.3.0"}""");
            Add("trial-unity/app.vrclibman.unity/package.json", """{"name":"app.vrclibman.unity","version":"2.3.0"}""");
            var data = new JsonObject
            {
                ["schema"] = 1, ["product"] = "app.libmanor.uno.trial", ["target"] = "win-x64",
                ["classic"] = 182, ["version"] = "2.3.0", ["history"] = false, ["sha256"] = hashes
            };
            void Save() => File.WriteAllText(marker, data.ToJsonString());
            Save();
            var found = Find()!;
            // A broken newer folder must identify the blocked candidate.
            // Retrying a manually chosen folder never falls back to Nearby.
            Directory.CreateDirectory(Folder(183));
            try { Find(); throw new Exception("壊れた最新候補を飛ばしました。"); }
            catch (TrialBuildCheck.CheckFailed failure)
            {
                Assert(failure.Message.Contains("Classic 183") && failure.Message.Contains("見つかりません") &&
                    !failure.Message.Contains(root.FullName));
            }
            File.AppendAllText(Path.Combine(path, "LibManor.dll"), "changed");
            Reject(() => Read());
            Add("LibManor.dll", "LibManor.dll");
            Assert(Read().Classic == 182);
            Directory.Delete(Folder(183));
            Assert(Find()!.Classic == 182);
            Assert(TrialBuildCheck.FailureMessage(new UnauthorizedAccessException(root.FullName)).Contains("権限") &&
                !TrialBuildCheck.FailureMessage(new IOException(root.FullName)).Contains(root.FullName) &&
                !TrialBuildCheck.FailureMessage(new InvalidOperationException(root.FullName)).Contains(root.FullName));
            try
            {
                TrialBuildCheck.Nearby(Folder(183), version, 181, new CancellationToken(true));
                throw new Exception("キャンセル済みの場所を再確認しました。");
            }
            catch (OperationCanceledException) { }
            Assert(found is { Classic: 182, History: false } && found.Compare(version, 181) > 0 &&
                found.Compare(version, 182) == 0 && found.Compare(version, 183) < 0 &&
                found.Compare(new Version(2, 4, 0), 1) < 0);
            Assert(found.Notes.Length == 0 && found.ShouldNotify(version, 181, null) &&
                !found.ShouldNotify(version, 181, found.NoticeKey) &&
                found.ShouldNotify(version, 181, "2.3.0/Classic-181") &&
                found.ShouldNotify(version, 181, "2.2.0/Classic-182") &&
                !found.ShouldNotify(version, 182, null) && !found.ShouldNotify(version, 183, null));
            data["notes"] = new JsonArray("ファイルを選べます。", "一覧に戻れます。");
            Save();
            Assert(Find()!.Notes is ["ファイルを選べます。", "一覧に戻れます。"]);
            foreach (var invalid in new JsonArray[] {
                new(), new(1), new(""), new(" 行"), new("行\n次"), new("A\u202eB"),
                new(new string('あ', 181)), new("1", "2", "3", "4", "5", "6", "7")
            })
            {
                data["notes"] = invalid;
                Save();
                Reject(() => Read());
            }
            data.Remove("notes");
            data["history"] = true;
            Save();
            Reject(() => Read());
            Add("git/manifest.json", "{}");
            Save();
            Assert(Read().History);
            File.WriteAllText(marker, data.ToJsonString().Replace("\"classic\":182", "\"classic\":1,\"classic\":182"));
            Reject(() => Read());
            data["product"] = "app.libmanor.desktop";
            Save();
            Reject(() => Read());
            data["product"] = "app.libmanor.uno.trial";
            Add(config, runtime.Replace("true", "false"));
            Save();
            Reject(() => Read());
            Add(config, runtime.Replace("182", "183"));
            Save();
            Reject(() => Read());
            data["classic"] = 183;
            Save();
            Reject(() => Find()); // A directory name does not determine the build number.
            Add(deps, target.Replace("x64", "arm64"));
            Save();
            Reject(() => Read());
            Add(deps, target);
            Save();
            Assert(Read().Classic == 183);
            File.AppendAllText(Path.Combine(path, "LibManor.Host.exe"), "changed");
            Reject(() => Read());
            Reject(() => TrialBuildCheck.Read(@"\\example.invalid\trial", default));
            try { TrialBuildCheck.Read(path, new CancellationToken(true)); throw new Exception("キャンセルを無視しました。"); }
            catch (OperationCanceledException) { }
            Console.WriteLine("Local trial comparison OK");
        }
        finally { root.Delete(recursive: true); }
    }
}
