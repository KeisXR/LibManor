using System;
using System.Linq;
using System.Text.Json;

namespace LibManor;

// A registration says nothing about whether a library exists or is current.
// The host returns a version, never an executable or a launch target.
internal sealed record TrialEditions(string GitHub, string Store)
{
    private const string Missing = "登録なし", Unknown = "判定できません";
    internal enum Destination { None, GitHub, Store, WindowsSettings }

    internal Destination Action => (GitHub, Store) switch
    {
        (Unknown, _) or (_, Unknown) => Destination.WindowsSettings,
        (Missing, Missing) => Destination.None,
        (Missing, _) => Destination.Store,
        (_, Missing) => Destination.GitHub,
        _ => Destination.WindowsSettings
    };

    internal string Guidance(bool firstRun) => Action switch
    {
        Destination.Store => firstRun
            ? "Microsoft Store 版の「設定」→「アプリ情報」で引き継ぎ用 ZIP を作り、下の「引き継ぎ用 ZIP から復元」を選んでください。"
            : "通常版の更新は Microsoft Store で行います。通常版と試用版の登録内容を比べるには、Store 版で作った引き継ぎ用 ZIP を使います。",
        Destination.GitHub => firstRun
            ? "GitHub 版をトレイからも終了して「2.x をコピーして試す」を選び、コピー内容を確認してください。"
            : "通常版の更新は GitHub 版の「設定」→「アプリ情報」で行います。試用版との登録件数を比較できます。",
        Destination.None => "このユーザーの通常版の登録は見つかりませんでした。以前のライブラリや引き継ぎ用 ZIP が残っている場合があります。",
        _ when Store == Unknown || GitHub == Unknown =>
            "通常版の登録を判定できません。Windows の「インストールされているアプリ」を確認し、再確認してください。",
        _ => "両方の通常版が登録されています。保存先は別々です。各版の登録内容と退避した ZIP を確認するまで、削除やリセットをしないでください。"
    };

    internal static TrialEditions Parse(JsonElement data)
    {
        static InvalidOperationException Invalid() => new("通常版の登録情報を読み取れません。");
        if (data.ValueKind != JsonValueKind.Object || data.EnumerateObject().Count() != 2) throw Invalid();
        string Read(string name, int fields)
        {
            if (!data.TryGetProperty(name, out var item) || item.ValueKind != JsonValueKind.Object ||
                !item.TryGetProperty("state", out var state) || state.ValueKind != JsonValueKind.String)
                throw Invalid();
            int count = item.EnumerateObject().Count();
            switch (state.GetString())
            {
                case "absent" when count == 1: return Missing;
                case "unknown" when count == 1: return Unknown;
                case "installed" when count == 2 && item.TryGetProperty("version", out var value) &&
                    value.ValueKind == JsonValueKind.String:
                    string text = value.GetString()!;
                    if (text.Length <= 23 && text.Split('.').Length == fields &&
                        Version.TryParse(text, out var parsed) && parsed.ToString() == text &&
                        parsed.Major <= ushort.MaxValue && parsed.Minor <= ushort.MaxValue &&
                        parsed.Build <= ushort.MaxValue && parsed.Revision <= ushort.MaxValue) return text;
                    break;
            }
            throw Invalid();
        }
        return new(Read("github", 3), Read("msstore", 4));
    }
}
