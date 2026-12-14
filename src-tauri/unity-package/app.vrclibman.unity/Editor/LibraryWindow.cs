// Unity の中の VRCLibMan の窓（メニューの Tools > VRCLibMan）。いま開いているプロジェクトに入っている商品と、
// 結び付けたアバターに対応していてまだ入っていない商品を並べ、押した商品のパッケージを Import 画面に渡す。
// 取り込むかどうかは Import 画面で本人が決める。プロジェクトへ直接は書き込まない。
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;

namespace VRCLibMan.Editor
{
    internal sealed class LibraryWindow : EditorWindow
    {
        ProjectReply reply;
        string error;
        string busy;
        Task<string[]> pending;
        Action<string[]> onDone;
        Action onFail;
        bool scannedOnce;
        string search = "";
        // 画面ごとに独立したスクロール位置を持ち、遷移時に引き継がない。
        Vector2 projectScroll;
        Vector2 choiceScroll;
        Vector2 reviewScroll;
        bool showInstalled = true;
        bool showMissing = true;

        // 「ライブラリを探す」。
        static readonly string[] Tabs = { "このプロジェクト", "ライブラリを探す" };
        // 先頭 4 項目は従来の種類。古いアプリにはこの範囲だけを出す。
        static readonly string[] KindLabels = { "全カテゴリ", "アセット全体", "ワールド", "アバター" };
        static readonly string[] CategoryLabels = KindLabels.Concat(new[] {
            "衣装", "髪", "アクセサリ", "テクスチャ", "ギミック", "その他", "未分類"
        }).ToArray();
        static readonly string[] CategoryKeys = {
            "", "asset", "world", "avatar", "outfit", "hair", "accessory", "texture", "gimmick", "other", "uncategorized"
        };
        int tab;
        string libraryQuery = "";
        int libraryCategory;
        SearchOption[] allGenres;
        SearchOption[] genreOptions = Array.Empty<SearchOption>();
        SearchOption[] avatarOptions = Array.Empty<SearchOption>();
        string[] genreLabels = { "全ジャンル" };
        string[] avatarLabels = { "対応アバター" };
        int libraryGenre;
        int libraryAvatar;
        readonly List<SearchItem> foundItems = new List<SearchItem>();
        long foundTotal;
        [NonSerialized] SearchRequest foundRequest;
        bool hasFound => foundRequest != null;
        string foundHeading;
        Vector2 libraryScroll;
        // 打つたびに探す。最後に打ってから少し待ち、前の問い合わせが終わってから送る。
        const double SearchDelay = 0.25;
        bool searchDirty;
        double lastEdit;
        // 自動の読み込みは、タブを初めて開いたときの 1 回だけ。失敗したら、本人が押すか打つまで送り直さない。
        [NonSerialized] bool searchAutoStarted;
        bool searchFailed;

        // サムネイル。1 枚ずつアプリに頼み、読めたものを覚える（ほかの問い合わせとは別の枠）。
        const float ThumbSize = 48f;
        readonly Dictionary<string, Texture2D> thumbs = new Dictionary<string, Texture2D>();
        readonly HashSet<string> thumbMissing = new HashSet<string>();
        readonly HashSet<string> thumbQueued = new HashSet<string>();
        readonly Queue<string> thumbQueue = new Queue<string>();
        Task<byte[]> thumbTask;
        string thumbFor;

        // 取り込む商品を選んだあと。パッケージは「ファイルのパス + 改行 + zip の中の名前」で覚える。
        // 別のファイルのものも一緒に選べる（確かめと取り出しは、ファイルごとに順に頼む）。
        // 再コンパイル時に選択集合は残らないので、取り込み画面だけを復元しない。
        [NonSerialized] string importBoothId;
        [NonSerialized] string importTitle;
        [NonSerialized] FilesReply files;
        readonly HashSet<string> selected = new HashSet<string>();
        // 確かめたあと。null なら選んでいるところ。
        [NonSerialized] CheckReply check;
        // 確かめた時点で選んでいたもの（並びは一覧の順）と、そのうち渡すもの。
        readonly List<string> reviewed = new List<string>();
        readonly HashSet<string> keep = new HashSet<string>();
        // 要らない同梱版（キー → 入っている VPM パッケージの名前）。
        readonly Dictionary<string, string> bundledOwners = new Dictionary<string, string>();
        string doneNote;
        // Import 画面を順に開いている知らせに、最後に出した件数。
        string queueShown = "";

        [MenuItem("Tools/VRCLibMan")]
        static void Open()
        {
            var window = GetWindow<LibraryWindow>();
            window.titleContent = new GUIContent("VRCLibMan");
            window.minSize = new Vector2(360, 240);
            window.Show();
        }

        static string ProjectFolder()
        {
            return Directory.GetParent(Application.dataPath)?.FullName ?? "";
        }

        void OnEnable()
        {
            ImportQueue.AllCompleted += OnImportQueueCompleted;
            Reload();
        }

        void OnDisable()
        {
            ImportQueue.AllCompleted -= OnImportQueueCompleted;
            foreach (var texture in thumbs.Values)
            {
                if (texture != null) DestroyImmediate(texture);
            }
            thumbs.Clear();
        }

        void OnImportQueueCompleted()
        {
            if (reply != null) reply.stale = true;
            Repaint();
        }

