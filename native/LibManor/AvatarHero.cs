using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace LibManor;

internal static partial class LibraryPages
{
    internal sealed record HeroActions(Func<Task<string?>> Load, Action<bool> Change);

    private static FrameworkElement AvatarHeader(Avatar avatar, int size, StackPanel info, TextBlock heading,
        Button back, Button more, AvatarControls controls, ScrollViewer page)
    {
        var nav = Line(back, more);
        if (size == 0)
            return new StackPanel { Spacing = 14, Children = { nav, info } };

        MenuFlyoutItem? reset = null, resetContext = null;
        if (controls.Pictures is { } actions)
        {
            MenuFlyoutItem Item(string label, bool clear)
            {
                var item = new MenuFlyoutItem { Text = label, IsEnabled = !clear };
                item.Click += (_, _) => actions.Change(clear);
                return item;
            }
            reset = Item("サムネに戻す", true);
            resetContext = Item("ヒーロー画像をサムネに戻す", true);
            controls.Menu.Items.Insert(0, new MenuFlyoutSeparator());
            controls.Menu.Items.Insert(0, resetContext);
            controls.Menu.Items.Insert(0, Item("ヒーロー画像を変更…", false));
            more.Flyout = new MenuFlyout { Items = { Item("画像を変更", false), reset } };
            IconButton(more, avatar.Name + "のヒーロー画像の操作", "\uE712");
        }

        var veil = new Border();
        var offset = new TranslateTransform();
        var photo = new Border { RenderTransform = offset };
        var media = new Grid { IsHitTestVisible = false, Children = { photo, veil } };
        var sharp = new Image { Stretch = Stretch.UniformToFill };
        var portrait = new Border { CornerRadius = new CornerRadius(12), Child = sharp, Visibility = Visibility.Collapsed };
        var warning = Text($"画像が小さいため、横長ヒーローでは粗く見えることがあります（目安 {AvatarHeroLayout.LowResolutionWidth}px 以上）。", 12);
        warning.TextWrapping = TextWrapping.Wrap;
        warning.Visibility = Visibility.Collapsed;
        info.Children.Add(warning);
        info.VerticalAlignment = VerticalAlignment.Bottom;
        heading.CharacterSpacing = -30;
        var block = Line(portrait, info, false);
        block.VerticalAlignment = VerticalAlignment.Bottom;
        var header = new Grid { Children = { media, block, nav } };
        header.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        header.RowDefinitions.Add(new RowDefinition { Height = Star });
        Grid.SetRowSpan(media, 2);
        Grid.SetRow(block, 1);
        nav.Margin = new Thickness(28, 12, 28, 0);
        more.CornerRadius = new CornerRadius(16);
        var clip = new RectangleGeometry();
        header.Clip = clip;
#if WINDOWS
        var fallback = new RadialGradientBrush { Center = new(.5, 0), GradientOrigin = new(.5, 0), RadiusX = 1.2, RadiusY = .8, Opacity = .20 };
        portrait.Shadow = new ThemeShadow();
        portrait.Translation = new System.Numerics.Vector3(0, 0, 20);
#else
        var fallback = new LinearGradientBrush { StartPoint = new(.5, 0), EndPoint = new(.5, 1), Opacity = .20 };
#endif
        var shade = new LinearGradientBrush { StartPoint = new(0, 0), EndPoint = new(0, 1) };
        bool contrast = false, hovering = false;
        bool alwaysShow = controls.Pictures == null;
#if WINDOWS
        alwaysShow |= new Windows.Devices.Input.TouchCapabilities().TouchPresent != 0;
#endif
        void ShowMenu() => more.Opacity = alwaysShow || contrast || hovering || more.FocusState != FocusState.Unfocused ||
            more.Flyout?.IsOpen == true ? 1 : 0;
        header.PointerEntered += (_, _) => { hovering = true; ShowMenu(); };
        header.PointerExited += (_, _) => { hovering = false; ShowMenu(); };
        more.GotFocus += (_, _) => ShowMenu();
        more.LostFocus += (_, _) => ShowMenu();
        if (controls.Pictures != null && more.Flyout is { } images)
        {
            images.Opened += (_, _) => ShowMenu();
            images.Closed += (_, _) => ShowMenu();
        }
        void Shade()
        {
#if WINDOWS
            contrast = new Windows.UI.ViewManagement.AccessibilitySettings().HighContrast;
#endif
            var color = ((SolidColorBrush)Theme("PageBrush")).Color;
            var text = ((SolidColorBrush)Theme("PrimaryBrush")).Color;
            shade.GradientStops.Clear();
            fallback.GradientStops.Clear();
            fallback.GradientStops.Add(new GradientStop { Offset = 0, Color = text });
            fallback.GradientStops.Add(new GradientStop { Offset = .72, Color = color });
            foreach (var (at, alpha) in new[] { (0d, 115), (.60, 209), (1d, 255) })
            {
                color.A = (byte)alpha;
                shade.GradientStops.Add(new GradientStop { Offset = at, Color = color });
            }
            veil.Background = contrast ? Theme("PageBrush") : shade;
            warning.Foreground = contrast ? Theme("PrimaryBrush") :
                new SolidColorBrush(header.ActualTheme == ElementTheme.Dark
                    ? Windows.UI.Color.FromArgb(255, 236, 188, 107) : Windows.UI.Color.FromArgb(255, 139, 82, 13));
            ShowMenu();
        }
        void Scroll()
        {
            double progress = Motion.Enabled && !contrast && header.ActualHeight > 0
                ? Math.Clamp(page.VerticalOffset / header.ActualHeight, 0, 1) : 0;
            photo.Opacity = 1 - progress * .35;
            offset.Y = progress * 18;
        }
        double aspect = 0;
        bool IsBlock() => aspect is > 0 and < AvatarHeroLayout.WideAspect;
        void Arrange()
        {
            var viewport = header.XamlRoot?.Size;
            var (height, titleSize, inset, bottom, limit) = AvatarHeroLayout.Measure(
                size, viewport?.Width ?? 0, viewport?.Height ?? 0, header.ActualWidth);
            header.MinHeight = height;
            nav.Margin = new Thickness(inset, 12, inset, 0);
            heading.FontSize = titleSize;
            block.Margin = new Thickness(inset, 10, inset, bottom);
            block.ColumnSpacing = IsBlock() ? Math.Min(inset, 20) : 0;
            if (IsBlock())
            {
                portrait.Height = Math.Max(1, height - 56 - bottom);
                portrait.Width = Math.Min(Math.Max(0, header.ActualWidth - 2 * inset) * limit,
                    portrait.Height * Math.Max(.75, aspect));
            }
            clip.Rect = new(0, 0, header.ActualWidth, header.ActualHeight);
            Scroll();
        }

        Uri? source = null;
        XamlRoot? root = null;
        CancellationTokenSource? pending = null;
        (int Width, int Height, double Scale) last = default;
        static Uri? LocalImage(string? path) =>
            Uri.TryCreate(path, UriKind.Absolute, out var uri) && uri.IsFile && !uri.IsUnc ? uri : null;
        void UseFallback()
        {
            photo.Background = fallback;
            portrait.Visibility = warning.Visibility = Visibility.Collapsed;
            sharp.Source = null;
            aspect = 0;
        }
        void Display(Uri? uri)
        {
            pending?.Cancel();
            source = uri;
            last = default;
            UseFallback();
            Arrange();
            Render();
        }
        async void Render()
        {
            if (root == null || source is not { } uri || header.ActualWidth < 2 || header.ActualHeight < 2) return;
            var target = (Width: (int)Math.Round(header.ActualWidth), Height: (int)Math.Round(header.ActualHeight), Scale: root.RasterizationScale);
            if (target == last) return;
            bool resize = last != default;
            last = target;
            pending?.Cancel();
            using var request = new CancellationTokenSource();
            pending = request;
            try
            {
                if (resize) await Task.Delay(100, request.Token);
                var picture = await HeroPicture.Load(uri, target.Width, target.Height, target.Scale, request.Token);
                if (request.IsCancellationRequested) return;
                aspect = picture.Aspect;
                photo.Background = new ImageBrush { ImageSource = picture.Background, Stretch = Stretch.UniformToFill };
                sharp.Source = picture.Portrait;
                portrait.Visibility = IsBlock() ? Visibility.Visible : Visibility.Collapsed;
                warning.Visibility = picture.LowResolution ? Visibility.Visible : Visibility.Collapsed;
                Arrange();
            }
            catch (OperationCanceledException) when (request.IsCancellationRequested) { }
            catch (Exception)
            {
                // A custom image can disappear between the host check and decode.
                if (request.IsCancellationRequested) return;
                var thumbnail = LocalImage(avatar.Thumbnail);
                Display(uri == thumbnail ? null : thumbnail);
            }
            finally { if (pending == request) pending = null; }
        }
        void Layout() { Arrange(); Render(); }
        void ViewportChanged(XamlRoot sender, XamlRootChangedEventArgs args) => Layout();
        page.ViewChanged += (_, _) => Scroll();
        header.SizeChanged += (_, _) => Layout();
        header.ActualThemeChanged += (_, _) => { Shade(); Scroll(); };
        int revision = 0;
        header.Loaded += async (_, _) =>
        {
            int ticket = ++revision;
            root = header.XamlRoot;
            if (root != null) root.Changed += ViewportChanged;
            Shade();
            Display(null);
            string? path = null;
            if (controls.Pictures is { } settings)
            {
                try { path = await settings.Load(); }
                catch (Exception) { /* Offline: retain the avatar's catalog thumbnail. */ }
                if (ticket != revision || !header.IsLoaded) return;
                reset!.IsEnabled = resetContext!.IsEnabled = path != null;
            }
            Display(LocalImage(path) ?? LocalImage(avatar.Thumbnail));
        };
        header.Unloaded += (_, _) =>
        {
            revision++;
            pending?.Cancel();
            if (root != null) root.Changed -= ViewportChanged;
            root = null;
            source = null;
            UseFallback();
        };
        return header;
    }
}
