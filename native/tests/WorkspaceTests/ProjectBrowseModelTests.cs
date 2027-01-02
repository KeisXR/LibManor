using System;
using System.Collections.Generic;
using System.Linq;
using LibManor;

internal static class ProjectBrowseModelTests
{
    internal static void Run()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        Check(RowHover.Contains(0, 44, 10, 10) == null && RowHover.Contains(90, 0, 10, 10) == null,
            "幅または高さが一時的に 0 なら退出を確定しない");
        Check(RowHover.Contains(90, 44, 0, 0) == true && RowHover.Contains(90, 44, 89.5, 43.8) == true &&
            RowHover.Contains(90, 44, 90, 12) == false && RowHover.Contains(90, 44, 12, 44) == false &&
            RowHover.Contains(90, 44, -1, 5) == false, "有効な寸法では境界を含めて内外を判定する");
        object root = new(), panel = new(), surface = new(), action = new(), sibling = new(), popup = new();
        object? Parent(object node) => node == action ? surface : node == surface || node == sibling ? panel :
            node == panel ? root : null;
        bool? Hit(params object[] stack) => RowHover.ResolveHit(surface, stack, Parent);
        Check(Hit() == null && Hit(panel, root) == null, "親しか見えない間は行から出たと断定しない");
        Check(Hit(panel, surface) == true && Hit(root, panel, action) == true,
            "親の後ろに同じ行やその操作ボタンが見えていれば背景を維持する");
        Check(Hit(popup, surface) == false && Hit(panel, sibling, action) == false,
            "別の行やメニューを透過して古い行を再点灯しない");
        var transitions = new List<bool>();
        var queued = new Queue<Action>();
        var hover = new RowHover(transitions.Add, callback => { queued.Enqueue(callback); return true; });
        hover.Enter(1);
        hover.Exit(1, () => throw new InvalidOperationException("再入場後は古い座標を判定しない"));
        hover.Enter(1);
        hover.Exit(2);
        queued.Dequeue()();
        Check(hover.Active && transitions.SequenceEqual([true]), "兄弟ボタンへの移動や別ポインターの退出で背景を戻さない");
        hover.Exit(1, () => true);
        queued.Dequeue()();
        Check(hover.Active && transitions.SequenceEqual([true]), "行内で静止したら再入場の通知なしでも背景を保つ");
        hover.Exit(1, () => true);
        hover.Exit(1);
        Check(!hover.Active && transitions.SequenceEqual([true, false]), "行外へ移動したらすぐに解除");
        hover.Enter(1);
        queued.Dequeue()();
        Check(hover.Active, "前の行内退出の遅延処理は再入場を取り消さない");
        bool stillOver = true;
        hover.Exit(1, () => stillOver);
        stillOver = false;
        queued.Dequeue()();
        Check(!hover.Active, "スクロールや別の要素で判定対象から外れたら解除");
        hover.Enter(1);
        hover.Exit(1, () => throw new InvalidOperationException("破棄した行の座標を判定しない"));
        hover.Reset();
        queued.Dequeue()();
        Check(transitions.SequenceEqual([true, false, true, false, true, false]), "行を破棄したら一度だけ解除");
        var stopping = new RowHover(_ => { }, _ => false);
        stopping.Enter(1);
        stopping.Exit(1, () => true);
        Check(!stopping.Active, "キューが停止済みなら解除を保留しない");

        var frames = new List<Action>();
        Action NextFrame(Action callback)
        {
            frames.Add(callback);
            return () => frames.Remove(callback);
        }
        void Render()
        {
            var callbacks = frames.ToArray();
            frames.Clear();
            foreach (var callback in callbacks) callback();
        }
        transitions.Clear();
        bool? overItem = true;
        int repaired = 0;
        var row = new RowHover(transitions.Add, callback => { queued.Enqueue(callback); return true; },
            NextFrame, () => overItem, checkSurface: () => repaired++);
        row.Enter(1);
        Check(!row.Enter(2) && repaired == 0, "別のポインターの移動で描画を変えない");
        row.Enter(1);
        Check(repaired == 1 && transitions.SequenceEqual([true]), "同じ行で移動したら入場を繰り返さずに描画を再確認する");
        int checks = 0;
        row.Exit(1, () => ++checks > 1);
        queued.Dequeue()();
        Check(row.Active && frames.Count == 1, "閉じかけのメニューが重なっていたら描画まで待つ");
        Render();
        Check(row.Active && checks == 2 && repaired == 2 && frames.Count == 0 && transitions.SequenceEqual([true]),
            "次の描画で同じ行なら背景を一度も解除しない");
        row.Exit(1, () => false);
        queued.Dequeue()();
        row.Enter(1);
        Check(frames.Count == 0 && row.Active, "再入場で次の描画の退出判定を取り消す");
        row.Rebind();
        row.Rebind();
        row.Enter(1);
        Check(frames.Count == 1, "連続した行の再割り当ては次の描画にまとめる");
        Render();
        Check(row.Active && transitions.SequenceEqual([true, true]), "行内に残ったら新しい内容に一度だけ塗り直す");
        row.Rebind();
        overItem = false;
        Render();
        Check(!row.Active && frames.Count == 0 && transitions.SequenceEqual([true, true, false]),
            "スクロール後に別の行があれば解除する");
        row.Rebind();
        Check(frames.Count == 0, "非アクティブな行は描画を購読しない");
        row.Enter(1);
        row.Exit(1, () => false);
        queued.Dequeue()();
        Render();
        Check(!row.Active && frames.Count == 0, "次の描画でも覆われていたら解除して再判定しない");
        row.Enter(1);
        row.Rebind();
        row.Exit(1, () => false);
        queued.Dequeue()();
        row.Reset();
        Check(!row.Active && frames.Count == 0, "再利用や破棄で退出と塗り直しの両方を解除する");

