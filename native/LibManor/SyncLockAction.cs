using System;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LibManor;

// A review belongs to the lock the user saw, even if two projects share a
// display name. The host retains the observed Git object ID and launch permit.
internal static class SyncLockAction
{
    private const string Changed = "同期の状態が変わりました。一覧を読み直してからもう一度確認してください。";

    private static string RequiredText(JsonElement row, string field) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(field, out var value) &&
        value.ValueKind == JsonValueKind.String ? value.GetString()! : throw new InvalidOperationException(Changed);

    internal static string Review(JsonElement status, string operation, JsonElement response)
    {
        string owner = RequiredText(status, "lockOwner");
        bool allowed = operation switch
        {
            "wait" => status.Flag("canWait"),
            "cancel" => status.Flag("waitingLaunch"),
            "takeover" => status.Flag("canTakeover") && status.Flag("stale") && status.Flag("locked") &&
                !string.IsNullOrWhiteSpace(owner),
            "acknowledge" => status.Flag("canAcknowledge") && status.Flag("lockLost"),
            _ => false
        };
        string key = status.Text("lockKey");
        string name = status.Text("name");
        string review = response.Text("review");
        string version = RequiredText(response, "version");
        if (!allowed || response.Text("operation") != operation ||
            key.Length != 64 || !key.All(char.IsAsciiHexDigitLower) || response.Text("lockKey") != key ||
            review.Length != 32 || !review.All(char.IsAsciiHexDigitLower) ||
            string.IsNullOrWhiteSpace(name) || response.Text("name") != name ||
            RequiredText(response, "owner") != owner ||
            RequiredText(response, "heartbeatAt") != RequiredText(status, "lockHeartbeatAt"))
            throw new InvalidOperationException(Changed);

        // Validate the display token. The exact installed editor and project
        // version are checked by the host again at launch.
        if (operation == "wait"
            ? !Regex.IsMatch(version, @"\A[0-9]{1,4}\.[0-9]{1,2}\.[0-9]{1,3}[abfpcx][0-9]{1,3}(?:c[0-9]{1,3})?(?:-[A-Za-z0-9.]+)?\z")
            : version.Length != 0)
            throw new InvalidOperationException(Changed);
        return review;
    }

    internal static string Result(string operation, JsonElement response)
    {
        string message = response.Text("message");
        if (operation is not ("wait" or "cancel" or "takeover" or "acknowledge") ||
            response.Text("operation") != operation || !response.Flag("success") || string.IsNullOrWhiteSpace(message))
            throw new InvalidOperationException("同期の操作結果を確認できません。一覧を読み直して現在の状態を確認してください。");
        return message;
    }
}
