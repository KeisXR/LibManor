using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Linq;

namespace LibManor;

// A row owns one-time thumbnail bindings and live remote-file subscriptions.
// Sharing a product ID does not make these transferable to a new library.
internal sealed class ExplorerRows<T> : ObservableCollection<T>
{
    private readonly LibraryState library;
    private readonly DesktopHost? host;
    private readonly bool adultImages, remote, worlds;
    private readonly Asset[] products;
    private readonly string linkId;

    internal ExplorerRows(Workspace workspace, DesktopHost? owner, Func<Asset, ExplorerEntry[], T> create)
        : base(workspace.Visible.Select(item => create(item, ExplorerEntry.From(workspace.MatchFor(item)))))
    {
        library = workspace.State;
        host = owner;
        adultImages = library.ShowAdultImages;
        remote = library.RemoteConfigured;
        worlds = workspace.IsWorld;
        linkId = workspace.LinkId;
        products = workspace.Visible;
    }

    // The caller also verifies that this collection is still bound to the
    // active list. A changed order, host, or presentation requires a new one.
    internal bool TryRefresh(Workspace workspace, DesktopHost? owner,
        Func<T, ExplorerEntry[]> entries, Func<Asset, ExplorerEntry[], T> create)
    {
        if (library != workspace.State || host != owner || adultImages != library.ShowAdultImages ||
            remote != library.RemoteConfigured || worlds != workspace.IsWorld || linkId != workspace.LinkId ||
            Count != products.Length || !products.SequenceEqual(workspace.Visible, ReferenceEqualityComparer.Instance)) return false;

        for (int i = 0; i < products.Length; i++)
        {
            var item = products[i];
            var next = ExplorerEntry.From(workspace.MatchFor(item));
            if (!next.AsSpan().SequenceEqual(entries(this[i]))) this[i] = create(item, next);
        }
        return true;
    }
}
