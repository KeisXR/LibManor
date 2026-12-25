// 検査結果の表示と今回の選択。表示順に並べ替えるのは元の項目番号だけ。
using System;
using System.Globalization;
using System.Linq;
using UnityEditor;
using UnityEngine;
using static VRCLibMan.Editor.LibraryWindow;

namespace VRCLibMan.Editor
{
    internal sealed class InspectView
    {
        readonly InspectPackage[] packages;
        readonly bool[] keep;
        readonly bool[] showEditor;
        readonly bool[] showInfo;
        internal readonly int[] DisplayOrder;
        readonly string summary;
        readonly bool hasHigh;
        Vector2 scroll;

        internal InspectView(InspectPackage[] packages)
        {
            this.packages = packages;
            showEditor = new bool[packages.Length];
            showInfo = new bool[packages.Length];
            keep = packages.Select(p => p.action != "stop" && p.level != "high").ToArray();
            DisplayOrder = Enumerable.Range(0, packages.Length)
                .OrderBy(i => packages[i].action == "stop" ? 0 : packages[i].action == "review" ? 1 : 2)
                .ThenByDescending(i => packages[i].level == "high")
                .ThenByDescending(i => packages[i].coverage == "partial")
                .ThenByDescending(i => packages[i].level == "notice")
                .ToArray();
            var stopped = packages.Count(p => p.action == "stop");
            var review = packages.Count(p => p.action == "review");
            summary = "検査結果  " + packages.Length + " 件中  要確認 " + review + " 件・停止 " + stopped + " 件";
            hasHigh = packages.Any(p => p.action == "review" && p.level == "high");
        }

        internal void SetSelected(int index, bool selected)
        {
            keep[index] = selected && packages[index].action != "stop";
        }

        internal int[] SelectedIndices()
        {
            // prepare は検査時の 0 始まりの番号を昇順で受け取る。
            return Enumerable.Range(0, packages.Length).Where(i => keep[i] && packages[i].action != "stop").ToArray();
        }

        static string FormatBytes(long bytes)
        {
            if (bytes < 0) return "";
            if (bytes < 1024) return bytes + " B";
            if (bytes < 1024 * 1024) return (bytes / 1024.0).ToString("0.#", CultureInfo.InvariantCulture) + " KB";
            if (bytes < 1024L * 1024L * 1024L) return (bytes / (1024.0 * 1024.0)).ToString("0.#", CultureInfo.InvariantCulture) + " MB";
            return (bytes / (1024.0 * 1024.0 * 1024.0)).ToString("0.##", CultureInfo.InvariantCulture) + " GB";
        }

        static string AdditionalScan(string result)
        {
            switch (result)
            {
                case "disabled": return "オフ";
                case "unsupported": return "この OS では利用できません";
                case "noTargets": return "対象なし";
                case "clean": return "問題の報告なし";
                case "notDetected": return "検出なし";
                case "review": return "確認が必要です";
                case "detected": return "脅威を検出しました";
                case "blocked": return "管理者の設定でブロックされました";
                case "partial": return "一部を検査できませんでした";
                case "unavailable": return "利用できませんでした";
                default: throw new ArgumentException();
            }
        }

        internal static bool EditorGroup(InspectFinding f)
        {
            return f.review && (f.kind == "editor_script" || f.kind == "assembly_editor"
                || f.kind == "edit_callback" || f.kind == "build_callback");
        }

