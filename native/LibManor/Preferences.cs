using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace LibManor;

internal sealed class Preferences
{
    private List<string>? avatars;
    public List<string> Avatars { get => avatars ??= []; set => avatars = value; }
    internal void SeedAvatars(IEnumerable<string> fallback) => avatars ??= [.. fallback];
    public List<string> Projects { get; set; } = [];
    public bool ProjectCards { get; set; }
    public int AvatarHeroHeight { get; set; } = 320;
    public bool AvatarFilesExpanded { get; set; } = true;
    public bool AvatarItemsExpanded { get; set; } = true;
    public bool ReduceMotion { get; set; }
    public bool BackgroundMode { get; set; }
    public bool ProjectSyncCloseTold { get; set; }
    public bool CheckTrialOnStartup { get; set; } = true;
    public string? DismissedTrialBuild { get; set; }
    public SetupFlow? PendingSetup { get; set; }
    public bool WindowsAvHintSeen { get; set; }
    public string[] Recent { get; set; } = [];
    public string? LastSet { get; set; }
    public string? LastSetFolder { get; set; }
    public bool LastWorld { get; set; }
    public bool WorldManagement { get; set; }
    public string[] Selection { get; set; } = [];
    public AssetSort Sort { get; set; }
    public double PanelWidth { get; set; } = 300;
    public bool PanelOpen { get; set; }
    public string[] PanelTabs { get; set; } = ["Preview"];
    public string LastTab { get; set; } = "Preview";
    public bool RailClosed { get; set; }
    public bool GenreClosed { get; set; }
    public bool Grid { get; set; }
    public bool SetList { get; set; }
    public bool AutoShow { get; set; } = true;
    public double Sidebar { get; set; } = 212;
    public double Genres { get; set; } = 200;

    internal void SeedLayout(InitialLayout layout)
    {
        Sidebar = layout.Sidebar ?? Sidebar;
        RailClosed = layout.RailClosed ?? RailClosed;
        Genres = layout.Genres ?? Genres;
        GenreClosed = layout.GenreClosed ?? GenreClosed;
        ProjectCards = layout.ProjectCards ?? ProjectCards;
        PanelOpen = layout.PanelOpen ?? PanelOpen;
        PanelWidth = layout.PanelWidth ?? PanelWidth;
        AvatarHeroHeight = layout.AvatarHero switch { "large" => 400, "off" => 0, _ => AvatarHeroHeight };
        if (layout.Panel is not { Tabs: { } tabs } panel) return;
        // Rust filters session tabs and remaps the active index before transfer.
        PanelTabs = tabs.Select(kind => kind switch
        {
            "preview" => "Preview", "files" => "Files", "sets" => "Sets", _ => null
        }).OfType<string>().ToArray();
        LastTab = PanelTabs.ElementAtOrDefault(panel.Active) ?? PanelTabs.FirstOrDefault() ?? "Preview";
    }
}

[JsonSerializable(typeof(Preferences))]
internal partial class PreferenceJson : JsonSerializerContext { }

public sealed partial class MainPage
{
    private Preferences prefs = new();
    private string PreferencePath => client.Host != null ? Path.Combine(Path.GetDirectoryName(client.DatabasePath)!, "uno-live.ui.json") : Path.ChangeExtension(client.DatabasePath, "ui.json");

    private void LoadPreferences()
    {
        RestoreDownloads();
        prefs = new();
        try
        {
            if (File.Exists(PreferencePath))
                prefs = JsonSerializer.Deserialize(File.ReadAllText(PreferencePath), PreferenceJson.Default.Preferences) ?? new();
            else if (workspace.State.InitialLayout is { } layout)
                prefs.SeedLayout(layout);
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException)
        {
            LiveMessage("表示設定を読めなかったため、初期設定を使います。", Microsoft.UI.Xaml.Controls.InfoBarSeverity.Warning);
        }
        // Older settings without this field inherit the DB order. An explicit
        // empty list means the user removed every pin.
        prefs.SeedAvatars(workspace.State.SidebarAvatars);
        prefs.Projects ??= [];
        prefs.Projects = prefs.Projects.Where(id => !string.IsNullOrWhiteSpace(id)).Distinct(StringComparer.Ordinal).ToList();
        railClosed = prefs.RailClosed;
        genreClosed = prefs.GenreClosed;
        railWidth = Math.Clamp(prefs.Sidebar, 180, 360);
        genreWidth = Math.Clamp(prefs.Genres, 160, 320);
        grid = prefs.Grid;
        // Older profiles only recorded the selected IDs. A world batch
        // belongs to the management list, never to a single-product card.
        regularWorldManagement = prefs.WorldManagement || (prefs.LastWorld && prefs.Selection is { Length: > 1 });
        linkedWorldManagement = false;
        workspace.RestoreVisits(prefs.Recent ?? []);
        workspace.Sort = Enum.IsDefined(prefs.Sort) ? prefs.Sort : AssetSort.Title;
        if (IsTrial && IsExplorer)
        {
            // Restore by ID only. A missing set must not select items in a different list.
            if (!string.IsNullOrEmpty(prefs.LastSet))
            {
                if (workspace.State.Sets.Any(s => s.Id == prefs.LastSet))
                {
                    SetSource(new(Screen.Set, prefs.LastSet));
                    RestoreSetSection(prefs.LastSetFolder);
                }
            }
            else if (prefs.LastWorld) SetSource(new(Screen.Worlds));
            else if (prefs.Selection is not { Length: > 0 }) SetSource(new(Screen.Avatars));
            if (workspace.CurrentSet?.Id == prefs.LastSet)
                workspace.RestoreSelection(prefs.Selection ?? []);
        }
        Motion.Reduced = prefs.ReduceMotion;
        RestoreTabs();
        AutoShow.IsChecked = prefs.AutoShow;
    }

