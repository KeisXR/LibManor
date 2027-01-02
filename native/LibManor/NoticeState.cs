using System;
using System.Collections.Generic;

namespace LibManor;

// Mirrors src/notice.ts. The visible clock pauses, but a displaced action
// has an absolute expiry so an old undo cannot acquire a fresh seven seconds.
[Flags]
internal enum NoticeHold { None = 0, Hover = 1, Focus = 2, Inactive = 4 }

internal sealed class NoticeClock
{
    internal const int Normal = 3000, WithAction = 7000, ResumeMinimum = 1500, PinAfter = 1000;
    private long since, remaining, hoverSince;
    private NoticeHold holds;
    internal bool Pinned { get; private set; }
    internal bool Running => !Pinned && holds == NoticeHold.None;
    internal long Duration { get; }

    internal NoticeClock(long now, long duration, NoticeHold initial)
    {
        since = hoverSince = now;
        Duration = remaining = duration;
        holds = initial;
    }

    internal long Remaining(long now) => Running
        ? Math.Max(0, remaining - Math.Max(0, now - since)) : remaining;

    internal void Update(long now, NoticeHold next)
    {
        if (Pinned) return;
        if ((holds & NoticeHold.Hover) != 0 && now - hoverSince >= PinAfter)
        {
            Pinned = true;
            return;
        }
        if (holds == next) return;
        if (Running) remaining = Remaining(now);
        if ((next & NoticeHold.Hover) != 0 && (holds & NoticeHold.Hover) == 0) hoverSince = now;
        holds = next;
        if (Running)
        {
            remaining = Math.Max(ResumeMinimum, remaining);
            since = now;
        }
    }
}

internal sealed record PendingNotice<T>(string Message, T Value, long? Expires = null)
{
    internal bool Valid(long now) => !Expires.HasValue || Expires.Value - now >= NoticeClock.ResumeMinimum;
}

internal sealed class NoticeQueue<T>(int limit)
{
    private readonly List<PendingNotice<T>> items = [];
    internal bool HasExpiringItems => items.Exists(item => item.Expires.HasValue);
    internal void Clear() => items.Clear();
    internal void Remove(string message) => items.RemoveAll(item => item.Message == message);
    internal void RemoveWhere(Predicate<T> match) => items.RemoveAll(item => match(item.Value));
    internal int Count(long now)
    {
        items.RemoveAll(item => !item.Valid(now));
        return items.Count;
    }
    internal void Save(PendingNotice<T>? current, string? incoming, long now)
    {
        if (incoming != null) Remove(incoming);
        if (current == null || current.Message == incoming || !current.Valid(now)) return;
        Remove(current.Message);
        items.Insert(0, current);
        if (items.Count > limit) items.RemoveAt(limit);
    }
    internal PendingNotice<T>? Take(long now)
    {
        if (Count(now) == 0) return null;
        var result = items[0];
        items.RemoveAt(0);
        return result;
    }
}
