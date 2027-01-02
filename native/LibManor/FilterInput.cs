using System;

namespace LibManor;

// A partial IME candidate may match no rows. Publishing it would permanently
// remove checked items and the Shift anchor before the user can cancel.
internal sealed class FilterInput(string initial)
{
    internal string Text { get; private set; } = initial;
    internal bool Composing { get; private set; }
    internal event Action<string>? Changed;

    internal void Begin() => Composing = true;

    internal void Edit(string text)
    {
        if (Composing || Text == text) return;
        Text = text;
        Changed?.Invoke(text);
    }

    internal void End(string text)
    {
        if (!Composing) return;
        Composing = false;
        Edit(text);
    }

    // Restore the page's own query without filtering twice. A late end event
    // from the previous page must not be applied to the new page.
    internal void Restore(string text)
    {
        Composing = false;
        Text = text;
    }
}