        void Update()
        {
            UpdateThumbs();
            // Import 画面を順に開いているあいだ、進んだら件数を出し直す。
            var queue = ImportQueue.Active(out var position, out var total, out _) ? position + "/" + total : "";
            if (queue != queueShown)
            {
                queueShown = queue;
                Repaint();
            }
            // キュー全件の Import 画面が閉じたあと（スクリプトを含まない衣装などでも）、自動で調べ直す。
            if (pending == null && !EditorApplication.isCompiling && !EditorApplication.isUpdating && ImportQueue.ConsumeCompleted())
            {
                Scan();
                return;
            }
            if (searchDirty && pending == null && EditorApplication.timeSinceStartup - lastEdit >= SearchDelay)
            {
                SearchLibrary(false);
            }
            if (pending == null || !pending.IsCompleted) return;
            var task = pending;
            var done = onDone;
            var fail = onFail;
            pending = null;
            onDone = null;
            onFail = null;
            busy = null;
            if (task.IsFaulted)
            {
                var inner = task.Exception?.GetBaseException();
                if (inner is BridgeException)
                {
                    error = inner.Message;
                }
                else
                {
                    if (inner != null) Debug.LogWarning("VRCLibMan: " + inner.Message);
                    error = "VRCLibMan と通信できませんでした。アプリが起動しているか確かめてから、もう一度お試しください。";
                }
                fail?.Invoke();
            }
            else
            {
                error = null;
                try
                {
                    done?.Invoke(task.Result);
                }
                catch (ArgumentException)
                {
                    error = "VRCLibMan の応答を読めません。VRCLibMan とエディタ拡張の版をそろえてください。";
                    fail?.Invoke();
                }
            }
            Repaint();
        }

        void Run(string route, object body, string waiting, Action<string> done, Action failed = null)
        {
            var json = JsonUtility.ToJson(body);
            RunAll(route, new[] { json }, waiting, bodies => done(bodies[0]), failed);
        }

        /// 同じ問い合わせを順に送る（受信口は同時に 1 件だけ受ける）。1 件でも失敗したら、全体を失敗にする。
        void RunAll(string route, string[] jsons, string waiting, Action<string[]> done, Action failed = null)
        {
            if (pending != null) return;
            busy = waiting;
            onDone = done;
            onFail = failed;
            pending = Task.Run(() => jsons.Select(json => Bridge.Post(route, json)).ToArray());
        }

        void Reload()
        {
            doneNote = null;
            if (tab == 1)
            {
                SearchLibrary(false);
                return;
            }
            Run("project", new ProjectRequest { project = ProjectFolder() }, "読み込んでいます…", body =>
            {
                reply = JsonUtility.FromJson<ProjectReply>(body);
                // 調べていない・古いときは、開いたときに 1 回だけ調べる（アプリのプロジェクトの詳細と同じ）。
                if (!scannedOnce && reply != null && (reply.scannedAt == 0 || reply.stale))
                {
                    Scan();
                }
            });
        }

        void CaptureProjectThumb()
        {
            byte[] png;
            try
            {
                png = ProjectThumbnail.CaptureScenePng();
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return;
            }
            var imageBase64 = Convert.ToBase64String(png);
            SendProjectThumb(imageBase64, false);
        }

        void SendProjectThumb(string imageBase64, bool overwrite)
        {
            var request = new ProjectThumbRequest
            {
                project = ProjectFolder(),
                mode = "manual",
                checkOnly = false,
                overwrite = overwrite,
                imageBase64 = imageBase64,
            };
            Run("project-thumb", request, "サムネイルを送っています…", body =>
            {
                var result = JsonUtility.FromJson<ProjectThumbReply>(body);
                if (result != null && result.saved)
                {
                    doneNote = "いまのシーンを VRCLibMan のサムネイルに設定しました。";
                }
                else if (result != null && !overwrite && result.reason == "manual")
                {
                    // アプリの画面で選んだ画像があるときだけ聞く。この窓で前に撮った画像は聞かずに置き換える。
                    if (EditorUtility.DisplayDialog(
                        "VRCLibMan で選んだサムネイルがあります",
                        "いまのシーンの画像に置き換えますか？",
                        "置き換える",
                        "キャンセル"))
                    {
                        SendProjectThumb(imageBase64, true);
                    }
                    else
                    {
                        doneNote = "VRCLibMan で選んだサムネイルをそのまま残しました。";
                    }
                }
                else
                {
                    error = "サムネイルを保存できませんでした。もう一度お試しください。";
                }
            });
        }

        void Scan()
        {
            scannedOnce = true;
            doneNote = null;
            if (reply != null) reply.stale = true;
            // これから調べるので、Import 画面がすべて閉じた印は使い終えたことにする（窓を開き直したときに 2 回調べないため）。
            ImportQueue.ConsumeCompleted();
            Run("scan", new ProjectRequest { project = ProjectFolder() }, "照らし合わせています。書き換えません…", body =>
            {
                reply = JsonUtility.FromJson<ProjectReply>(body);
                if (hasFound) searchDirty = true;
            });
        }

        void OpenInApp(string boothId, string project, string message)
        {
            doneNote = null;
            Run("open", new OpenRequest { boothId = boothId ?? "", project = project ?? "" }, "VRCLibMan を開いています…", _ =>
            {
                doneNote = message;
            });
        }

        void StartImport(string boothId, string title)
        {
            CloseImport();
            doneNote = null;
            importBoothId = boothId;
            importTitle = title;
            choiceScroll = Vector2.zero;
            reviewScroll = Vector2.zero;
            Run("files", new FilesRequest { boothId = boothId }, "ファイルを読んでいます…", body =>
            {
                files = JsonUtility.FromJson<FilesReply>(body);
                var all = AllKeys();
                // 対象パッケージが 1 件だけなら、そのまま確認へ進め、問題が無ければワンクリックで Import 画面を開く。
                if (all.Count == 1)
                {
                    selected.Add(all[0]);
                    CheckSelected(true);
                }
            });
        }

        void UpdateGenreOptions()
        {
            var key = CategoryKeys[libraryCategory];
            genreOptions = (allGenres ?? Array.Empty<SearchOption>()).Where(g =>
                key == "" || (key == "asset" ? g.category != "world" : g.category == key)).ToArray();
            genreLabels = new[] { "全ジャンル" }.Concat(genreOptions.Select(g => g.label)).ToArray();
            libraryGenre = 0;
        }

