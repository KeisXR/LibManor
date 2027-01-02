using System.Diagnostics;
using System.Runtime.CompilerServices;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media.Animation;
using Microsoft.UI.Xaml.Media;

namespace LibManor;

internal static class Motion
{
    public static bool Reduced { get; set; }
#if WINDOWS
    private static readonly Windows.UI.ViewManagement.UISettings Settings = new();
    public static bool Enabled => !Reduced && Settings.AnimationsEnabled;
#else
    public static bool Enabled => !Reduced;
#endif

    // Only subscribe while a transition is running. Never queue transitions on rapid input.
    public static Action Run(int milliseconds, Action<double> render)
    {
        if (!Enabled) { render(1); return static () => {}; }
        var clock = Stopwatch.StartNew();
        void Stop() => CompositionTarget.Rendering -= Frame;
        void Frame(object? sender, object args)
        {
            var t = Math.Clamp(clock.Elapsed.TotalMilliseconds / milliseconds, 0, 1);
            if (Reduced) t = 1;
            if (t >= 1) Stop();
            render(t);
        }
        render(0);
        CompositionTarget.Rendering += Frame;
        return Stop;
    }

    // XAML runs opacity and translation independently of layout. Don't blank the list
    // when the user repeatedly changes a sort, filter or tab.
    private static readonly ConditionalWeakTable<FrameworkElement, Storyboard> Entries = new();
    public static void Enter(FrameworkElement target, double y = 0, int duration = 140)
    {
        if (Entries.TryGetValue(target, out var current))
        {
            Entries.Remove(target);
            current.Stop();
        }
        if (!Enabled) return;
        var story = new Storyboard { FillBehavior = FillBehavior.Stop };
        void Animate(DependencyObject element, string property, double from, double to)
        {
            var animation = new DoubleAnimation
            {
                From = from, To = to, Duration = new Duration(TimeSpan.FromMilliseconds(duration)),
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut }
            };
            Storyboard.SetTarget(animation, element);
            Storyboard.SetTargetProperty(animation, property);
            story.Children.Add(animation);
        }

        double opacity = target.Opacity;
        Animate(target, "Opacity", opacity * (y == 0 ? .72 : .45), opacity);
        if (y != 0)
        {
            var shift = new TranslateTransform();
            target.RenderTransform = shift;
            Animate(shift, "Y", y, 0);
        }
        story.Completed += (_, _) =>
        {
            if (Entries.TryGetValue(target, out var active) && active == story) Entries.Remove(target);
        };
        Entries.Add(target, story);
        story.Begin();
    }
}