        // The connection button and project rows can briefly have no extent
        // without changing templates. Wait without running a render loop.
        Action? sized = null, movedAway = null;
        bool? hitAfterSize = null;
        var colors = new List<bool>();
        var resizing = new RowHover(colors.Add, done => { queued.Enqueue(done); return true; }, NextFrame,
            waitForSize: (id, ready, abandoned) =>
            {
                if (hitAfterSize != null) return null;
                Check(id == 7 && sized == null, "寸法の待機は所有者だけが一度登録する");
                sized = () => { sized = movedAway = null; ready(); };
                movedAway = abandoned;
                return () => sized = movedAway = null;
            });
        void DuringResize()
        {
            hitAfterSize = null;
            resizing.Enter(7);
            resizing.Exit(7, () => hitAfterSize);
            queued.Dequeue()();
            for (var index = 0; index < 6; ++index) Render();
            Check(resizing.Active && sized != null && frames.Count == 0, "寸法が戻るまで再描画を予約し続けない");
        }
        DuringResize();
        hitAfterSize = true;
        sized!();
        Render();
        Check(colors.SequenceEqual([true]) && resizing.Active, "寸法の復帰後、同じ位置なら背景を保持する");
        DuringResize();
        hitAfterSize = false;
        sized!();
        Render();
        Check(!resizing.Active && colors.SequenceEqual([true, false]), "縮小して別の行が重なったら背景を消す");
        DuringResize();
        movedAway!();
        Check(!resizing.Active && sized == null && movedAway == null, "移動やキャンセルで寸法の待機を解除する");
        DuringResize();
        Action obsolete = movedAway!;
        resizing.Enter(7);
        obsolete();
        Check(resizing.Active && sized == null && frames.Count == 0, "古い待機の終了が再入場を取り消さない");
        DuringResize();
        resizing.Reset();
        Check(!resizing.Active && sized == null && movedAway == null, "破棄時に待機と入力監視が残らない");

        // A rebind with no PointerExited can expose an unrelated row until
        // the replacement has a size, even when its template already exists.
        bool zeroSize = false;
        int readsWhileEmpty = 0;
        bool? replacementHit = true;
        var reflow = new RowHover(colors.Add, done => { queued.Enqueue(done); return true; }, NextFrame,
            () => { if (zeroSize) readsWhileEmpty++; return zeroSize ? false : replacementHit; },
            waitForSize: (id, ready, abandoned) =>
            {
                if (!zeroSize) return null;
                Check(sized == null && id == 7, "再配置の寸法待ちを重複させない");
                sized = () => { sized = movedAway = null; ready(); };
                movedAway = abandoned;
                return () => sized = movedAway = null;
            });
        void EmptyTemplate(bool delayed)
        {
            colors.Clear();
            reflow.Enter(7);
            replacementHit = null;
            zeroSize = !delayed;
            reflow.Rebind();
            if (delayed) { Render(); zeroSize = true; }
            for (int i = 0; i < 6; i++) Render();
            Check(sized != null && frames.Count == 0 && reflow.Active && readsWhileEmpty == 0,
                "最初の再描画でも最終確認でも、寸法が戻るまで背後の行で退出を判定しない");
        }
        EmptyTemplate(false);
        zeroSize = false;
        replacementHit = true;
        sized!();
        Render();
        Check(reflow.Active && !colors.Contains(false) && frames.Count == 0, "同じ位置に復帰した行の色を保つ");
        EmptyTemplate(true);
        zeroSize = false;
        replacementHit = false;
        sized!();
        Render();
        Check(!reflow.Active && frames.Count == 0, "復帰後に別の行があれば解除する");
        EmptyTemplate(false);
        movedAway!();
        Check(!reflow.Active && sized == null && movedAway == null, "再配置中の実移動で入力監視を外す");
        EmptyTemplate(false);
        var previousSize = movedAway!;
        reflow.Reset();
        reflow.Enter(7);
        previousSize();
        Check(reflow.Active && frames.Count == 0 && sized == null, "再入場を前の寸法待ちで消さない");
        reflow.Reset();

