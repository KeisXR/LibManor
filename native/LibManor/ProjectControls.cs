using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using static LibManor.BrowseControls;

namespace LibManor;

internal static partial class ProjectPages
{
    internal static FrameworkElement Thumbnail(UnityProject project, Dictionary<string, Avatar> avatars, bool card, double width = 84)
    {
        var frame = new Border
        {
            Width = width, Height = width * .75, CornerRadius = card ? new CornerRadius(8, 8, 0, 0) : new CornerRadius(8),
            Background = Ink(21), IsHitTestVisible = false,
            Child = Icon(project.Kind == "world" ? "\uE774" : "\uE8DA", card ? 26 : 20)
        };
        frame.Child.Opacity = .58;
        var path = project.Thumbnail ?? project.AvatarIds.Select(id => avatars.GetValueOrDefault(id)?.Thumbnail)
            .FirstOrDefault(p => !string.IsNullOrWhiteSpace(p));
        if (Uri.TryCreate(path, UriKind.Absolute, out var uri) && uri.IsFile && !uri.IsUnc)
        {
            var fallback = frame.Child;
            var image = new Image { Stretch = Stretch.UniformToFill, Width = width, Height = width * .75 };
            frame.Child = image;
            image.ImageFailed += (_, _) => frame.Child = fallback;
            // A new manual thumbnail can replace an earlier file with the same path.
            var bitmap = new BitmapImage { DecodePixelWidth = (int)width * 2 };
            if (project.Thumbnail != null) bitmap.CreateOptions = BitmapCreateOptions.IgnoreImageCache;
            bitmap.UriSource = uri;
            image.Source = bitmap;
        }
        return card ? new Viewbox { Child = frame, Stretch = Stretch.Uniform, IsHitTestVisible = false } : frame;
    }

    internal static string Kind(UnityProject project) => project.Kind switch
    {
        "avatar" => "アバター", "world" => "ワールド", _ => "種類不明"
    };

    private static string Metadata(UnityProject project, bool showTime = true, bool card = false, bool listing = false,
        bool hidden = false)
    {
        var parts = new List<string>();
        if (!card && (!listing || project.State is "ok" or "")) parts.Add(Kind(project));
        if (!card && project.Version.Length > 0) parts.Add("Unity " + project.Version);
        var date = ProjectBrowseModel.ModifiedLabel(project.Modified, DateTimeOffset.Now);
        if (date.Length > 0) parts.Add("更新 " + date);
        if (project.State == "missing") parts.Add("フォルダが見つかりません");
        else if (project.State == "timeout") parts.Add("確認できません");
        else if (project.Running == "open")
        {
            if (!listing) parts.Add("開いています");
        }
        else if (project.Running == "maybe") parts.Add("同名の Unity あり");
        else if (project.State == "ok" && project.Version == "") parts.Add("Unity の版が不明");
        else if (!hidden && project.State == "ok" && !project.CanOpen) parts.Add("一致する Unity なし");
        if (!listing && project.Manual) parts.Add("手で追加");
        if (showTime && project.ScannedAt > 0 && project.ScannedAt <= DateTimeOffset.MaxValue.ToUnixTimeSeconds())
            parts.Add($"前回の照合 {DateTimeOffset.FromUnixTimeSeconds(project.ScannedAt).LocalDateTime:yyyy/M/d HH:mm}");
        return string.Join("・", parts);
    }
}
