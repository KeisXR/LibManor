// VRCLibMan のアプリ（127.0.0.1:17321 の受信口）へ問い合わせる。
// 判定・検査・取り出しはアプリが行い、ここは問い合わせて結果を受け取るだけ。
// 認証コードは、アプリが設定で「Unity の中から使う」をオンにしたときだけアプリデータの unity-token に置く。
// 下の受け取る形のフィールドは JsonUtility だけが書くので、「割り当てられない」という警告を出さない。
#pragma warning disable CS0649
using System;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using UnityEngine;

namespace VRCLibMan.Editor
{
    internal sealed class BridgeException : Exception
    {
        public int StatusCode { get; }

        public BridgeException(string message, int statusCode = 0) : base(message)
        {
            StatusCode = statusCode;
        }
    }

    internal static class Bridge
    {
        internal const string ProductName = "VRCLibMan";
        const string LegacyIdentifier = "app.vrclibman.desktop";
        const string NewIdentifier = "app.libmanor.desktop";
        const string TokenFile = "unity-token";
        const int TimeoutMs = 180000;
        internal const int ImportProtocol = 5;

        // A committed library owns the integration even when the user has turned it off.
        // Never try a second token after a missing file or a failed server proof.
        [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling = true)]
        static extern int FindPackagesByPackageFamily(string family, uint filter, ref uint count,
            IntPtr names, ref uint length, IntPtr buffer, IntPtr properties);