    private DispatcherTimer? pendingPreferences;
    private void SchedulePreferences()
    {
        if (pendingPreferences == null)
        {
            pendingPreferences = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(250) };
            pendingPreferences.Tick += (_, _) => SavePreferences();
        }
        pendingPreferences.Stop();
        pendingPreferences.Start();
    }
    internal void FlushPreferences()
    {
        if (pendingPreferences?.IsEnabled == true) SavePreferences();
    }
    private void SavePreferences() => TrySavePreferences();

    private bool TrySavePreferences()
    {
        pendingPreferences?.Stop();
        if (!ready) return false;
        prefs.RailClosed = railClosed;
        prefs.GenreClosed = genreClosed;
        prefs.Sidebar = railWidth;
        prefs.Genres = genreWidth;
        prefs.Grid = grid;
        prefs.WorldManagement = regularWorldManagement;
        prefs.Recent = workspace.History;
        if (IsTrial && !ProductLink && (IsExplorer || route.Kind == Screen.Set))
        {
            prefs.LastSet = workspace.CurrentSet?.Id;
            prefs.LastSetFolder = SelectedSetFolder;
            prefs.LastWorld = workspace.IsWorld;
            prefs.Selection = workspace.SelectedIds;
        }
        if (!workspace.IsWorld && workspace.CurrentSet == null) prefs.Sort = workspace.Sort;
        // Editing a set temporarily opens the panel and may supply a Preview
        // tab. The editor itself is not resumed on the next launch.
        bool editing = editingSetId != null;
        prefs.PanelOpen = editing ? beforeEdit.Open : details;
        prefs.PanelTabs = tabs.Where(t => !editing || !beforeEdit.AddedPreview || t != Panel.Preview)
            .Select(t => t.ToString()).ToArray();
        prefs.LastTab = (editing && beforeEdit.Tab is { } prior && tabs.Contains(prior) ? prior : panel).ToString();
        prefs.AutoShow = AutoShow.IsChecked == true;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(PreferencePath)!);
            string tmp = PreferencePath + "." + Guid.NewGuid().ToString("N");
            bool created = false;
            try
            {
                using (var file = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    created = true;
                    JsonSerializer.Serialize(file, prefs, PreferenceJson.Default.Preferences);
                }
                File.Move(tmp, PreferencePath, true);
                created = false;
            }
            finally { if (created) File.Delete(tmp); }
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            LiveMessage("表示設定を保存できませんでした。空き容量と保存先を確認してください。", InfoBarSeverity.Warning);
            return false;
        }
    }

    private bool TrySavePins(List<string> avatars, List<string> projects)
    {
        var oldAvatars = prefs.Avatars;
        var oldProjects = prefs.Projects;
        prefs.Avatars = avatars;
        prefs.Projects = projects;
        if (TrySavePreferences()) return true;
        prefs.Avatars = oldAvatars;
        prefs.Projects = oldProjects;
        return false;
    }

    private void TogglePin(List<string> pins, string id)
    {
        var next = new List<string>(pins);
        if (!next.Remove(id)) next.Add(id);
        if (pins == prefs.Avatars ? TrySavePins(next, prefs.Projects) : TrySavePins(prefs.Avatars, next))
            Refresh();
    }

    private static TextBlock Paragraph(string text, double size = 14) =>
        new() { Text = text, TextWrapping = TextWrapping.Wrap, FontSize = size, IsTextSelectionEnabled = true };

    private static ScrollViewer Body(string title, out StackPanel stack)
    {
        stack = new StackPanel { Spacing = 14, Padding = new Thickness(0, 0, 12, 24) };
        stack.Children.Add(Paragraph(title, 23));
        return new ScrollViewer { Content = stack, HorizontalScrollMode = ScrollMode.Disabled };
    }
}