        SearchRequest CurrentSearch()
        {
            var kind = libraryCategory < KindLabels.Length;
            return new SearchRequest
            {
                project = ProjectFolder(),
                query = (libraryQuery ?? "").Trim(),
                kind = kind ? CategoryKeys[libraryCategory] : "",
                category = kind ? "" : CategoryKeys[libraryCategory],
                genre = libraryGenre == 0 ? "" : genreOptions[libraryGenre - 1].key,
                avatar = libraryAvatar == 0 ? "" : avatarOptions[libraryAvatar - 1].key,
            };
        }

        string SearchHeading(string query)
        {
            var labels = new List<string>();
            if (libraryCategory != 0) labels.Add(CategoryLabels[libraryCategory]);
            if (libraryGenre != 0 && !labels.Contains(genreLabels[libraryGenre])) labels.Add(genreLabels[libraryGenre]);
            if (libraryAvatar != 0) labels.Add(avatarLabels[libraryAvatar]);
            if (query.Length > 0) labels.Add("「" + query + "」");
            return labels.Count == 0 ? "すべて" : string.Join("・", labels);
        }

        void SearchLibrary(bool append)
        {
            if (pending != null) return;
            // 続きには表示中の条件一式を使う。通信中の入力で書き換えない。
            var request = append ? foundRequest.NextPage(foundItems.Count) : CurrentSearch();
            var heading = append ? foundHeading : SearchHeading(request.query);
            if (!append) searchDirty = false;
            searchFailed = false;
            // 打つたびに呼ぶので、新規検索時は待っている文を出さない（ちらつくため）。
            Run(
                "search",
                request,
                append ? "続きを探しています…" : null,
                body =>
                {
                    if (searchDirty) return;
                    var res = JsonUtility.FromJson<SearchReply>(body);
                    if (res?.items == null) throw new ArgumentException();
                    if (!append)
                    {
                        allGenres = res.genres;
                        UpdateGenreOptions();
                        libraryGenre = Array.FindIndex(genreOptions, g => g.key == request.genre) + 1;
                        avatarOptions = res.avatars ?? Array.Empty<SearchOption>();
                        avatarLabels = new[] { "対応アバター" }.Concat(avatarOptions.Select(a => a.label.Replace('/', '／'))).ToArray();
                        libraryAvatar = Array.FindIndex(avatarOptions, a => a.key == request.avatar) + 1;
                        foundItems.Clear();
                        libraryScroll = Vector2.zero;
                        // 新しい結果の分から頼み直す。
                        thumbQueue.Clear();
                        thumbQueued.Clear();
                    }
                    foundItems.AddRange(res.items);
                    foundTotal = res.total;
                    foundRequest = request;
                    foundHeading = heading;
                },
                () => searchFailed = true);
        }

        /// 「ライブラリを探す」を初めて開いたときに 1 回だけ読み込む（前の問い合わせが終わってから送る）。
        void StartAutoSearch()
        {
            if (searchAutoStarted || hasFound) return;
            searchAutoStarted = true;
            searchDirty = true;
            lastEdit = 0;
        }

        // ---- サムネイル ----

        Texture2D Thumb(string boothId)
        {
            if (string.IsNullOrEmpty(boothId)) return null;
            if (thumbs.TryGetValue(boothId, out var texture)) return texture;
            if (!thumbMissing.Contains(boothId) && thumbFor != boothId && thumbQueued.Add(boothId)) thumbQueue.Enqueue(boothId);
            return null;
        }

        void UpdateThumbs()
        {
            if (thumbTask != null && thumbTask.IsCompleted)
            {
                var id = thumbFor;
                var task = thumbTask;
                thumbTask = null;
                thumbFor = null;
                if (task.IsFaulted || task.Result == null || task.Result.Length == 0)
                {
                    // 無い・読めないものは、窓を開き直すまで頼まない。接続できないときの文は本文の問い合わせに任せる。
                    thumbMissing.Add(id);
                }
                else
                {
                    var texture = new Texture2D(2, 2, TextureFormat.RGBA32, false) { hideFlags = HideFlags.HideAndDontSave };
                    if (texture.LoadImage(task.Result)) thumbs[id] = texture;
                    else
                    {
                        DestroyImmediate(texture);
                        thumbMissing.Add(id);
                    }
                }
                Repaint();
            }
            if (thumbTask != null || thumbQueue.Count == 0) return;
            var next = thumbQueue.Dequeue();
            thumbQueued.Remove(next);
            if (thumbs.ContainsKey(next) || thumbMissing.Contains(next)) return;
            thumbFor = next;
            var json = JsonUtility.ToJson(new FilesRequest { boothId = next });
            thumbTask = Task.Run(() => Bridge.PostBytes("thumb", json));
        }

        void DrawThumb(string boothId)
        {
            var rect = GUILayoutUtility.GetRect(ThumbSize, ThumbSize, GUILayout.Width(ThumbSize), GUILayout.Height(ThumbSize));
            var texture = Thumb(boothId);
            if (texture != null) GUI.DrawTexture(rect, texture, ScaleMode.ScaleAndCrop);
            else EditorGUI.DrawRect(rect, new Color(0.5f, 0.5f, 0.5f, 0.15f));
        }

        static string Key(FileItem file, PackageItem package)
        {
            return Key(file.path, package.entry);
        }

        static string Key(string path, string entry)
        {
            return path + "\n" + (entry ?? "");
        }

        /// 一覧にあるすべてのパッケージのキー（一覧の順）。
        List<string> AllKeys()
        {
            var keys = new List<string>();
            foreach (var file in files?.files ?? new FileItem[0])
            {
                foreach (var package in file.packages ?? new PackageItem[0]) keys.Add(Key(file, package));
            }
            return keys;
        }