        void DrawPackage(int i, bool pending)
        {
            var package = packages[i];
            var stopped = package.action == "stop";
            var badge = stopped ? "渡せません" : package.action == "review" ? "要確認" : "追加確認なし";
            var level = package.level == "high" ? "高リスク" : package.level == "notice" ? "注意" : "情報";
            var size = package.size > 0 ? "  " + FormatBytes(package.size) : "";
            using (new EditorGUILayout.VerticalScope(EditorStyles.helpBox))
            {
                using (new EditorGUI.DisabledScope(stopped || pending))
                {
                    SetSelected(i, EditorGUILayout.ToggleLeft("【" + badge + "】" + level + size, keep[i]));
                }
                EditorGUILayout.LabelField(SanitizeText(package.name), EditorStyles.wordWrappedLabel);
                var reason = SanitizeText(package.reason);
                if (reason.Length > 0) EditorGUILayout.LabelField(reason, EditorStyles.wordWrappedLabel);
                EditorGUILayout.LabelField(package.coverage == "partial" ? "解析できなかった部分があります" : "対象範囲の解析が完了しました",
                    EditorStyles.wordWrappedMiniLabel);
                EditorGUILayout.LabelField("Windows の追加検査  " + AdditionalScan(package.avScan), EditorStyles.wordWrappedMiniLabel);
                var findings = package.findings;
                DrawFindings(findings.Where(f => f.review && !EditorGroup(f)));
                var editor = findings.Count(EditorGroup);
                if (editor > 0)
                {
                    showEditor[i] = EditorGUILayout.Foldout(showEditor[i], "要確認 ・ 編集・ビルド時のコード（" + editor + " 種類）", true);
                    if (showEditor[i]) DrawFindings(findings.Where(EditorGroup));
                }
                var info = findings.Count(f => !f.review);
                if (info > 0)
                {
                    showInfo[i] = EditorGUILayout.Foldout(showInfo[i], "参考情報（" + info + " 種類）", true);
                    if (showInfo[i]) DrawFindings(findings.Where(f => !f.review));
                }
            }
        }

        static void DrawFindings(System.Collections.Generic.IEnumerable<InspectFinding> findings)
        {
            foreach (var finding in findings)
            {
                var label = SanitizeText(finding.label);
                var prefix = finding.review ? "・[要確認] " : "・[参考] ";
                EditorGUILayout.LabelField(prefix + label + "（" + finding.count + " 件）", EditorStyles.wordWrappedMiniLabel);
                if (finding.paths.Length == 0) continue;
                var shown = finding.paths.Take(5).Select(SanitizeText).Where(p => p.Length > 0).ToArray();
                if (shown.Length == 0) continue;
                var more = finding.paths.Length > shown.Length || finding.count > shown.Length ? " ほか" : "";
                EditorGUILayout.LabelField("  " + string.Join("、", shown) + more, EditorStyles.wordWrappedMiniLabel);
            }
        }

        internal void Draw(bool pending, bool queued, Action cancel, Action<int[], bool> prepare)
        {
            EditorGUILayout.LabelField(summary, EditorStyles.boldLabel);
            scroll = EditorGUILayout.BeginScrollView(scroll);
            if (hasHigh) EditorGUILayout.HelpBox("高リスクの項目は最初は選ばれていません。所見を確認し、必要なものだけを選んでください。", MessageType.Warning);
            foreach (var index in DisplayOrder) DrawPackage(index, pending);
            EditorGUILayout.HelpBox("パッケージの構造・配置先や C# の記述を検査します。DLL やネイティブプラグインの中身は C# 解析の対象外です。追加検査で検出がなくても安全性は保証できません。", MessageType.Info);
            EditorGUILayout.EndScrollView();

            var indices = SelectedIndices();
            var review = indices.Any(i => packages[i].action == "review");
            if (queued) EditorGUILayout.LabelField("前の Import が終わるまでお待ちください。", EditorStyles.wordWrappedMiniLabel);
            using (new EditorGUI.DisabledScope(pending || indices.Length == 0 || queued))
            {
                var label = (review ? "内容を確認して " : "") + "Import 画面を開く（" + indices.Length + "件）";
                if (GUILayout.Button(label)) prepare(indices, review);
            }
            using (new EditorGUILayout.HorizontalScope())
            using (new EditorGUI.DisabledScope(pending))
            {
                using (new EditorGUI.DisabledScope(!review))
                {
                    if (GUILayout.Button("要確認を外す"))
                    {
                        foreach (var i in indices) if (packages[i].action == "review") SetSelected(i, false);
                    }
                }
                if (GUILayout.Button("キャンセル")) cancel();
            }
        }
    }
}
