using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.UI.Text;

namespace LibManor;

// Each link follows its own native button state, including after recycling.
public sealed class AvatarLinkDecoration : IValueConverter
{
    public object Convert(object value, Type targetType, object parameter, string language) =>
        value is true ? TextDecorations.Underline : TextDecorations.None;

    public object ConvertBack(object value, Type targetType, object parameter, string language) =>
        throw new NotSupportedException();
}

// One set of width notifications per explorer. Virtualized rows subscribe
// only while realized. Resizing must not recreate their bitmap sources.
public sealed partial class ExplorerColumns : INotifyPropertyChanged
{
    private ExplorerMeasure current;
    public double Shop => current.Shop;
    public double Target => current.Target;
    public double Status => current.Status;
    private bool editing;
    public double Actions => current.ActionWidth(editing);
    public double CardWidth => current.CardWidth;
    internal int Columns => current.Columns;
    public double ArtHeight => current.ArtHeight;
    public Visibility ShowTarget => Target > 0 ? Visibility.Visible : Visibility.Collapsed;
    public Visibility ShowShop => Shop > 0 ? Visibility.Visible : Visibility.Collapsed;
    public Visibility InlineShop => Shop == 0 ? Visibility.Visible : Visibility.Collapsed;
    public event PropertyChangedEventHandler? PropertyChanged;

    internal void SetEditing(bool value)
    {
        if (value == editing) return;
        editing = value;
        PropertyChanged?.Invoke(this, new(nameof(Actions)));
    }

    internal void Apply(ExplorerMeasure value)
    {
        if (value == current) return;
        current = value;
        PropertyChanged?.Invoke(this, new(string.Empty));
    }
}

