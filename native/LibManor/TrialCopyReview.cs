using System;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// Only the host chooses the location of an installed profile.
internal sealed class TrialCopySource
{
    internal static readonly TrialCopySource LibManor = new("libmanor", "LibManor 2.x");
    internal static readonly TrialCopySource Legacy = new("legacy", "VRCLibMan");
    internal static readonly TrialCopySource Preview = new("preview", "LibManor Preview");

    private TrialCopySource(string key, string label) => (Key, Label) = (key, label);
    internal string Key { get; }
    internal string Label { get; }
    internal JsonObject InspectRequest() => new() { ["op"] = "trialInspect", ["source"] = Key, ["includeCounts"] = true };
}

// A comparison is tied to the host's one-time review, never to a path supplied by the UI.
internal sealed class TrialSourceStatus
{
    private const string Invalid = "引き継ぎ元の変更を確認できません。もう一度確認してください。";
    private readonly TrialCopySource? source;
    private readonly string? reviewId;

    private TrialSourceStatus(string state, TrialCopySource? source = null, string? reviewId = null) =>
        (State, this.source, this.reviewId) = (state, source, reviewId);

    internal string State { get; }
    internal TrialCopySource ChangedSource => State == "changed" && source != null
        ? source : throw new InvalidOperationException(Invalid);
    internal string Message => State switch
    {
        "none" => "この試用版には引き継ぎ元の比較記録がありません。",
        "unchanged" => $"前回の確認から {source!.Label} のライブラリに変更はありません。",
        "missing" => $"引き継ぎ元の {source!.Label} のライブラリが見つかりません。試用版はそのまま使えます。",
        "unavailable" => $"引き継ぎ元の {source!.Label} を確認できません。起動中の場合はトレイからも終了して再確認してください。試用版はそのまま使えます。",
        "changed" => $"前回の確認後に、引き継ぎ元の {source!.Label} でライブラリが変更されました。",
        _ => throw new InvalidOperationException(Invalid)
    };

    internal static TrialSourceStatus Parse(JsonElement data)
    {
        string Field(string key) => data.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()! : throw new InvalidOperationException(Invalid);

        if (data.ValueKind != JsonValueKind.Object) throw new InvalidOperationException(Invalid);
        var state = Field("state");
        int count = data.EnumerateObject().Count();
        if (state == "none" && count == 1) return new(state);
        var source = Field("source") switch
        {
            "libmanor" => TrialCopySource.LibManor,
            "legacy" => TrialCopySource.Legacy,
            "preview" => TrialCopySource.Preview,
            _ => throw new InvalidOperationException(Invalid)
        };
        if (count == 2 && state is "unchanged" or "missing" or "unavailable") return new(state, source);
        if (state != "changed" || count != 3) throw new InvalidOperationException(Invalid);
        string id = Field("reviewId");
        if (id.Length != 32 || !id.All(char.IsAsciiHexDigitLower)) throw new InvalidOperationException(Invalid);
        return new(state, source, id);
    }

    internal JsonObject AcknowledgeRequest()
    {
        if (State != "changed" || source == null || reviewId == null) throw new InvalidOperationException(Invalid);
        return new() { ["op"] = "trialSourceAcknowledge", ["source"] = source.Key, ["reviewId"] = reviewId, ["confirmed"] = true };
    }

    internal static void RequireAcknowledged(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object || data.EnumerateObject().Count() != 1 ||
            !data.TryGetProperty("acknowledged", out var value) || value.ValueKind != JsonValueKind.True)
            throw new InvalidOperationException(Invalid);
    }
}

