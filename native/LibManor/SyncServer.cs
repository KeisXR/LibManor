using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// The engine resolves the destination, including the one hidden in a
// connection string. Never put a secret in a record, label or exception.
internal sealed record SyncServer(string Operation, string ServerUrl, string Username, bool AllowPlainHttp)
{
    internal const string Pair = "serverPair", Connect = "serverConnect", Save = "serverSave", Forget = "serverForget";

    internal bool Ready(bool hasSecret) => Operation switch
    {
        Pair => ServerUrl.Length > 0 && hasSecret,
        Connect => hasSecret,
        Save => ServerUrl.Length > 0 && Username.Length > 0,
        Forget => true,
        _ => false
    };

    internal JsonObject Request(string revision, string secret, bool confirmed)
    {
        if (revision.Length != 32 || !revision.All(char.IsAsciiHexDigit) ||
            !Ready(!string.IsNullOrWhiteSpace(secret)) || (Operation == Forget && !confirmed))
            throw new InvalidOperationException("サーバーの登録状態と入力内容を確認してください。");
        var request = new JsonObject
        {
            ["op"] = "syncWork", ["action"] = confirmed ? Operation : "serverPreview", ["revision"] = revision
        };
        if (confirmed) request["confirmed"] = true;
        else request["operation"] = Operation;
        if (Operation == Forget) return request;
        request["allowPlainHttp"] = AllowPlainHttp;
        if (Operation == Connect) request["connection"] = secret;
        else
        {
            request["serverUrl"] = ServerUrl;
            request["username"] = Username;
            if (confirmed && Operation == Pair) request["passphrase"] = secret;
        }
        return request;
    }

    internal static string Transport(JsonElement state) => state.Text("transport") switch
    {
        "https" => "HTTPS（暗号化）",
        "lan-http" => "HTTP（LAN・VPN 内、暗号化なし）",
        "allowed-http" => "HTTP（このサーバーで許可、暗号化なし）",
        _ => "通信方式を確認できません"
    };

    internal string Result(JsonElement state) => Operation switch
    {
        Forget => "この PC の登録を消しました。サーバー側のトークンは残ります。",
        Save => "URL とユーザー名を保存しました。同期は停止中です。",
        _ => state.Text("check") switch
        {
            "ok" => "この PC に登録し、サーバーへの接続を確認しました。",
            "offline" => "登録しました。接続を確認できないため、ネットワークとサーバーの状態を確認してください。",
            "warning" => "登録しました。同期を始める前にサーバーのアクセス権を確認してください。",
            _ => "この PC に登録しました。サーバーへの接続は未確認です。"
        }
    };
}