        // Detached PointerExited can precede Unloaded, or be followed by
        // cancellation on the old row before the replacement is rendered.
        var nextRow = new RowHover(_ => { }, _ => false);
        int detachedHits = 0;
        var detached = new HoverTransfer<int>(NextFrame, point =>
        {
            detachedHits++;
            return point == 40 ? (nextRow, false) : default;
        });
        row.Enter(7);
        detached.Move(7, 40);
        detached.ExitDetached(row, 8, 50);
        Check(row.Owner == 7 && detached.HasPosition && !detached.Pending, "別ポインターの退出は無視する");
        detached.ExitDetached(row, 7, 40);
        detached.Recycle(row);
        row.Reset();
        Check(!row.Active && frames.Count == 1, "切断後に退出、破棄の順で届いても復元は一回だけ");
        Render();
        Check(nextRow.Owner == 7 && detachedHits == 1 && frames.Count == 0,
            "位置が変わらないときだけ新しい行に引き継ぐ");
        nextRow.Reset();
        row.Enter(7);
        detached.Move(7, 40);
        detached.ExitDetached(row, 7, 45);
        detached.Recycle(row);
        Render();
        Check(!row.Active && !nextRow.Active && !detached.HasPosition && detachedHits == 1,
            "切断と同時に移動したポインターを元の位置に戻さない");
        row.Enter(7);
        detached.Move(7, 40);
        detached.ExitDetached(row, 7, 40);
        var interrupted = frames.Single();
        detached.Forget(7);
        interrupted();
        Check(!row.Active && !nextRow.Active && frames.Count == 0 && detachedHits == 1,
            "切断直後のキャンセルで予約済みの復元も止める");
        row.Enter(7);
        detached.Move(7, 40);
        row.Exit(7);
        detached.ExitDetached(row, 7, 40);
        detached.Recycle(row);
        Render();
        Check(!nextRow.Active && detachedHits == 1, "通常の退出後に破棄しても復元しない");

        var replacement = new RowHover(_ => { }, _ => false);
        object? Front(params object[] stack) => RowHover.FrontHit(stack, Parent);
        Check(Front() == null && Front(root, panel) == panel && Front(panel, root, action, surface) == action &&
            Front(action, surface, root) == action, "再配置時は親子の報告順に関わらず最前面の枝で対象を探す");
        Check(Front(root, panel, sibling, surface, action) == sibling && Front(popup, root, action) == popup &&
            Front(panel, surface, sibling, action) == surface, "再配置時も他の行やメニューの背後へ進まない");
        var branch = new HoverTransfer<object[]>(NextFrame, stack =>
            Front(stack) == action ? (replacement, false) : default);
        foreach (var (stack, expected) in new (object[], bool)[]
        {
            ([root, panel, action], true), ([action, surface, panel], true),
            ([root, panel, sibling, action], false), ([popup, root, action], false)
        })
        {
            row.Enter(7);
            branch.Move(7, stack);
            branch.Recycle(row);
            row.Reset();
            Render();
            Check(replacement.Active == expected && !branch.Pending && branch.HasPosition == expected,
                "再利用後はポインター直下のボタンがある行だけへ背景を移す");
            replacement.Reset();
        }
        int hits = 0;
        var transfer = new HoverTransfer<int>(NextFrame, point =>
        {
            hits++;
            return point == 15 ? (replacement, false) : default;
        });
        row.Enter(7);
        transfer.Move(7, 15);
        transfer.Recycle(row);
        transfer.Recycle(row);
        row.Reset();
        Check(transfer.Pending && frames.Count == 1, "行の再利用と破棄は同じ描画にまとめる");
        transfer.CheckMove(7, 15);
        transfer.CheckMove(8, 30);
        transfer.Forget(8);
        Check(transfer.Pending && transfer.Position == 15 && frames.Count == 1,
            "同じ座標の移動や他のポインターの離脱は静止中の復元を妨げない");
        Render();
        Check(!transfer.Pending && !row.Active && replacement.Owner == 7 && hits == 1,
            "静止中に入れ替えた行だけを一度再判定");
        transfer.CheckMove(7, 18);
        Check(!transfer.HasPosition, "転送後の行の生成待ちでも余白へ移動した座標は残さない");
        transfer.Move(7, 15);
        transfer.Recycle(replacement);
        replacement.Reset();
        transfer.Move(7, 30);
        Render();
        Check(!transfer.Pending && !replacement.Active && hits == 1, "移動済みの位置を使って塗らない");
        row.Enter(7);
        transfer.Recycle(row);
        row.Reset();
        Render();
        Check(!transfer.HasPosition && !replacement.Active && hits == 2, "上に別の要素がある場合は復元しない");
        row.Enter(7);
        transfer.Move(7, 15);
        transfer.Recycle(row);
        row.Reset();
        var stale = frames.Single();
        transfer.Forget();
        stale();
        Check(!replacement.Active && frames.Count == 0 && hits == 2, "押下・退出・破棄後の復元処理は無効");
        row.Enter(7);
        transfer.Move(7, 15);
        transfer.Recycle(row);
        row.Reset();
        var outside = frames.Single();
        transfer.CheckMove(7, 16);
        outside();
        Check(!transfer.Pending && !transfer.HasPosition && !replacement.Active && frames.Count == 0 && hits == 2,
            "別の行に触れず余白へ移動しても古い座標を破棄する");