        internal static string TokenPath(string root, string identifier)
        {
            if (string.IsNullOrEmpty(identifier))
            {
                if (Application.platform == RuntimePlatform.WindowsEditor && root == DataRoot())
                {
                    const string family = "KeisXR.LibManor_wynnhfzktajyy";
                    uint count = 0, length = 0;
                    int status = FindPackagesByPackageFamily(family, 16, ref count, IntPtr.Zero, ref length, IntPtr.Zero, IntPtr.Zero);
                    if (status == 122 && count != 0)
                    {
                        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                        return Path.IsPathRooted(local)
                            ? Path.Combine(local, "Packages", family, "LocalState", "Library", TokenFile) : null;
                    }
                    if (status != 0 || count != 0) return null;
                }
                var current = Path.Combine(root, NewIdentifier);
                identifier = File.Exists(Path.Combine(current, "library.sqlite")) ||
                             File.Exists(Path.Combine(current, ".libmanor-import-v1"))
                    ? NewIdentifier : LegacyIdentifier;
            }
            else
            {
                // Explicit test profiles must never read either user's token.
                if (identifier.StartsWith(".") || identifier.EndsWith(".")) return null;
                foreach (var c in identifier)
                    if (!(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') && c != '.') return null;
            }
            return Path.Combine(root, identifier, TokenFile);
        }

        /// アプリのデータフォルダ（Tauri の app_data_dir と同じ場所）。
        static string DataRoot()
        {
            switch (Application.platform)
            {
                case RuntimePlatform.WindowsEditor:
                    return Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
                case RuntimePlatform.OSXEditor:
                    return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Personal), "Library", "Application Support");
                default:
                    var xdg = Environment.GetEnvironmentVariable("XDG_DATA_HOME");
                    if (!string.IsNullOrEmpty(xdg) && Path.IsPathRooted(xdg)) return xdg;
                    return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Personal), ".local", "share");
            }
        }

        /// 認証コードのファイルが存在するか（設定で「Unity の中から使う」がオンかどうかの軽い確認）。
        public static bool HasToken()
        {
            try
            {
                return File.Exists(TokenPath(DataRoot(), Environment.GetEnvironmentVariable("VRCLIBMAN_IDENTIFIER")));
            }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
        }

        static string ReadToken()
        {
            var path = TokenPath(DataRoot(), Environment.GetEnvironmentVariable("VRCLIBMAN_IDENTIFIER"));
            if (path == null) throw new BridgeException("Unity 連携のアプリ識別子を確認してください。");
            try
            {
                var token = File.ReadAllText(path).Trim();
                if (token.Length == 32) return token;
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            throw new BridgeException("アプリの「設定 → Unity」で「Unity の中から使う」をオンにしてください。オンにしたあと、もう一度「再読み込み」を押してください。");
        }

        /// POST して本文を返す。別のスレッドから呼ぶ（Unity の窓を止めない）。
        public static string Post(string route, string json)
        {
            return Encoding.UTF8.GetString(PostBytes(route, json));
        }

        /// POST して本文をバイト列で返す（サムネイルの PNG）。別のスレッドから呼ぶ。
        public static byte[] PostBytes(string route, string json)
        {
            var token = ReadToken();
            try
            {
                // コードを送る前に、受信口が本物の VRCLibMan かを確かめる。
                EnsureServer(token);
                return Send(route, token, json, TimeoutMs);
            }
            catch (WebException error) when (error.Response is HttpWebResponse response)
            {
                // 確かめた相手が答えた 404 などは確かめ直さない（サムネイルの無い商品が続くと hello の上限に当たる）。
                // 401 はコードが作り直されたということなので、次は確かめ直す。
                var status = (int)response.StatusCode;
                if (response.StatusCode == HttpStatusCode.Unauthorized) Forget();
                var body = Encoding.UTF8.GetString(ReadBytes(response));
                var message = ErrorMessage(body);
                throw new BridgeException(string.IsNullOrEmpty(message)
                    ? Bridge.ProductName + " が応答しません（エラー " + status + "）"
                    : message, status);
            }
            catch (WebException error) when (error.Status == WebExceptionStatus.Timeout)
            {
                Forget();
                throw new BridgeException(Bridge.ProductName + " の応答が制限時間（" + (TimeoutMs / 1000) + " 秒）を超えました。対象を減らしてもう一度お試しください。");
            }
            catch (WebException)
            {
                Forget();
                throw new BridgeException(ConnectFailed);
            }
            catch (IOException)
            {
                Forget();
                throw new BridgeException(ConnectFailed);
            }
            catch (BridgeException)
            {
                Forget();
                throw;
            }
        }

        /// 失敗しても例外を投げない POST（窓を閉じたときの検査中止など）。別スレッドから呼ぶ。
        public static void TryPostSilent(string route, string json)
        {
            if (string.IsNullOrEmpty(route) || string.IsNullOrEmpty(json)) return;
            try
            {
                Post(route, json);
            }
            catch (BridgeException) { }
            catch (Exception) { }
        }

        const string ConnectFailed = Bridge.ProductName + " に接続できません。アプリを起動してから「再読み込み」を押してください。";

        /// token が null なら Authorization を付けない（hello）。HTTP のエラーは WebException のまま投げる。
        static byte[] Send(string route, string token, string json, int timeoutMs)
        {
            var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:17321/unity/" + route);
            request.Method = "POST";
            request.ContentType = "application/json; charset=utf-8";
            if (token != null) request.Headers[HttpRequestHeader.Authorization] = "Bearer " + token;
            request.Timeout = timeoutMs;
            request.ReadWriteTimeout = timeoutMs;
            // 受信口は自分の PC の中なので、OS のプロキシを通さない。
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            var bytes = Encoding.UTF8.GetBytes(json);
            request.ContentLength = bytes.Length;
            using (var stream = request.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
            using (var response = (HttpWebResponse)request.GetResponse()) return ReadBytes(response);
        }

        // ---- 受信口が本物であることの確かめ（アプリの local_import.rs の hello、mcp_api::server_proof） ----
        // アプリが止まっている間は、別のプロセスが 17321 番を先に開けられる。コードを送る前に新しい乱数（nonce）を
        // /unity/hello へ送り、HMAC-SHA256(鍵 = コードの文字列, 文 = ラベル || nonce) が返るときだけコードを送る。
        // 確かめた結果は VerifyWindowMs の間だけ使い、接続できないときと 401 のときに捨てる（相手が答えた 404 などでは捨てない）。
        // ドメインの読み直しでも static が初期化されるので確かめ直す。

        const string ProofLabel = "vrclibman-unity-server-proof-v1";
        const int HelloTimeoutMs = 5000;
        const long VerifyWindowMs = 3000;
        /// 応答の上限。いちばん大きいのはプロジェクト・検索の JSON で、サムネイル（96px の PNG）はずっと小さい。
        const int MaxResponseBytes = 8 * 1024 * 1024;
        const string NotVrcLibMan = "127.0.0.1:17321 で応答しているのは " + Bridge.ProductName + " ではない可能性があります。" + Bridge.ProductName + " を起動し直してから「再読み込み」を押してください（古いバージョンの " + Bridge.ProductName + " なら、アプリを更新してください）。";

        static readonly object verifyLock = new object();
        static string verifiedToken;
        static long verifiedAt;

        static void Forget()
        {
            lock (verifyLock) verifiedToken = null;
        }

        [Serializable]
        class HelloReply
        {
            public string proof;
            public int importProtocol;
        }

        static void EnsureServer(string token)
        {
            var window = VerifyWindowMs * System.Diagnostics.Stopwatch.Frequency / 1000;
            lock (verifyLock)
            {
                if (verifiedToken == token && System.Diagnostics.Stopwatch.GetTimestamp() - verifiedAt < window) return;
                verifiedToken = null;
            }
            var nonce = new byte[32];
            using (var random = RandomNumberGenerator.Create()) random.GetBytes(nonce);
            byte[] body;
            try
            {
                body = Send("hello", null, "{\"nonce\":\"" + ToHex(nonce) + "\"}", HelloTimeoutMs);
            }
            catch (WebException error) when (error.Response is HttpWebResponse response)
            {
                // 相手が本物か分からないので、本文の文は見せない。404 は VRCLibMan ではないか hello の無い古い版。
                var status = (int)response.StatusCode;
                response.Close();
                if (status == 403) throw new BridgeException(Bridge.ProductName + " の「設定 → Unity」で「Unity の中から使う」をオンにしてください。");
                if (status == 429 || status == 503) throw new BridgeException(Bridge.ProductName + " が混み合っています。少し待ってから「再読み込み」を押してください。");
                throw new BridgeException(NotVrcLibMan);
            }
            catch (WebException)
            {
                throw new BridgeException(ConnectFailed);
            }
            catch (IOException)
            {
                throw new BridgeException(ConnectFailed);
            }
            HelloReply reply = null;
            try
            {
                reply = JsonUtility.FromJson<HelloReply>(Encoding.UTF8.GetString(body));
            }
            catch (ArgumentException) { }
            var proof = FromHex(reply?.proof);
            byte[] expected;
            var label = Encoding.ASCII.GetBytes(ProofLabel);
            var message = new byte[label.Length + nonce.Length];
            Buffer.BlockCopy(label, 0, message, 0, label.Length);
            Buffer.BlockCopy(nonce, 0, message, label.Length, nonce.Length);
            using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(token))) expected = hmac.ComputeHash(message);
            if (proof == null || !SameBytes(proof, expected)) throw new BridgeException(NotVrcLibMan);
            CheckImportProtocol(reply.importProtocol);
            lock (verifyLock)
            {
                verifiedToken = token;
                verifiedAt = System.Diagnostics.Stopwatch.GetTimestamp();
            }
        }

        internal static void CheckImportProtocol(int appProtocol)
        {
            if (appProtocol == ImportProtocol) return;
            var reason = $"取り込み手順のバージョンが異なります（本体 {appProtocol}、拡張 {ImportProtocol}）。";
            if (appProtocol < ImportProtocol)
                throw new BridgeException(reason + "Unity を閉じて " + ProductName + " 本体を更新してください。");
            throw new BridgeException(reason + "Unity を閉じて本体の「設定 → Unity」で拡張の更新手順を確認してください。ALCOM や VCC で追加した場合は、そちらで更新してください。");
        }

        internal static string ToHex(byte[] bytes)
        {
            var text = new StringBuilder(bytes.Length * 2);
            foreach (var b in bytes) text.Append(b.ToString("x2"));
            return text.ToString();
        }

        /// SHA-256 の小文字 16 進数 64 文字か。
        internal static bool IsLowerSha256Hex(string text)
        {
            if (string.IsNullOrEmpty(text) || text.Length != 64) return false;
            for (var i = 0; i < 64; i++)
            {
                var c = text[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            }
            return true;
        }

        // Unity 2022.3 の JsonUtility は null の配列を空配列に置き換える。
        // Rust は全項目を非 null で返す。文字列中の「null」は無視し、必須配列の欠落も読み取り前後で照合する。
        internal static InspectReply ReadInspectReply(string json)
        {
            if (string.IsNullOrEmpty(json)) return null;
            var findings = 0;
            var paths = 0;
            for (var i = 0; i < json.Length; i++)
            {
                if (json[i] == 'n') return null; // 文字列外で n から始まる JSON 値は null だけ。
                if (json[i] != '"') continue;
                var start = ++i;
                while (i < json.Length && json[i] != '"')
                {
                    if (json[i] == '\\') i++;
                    i++;
                }
                if (i >= json.Length) return null;
                var next = i + 1;
                while (next < json.Length && char.IsWhiteSpace(json[next])) next++;
                if (next >= json.Length || json[next++] != ':') continue;
                while (next < json.Length && char.IsWhiteSpace(json[next])) next++;
                if (next >= json.Length || json[next] != '[') continue;
                if (i - start == 8 && string.CompareOrdinal(json, start, "findings", 0, 8) == 0) findings++;
                if (i - start == 5 && string.CompareOrdinal(json, start, "paths", 0, 5) == 0) paths++;
            }
            var reply = JsonUtility.FromJson<InspectReply>(json);
            if (reply?.packages == null || reply.packages.Length != findings) return null;
            foreach (var package in reply.packages)
            {
                if (package?.findings == null) return null;
                paths -= package.findings.Length;
            }
            return paths == 0 ? reply : null;
        }

        /// 16 進数 64 文字を 32 バイトに戻す。形が違えば null。
        static byte[] FromHex(string text)
        {
            if (text == null || text.Length != 64) return null;
            var bytes = new byte[32];
            for (var i = 0; i < 32; i++)
            {
                var high = HexValue(text[i * 2]);
                var low = HexValue(text[i * 2 + 1]);
                if (high < 0 || low < 0) return null;
                bytes[i] = (byte)(high << 4 | low);
            }
            return bytes;
        }

        static int HexValue(char c)
        {
            if (c >= '0' && c <= '9') return c - '0';
            if (c >= 'a' && c <= 'f') return c - 'a' + 10;
            if (c >= 'A' && c <= 'F') return c - 'A' + 10;
            return -1;
        }

        /// 長さが同じなら、中身によらず同じ時間で比べる。
        static bool SameBytes(byte[] left, byte[] right)
        {
            if (left.Length != right.Length) return false;
            var diff = 0;
            for (var i = 0; i < left.Length; i++) diff |= left[i] ^ right[i];
            return diff == 0;
        }

        static byte[] ReadBytes(HttpWebResponse response)
        {
            using (response)
            {
                if (response.ContentLength > MaxResponseBytes) throw new BridgeException(Bridge.ProductName + " の応答が大きすぎます。");
                using (var stream = response.GetResponseStream())
                using (var memory = new MemoryStream())
                {
                    var buffer = new byte[81920];
                    int read;
                    while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        if (memory.Length + read > MaxResponseBytes) throw new BridgeException(Bridge.ProductName + " の応答が大きすぎます。");
                        memory.Write(buffer, 0, read);
                    }
                    return memory.ToArray();
                }
            }
        }

        [Serializable]
        class ErrorReply
        {
            public string error;
        }

        static string ErrorMessage(string body)
        {
            try
            {
                return JsonUtility.FromJson<ErrorReply>(body)?.error ?? "";
            }
            catch (ArgumentException)
            {
                return "";
            }
        }
    }

    // ---- 受け取る形（アプリの unity_bridge.rs と同じ名前） ----

    [Serializable]
    internal class ProjectRequest
    {
        public string project;
    }

    [Serializable]
    internal class ProjectThumbRequest
    {
        public string project;
        public string mode;
        public bool checkOnly;
        public bool overwrite;
        public string imageBase64;
    }

    [Serializable]
    internal class ProjectThumbReply
    {
        public bool accept;
        public bool saved;
        public string reason;
    }

    [Serializable]
    internal class FilesRequest
    {
        public string boothId;
    }

    [Serializable]
    internal class PackageRequest
    {
        public int importProtocol = Bridge.ImportProtocol;
        public string requestId = "";
        public string project;
        public string path;
        public string[] entries;
        // inspect で複数のファイルをまとめて検査するとき（path と entries の代わり）。
        public PackageFile[] files = new PackageFile[0];
        public string boothId;
    }

    [Serializable]
    internal class PackageFile
    {
        public string path;
        public string[] entries;
    }

    [Serializable]
    internal class SearchRequest
    {
        public string project;
        public string query;
        public string kind;
        public string category;
        public string genre;
        public string avatar;
        public int offset;

        public SearchRequest NextPage(int start)
        {
            var page = (SearchRequest)MemberwiseClone();
            page.offset = start;
            return page;
        }
    }

    [Serializable]
    internal class SearchOption
    {
        public string key;
        public string label;
        public string category;
    }

    [Serializable]
    internal class OpenRequest
    {
        public string boothId;
        public string project;
    }

    [Serializable]
    internal class SearchItem
    {
        public string boothId;
        public string title;
        public string shop;
        public string category;
        public string genre;
        public string[] avatars;
        public bool generic;
        public bool hasFiles;
        public bool adult;
        public string installed;
    }

    [Serializable]
    internal class SearchReply
    {
        public long total;
        public int offset;
        public SearchItem[] items;
        public SearchOption[] genres;
        public SearchOption[] avatars;
    }

    [Serializable]
    internal class ProjectInfo
    {
        public string name;
        public string version;
        public string kind;
        public string[] avatars;
    }

    [Serializable]
    internal class InstalledProduct
    {
        public string boothId;
        public string title;
        public string verdict;
        public string note;
        public int adjusted;
    }

    [Serializable]
    internal class MissingProduct
    {
        public string boothId;
        public string title;
        public int files;
    }

    [Serializable]
    internal class ProjectReply
    {
        public ProjectInfo project;
        public long scannedAt;
        public bool complete;
        public bool stale;
        public InstalledProduct[] products;
        public MissingProduct[] missing;
        public bool missingKnown;
    }

    [Serializable]
    internal class PackageItem
    {
        public string entry;
        public string name;
        public long size;
        public bool loose;
    }

    [Serializable]
    internal class FileItem
    {
        public string filename;
        public string variation;
        public string path;
        public PackageItem[] packages;
    }

    [Serializable]
    internal class FilesReply
    {
        public string title;
        public FileItem[] files;
        public bool truncated;
    }

    [Serializable]
    internal class NeedItem
    {
        public string kind;
        public string name;
    }

    [Serializable]
    internal class BundledItem
    {
        public string entry;
        public string name;
    }

    [Serializable]
    internal class CheckReply
    {
        public bool installed;
        public NeedItem[] missing;
        public BundledItem[] bundled;
        // 足りないものを確かめられたか（プロジェクトを調べた新しい結果があり、ファイルの中身も分かっている）。
        // 古い VRCLibMan はこの欄を返さないので偽と読まれ、確認画面で止まる側に倒れる。
        public bool @checked;
        // 確かめられなかったわけ: "project"（調べていない・古い）、"package"（ファイルの中身をまだ調べていない）。
        public string uncheckedReason;
    }

    [Serializable]
    internal class InspectFinding
    {
        public string kind;
        public string label;
        public int count;
        public string[] paths;
        public bool review;
    }

    [Serializable]
    internal class InspectPackage
    {
        public string name;
        public long size;
        public string action;
        public string level;
        public string coverage;
        public string avScan;
        public string reason;
        public InspectFinding[] findings;
    }

    [Serializable]
    internal class InspectReply
    {
        public int importProtocol;
        public string requestId;
        public string operationId;
        // 旧アプリでは false。検査結果とは別に、この操作全体での確認省略だけを伝える。
        public bool skipReview;
        public InspectPackage[] packages;
    }

    [Serializable]
    internal class PrepareRequest
    {
        public int importProtocol = Bridge.ImportProtocol;
        public string project;
        public string operationId;
        public int[] indices;
        public bool confirmed;
    }

    [Serializable]
    internal class CancelRequest
    {
        public int importProtocol = Bridge.ImportProtocol;
        public string project;
        public string requestId;
    }

    [Serializable]
    internal class PreparedItem
    {
        public string name;
        public string path;
        public long size;
        public string sha256;
    }

    [Serializable]
    internal class PrepareReply
    {
        public string historyState;
        public string historyTrackingId;
        public int importProtocol;
        public string operationId;
        public long expiresAtMs;
        public PreparedItem[] packages;
    }
}