        /// 選んだものを含むファイル（一覧の順）。zip の中のものは名前を並べ、
        /// ファイルそのもの（名前が空）はファイルだけを送る。
        List<PackageFile> ChosenFiles(ICollection<string> keys)
        {
            var chosenFiles = new List<PackageFile>();
            foreach (var file in files?.files ?? new FileItem[0])
            {
                var chosen = (file.packages ?? new PackageItem[0]).Where(package => keys.Contains(Key(file, package))).ToArray();
                if (chosen.Length == 0) continue;
                chosenFiles.Add(new PackageFile
                {
                    path = file.path,
                    entries = chosen.Where(package => !string.IsNullOrEmpty(package.entry)).Select(package => package.entry).ToArray(),
                });
            }
            return chosenFiles;
        }

        /// 選んだものを確かめる。ファイルごとの結果を 1 つにまとめ、要らない同梱版は渡すものから外しておく
        /// （アプリの「Unityで開く」と同じ。本人が選べば渡せる）。
        /// autoOpenIfClean が true のとき、足りないものを確かめられて確認事項が 0 件なら、確認画面で止めずにそのまま Import 画面を開く。
        void CheckSelected(bool autoOpenIfClean = false)
        {
            var chosen = AllKeys().Where(selected.Contains).ToList();
            if (chosen.Count == 0) return;
            // 確かめはファイルごとに頼む（受信口の確かめは 1 つのファイルを見る）。
            var chosenFiles = ChosenFiles(chosen);
            var requests = chosenFiles.Select(file => JsonUtility.ToJson(new PackageRequest
            {
                project = ProjectFolder(),
                path = file.path,
                entries = file.entries,
                boothId = importBoothId,
            })).ToArray();
            RunAll("check", requests, "このプロジェクトに足りないものを確かめています…", bodies =>
            {
                // 足りないものを確かめられたのは、どのファイルも確かめられたときだけ（欄を返さない古い VRCLibMan では偽）。
                var merged = new CheckReply { missing = new NeedItem[0], bundled = new BundledItem[0], @checked = bodies.Length > 0, uncheckedReason = "" };
                var needs = new List<NeedItem>();
                bundledOwners.Clear();
                for (var i = 0; i < bodies.Length; i++)
                {
                    var one = JsonUtility.FromJson<CheckReply>(bodies[i]);
                    if (one == null)
                    {
                        merged.@checked = false;
                        continue;
                    }
                    merged.installed |= one.installed;
                    if (!one.@checked)
                    {
                        merged.@checked = false;
                        // プロジェクトを調べていないことを先に伝える（調べ直せば確かめられるようになる）。
                        if (merged.uncheckedReason != "project") merged.uncheckedReason = one.uncheckedReason ?? "";
                    }
                    foreach (var need in one.missing ?? new NeedItem[0])
                    {
                        if (!needs.Any(seen => seen.kind == need.kind && seen.name == need.name)) needs.Add(need);
                    }
                    foreach (var bundled in one.bundled ?? new BundledItem[0])
                    {
                        bundledOwners[Key(chosenFiles[i].path, bundled.entry)] = bundled.name;
                    }
                }
                merged.missing = needs.ToArray();
                reviewed.Clear();
                reviewed.AddRange(chosen);
                keep.Clear();
                foreach (var key in chosen.Where(key => !bundledOwners.ContainsKey(key))) keep.Add(key);
                reviewScroll = Vector2.zero;
                check = merged;
                var hasNotices = merged.installed || needs.Count > 0 || bundledOwners.Count > 0;
                // 確かめられて、言うことが無いときだけ止めずに開く。確かめられないときは確認画面で伝える。
                if (autoOpenIfClean && merged.@checked && !hasNotices && !ImportQueue.Active(out _, out _, out _) && reviewed.Any(keep.Contains))
                {
                    OpenImport();
                }
            });
        }

        void OpenImport()
        {
            var chosen = reviewed.Where(keep.Contains).ToList();
            // 前の Import 画面を順に開いているあいだは取り出さない（同じ名前のパッケージを取り出すと、
            // 待っているファイルを置き換えるため）。
            if (chosen.Count == 0 || ImportQueue.Active(out _, out _, out _)) return;
            // 取り出しは 1 回で頼む（別の zip の同じ名前のパッケージが、前のものを上書きしないように）。
            var request = new PackageRequest
            {
                project = ProjectFolder(),
                path = "",
                entries = new string[0],
                files = ChosenFiles(chosen).ToArray(),
                boothId = importBoothId,
            };
            Run("prepare", request, "パッケージを用意しています…", body =>
            {
                var prepared = new List<PreparedItem>(JsonUtility.FromJson<PrepareReply>(body)?.packages ?? new PreparedItem[0]);
                // Import 画面を 1 件ずつ出す。取り込むかどうかは、それぞれ本人が決める。
                ImportQueue.Enqueue(prepared.ToArray());
                CloseImport();
                doneNote = prepared.Count == 1
                    ? "「" + prepared[0].name + "」の Import 画面を開きました。閉じると自動で調べ直します。"
                    : prepared.Count + " 件の Import 画面を順に開きます。1 件を取り込むかキャンセルすると次が開き、すべて閉じると自動で調べ直します。";
                if (reply != null) reply.stale = true;
            });
        }

        void CloseImport()
        {
            importBoothId = null;
            importTitle = null;
            files = null;
            selected.Clear();
            choiceScroll = Vector2.zero;
            ClearReview();
        }

        void ClearReview()
        {
            check = null;
            reviewed.Clear();
            keep.Clear();
            bundledOwners.Clear();
            reviewScroll = Vector2.zero;
        }