        int attempts = 0;
        var realizing = new HoverTransfer<int>(NextFrame, _ =>
            ++attempts == 2 ? (replacement, false) : (null, true));
        void StartTransfer()
        {
            row.Enter(7);
            realizing.Move(7, 15);
            realizing.Recycle(row);
            row.Reset();
            Render();
            Check(realizing.Pending && !replacement.Active && frames.Count == 1,
                "同じリストの未確定な行は次の描画まで一度だけ待つ");
        }
        StartTransfer();
        Render();
        Check(!realizing.Pending && replacement.Owner == 7 && attempts == 2,
            "次の描画で行番号が確定すれば静止したままホバーを復元する");
        replacement.Reset();
        StartTransfer();
        Render();
        Check(!realizing.HasPosition && frames.Count == 0 && attempts == 4, "行番号未確定のまま描画を繰り返さない");
        StartTransfer();
        var delayed = frames.Single();
        realizing.Move(7, 90);
        delayed();
        Check(!realizing.Pending && attempts == 5 && frames.Count == 0, "移動したら未確定の行への再試行も取り消す");
        StartTransfer();
        var leftPage = frames.Single();
        realizing.Forget(7);
        leftPage();
        Check(!realizing.Pending && !realizing.HasPosition && !replacement.Active && frames.Count == 0 && attempts == 6,
            "ページを離れたら次の描画で復元を再試行しない");

        // Unlike a gap, a known but unloaded replacement can signal readiness
        // after several renders. Only that same row can resume this visit.
        Action? onLoad = null;
        var candidate = new RowHover(_ => { }, _ => false, waitForLoad: ready =>
        {
            Check(onLoad == null, "新しい行のロードを二重に待たない");
            onLoad = () => { onLoad = null; ready(); };
            return () => onLoad = null;
        });
        (RowHover? Row, bool Realizing) frontRow = default;
        var loading = new HoverTransfer<int>(NextFrame, _ => frontRow);
        Action StartLoading()
        {
            row.Enter(7);
            loading.Move(7, 15);
            loading.Recycle(row);
            row.Reset();
            frontRow = (null, true);
            Render();
            frontRow = (candidate, true);
            Render();
            Check(loading.Pending && frames.Count == 0 && !candidate.Active,
                "2 回目の描画で未ロードの行を特定したら描画を繰り返さず待つ");
            return onLoad ?? throw new InvalidOperationException("新しい行のロード待ちがない");
        }
        var resume = StartLoading();
        for (int i = 0; i < 6; i++) Render();
        frontRow = (candidate, false);
        resume();
        Check(!candidate.Active && frames.Count == 1, "ロード後の位置を次の描画で再確認する");
        Render();
        Check(candidate.Owner == 7 && !loading.Pending && frames.Count == 0,
            "遅れて表示された同じ行だけに静止中の背景を復元する");
        candidate.Reset();
        foreach (var abandon in new Action[] { () => loading.CheckMove(7, 16), () => loading.Forget(7),
            loading.CancelLoad, () => loading.Recycle(candidate) })
        {
            resume = StartLoading();
            abandon();
            Check(onLoad == null, "移動・退出・ページ交換・行の再利用でロード待ちを解除する");
            resume();
            Check(!loading.HasPosition && !loading.Pending && !candidate.Active && frames.Count == 0,
                "解除済みのロード通知で復元しない");
        }
        foreach (var obstruction in new (RowHover?, bool)[] { default, (replacement, false), (candidate, true) })
        {
            StartLoading()();
            frontRow = obstruction;
            Render();
            Check(!candidate.Active && !replacement.Active && !loading.HasPosition && frames.Count == 0,
                "ロード後に遮蔽・別の行・再度の未確定を検出したら再点灯しない");
        }
        StartLoading()();
        var afterLoad = frames.Single();
        loading.CancelLoad();
        frontRow = (candidate, false);
        afterLoad();
        Check(!candidate.Active && !loading.HasPosition && frames.Count == 0,
            "ロード通知後から描画前までのページ交換でも復元しない");

