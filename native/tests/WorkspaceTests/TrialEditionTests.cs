using System;
using System.Text.Json;
using LibManor;
using Target = LibManor.TrialEditions.Destination;

internal static class TrialEditionTests
{
    internal static void Run()
    {
        const string github = """{"state":"installed","version":"2.3.0"}""";
        const string store = """{"state":"installed","version":"2.3.1.0"}""";
        const string missing = """{"state":"absent"}""";
        const string unknown = """{"state":"unknown"}""";
        static TrialEditions Parse(string left, string right)
        {
            using var doc = JsonDocument.Parse($$"""{"github":{{left}},"msstore":{{right}}}""");
            return TrialEditions.Parse(doc.RootElement);
        }
        static void Check(bool ok) { if (!ok) throw new Exception("通常版の判定が一致しません。"); }
        var boxed = Parse(missing, store);
        var setup = Parse(github, missing);
        Check(boxed.Action == Target.Store && boxed.Store == "2.3.1.0" && boxed.Guidance(true).Contains("ZIP から復元"));
        Check(setup.Action == Target.GitHub && setup.Guidance(true).Contains("コピーして試す"));
        Check(boxed == Parse(missing, store) && boxed != Parse(missing, store.Replace("1.0", "2.0")));
        Check(Parse(missing, missing).Action == Target.None);
        Check(Parse(github, store).Action == Target.WindowsSettings && Parse(github, store).Guidance(false).Contains("両方"));
        foreach (var other in new[] { missing, unknown, github }) Check(Parse(other, unknown).Action == Target.WindowsSettings);
        Check(Parse(unknown, store).Action == Target.WindowsSettings);
        foreach (var bad in new[] { store, "{}", "null", """{"state":"absent","version":"2.3.0"}""",
            """{"state":"ok"}""", github.Replace("2.3.0", "2.3.65536"), github.Replace("2.3.0", "02.3.0"),
            github.Replace("2.3.0", "https://example.invalid"), """{"state":"absent","state":"absent"}""" })
        {
            try { Parse(bad, store); }
            catch (InvalidOperationException) { continue; }
            throw new Exception("不正な登録情報を受理しました。");
        }
        Console.WriteLine("Installed edition checks OK");
    }
}