        // ---- 描画 ----

        void OnGUI()
        {
            DrawHeader();
            if (!string.IsNullOrEmpty(busy)) EditorGUILayout.HelpBox(busy, MessageType.None);
            if (!string.IsNullOrEmpty(error)) EditorGUILayout.HelpBox(error, MessageType.Warning);
            if (!string.IsNullOrEmpty(doneNote))
            {
                // 高さは知らせの箱に合わせる。ExpandHeight を付けると、この行が窓の空きを全部取る。
                using (new EditorGUILayout.HorizontalScope(GUILayout.ExpandHeight(false)))
                {
                    EditorGUILayout.HelpBox(doneNote, MessageType.Info);
                    if (GUILayout.Button("閉じる", GUILayout.Width(52), GUILayout.Height(38)))
                    {
                        doneNote = null;
                    }
                }
            }
            DrawQueue();
            if (importBoothId != null)
            {
                DrawImport();
                return;
            }
            var nextTab = GUILayout.Toolbar(tab, Tabs);
            if (nextTab != tab)
            {
                tab = nextTab;
                doneNote = null;
                if (tab == 1) StartAutoSearch();
            }
            if (tab == 1)
            {
                DrawLibrary();
                return;
            }
            if (reply == null) return;
            if (!reply.stale) search = EditorGUILayout.TextField("絞り込み", search);
            projectScroll = EditorGUILayout.BeginScrollView(projectScroll);
            DrawInstalled();
            DrawMissing();
            EditorGUILayout.EndScrollView();
        }

        void DrawHeader()
        {
            var name = reply?.project?.name ?? Path.GetFileName(ProjectFolder());
            // LabelField の既定幅で右端の「調べ直す」が隠れないよう、狭い窓では操作を次の行へ。
            var compact = position.width < 490;
            if (compact)
            {
                using (new EditorGUILayout.HorizontalScope())
                {
                    GUILayout.Label(new GUIContent(name, name), EditorStyles.boldLabel, GUILayout.MinWidth(0), GUILayout.ExpandWidth(true));
                    if (reply != null) GUILayout.Label(ScannedLabel(), EditorStyles.miniLabel);
                }
            }
            using (new EditorGUILayout.HorizontalScope())
            {
                if (!compact) EditorGUILayout.LabelField(name, EditorStyles.boldLabel);
                using (new EditorGUI.DisabledScope(pending != null))
                {
                    if (GUILayout.Button(new GUIContent("サムネイルを撮影", "いまのシーンを撮影してプロジェクトのサムネイルに設定します"), GUILayout.Width(108))) CaptureProjectThumb();
                    if (GUILayout.Button(new GUIContent("読み直す", "VRCLibMan から最新の情報を読み直します"), GUILayout.Width(76))) Reload();
                    if (GUILayout.Button(new GUIContent("調べ直す", "このプロジェクトに入っているアセットを照らし合わせます"), GUILayout.Width(76))) Scan();
                }
            }
            if (reply == null) return;
            if (!compact) EditorGUILayout.LabelField(ScannedLabel(), EditorStyles.miniLabel);
            if (reply.stale)
            {
                // 古い結果からは、入っている・入っていないのどちらも言わない（アプリのプロジェクトの詳細と同じ）。
                var staleNote = ImportQueue.Active(out _, out _, out _)
                    ? "前に調べたあとにライブラリが変わったか、このプロジェクトに Unity パッケージを渡しました。Import 画面がすべて閉じると、自動で調べ直します。"
                    : "前に調べたあとにライブラリが変わったか、このプロジェクトに Unity パッケージを渡しました。「調べ直す」を押すと、入っている商品を表示します。";
                EditorGUILayout.HelpBox(staleNote, MessageType.Info);
            }
            else if (reply.scannedAt != 0 && !reply.complete)
            {
                EditorGUILayout.HelpBox("途中までしか調べられませんでした。ここに無い商品も、入っていないとは限りません。", MessageType.Info);
            }
        }

        string ScannedLabel()
        {
            if (reply.scannedAt == 0) return "まだ調べていません";
            var minutes = (long)((DateTimeOffset.UtcNow.ToUnixTimeSeconds() - reply.scannedAt) / 60);
            if (minutes < 1) return "いま調べました";
            if (minutes < 60) return minutes + " 分前に調べました";
            if (minutes < 60 * 24) return (minutes / 60) + " 時間前に調べました";
            return DateTimeOffset.FromUnixTimeSeconds(reply.scannedAt).ToLocalTime().ToString("yyyy/M/d") + "に調べました";
        }

        bool Matches(string title)
        {
            if (string.IsNullOrWhiteSpace(search)) return true;
            var text = (title ?? "").ToLowerInvariant();
            return search.ToLowerInvariant().Split(new[] { ' ', '　' }, StringSplitOptions.RemoveEmptyEntries).All(text.Contains);
        }

        static string AppSwitcherName()
        {
            return Application.platform == RuntimePlatform.OSXEditor ? "Dock" : "タスクバー";
        }

