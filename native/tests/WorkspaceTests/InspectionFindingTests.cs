using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using LibManor;

internal static class InspectionFindingTests
{
    internal static void Run()
    {
        using var report = JsonDocument.Parse("""
            {"findings":[
              {"kind":"editor_script","review":true,"label":"編集時","count":1,"paths":["e"]},
              {"kind":"editor_script","review":false,"label":"情報","count":1,"paths":["i"]},
              {"kind":"new_kind","review":true,"label":"新\u202e規","count":9,
               "paths":["a","b","c","d","e","f\nnext","g\u2067"]},
              {"kind":"assembly_editor","review":true,"label":"アセンブリ","count":0,"paths":[]},
              {"kind":"external","review":true,"label":"外部","count":5,"paths":["1","2","3","4","5"]},
              {"kind":"edit_callback","review":true,"label":"編集","count":2,"paths":[]},
              {"kind":"build_callback","review":true,"label":"ビルド","count":1,"paths":["x"]}
            ]}
            """);
        var groups = InspectionDisplay.Findings(report.RootElement);
        var urgent = groups[InspectionDisplay.FindingGroup.Urgent].ToArray();
        if (!urgent.Select(f => f.Label).SequenceEqual(["新規", "外部"]) ||
            !groups[InspectionDisplay.FindingGroup.Editor].Select(f => f.Label)
                .SequenceEqual(["編集時", "アセンブリ", "編集", "ビルド"]) ||
            groups[InspectionDisplay.FindingGroup.Info].Single().Label != "情報")
            throw new InvalidOperationException("未知の要確認を常に表示し、編集・ビルドと参考情報を個別にまとめる");
        if (!urgent[0].InlinePaths.SequenceEqual(["a", "b", "c", "d", "e"]) ||
            !urgent[0].RemainingPaths.SequenceEqual(["f next", "g"]) ||
            urgent[0].Count != 9 || urgent[0].Omitted != 2 ||
            urgent[1].RemainingPaths.Length != 0 || urgent[1].Omitted != 0)
            throw new InvalidOperationException("表示パス、開いて読める残り、未収録の件数を区別する");
        var noPaths = groups[InspectionDisplay.FindingGroup.Editor].Single(f => f.Label == "編集");
        if (noPaths.InlinePaths.Length != 0 || noPaths.RemainingPaths.Length != 0 || noPaths.Omitted != 2 ||
            InspectionDisplay.Findings(default).Count != 0)
            throw new InvalidOperationException("パスが残っていない所見と所見なしを区別する");
        using var location = JsonDocument.Parse(OperatingSystem.IsWindows()
            ? """{"folder":"C:\\Library","remote":"C:\\Library\\Share"}"""
            : """{"folder":"/Library","remote":"/Library/Share"}""");
        var config = location.RootElement;
        var root = config.Text("folder");
        if (!InspectionDisplay.CanRefresh(Path.Combine(root, "Coat.zip"), config) ||
            InspectionDisplay.CanRefresh(Path.Combine(root + "2", "Coat.zip"), config) ||
            InspectionDisplay.CanRefresh(Path.Combine(config.Text("remote"), "Coat.zip"), config) ||
            InspectionDisplay.CanRefresh(Path.Combine(root, "Coat.zip"), default))
            throw new InvalidOperationException("詳細の自動再読込は手元のライブラリ内だけに限る");
        Console.WriteLine("Inspection finding groups and path details OK");
    }
}