internal sealed record TrialCopyReview(TrialCopySource Source, long Products, long Files, long Bytes, long AvailableBytes,
    long ShortfallBytes, long ImageBytes, bool CanCopy)
{
    internal sealed record RegistrationCounts(long Orders, long Items, long Sets, long Projects, long Excluded, long LocalFiles)
    {
        internal string Summary =>
            $"購入履歴　注文 {Orders:N0} 件 ・ 明細 {Items:N0} 件\n" +
            $"マイセット {Sets:N0} 件 ・ Unity プロジェクト {Projects:N0} 件\n" +
            $"除外中の商品 {Excluded:N0} 件 ・ ファイルとフォルダーの登録 {LocalFiles:N0} 件";
    }

    internal RegistrationCounts? Counts { get; init; }
    private const string InvalidReview = "コピーの件数と空き容量を確認できません。もう一度確認してください。";
    private static readonly string[] Units = ["B", "KiB", "MiB", "GiB", "TiB"];

    internal static string? OpeningMessage(TrialCopyReview? copied, bool lostReply)
    {
        // A fresh lease proves that a library exists, not who created it or which mode won.
        if (lostReply)
            return "準備の完了を確認できなかったため、保存先を再確認して試用版のライブラリを開きました。作成やコピーは繰り返していません。";
        return copied is { CanCopy: true }
            ? $"{copied.Source.Label} から商品 {copied.Products:N0} 件と画像 {copied.Files - 1:N0} 件を引き継ぎました。元のデータはそのままです。登録済みのファイルは元の場所を参照します。配布ファイルの保存先は一覧の「Unityで開く」からも指定できます。"
            : null;
    }

    internal static TrialCopyReview Parse(JsonElement data, TrialCopySource source)
    {
        long Number(string key)
        {
            if (!data.TryGetProperty(key, out var field) || field.ValueKind != JsonValueKind.Number ||
                !field.TryGetInt64(out long value) || value < 0)
                throw new InvalidOperationException(InvalidReview);
            return value;
        }

        // An older host can ignore the requested source and inspect 2.x instead.
        if (data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("source", out var actual) ||
            actual.ValueKind != JsonValueKind.String || actual.GetString() != source.Key)
            throw new InvalidOperationException("選んだコピー元を確認できません。画面とホストが同じ配布物か確認してください。");
        // Older hosts and pre-migration schemas may omit the breakdown.
        bool hasCounts = data.TryGetProperty("counts", out var counts);
        if (data.EnumerateObject().Count() != 8 + (hasCounts ? 1 : 0) ||
            !data.TryGetProperty("canCopy", out var flag) || flag.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new InvalidOperationException(InvalidReview);

        var review = new TrialCopyReview(source, Number("products"), Number("files"), Number("bytes"),
            Number("availableBytes"), Number("shortfallBytes"), Number("imageBytes"), flag.GetBoolean());
        // The inventory always includes the database. A managed image can be empty.
        if (review.Files is < 1 or > uint.MaxValue || review.ImageBytes >= review.Bytes ||
            (review.Files == 1 && review.ImageBytes != 0) ||
            review.ShortfallBytes != Math.Max(0L, review.Bytes - review.AvailableBytes) ||
            review.CanCopy != (review.ShortfallBytes == 0))
            throw new InvalidOperationException(InvalidReview);
        if (!hasCounts) return review;
        long Count(string key)
        {
            if (!counts.TryGetProperty(key, out var field) || field.ValueKind != JsonValueKind.Number ||
                !field.TryGetInt64(out long value) || value < 0)
                throw new InvalidOperationException(InvalidReview);
            return value;
        }
        if (counts.ValueKind != JsonValueKind.Object || counts.EnumerateObject().Count() != 6)
            throw new InvalidOperationException(InvalidReview);
        var registrations = new RegistrationCounts(Count("orders"), Count("items"), Count("sets"),
            Count("projects"), Count("excluded"), Count("localFiles"));
        if (registrations.Excluded > review.Products || registrations.Orders == 0 && registrations.Items != 0)
            throw new InvalidOperationException(InvalidReview);
        return review with { Counts = registrations };
    }

    internal JsonObject CopyRequest()
    {
        if (!CanCopy) throw new InvalidOperationException(InvalidReview);
        return new() { ["op"] = "trialStart", ["mode"] = "copy", ["source"] = Source.Key };
    }

    internal static void RequireReady(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object || data.EnumerateObject().Count() != 1 ||
            !data.TryGetProperty("ready", out var ready) || ready.ValueKind != JsonValueKind.True)
            throw new InvalidOperationException("ライブラリの準備が完了したことを確認できません。もう一度試してください。");
    }

    internal static string FormatBytes(long bytes)
    {
        if (bytes < 0) throw new ArgumentOutOfRangeException(nameof(bytes), "容量は 0 バイト以上で指定してください。");
        var culture = CultureInfo.GetCultureInfo("ja-JP");
        int unit = 0;
        decimal amount = bytes;
        while (amount >= 1024 && unit < Units.Length - 1)
        {
            amount /= 1024;
            unit++;
        }
        decimal rounded = Math.Round(amount, 2, MidpointRounding.AwayFromZero);
        bool approximate = rounded != amount;
        if (rounded == 1024 && unit < Units.Length - 1)
        {
            rounded = 1;
            unit++;
        }
        string text = rounded.ToString("#,##0.##", culture) + " " + Units[unit];
        if (!approximate) return text;
        // In particular, 1 MiB minus one byte must not look like an exact 1 MiB.
        return rounded == 1 ? $"約 {text}（{bytes.ToString("N0", culture)} B）" : $"約 {text}";
    }
}