        void DrawInstalled()
        {
            if (reply.stale) return;
            var items = (reply.products ?? new InstalledProduct[0]).Where(item => Matches(item.title)).ToArray();
            showInstalled = EditorGUILayout.Foldout(showInstalled, "入っている商品（" + items.Length + "）", true);
            if (!showInstalled) return;
            if (items.Length == 0 && reply.scannedAt != 0)
            {
                EditorGUILayout.LabelField(
                    string.IsNullOrWhiteSpace(search) ? "入っている商品はまだ見つかっていません" : "条件に一致する商品がありません",
                    EditorStyles.miniLabel);
            }
            foreach (var item in items)
            {
                using (new EditorGUILayout.HorizontalScope(EditorStyles.helpBox))
                {
                    DrawThumb(item.boothId);
                    using (new EditorGUILayout.VerticalScope())
                    {
                        using (new EditorGUILayout.HorizontalScope())
                        {
                            EditorGUILayout.LabelField(item.title, EditorStyles.wordWrappedLabel);
                            using (new EditorGUI.DisabledScope(pending != null))
                            {
                                if (GUILayout.Button("取り込む…", GUILayout.Width(80))) StartImport(item.boothId, item.title);
                            }
                        }
                        EditorGUILayout.LabelField(item.verdict == "installed" ? "導入済み" : "一部が入っています", EditorStyles.miniLabel);
                        if (!string.IsNullOrEmpty(item.note)) EditorGUILayout.LabelField(item.note, EditorStyles.wordWrappedLabel);
                        if (item.adjusted > 0) EditorGUILayout.LabelField("マテリアル・プレハブなど " + item.adjusted + " 個は配布物から変わっています", EditorStyles.wordWrappedMiniLabel);
                    }
                }
            }
        }

        void DrawMissing()
        {
            if (!reply.missingKnown) return;
            var items = (reply.missing ?? new MissingProduct[0]).Where(item => Matches(item.title)).ToArray();
            showMissing = EditorGUILayout.Foldout(showMissing, "まだ入っていない対応アセット（" + items.Length + "）", true);
            if (!showMissing) return;
            if (items.Length == 0)
            {
                var avatars = reply.project?.avatars ?? new string[0];
                if (reply.project?.kind == "world")
                {
                    EditorGUILayout.LabelField("ワールド用のアセットは「ライブラリを探す」タブから探せます", EditorStyles.wordWrappedMiniLabel);
                }
                else if (avatars.Length == 0)
                {
                    EditorGUILayout.LabelField("VRCLibMan の「プロジェクト」でアバターを結び付けると、対応アセットが並びます", EditorStyles.wordWrappedMiniLabel);
                    using (new EditorGUI.DisabledScope(pending != null))
                    {
                        if (GUILayout.Button("VRCLibMan で開く"))
                        {
                            OpenInApp("", ProjectFolder(), "VRCLibMan でこのプロジェクトを開きました。ウィンドウが前に出ないときは、" + AppSwitcherName() + "の VRCLibMan を押してください。");
                        }
                    }
                }
                else
                {
                    EditorGUILayout.LabelField(
                        string.IsNullOrWhiteSpace(search) ? "未導入の対応アセットはありません" : "条件に一致するアセットがありません",
                        EditorStyles.wordWrappedMiniLabel);
                }
            }
            foreach (var item in items)
            {
                using (new EditorGUILayout.HorizontalScope(EditorStyles.helpBox))
                {
                    DrawThumb(item.boothId);
                    EditorGUILayout.LabelField(item.title, EditorStyles.wordWrappedLabel);
                    // 索引で「入っていない」と分かった商品だけが並ぶ。リモートにだけある商品も取り込めるよう、
                    // 「ライブラリを探す」と同じく押せるままにする（無ければ次の画面で伝える）。
                    using (new EditorGUI.DisabledScope(pending != null))
                    {
                        if (GUILayout.Button("取り込む…", GUILayout.Width(80))) StartImport(item.boothId, item.title);
                    }
                }
            }
        }

        static string KindLabel(SearchItem item)
        {
            if (!string.IsNullOrEmpty(item.genre)) return item.genre;
            switch (item.category)
            {
                case "avatar": return "アバター";
                case "outfit": return "衣装";
                case "hair": return "髪";
                case "accessory": return "アクセサリー";
                case "texture": return "テクスチャ";
                case "gimmick": return "ギミック";
                case "world": return "ワールド";
                case "other": return "その他";
                default: return "未分類";
            }
        }