        // An empty template can receive the transfer before the new data
        // template is installed. No further pointer event is guaranteed.
        bool templateReady = false, painted = false;
        bool? underPointer = true;
        Action? layoutReady = null;
        Action? WaitForTemplate(Action callback)
        {
            if (templateReady) return null;
            Check(layoutReady == null, "同じ行の生成を二重に待たない");
            layoutReady = callback;
            return () => layoutReady = null;
        }
        void FinishLayout()
        {
            templateReady = true;
            var callback = layoutReady ?? throw new InvalidOperationException("行の生成待ちがない");
            layoutReady = null;
            callback();
        }
        var late = new RowHover(active => painted = active && templateReady, _ => false, NextFrame,
            () => underPointer, WaitForTemplate);
        var refresh = new HoverTransfer<int>(NextFrame, _ => (late, false));
        row.Enter(9);
        refresh.Move(9, 10);
        refresh.Recycle(row);
        row.Reset();
        Render();
        Check(late.Active && !painted && frames.Count == 1, "入場と中身の生成が別フレームの場合は一度だけ再確認");
        templateReady = true;
        Render();
        Check(painted && frames.Count == 0 && layoutReady == null, "マウスが静止したまま新しい中身に背景を反映する");
        refresh.Recycle(late);
        late.Reset();
        Render();
        underPointer = false;
        Render();
        Check(!late.Active && !painted && frames.Count == 0, "再確認までにスクロールした行を塗り直さない");

        templateReady = false;
        underPointer = true;
        late.Enter(9);
        late.Rebind();
        Render();
        late.Enter(9);
        late.Rebind();
        Check(late.Active && !painted && layoutReady != null && frames.Count == 0,
            "描画後も空なら生成通知だけを待ち、再移動で描画を繰り返さない");
        FinishLayout();
        Check(late.Active && painted && frames.Count == 0, "さらに遅れて生成された行を静止したまま塗り直す");
        templateReady = false;
        late.Rebind();
        Render();
        underPointer = false;
        FinishLayout();
        Check(!late.Active && !painted, "生成通知までにスクロールした行には背景を戻さない");
        templateReady = false;
        underPointer = true;
        late.Enter(9);
        late.Rebind();
        Render();
        late.Exit(9);
        Check(!late.Active && layoutReady == null, "行を離れたら生成通知を解除する");
        late.Enter(9);
        late.Rebind();
        Render();
        late.Reset();
        Check(!late.Active && layoutReady == null, "行の再利用・破棄でも生成通知を解除する");

        // An empty container can temporarily disappear from hit testing while
        // its template is being replaced. The pointer is still stationary.
        underPointer = false;
        late.Enter(11);
        late.Rebind();
        Render();
        Check(late.Active && layoutReady != null && !painted,
            "生成前の空の行が一度ヒットしなくても、表示確定前にホバーを捨てない");
        underPointer = true;
        FinishLayout();
        Check(late.Active && painted && layoutReady == null,
            "新しい行の生成後に同じ位置で再確認して、移動を待たずに背景を戻す");

        // The provisional surface disappears before its last hit test. No
        // pointer event arrives to cancel the check for the discarded grid.
        underPointer = null;
        late.Rebind();
        Render();
        var provisionalProbe = frames.Single();
        templateReady = painted = false;
        late.Rebind();
        late.Rebind();
        provisionalProbe();
        Render();
        Check(late.Active && !painted && layoutReady != null && frames.Count == 0,
            "静止中に仮の行が入れ替わったら古い判定を破棄して最後の行の生成を一度だけ待つ");
        underPointer = true;
        FinishLayout();
        Check(late.Active && painted && layoutReady == null && frames.Count == 0,
            "再入場なしで最後の行を塗り直し、次の描画に再判定を残さない");
        late.Reset();

