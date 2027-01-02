using System;
using System.Linq;
using System.Text.Json;
using LibManor;

internal static class DownloadChoicesTests
{
    internal static void Run()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }
        var coat = new Asset { Title = "星空のコート", FileDetails = [
            new() { Name = "Coat.zip", SharedVariations = ["赤", "青"], SharedEditions = [
                new() { Variation = "赤", Status = "未取得", Bytes = 42, IsNew = true },
                new() { Variation = "青", Status = "未取得", Bytes = 36, Superseded = true }
            ] },
            new() { Name = "Saved.zip", Superseded = true },
            new() { Name = "Remote.zip", Superseded = true },
            new() { Name = "Check.zip", Superseded = true },
            new() { Name = "Sub.zip", Variation = "金" },
            new() { Name = "Duplicate.zip", Superseded = true },
        ] };
        using var document = JsonDocument.Parse("""
            [
                {"file":"Coat.zip","variation":"青","downloadId":"100"},
                {"file":"Coat.zip","variation":"赤","downloadId":"1"},
                {"file":"Other.zip","downloadId":"2"},
                {"file":"Sub.zip","variation":"金","downloadId":"10"},
                {"file":"Saved.zip","path":"saved","stamp":"1"},
                {"file":"Remote.zip","remoteState":"remote","remotePath":"share","copyAllowed":true},
                {"file":"Check.zip","saved":true},
                {"file":"Duplicate.zip","downloadId":"8"},
                {"file":"duplicate.zip","downloadId":"9"}
            ]
            """);
        var files = document.RootElement.EnumerateArray().ToArray();
        var choices = new DownloadChoices(coat, files);
        var all = choices.Filter(new(""), false);
        Check(all.Length == 3 && all[0].Rows.Length == 3 && !all[0].Fold &&
            all[0].Rows.All(row => row.Group == DownloadChoices.Kind.Available),
            "手元・リモート・再確認は旧版に隠さない");
        Check(all[1].Fold && all[1].Rows.Select(r => r.File.Text("downloadId")).SequenceEqual(["1","10","9","8","2"]),
            "新着を先頭、配布IDは数値順、同名のあいまいな旧版は隠さない");
        Check(all[2].Fold && all[2].Rows is [{ Bytes: 36 } old] && old.File.Equals(files[0]),
            "同名でも以前の版だけをまとめ、ホストからの同じ行で操作");
        var filtered = choices.Filter(new("星空 ｃｏａｔ 赤"), true);
        Check(filtered.Length == 1 && filtered[0].Rows is [{ IsNew: true, Bytes: 42 }] && !filtered[0].Fold,
            "商品・ファイル・版の絞り込み");
        Check(choices.Filter(new("青 赤"), false).Length == 0 && !DownloadChoices.MightMatch(coat, new("青 赤")) &&
            DownloadChoices.MightMatch(coat, new("星空 青")), "複数の版をまたがって照合しない");
        Check(choices.Filter(new(""), true).Length == 2 && choices.Filter(new("saved"), true).Length == 0,
            "未取得のみでも旧版を別に残す");
        Check(!new DownloadChoices(coat, files[1..4]).Filter(new(""), false).Single().Fold &&
            new DownloadChoices(coat, [..files[1..4], files[8]]).Filter(new(""), false).Single().Fold,
            "現行の未取得は4件から折り畳む");
        Console.WriteLine("Download choices OK");
    }
}
