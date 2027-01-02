using System.Collections.Generic;

namespace LibManor;

// Only navigation state. The log, product names and permission to undo
// must be read again from the current library on each visit.
internal sealed class ClassificationView
{
    internal string Query { get; private set; } = "";
    internal bool Exact { get; private set; }
    internal int Offset { get; private set; }
    internal int Rendered;
    internal double Scroll;
    internal long? ReturnEntry;
    internal bool ReturnToFilter;
    internal Dictionary<long, int> Expanded { get; private set; } = new();

    internal static ClassificationView Product(string id) => new() { Query = id, Exact = true };

    internal ClassificationView Snapshot()
    {
        var copy = (ClassificationView)MemberwiseClone();
        copy.Expanded = new(Expanded);
        return copy;
    }

    internal void Edit(string text)
    {
        Query = text;
        Exact = false;
        Rendered = 0;
        Scroll = 0;
        ReturnEntry = null;
    }

    internal void Move(int start)
    {
        Offset = start;
        Expanded.Clear();
        Scroll = 0;
        ReturnEntry = null;
    }

    internal bool Includes(string id) => !Exact || Query == id;
}