        // A virtualized row may report Exit while the previous grid is gone.
        // Its replacement need not exist by the second composition frame.
        var delayedRow = new RowHover(active => painted = active && templateReady,
            done => { queued.Enqueue(done); return true; }, NextFrame, () => underPointer, WaitForTemplate);
        void ExitWhileReplacing()
        {
            templateReady = painted = false;
            underPointer = null;
            delayedRow.Enter(14);
            delayedRow.Rebind();
            delayedRow.Exit(14, () => underPointer);
            queued.Dequeue()();
            Render();
            Render();
            Check(delayedRow.Active && layoutReady != null && frames.Count == 0 && !painted,
                "行の生成中に退出通知が届いても、対象不明なら描画を繰り返さず生成を待つ");
        }
        ExitWhileReplacing();
        underPointer = true;
        FinishLayout();
        Check(delayedRow.Active && painted && frames.Count == 0, "生成が遅れた行でも再入場せずに背景を戻す");
        delayedRow.Reset();
        ExitWhileReplacing();
        underPointer = false;
        FinishLayout();
        Check(!delayedRow.Active && !painted, "生成待ちに移動した場合は古い行を点灯しない");
        ExitWhileReplacing();
        delayedRow.Exit(14);
        Check(!delayedRow.Active && layoutReady == null, "実際の退出では生成待ちも解除する");
        ExitWhileReplacing();
        delayedRow.Exit(14, () => false);
        queued.Dequeue()();
        Render();
        Check(!delayedRow.Active && layoutReady == null, "ほかの要素に覆われたときも生成待ちを解除する");

        // The replacement is visible between the exit probes. Only its
        // parent is hittable until the last frame, with no new pointer input.
        foreach (bool stays in new[] { true, false })
        {
            templateReady = painted = false;
            underPointer = null;
            delayedRow.Enter(14);
            delayedRow.Rebind();
            delayedRow.Exit(14, () => underPointer);
            queued.Dequeue()();
            Render();
            FinishLayout();
            Check(painted && delayedRow.Active && frames.Count == 1,
                "退出判定の途中で新しい行が見えたら、当たり判定より先に背景を戻して退出の再確認だけを残す");
            underPointer = stays;
            Render();
            Check(painted == stays && delayedRow.Active == stays && frames.Count == 0,
                "退出の再確認で同じ行だけを点灯し、別の行なら確実に解除する");
            delayedRow.Reset();
        }

        transitions.Clear();
        row.Enter(15);
        int probes = 0;
        row.Exit(15, () => ++probes < 3 ? null : true);
        queued.Dequeue()();
        Render();
        Check(row.Active && frames.Count == 1, "行の代わりに親だけが描画された間は背景を残す");
        Render();
        Check(row.Active && frames.Count == 0 && probes == 3 && transitions.SequenceEqual([true]),
            "同じ位置に行が戻ったら、接続欄や行内のボタンを明滅させない");
        row.Exit(15, () => null);
        queued.Dequeue()();
        Render();
        Render();
        Check(!row.Active && frames.Count == 0 && transitions.SequenceEqual([true, false]),
            "判定できない位置は一度の再試行で終了し、描画を監視し続けない");
        row.Enter(16);
        row.Exit(16, () => null);
        queued.Dequeue()();
        Render();
        var staleLayout = frames.Single();
        row.Exit(16);
        row.Enter(17);
        staleLayout();
        Check(row.Owner == 17 && frames.Count == 0, "行外へ移った後は古い再描画で次の入力を消さない");
        row.Reset();

        transitions.Clear();
        overItem = null;
        row.Enter(18);
        row.Rebind();
        Render();
        Check(row.Active && transitions.SequenceEqual([true, true]) && frames.Count == 1,
            "行の描画が位置判定より先に完了したら、背景を塗ったまま一度だけ待つ");
        overItem = true;
        Render();
        Check(row.Active && frames.Count == 0 && !transitions.Contains(false),
            "位置判定が追いついたときに再入場なしで背景を保つ");
        overItem = null;
        row.Rebind();
        Render();
        row.Enter(18);
        Render();
        Check(row.Active && frames.Count == 0, "最新の移動を前の再判定で取り消さない");
        row.Rebind();
        Render();
        Render();
        Check(!row.Active && frames.Count == 0 && transitions.Count(value => !value) == 1,
            "一度待っても行が判定できなければ背景と描画の購読を解除する");

        // Another template can replace the provisional surface between a
        // pointer move and the previous layout's last hit test.
        transitions.Clear();
        overItem = null;
        row.Enter(19);
        row.Rebind();
        Render();
        var staleProbe = frames.Single();
        row.Enter(19);
        Check(frames.Count == 0, "再入場で前の行の最終判定だけを取り消す");
        overItem = true;
        row.Rebind();
        staleProbe();
        row.Rebind();
        Check(frames.Count == 1, "古い位置判定が新しい行の再描画を妨げない");
        Render();
        Check(row.Active && transitions.SequenceEqual([true, true, true]) && frames.Count == 0,
            "連続して中身が替わっても次の移動を待たず最後の行に背景を塗る");
        row.Reset();