public sealed partial class AssetRow(Asset item, bool grid, ExplorerColumns columns, bool live, bool remoteConfigured = true) : INotifyPropertyChanged
{
    public Asset Item { get; } = item;
    public Visibility LinkCue { get; init; } = Visibility.Collapsed;
    internal LibrarySearch.Product? SearchMatch { get; init; }
    private readonly ExplorerEntry[] entries = [];
    internal ExplorerEntry[] Entries
    {
        get => entries;
        init
        {
            entries = value;
            DirectMatch = ExplorerEntry.SoleLocalUnity(Item, value, MainPage.UnityMenuName, remoteConfigured)
                ?? ExplorerEntry.SoleSavedEdition(value, MainPage.UnityMenuName)
                ?? (live && value.Length == 0 ? ExplorerEntry.SoleProductEdition(Item, MainPage.UnityMenuName, remoteConfigured) : null);
            ChooseEdition = value is [var single] && MainPage.UnityMenuName(single.Name) && single.SavedEditions().Length > 1;
        }
    }
    internal AssetFile? DirectMatch { get; private set; }
    internal bool RequiresMissingHint { get; private set; }
    internal bool ChooseEdition { get; private init; }
    private ExplorerEntry? Single => Entries is [var entry] ? entry : null;
    private bool Saved => Entries.Length == 0 ? Item.Saved : Single?.Saved == true;
    private bool LocalUnity { get; } = ExplorerEntry.SavedUnity(item, MainPage.UnityMenuName);
    private bool choicesRead;
    private ExplorerLabels.UnityChoices? choices;
    private bool matchesRead;
    private ExplorerLabels.UnityChoices? matches;
    private ExplorerLabels.UnityChoices? MatchedChoices
    {
        get
        {
            if (!live || DirectMatch != null || !ChooseEdition && Entries.Length < 2) return null;
            if (!matchesRead)
            {
                matches = ExplorerLabels.MatchedUnityChoices(Item, Entries, MainPage.UnityMenuName);
                matchesRead = true;
            }
            return matches;
        }
    }
    private ExplorerLabels.UnityChoices? SavedChoices
    {
        get
        {
            if (!live || !LocalUnity || SearchMatch != null || Entries.Length != 0 || DirectMatch != null ||
                remote is "unity" or "pending" or "offline") return null;
            if (!choicesRead)
            {
                choices = ExplorerLabels.SavedUnityChoices(Item, MainPage.UnityMenuName, remoteConfigured);
                choicesRead = true;
            }
            return choices;
        }
    }
    internal ExplorerLabels.UnityChoices? RowMenuChoices => SavedChoices ?? MatchedChoices;
    private string[]? remoteFilter;
    internal string[] RemoteFilter => remoteFilter ??= ExplorerEntry.RemoteNames(Item, Entries, MainPage.UnityMenuName);
    internal bool ProbeRemote => RemoteFilter.Length > 0 || Entries.Length == 0 && Item.Missing;
    private ExplorerLabels.LocalShortcut? localShortcut;
    private ExplorerLabels.LocalShortcut LocalPreview
    {
        get
        {
            if (!live || !remoteConfigured || !LocalUnity || SearchMatch != null || Entries.Length != 0 ||
                RemoteFilter.Length == 0) return default;
            localShortcut ??= ExplorerLabels.LocalShortcut.Read(Item, MainPage.UnityMenuName);
            return localShortcut.Value.ForStatus(remote);
        }
    }
    internal AssetFile? LocalOnlyFile => LocalPreview.File;
    internal ExplorerLabels.UnityChoices? LocalOnlyChoices => LocalPreview.Choices;
    private bool LocalButton => LocalOnlyFile != null || LocalOnlyChoices != null;
    private static string LocalLabel(AssetFile file) => InspectionDisplay.Label((file.Name + "　" + file.Variation).TrimEnd());
    public Visibility ShowMatch => Entries.Length == 0 && DirectMatch == null && !LocalButton ? Visibility.Collapsed : Visibility.Visible;
    public string MatchCaption => LocalOnlyFile is { } local ? "手元　" + LocalLabel(local) :
        LocalOnlyChoices is { } options ? $"手元の候補 {options.Count:N0} 件" : ExplorerLabels.Caption(Item, Entries, DirectMatch);
    public string TitleHint => ExplorerLabels.Hint(Item, Entries);
    public string Shop => ExplorerLabels.Shop(Item);
    public string InlineShop => Item.Coverage?.Generic == true ? Shop + " ・ 汎用" : Shop;
    // Badges can leave just one subtitle line. Keep the edition beside its file.
    public string TileSubtitle => ShowMatch == Visibility.Collapsed ? Shop : MatchCaption + "　" + Shop;
    public string PreviewHint => Item.Title + " の詳細を開く";
    public Visibility ShowPreview => SearchMatch == null ? Visibility.Collapsed : Visibility.Visible;
    private string remote = "";
    internal bool CanUnity => Entries.Length > 1 ? DirectMatch != null : (Entries.Length == 0 ? LocalUnity :
        Single is { Saved: true } entry && MainPage.UnityMenuName(entry.Name)) || remote == "unity";
    public bool CanCheckFiles => live;
    internal FileEdition? PendingLocalCheck { get; private set; }
    internal void SetLocalCheck(FileEdition? edition)
    {
        if (PendingLocalCheck == edition) return;
        PendingLocalCheck = edition;
        PropertyChanged?.Invoke(this, new(nameof(Status)));
        PropertyChanged?.Invoke(this, new(nameof(StatusHint)));
        PropertyChanged?.Invoke(this, new(nameof(StatusBrush)));
        PropertyChanged?.Invoke(this, new(nameof(FileCaption)));
        PropertyChanged?.Invoke(this, new(nameof(FileHint)));
    }
    public Visibility StatusArrow => live ? Visibility.Visible : Visibility.Collapsed;
    private string transfer = "", transferHint = "";
    internal bool HasTransfer => transfer.Length > 0;
    internal void SetTransfer(string label, string hint)
    {
        if (transfer == label && transferHint == hint) return;
        bool changed = transfer != label;
        (transfer, transferHint) = (label, hint);
        if (changed)
        {
            PropertyChanged?.Invoke(this, new(nameof(Status)));
            PropertyChanged?.Invoke(this, new(nameof(StatusBrush)));
        }
        PropertyChanged?.Invoke(this, new(nameof(StatusHint)));
    }
    public string StatusHint => HasTransfer ? transferHint : live ? Item.Title + " の" + (Entries.Length > 0 ? "一致した" : "") +
        "配布ファイルと保存状態を確認　" + Status : Status;
    internal bool RemoteRetry => remote == "offline" && (Entries.Length == 0 ? !LocalUnity : Single?.Probe == true);
    public Visibility ShowFiles => live && (Entries.Length > 0 || CanUnity || RemoteRetry || remote == "remote")
        ? Visibility.Visible : Visibility.Collapsed;
    public double ListShortcutSize => LocalButton ? 11 : 12;
    public Thickness ListShortcutPadding => new(LocalButton ? 1 : 4, 0, LocalButton ? 1 : 4, 0);
    public string FileCaption => PendingLocalCheck != null ? "再確認" :
        SavedChoices is { } saved ? saved.Caption :
        MatchedChoices is { } matched ? matched.Caption :
        LocalOnlyFile != null ? "手元→Unity" :
        LocalOnlyChoices != null ? "手元→Unity ›" :
        ChooseEdition ? "版を選択" : DirectMatch?.IsEdition == true ? "Unityで開く" :
        Entries.Length > 1 && DirectMatch == null ? "選択…" : Single?.Folder == true ? "開く" :
        Single?.Ambiguous == true ? "版を確認" : RemoteRetry ? "再試行" : !CanUnity ? "ファイル" : "Unityで開く";
    public string FileHint => PendingLocalCheck is { } check ? (check.Variation + "　" + check.Name).Trim() + "の登録先を再確認" :
        SavedChoices is { } saved ? saved.Hint :
        MatchedChoices is { } matched ? matched.Hint :
        LocalOnlyFile is { } local ? $"{Item.Title}　手元の {LocalLabel(local)} をUnityで開く（リモートは確認しません）" :
        LocalOnlyChoices is { } options ? options.Hint + "\n手元のみ（リモートは確認しません）" :
        ChooseEdition ? Single!.Name + "の保存済みの版を選んでUnityで開く" :
        DirectMatch is { IsEdition: true } exact ? exact.Variation + "　" + exact.Name + "をUnityで開く" :
        DirectMatch is { } file ? file.Name + "をUnityで開く" :
        Single is { Edition: not null } edition ? edition.Label + (CanUnity ? "をUnityで開く" : "の配布ファイルを確認") :
        Entries.Length > 1 ? $"{Item.Title}に一致した {Entries.Length} 件から選択" :
        Single?.Folder == true ? Single.Name + "をファイルタブで見る" :
        Single?.Ambiguous == true ? Single.Name + "の版を確認" :
        Entries.Length == 0 && LocalUnity && remote == "unity" ? Item.Title + "のローカル・リモートから選んでUnityで開く" :
        Entries.Length == 0 && LocalUnity && remote is "pending" or "offline" ? Item.Title + "の保存先を確認してUnityで開く" :
        (Single?.Name ?? Item.Title) + (RemoteRetry ? "のリモートを再確認" :
        !CanUnity ? "の配布ファイルを確認" : "をUnityで開く");
    internal void SetRemote(string status, bool confirmedMissing)
    {
        if (!ProbeRemote || remote == status && RequiresMissingHint == confirmedMissing) return;
        var before = (Status, ShowFiles, FileCaption, FileHint, DirectMatch, LocalOnlyFile, LocalOnlyChoices, LocalButton);
        remote = status;
        if (Entries.Length == 0 && live && remoteConfigured)
        {
            DirectMatch = confirmedMissing
                ? ExplorerEntry.SoleProductEdition(Item, MainPage.UnityMenuName, remoteConfigured, confirmedMissing: true)
                : null;
            RequiresMissingHint = DirectMatch != null;
        }
        if (Entries.Length > 1 && remoteConfigured)
        {
            DirectMatch = confirmedMissing
                ? ExplorerEntry.SoleLocalUnity(Item, Entries, MainPage.UnityMenuName, confirmedMissing: true)
                : null;
            RequiresMissingHint = DirectMatch != null;
        }
        if (before.LocalButton != LocalButton)
        {
            PropertyChanged?.Invoke(this, new(nameof(ListShortcutSize)));
            PropertyChanged?.Invoke(this, new(nameof(ListShortcutPadding)));
        }
        if (before.DirectMatch != DirectMatch || before.LocalOnlyFile != LocalOnlyFile || before.LocalOnlyChoices != LocalOnlyChoices)
        {
            PropertyChanged?.Invoke(this, new(nameof(ShowMatch)));
            PropertyChanged?.Invoke(this, new(nameof(MatchCaption)));
            PropertyChanged?.Invoke(this, new(nameof(TileSubtitle)));
        }
        if (before.Status != Status)
        {
            PropertyChanged?.Invoke(this, new(nameof(Status)));
            PropertyChanged?.Invoke(this, new(nameof(StatusHint)));
        }
        if (before.ShowFiles != ShowFiles) PropertyChanged?.Invoke(this, new(nameof(ShowFiles)));
        if (before.FileCaption != FileCaption) PropertyChanged?.Invoke(this, new(nameof(FileCaption)));
        if (before.FileHint != FileHint) PropertyChanged?.Invoke(this, new(nameof(FileHint)));
    }
    public ExplorerColumns Columns { get; } = columns;
    public override string ToString() => Item.Title;
    public string Status => HasTransfer ? transfer : PendingLocalCheck != null ? "要再確認" :
        Entries.Length > 1 ? $"{Entries.Length}件一致" :
        Single is { Ambiguous: true } ambiguous ? ExplorerLabels.AmbiguousStatus(Item, ambiguous) :
        Entries.Length == 0 && Item.Updated ? "更新あり" :
        Entries.Length == 0 && Item.Saved ? Item.Status : remote switch
    {
        "remote" when Single != null => Single.Status,
        "remote" or "unity" => "リモートのみ",
        "offline" => "確認できず",
        "pending" => "確認中…",
        _ => Single?.Status ?? Item.Status
    };
    public bool HasTarget => Item.AvatarKeys.Length > 0 && Item.Coverage is not { Generic: true } and not { Unset.Length: > 0 };
    public string TargetHint => string.Join("、", Item.TargetLabels);
    public string Target => Item.TargetLabels.FirstOrDefault() ?? "—";
    public Visibility MoreTargets => HasTarget && Item.AvatarKeys.Length > 1 ? Visibility.Visible : Visibility.Collapsed;
    public string MoreTargetCount => MoreTargets == Visibility.Visible ? $"+{Item.AvatarKeys.Length - 1}" : "";
    public string MoreTargetHint => MoreTargets == Visibility.Visible
        ? $"{Item.Title} のほかの対応アバターを表示（{Item.AvatarKeys.Length - 1} 件）" : "";
    public Brush StatusBrush => (Brush)Application.Current.Resources[HasTransfer ? "LibManorIndicator" :
        Saved && PendingLocalCheck == null ? "GoodBrush" : "MutedBrush"];
    public Visibility ShowQuick { get; private set; } = Visibility.Collapsed;
    public string QuickHint { get; private set; } = "";
    public string QuickGlyph { get; private set; } = "\uE710";
    internal void SetEditor(string? name, bool included)
    {
        var hint = name == null ? "" : included ? $"{Item.Title}を「{name}」から外す" : $"{Item.Title}を「{name}」に追加";
        if (QuickHint == hint) return;
        ShowQuick = name == null ? Visibility.Collapsed : Visibility.Visible;
        QuickHint = hint;
        QuickGlyph = included ? "\uE73E" : "\uE710";
        PropertyChanged?.Invoke(this, new(nameof(ShowQuick)));
        PropertyChanged?.Invoke(this, new(nameof(QuickHint)));
        PropertyChanged?.Invoke(this, new(nameof(QuickGlyph)));
    }
    public UIElement Art => grid ? Artwork(Item, 0) : Artwork(Item, 42);
    // Only realized containers build a heading. A short title shares its line
    // with the marks. On a tile, reserve the second line for marks if needed.
    public UIElement Heading
    {
        get
        {
            var marks = ExplorerLabels.Marks(Item).ToArray();
            var title = new TextBlock
            {
                Text = Item.Title, FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, FontSize = 13,
                TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.CharacterEllipsis,
                MaxLines = grid && marks.Length > 0 ? 1 : 2
            };
            if (marks.Length == 0) return title;
            var strip = new CommandStrip { Spacing = 3 };
            strip.Children.Add(title);
            // Keep the adult marker readable even when the other labels have
            // to be elided. Let the title tooltip expose the complete set.
            var badges = new Grid { ColumnSpacing = 3 };
            badges.ColumnDefinitions.Add(new() { Width = new(1, GridUnitType.Star) });
            badges.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
            void Badge(string text, bool adult)
            {
                var label = new TextBlock { Text = text, FontSize = 11, TextTrimming = TextTrimming.CharacterEllipsis,
                    FontWeight = Microsoft.UI.Text.FontWeights.Medium };
                var chip = new Border
                {
                    Child = label, CornerRadius = new(4), Padding = new(5, 0, 5, 0),
                    Background = (Brush)Application.Current.Resources["ControlFillColorSecondaryBrush"]
                };
                if (adult)
                {
                    if (Application.Current.Resources.TryGetValue("SystemFillColorCriticalBrush", out var critical)
                        && critical is Brush brush) label.Foreground = brush;
                    Grid.SetColumn(chip, 1);
                }
                badges.Children.Add(chip);
            }
            var ordinary = string.Join("　", marks.Where(m => m != "R-18"));
            if (ordinary.Length > 0) Badge(ordinary, false);
            if (Item.IsAdult) Badge("R-18", true);
            strip.Children.Add(badges);
            return strip;
        }
    }
    public static UIElement Artwork(Asset item, int size, string? initial = null)
    {
        if (item.Thumbnail is { } path && Uri.TryCreate(path, UriKind.Absolute, out var uri)
            && uri.IsFile && !uri.IsUnc)
        {
            var image = new Image { Stretch = Stretch.UniformToFill };
            if (size > 0) image.Width = image.Height = size;
            var container = new Border { Child = image, CornerRadius = new CornerRadius(5) };
            image.ImageFailed += (_, _) => container.Child = Placeholder(item, size, initial);
            image.Source = new BitmapImage { DecodePixelWidth = size > 0 ? size * 2 : 480, UriSource = uri };
            return container;
        }
        return Placeholder(item, size, initial);
    }

    private static Border Placeholder(Asset item, int size, string? initial) => new()
    {
        Width = size == 0 ? double.NaN : size, Height = size == 0 ? double.NaN : size, CornerRadius = new(5),
        Background = (Brush)Application.Current.Resources["ArtworkBrush"],
        Child = new TextBlock
        {
            Text = initial ?? ExplorerLabels.ArtworkInitial(item.Title),
            FontWeight = Microsoft.UI.Text.FontWeights.Medium,
            FontSize = size == 0 ? 18 : Math.Clamp(size * .36, 14, 42),
            Foreground = (Brush)Application.Current.Resources["MutedBrush"],
            HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center
        }
    };

    public bool Checked { get; private set; }
    public Visibility Indicator => Checked ? Visibility.Visible : Visibility.Collapsed;
    public event PropertyChangedEventHandler? PropertyChanged;
    public void Mark(bool value)
    {
        if (Checked == value) return;
        Checked = value;
        PropertyChanged?.Invoke(this, new(nameof(Checked)));
        PropertyChanged?.Invoke(this, new(nameof(Indicator)));
    }
}
