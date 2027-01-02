using System;
using System.Text.Json;

namespace LibManor;

// The index is only stable for the lifetime of the running engine. Never
// derive a destination from the project name or from the current row order.
internal sealed class SyncNoticeFocus(string? sessionId, long index, bool conflict)
{
    private bool reviewPending = conflict;

    internal bool TryFocus(JsonElement session, JsonElement[] statuses, out bool review)
    {
        bool pending = reviewPending;
        reviewPending = false;
        review = false;
        if (string.IsNullOrEmpty(sessionId) || index < 0 || !session.Flag("active") ||
            !session.Flag("readable") || session.Flag("changed") || session.Text("revision") == "" ||
            session.Text("noticeSession") != sessionId) return false;

        int found = -1;
        for (int i = 0; i < statuses.Length; i++)
        {
            var row = statuses[i];
            if (row.ValueKind != JsonValueKind.Object || !row.TryGetProperty("targetIndex", out var field) ||
                field.ValueKind != JsonValueKind.Number || !field.TryGetInt64(out long value) || value != index) continue;
            if (found >= 0) return false;
            found = i;
        }
        if (found < 0) return false;
        var target = statuses[found];
        Array.Copy(statuses, 0, statuses, 1, found);
        statuses[0] = target;
        review = pending && target.Flag("conflict");
        return true;
    }
}