        // The same popup covers both the old and replacement templates.
        // The render callback for rebind can run before the exit recheck.
        foreach (bool renderFirst in new[] { true, false })
        {
            transitions.Clear();
            repaired = 0;
            overItem = false;
            row.Enter(12);
            row.Rebind();
            int reads = 0;
            row.Exit(12, () => ++reads == 2);
            if (renderFirst) Render();
            queued.Dequeue()();
            Render();
            Check(row.Active && reads == 2 && repaired == 1 && transitions.SequenceEqual([true]) && frames.Count == 0,
                "行の再割り当てが退出の再確認を取り消すと、ポインターが同じ場所でも背景が一瞬で消える");
            row.Rebind();
            row.Exit(12, () => false);
            queued.Dequeue()();
            Render();
            Check(!row.Active && transitions.SequenceEqual([true, false]) && frames.Count == 0,
                "再割り当て後も覆われていれば背景を一度だけ解除する");
        }

        // 260px card minus its inset footer, including the button borders.
        Check(ProjectBrowseModel.CardFooter(238, 0, 90, 35, 13) == (false, false),
            "通常のカードでは導入済みアセットと開くボタンを横一列に置く");
        Check(ProjectBrowseModel.CardFooter(238, 48, 90, 35, 13) == (false, true),
            "履歴があとから追加されても短い見出しで件数を表示できれば一列を維持する");
        Check(ProjectBrowseModel.CardFooter(238, 48, 146, 52, 13) == (true, false),
            "起動中の長いボタンで短い見出しも読めないときは操作を下段へ移し見出しを戻す");
        Check(ProjectBrowseModel.CardFooter(203, 48, 146, 56, 13) == (true, true),
            "さらに狭いカードでは折り返したうえで見出しだけを短くする");
        Check(ProjectBrowseModel.CardFooter(298, 48, 146, 52, 13) == (false, true) &&
            ProjectBrowseModel.CardFooter(297, 48, 146, 52, 13) == (true, false) &&
            ProjectBrowseModel.CardFooter(350, 48, 146, 52, 13) == (false, false),
            "境界では短い見出しが収まる最小幅から一列に戻り、件数や幅に応じて見出しを戻す");

        var avatars = new Dictionary<string, Avatar>
        {
            ["a"] = new() { Id = "a", Name = "アイリス" },
            ["l"] = new() { Id = "l", Name = "ライム" },
            ["same"] = new() { Id = "same", Name = "ライム" }
        };
        var needsEditor = new UnityProject { Id = "add", State = "ok", Name = "same" };
        var east = new UnityProject { Name = "双星", ProjectFolder = @"D:\東館\作業\双星" };
        var west = new UnityProject { Name = "双星", ProjectFolder = "D:/西館/作業/双星/" };
        var hints = ProjectBrowseModel.FolderHints([east, west, needsEditor]);
        Check(hints.Count == 2 && hints[east] == "東館/作業" && hints[west] == "西館/作業",
            "同名の登録だけに区別できる長さの親フォルダーを添える");
        var alsoNeedsEditor = new UnityProject { Id = "second", State = "ok", Name = "same", Kind = "world" };
        Check(ProjectBrowseModel.MissingEditor([
            needsEditor, new() { Id = "existing", State = "ok", BridgeInstalled = true },
            new() { Id = "repair", State = "ok", BridgeNeedsRepair = true },
            new() { Id = "missing", State = "missing" }, new() { State = "ok" }, alsoNeedsEditor
        ]).SequenceEqual([needsEditor, alsoNeedsEditor]), "only valid visible projects without a bridge are offered");
        static System.Text.Json.JsonElement PlanRow(string id, string action = "add") =>
            System.Text.Json.JsonElement.Parse($$"""{"id":"{{id}}","action":"{{action}}"}""");
        var plan = new[] { PlanRow("extra"), PlanRow("add"), PlanRow("second"), PlanRow("other", "repair") };
        Check(ProjectBrowseModel.EditorAdditions(plan, ["second"]).Single().Text("id") == "second" &&
            ProjectBrowseModel.EditorAdditions(plan, ["add", "second"]).Length == 2,
            "a refreshed editor plan never includes a newly discovered project in the selection");
        Check(ProjectBrowseModel.EditorAdditions(plan, ["add", "other"]).Length == 0 &&
            ProjectBrowseModel.EditorAdditions(plan, ["add", "lost"]).Length == 0 &&
            ProjectBrowseModel.EditorAdditions(plan, ["add", "add"]).Length == 0 &&
            ProjectBrowseModel.EditorAdditions([PlanRow("add"), PlanRow("add")], ["add", "second"]).Length == 0 &&
            ProjectBrowseModel.EditorAdditions([PlanRow("add", "skip")], ["add"]).Length == 0,
            "a changed, unresolvable or duplicate target stops the entire addition");