        void DrawLibrary()
        {
            EditorGUI.BeginChangeCheck();
            using (new EditorGUILayout.HorizontalScope())
            {
                EditorGUILayout.LabelField("検索", GUILayout.Width(32));
                libraryQuery = EditorGUILayout.TextField(libraryQuery);
                using (new EditorGUI.DisabledScope(string.IsNullOrEmpty(libraryQuery) && libraryCategory == 0 && libraryGenre == 0 && libraryAvatar == 0))
                {
                    if (GUILayout.Button("クリア", GUILayout.Width(58)))
                    {
                        GUI.FocusControl(null);
                        libraryQuery = "";
                        libraryCategory = libraryAvatar = 0;
                        UpdateGenreOptions();
                        GUI.changed = true;
                    }
                }
            }
            using (new EditorGUILayout.HorizontalScope())
            {
                var category = EditorGUILayout.Popup(libraryCategory, allGenres == null ? KindLabels : CategoryLabels, GUILayout.Width(105));
                if (category != libraryCategory)
                {
                    libraryCategory = category;
                    UpdateGenreOptions();
                }
                using (new EditorGUI.DisabledScope(genreOptions.Length == 0))
                    libraryGenre = EditorGUILayout.Popup(libraryGenre, genreLabels);
                var world = CategoryKeys[libraryCategory] == "world" ||
                    (libraryGenre != 0 && genreOptions[libraryGenre - 1].category == "world");
                if (world) libraryAvatar = 0;
                using (new EditorGUI.DisabledScope(avatarOptions.Length == 0 || world))
                    libraryAvatar = EditorGUILayout.Popup(libraryAvatar, avatarLabels);
            }
            if (EditorGUI.EndChangeCheck())
            {
                searchDirty = true;
                lastEdit = EditorApplication.timeSinceStartup;
            }
            EditorGUILayout.LabelField(hasFound && allGenres == null
                ? "カテゴリや対応アバターで絞り込むには VRCLibMan 本体を更新してください。"
                : "商品名・ショップ・説明・ジャンル・商品IDを検索。空白区切りで絞り込めます。", EditorStyles.wordWrappedMiniLabel);
            if (searchFailed && pending == null && !searchDirty)
            {
                if (string.IsNullOrEmpty(error))
                {
                    EditorGUILayout.HelpBox("ライブラリを読み込めませんでした。もう一度お試しください。", MessageType.Warning);
                }
                if (GUILayout.Button("もう一度探す", GUILayout.Width(110))) SearchLibrary(false);
                if (!hasFound) return;
            }
            else if (!hasFound)
            {
                StartAutoSearch();
                EditorGUILayout.LabelField("読み込んでいます…", EditorStyles.miniLabel);
                return;
            }
            EditorGUILayout.LabelField(foundTotal > foundItems.Count
                ? foundHeading + " " + foundTotal + " 件中 " + foundItems.Count + " 件を表示"
                : foundHeading + " " + foundItems.Count + " 件", EditorStyles.wordWrappedMiniLabel);
            libraryScroll = EditorGUILayout.BeginScrollView(libraryScroll);
            if (foundItems.Count == 0)
            {
                EditorGUILayout.LabelField("見つかりませんでした", EditorStyles.miniLabel);
            }
            foreach (var item in foundItems)
            {
                using (new EditorGUILayout.HorizontalScope(EditorStyles.helpBox))
                {
                    DrawThumb(item.boothId);
                    using (new EditorGUILayout.VerticalScope())
                    {
                        using (new EditorGUILayout.HorizontalScope())
                        {
                            EditorGUILayout.LabelField(item.title, EditorStyles.wordWrappedLabel);
                            using (new EditorGUI.DisabledScope(pending != null))
                            {
                                if (!item.hasFiles && GUILayout.Button("VRCLibMan で開く", GUILayout.Width(110)))
                                {
                                    OpenInApp(item.boothId, "", "VRCLibMan でこの商品を開きました。ウィンドウが前に出ないときは、" + AppSwitcherName() + "の VRCLibMan を押してください。");
                                }
                                // 手元のファイルの記録が無くても、リモートにあれば取り込めるので、押せるままにする
                                // （無ければ次の画面で案内し、本体アプリで開ける）。
                                if (GUILayout.Button("取り込む…", GUILayout.Width(80))) StartImport(item.boothId, item.title);
                            }
                        }
                        var facts = KindLabel(item);
                        if (!string.IsNullOrEmpty(item.shop)) facts += "・" + item.shop;
                        if (item.adult) facts += "・R-18";
                        EditorGUILayout.LabelField(facts, EditorStyles.wordWrappedMiniLabel);
                        var avatars = item.avatars ?? new string[0];
                        if (avatars.Length > 0) EditorGUILayout.LabelField("対応: " + string.Join("、", avatars), EditorStyles.wordWrappedMiniLabel);
                        else if (item.generic) EditorGUILayout.LabelField("汎用", EditorStyles.wordWrappedMiniLabel);
                        if (item.installed == "installed") EditorGUILayout.LabelField("このプロジェクトに導入済み", EditorStyles.miniBoldLabel);
                        else if (item.installed == "partial") EditorGUILayout.LabelField("このプロジェクトに一部が入っています", EditorStyles.miniBoldLabel);
                    }
                }
            }
            if (foundTotal > foundItems.Count)
            {
                var rest = foundTotal - foundItems.Count;
                using (new EditorGUI.DisabledScope(pending != null || searchDirty))
                {
                    if (GUILayout.Button("さらに表示（残り " + rest + " 件）"))
                    {
                        SearchLibrary(true);
                    }
                }
            }
            EditorGUILayout.EndScrollView();
        }

        void DrawQueue()
        {
            if (!ImportQueue.Active(out var position, out var total, out var current)) return;
            if (total <= 1) return;
            using (new EditorGUILayout.HorizontalScope(EditorStyles.helpBox))
            {
                EditorGUILayout.LabelField("Import 画面を順に開いています（" + position + " / " + total + "）: " + current, EditorStyles.wordWrappedLabel);
                // Import 画面が閉じたかを確かめられない版の Unity でだけ、本人が進める
                // （確かめられるときは、閉じて取り込みが終わったら自動で進む）。
                using (new EditorGUI.DisabledScope(EditorApplication.isCompiling || EditorApplication.isUpdating))
                {
                    if (ImportQueue.NeedsManualAdvance && GUILayout.Button("次を開く", GUILayout.Width(80))) ImportQueue.OpenNext();
                }
                if (GUILayout.Button("残りをやめる", GUILayout.Width(90))) ImportQueue.Clear();
            }
        }

        string PackageLabel(string key)
        {
            foreach (var file in files?.files ?? new FileItem[0])
            {
                foreach (var package in file.packages ?? new PackageItem[0])
                {
                    if (Key(file, package) == key)
                    {
                        return package.loose ? package.name + "（単体のファイル）" : package.name;
                    }
                }
            }
            return key;
        }

        void DrawImport()
        {
            using (new EditorGUILayout.HorizontalScope())
            {
                EditorGUILayout.LabelField(importTitle, EditorStyles.boldLabel);
                if (GUILayout.Button("戻る", GUILayout.Width(60))) CloseImport();
            }
            if (files == null) return;
            var list = files.files ?? new FileItem[0];
            if (list.Length == 0)
            {
                EditorGUILayout.HelpBox("手元に取り込めるファイル（Unity パッケージや、画像・音声・モデルなど）がありません。VRCLibMan で「ダウンロード」を押してから、もう一度お試しください。", MessageType.Info);
                using (new EditorGUI.DisabledScope(pending != null))
                {
                    if (GUILayout.Button("VRCLibMan で開く"))
                    {
                        OpenInApp(importBoothId, "", "VRCLibMan でこの商品を開きました。ウィンドウが前に出ないときは、" + AppSwitcherName() + "の VRCLibMan を押してください。");
                    }
                }
                return;
            }
            if (check == null)
            {
                DrawChoices(list);
                return;
            }
            DrawReview();
        }