        var linked = new UnityProject
        {
            Id = "p1", Name = "Sky 2", ProjectFolder = @"D:\VRC\制作/花", Version = "2022.3.22f1",
            AvatarIds = ["l", "a"], Running = "open", Modified = 10
        };
        string index = ProjectBrowseModel.Index(linked, avatars);
        bool Matches(string query) => new LibrarySearch(query).Terms.All(index.Contains);
        Check(Matches("ＳＫＹ　らいむ ｱｲﾘｽ D:/VRC/制作/花") && Matches(@"Unity 22F1 D:\vrc\制作\花") &&
            Matches(@"VRC\制作/花") && !Matches("空の部屋"), "名前・全関連アバター・パスの両区切り・Unity 版を検索する");

        var recent = new UnityProject { Id = "p2", Name = "Sky 10", AvatarIds = ["l"], Running = "maybe", Modified = 90 };
        var other = new UnityProject { Id = "p3", Name = "作業", AvatarIds = ["a"], Running = "open", Modified = 20 };
        var world = new UnityProject { Id = "w", Name = "海", Kind = "world", AvatarIds = ["a"], Modified = 50 };
        var free = new UnityProject { Id = "p4", Name = "共有", Running = "closed" };
        UnityProject[] projects = [free, linked, recent, world, other];
        ProjectBrowseModel.Group[] Groups(UnityProject[] rows, bool byAvatar = false, bool hasDates = true) =>
            ProjectBrowseModel.Groups(rows, avatars, byAvatar, hasDates);

        var opened = Groups(projects);
        Check(opened.Length == 2 && opened[0].Title == "いま開いているプロジェクト" &&
            opened[0].Items.SequenceEqual([other, linked]) && opened[1].Title == "そのほかのプロジェクト" &&
            opened[1].Items.SequenceEqual([recent, world, free]), "起動を確認できたものだけ先頭へ分け、各組は更新順");
        Check(Groups([recent, free]) is [{ Title: "", Items.Length: 2 }] &&
            Groups([linked]) is [{ Title: "いま開いているプロジェクト", Items.Length: 1 }] &&
            Groups([]).Length == 0 && Groups([], true).Length == 0, "単独の組と空一覧の見出し");
        var grouped = Groups(projects, byAvatar: true);
        Check(grouped.Select(g => g.Title).SequenceEqual(["アイリス", "ライム", "アバター未設定", "ワールド"]) &&
            grouped[0].Items.SequenceEqual([other]) && grouped[1].Items.SequenceEqual([recent, linked]) &&
            grouped[2].Items.Single() == free && grouped[3].Items.Single() == world,
            "ワールドを優先して分類し、複数の関連先があれば先頭だけでまとめる。各組の更新順は維持する");
        var same = new UnityProject { Id = "p5", AvatarIds = ["same"] };
        Check(Groups([same, recent], true) is [{ Title: "ライム" }, { Title: "ライム" }] &&
            Groups([new() { AvatarIds = ["removed"] }], true).Single().Title == "登録のないアバター",
            "同じ表示名の別アバターを混ぜず、削除済みも表示できる");

        var two = new UnityProject { Name = "素材2" };
        var ten = new UnityProject { Name = "素材10" };
        var tied = new UnityProject { Name = "素材10" };
        var bmp = new UnityProject { Name = "\uE000" };
        var supplementary = new UnityProject { Name = "🍀" };
        Check(Groups([two, ten, tied, supplementary, bmp]).Single().Items.SequenceEqual([ten, tied, two, bmp, supplementary]),
            "更新日時が同じときは Rust の文字列順。名前まで一致したら元の順を保持する");
        Check(Groups([ten, two], hasDates: false).Single().Items.SequenceEqual([two, ten]),
            "更新日時がないコピーの名前順では 2 を 10 より先にする");

        int column = -1;
        int Move(int index, int delta) => ProjectBrowseModel.Vertical([0, 3, 4, 7], 9, index, delta, ref column);
        Check(Move(2, 1) == 3 && Move(3, 1) == 6 && Move(6, 1) == 8 && Move(8, -1) == 6 &&
            Move(8, 1) == -1 && Move(2, -1) == -1, "末尾が短いグループをまたぐ上下移動では元の列を保つ");
        var now = new DateTimeOffset(2026, 5, 4, 0, 10, 0, TimeSpan.FromHours(9));
        string Label(long elapsed) => ProjectBrowseModel.ModifiedLabel(now.ToUnixTimeSeconds() - elapsed, now);
        Check(Label(-1) == "今日" && Label(86399) == "今日" && Label(86400) == "昨日" &&
            Label(2 * 86400) == "2 日前" && Label(30 * 86400 - 1) == "29 日前" &&
            Label(30 * 86400) == "2026/4/4", "深夜をまたいでも満 24 時間ごとに数え、30 日前から現地日付");
        Check(ProjectBrowseModel.ModifiedLabel(0, now) == "" && ProjectBrowseModel.ModifiedLabel(-1, now) == "" &&
            ProjectBrowseModel.ModifiedLabel(long.MaxValue, now) == "", "更新日が不明か範囲外なら空欄");
    }
}