        void DrawChoices(FileItem[] list)
        {
            var all = AllKeys();
            EditorGUILayout.LabelField("取り込むファイルを選んでください。いくつでも選べます。", EditorStyles.wordWrappedMiniLabel);
            choiceScroll = EditorGUILayout.BeginScrollView(choiceScroll);
            foreach (var file in list)
            {
                EditorGUILayout.LabelField(string.IsNullOrEmpty(file.variation) ? file.filename : file.filename + "（" + file.variation + "）", EditorStyles.boldLabel);
                foreach (var package in file.packages ?? new PackageItem[0])
                {
                    var key = Key(file, package);
                    var label = package.loose ? package.name + "（単体のファイル。Unity パッケージに包んで渡します）" : package.name;
                    if (EditorGUILayout.ToggleLeft(label, selected.Contains(key))) selected.Add(key);
                    else selected.Remove(key);
                }
            }
            EditorGUILayout.EndScrollView();
            var count = all.Count(selected.Contains);
            using (new EditorGUILayout.HorizontalScope())
            {
                using (new EditorGUI.DisabledScope(pending != null || count == 0))
                {
                    if (GUILayout.Button(count == 0 ? "選んだものを確かめる" : "選んだものを確かめる（" + count + "件）")) CheckSelected(false);
                }
                if (all.Count > 1)
                {
                    var everything = count == all.Count;
                    if (GUILayout.Button(everything ? "すべて外す" : "すべて選ぶ", GUILayout.Width(90)))
                    {
                        if (everything) selected.Clear();
                        else foreach (var key in all) selected.Add(key);
                    }
                }
            }
        }

        /// 足りないもの（シェーダーやツールなど）を確かめられなかったわけ。
        static string UncheckedNote(string reason)
        {
            switch (reason)
            {
                case "project":
                    return "このプロジェクトをまだ調べていないか、前に調べたあとに変わったため、足りないもの（シェーダーやツールなど）を確かめられません。上の「調べ直す」を押してから、「選び直す」→「選んだものを確かめる」でもう一度確かめられます。";
                case "package":
                    return "VRCLibMan がこのファイルの中身をまだ調べていないため、足りないもの（シェーダーやツールなど）を確かめられません。取り込む前に、商品の説明で必要なものを確かめてください。";
                default:
                    return "足りないもの（シェーダーやツールなど）を確かめられませんでした。VRCLibMan とエディタ拡張の版がそろっているか確かめてください。";
            }
        }

        void DrawReview()
        {
            if (!check.@checked) EditorGUILayout.HelpBox(UncheckedNote(check.uncheckedReason), MessageType.Warning);
            if (check.installed) EditorGUILayout.HelpBox("この商品は、このプロジェクトにもう入っています。", MessageType.Info);
            var needs = check.missing ?? new NeedItem[0];
            var missingVpm = needs.Where(need => need.kind == "vpm").Select(need => need.name).ToArray();
            if (missingVpm.Length > 0)
            {
                EditorGUILayout.HelpBox("このプロジェクトに無いもの: " + string.Join("、", missingVpm) + "。無いまま取り込むと、マテリアルがピンク色になったり、コンポーネントが「Missing」になったりします。ALCOM で追加してから取り込んでください。", MessageType.Warning);
            }
            var versionVpm = needs.Where(need => need.kind == "vpmVersion").Select(need => need.name).ToArray();
            if (versionVpm.Length > 0)
            {
                EditorGUILayout.HelpBox("このプロジェクトの " + string.Join("、", versionVpm) + " には、このパッケージが使っているファイルがありません。入っている版が違う可能性があります。商品の説明で必要な版を確かめ、ALCOM でその版に変えてから取り込んでください。", MessageType.Warning);
            }
            foreach (var need in needs.Where(need => need.kind == "product"))
            {
                EditorGUILayout.HelpBox("「" + need.name + "」のファイルを使っています。このプロジェクトには入っていないので、先に取り込んでください。", MessageType.Warning);
            }
            reviewScroll = EditorGUILayout.BeginScrollView(reviewScroll);
            foreach (var key in reviewed)
            {
                if (EditorGUILayout.ToggleLeft(PackageLabel(key), keep.Contains(key))) keep.Add(key);
                else keep.Remove(key);
                if (bundledOwners.TryGetValue(key, out var owner))
                {
                    EditorGUILayout.LabelField("このプロジェクトには " + owner + " が入っています。同じものを重ねて取り込むとシェーダーが壊れることがあるので、取り込む必要はありません。", EditorStyles.wordWrappedMiniLabel);
                }
            }
            EditorGUILayout.EndScrollView();
            var count = reviewed.Count(keep.Contains);
            var queued = ImportQueue.Active(out _, out _, out _);
            if (queued) EditorGUILayout.LabelField("前に選んだものの Import 画面を開いています。終わってから開けます。", EditorStyles.wordWrappedMiniLabel);
            else if (count > 1) EditorGUILayout.LabelField("Import 画面を 1 件ずつ順に開きます。それぞれ中身を確かめてから取り込めます。", EditorStyles.wordWrappedMiniLabel);
            using (new EditorGUILayout.HorizontalScope())
            {
                using (new EditorGUI.DisabledScope(pending != null || count == 0 || queued))
                {
                    var label = check.installed ? "もう一度 Import 画面を開く" : "Import 画面を開く";
                    if (GUILayout.Button(count > 1 ? label + "（" + count + "件）" : label)) OpenImport();
                }
                if (GUILayout.Button("選び直す", GUILayout.Width(80))) ClearReview();
            }
        }
    }
}
