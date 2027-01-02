using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class SecuritySettings
    {
        private readonly Slider slider = new()
        {
            Minimum = 0, Maximum = 2, StepFrequency = 1, SmallChange = 1, LargeChange = 1,
            IsThumbToolTipEnabled = false, VerticalAlignment = VerticalAlignment.Center,
            HorizontalAlignment = HorizontalAlignment.Stretch, Margin = new(-10, 0, -10, 0)
        };
        private readonly Border[] shields = new Border[3];
        private readonly Border[] rings = new Border[3];
        private readonly Button[] picks = new Button[3];
        private readonly TextBlock summary = InspectorHeading("");
        private readonly TextBlock help = InspectorNote("");
        private readonly FontIcon indicator = new() { FontSize = 17, VerticalAlignment = VerticalAlignment.Top, Margin = new(0, 3, 0, 0) };
        private readonly ContentControl table = new() { HorizontalContentAlignment = HorizontalAlignment.Stretch };

        private void BuildSelector(string title)
        {
            var scale = new Grid { RowSpacing = 2 };
            for (int i = 0; i < 6; i++) scale.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
            scale.RowDefinitions.Add(new RowDefinition { Height = new(46) });
            scale.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            Grid.SetColumn(slider, 1);
            Grid.SetColumnSpan(slider, 4);
            scale.Children.Add(slider);
            AutomationProperties.SetName(slider, title);
            slider.ValueChanged += (_, args) => Choose((int)Math.Round(args.NewValue));
            for (int i = 0; i < Levels.Length; i++)
            {
                int index = i;
                // Center the three shields over the native slider stops. The
                // slider still owns pointer dragging and keyboard navigation.
                var shield = new Border
                {
                    Height = 36, Width = 36, CornerRadius = new(18), BorderThickness = new(1),
                    Child = new FontIcon { Glyph = "\uEA18", FontSize = 19 },
                    IsHitTestVisible = false, VerticalAlignment = VerticalAlignment.Center,
                    HorizontalAlignment = HorizontalAlignment.Center
                };
                shields[i] = shield;
                var ring = new Border
                {
                    Height = 44, Width = 44, CornerRadius = new(22), BorderThickness = new(2), Child = shield,
                    HorizontalAlignment = HorizontalAlignment.Center, IsHitTestVisible = false
                };
                rings[i] = ring;
                Grid.SetColumn(ring, 2 * i);
                Grid.SetColumnSpan(ring, 2);
                scale.Children.Add(ring);
                var pick = new Button
                {
                    Content = new TextBlock
                    {
                        Text = Levels[i].Label + (i == 1 ? "（推奨）" : ""),
                        TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center
                    },
                    Padding = new(4, 4, 4, 4), FontSize = 13, MinWidth = 0,
                    HorizontalAlignment = HorizontalAlignment.Center, BorderThickness = new(0)
                };
                pick.Click += (_, _) => Choose(index);
                ToolTipService.SetToolTip(pick, Levels[i].Summary + "\n" + Levels[i].Help);
                picks[i] = pick;
                Grid.SetColumn(pick, 2 * i);
                Grid.SetColumnSpan(pick, 2);
                Grid.SetRow(pick, 1);
                scale.Children.Add(pick);
            }
            var details = new StackPanel { Spacing = 3 };
            details.Children.Add(summary);
            details.Children.Add(help);
            AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
            var panel = new StackPanel { Spacing = 10 };
            panel.Children.Add(scale);
            panel.Children.Add(ImportDivider());
            panel.Children.Add(LibraryPages.Line(indicator, details, false));
            selector.Children.Add(new Border
            {
                Child = panel, Padding = new(12), BorderThickness = new(1), BorderBrush = SettingsBrush("RuleBrush"), CornerRadius = new(8)
            });
            var comparison = new StackPanel { Spacing = 6 };
            comparison.Children.Add(table);
            comparison.Children.Add(InspectorNote("省略するのは確認画面だけです。複数の所見がある場合は、より厳しい条件を適用します。"));
            comparison.Children.Add(InspectorNote("「手動選択」は初めからチェックが外れています。「停止」は Unity に渡せません。"));
            selector.Children.Add(SavedDetails("3段階の違いを見る", comparison));
        }

        private void SetLevelEnabled(bool enabled)
        {
            slider.IsEnabled = enabled;
            foreach (var pick in picks) pick.IsEnabled = enabled;
        }

        private void RenderLevel()
        {
            if (saved == null) return;
            rendering = true;
            try
            {
                slider.Value = requested;
                for (int i = 0; i < Levels.Length; i++)
                {
                    bool selected = i == requested;
                    rings[i].BorderBrush = selected ? SettingsBrush("LibManorIndicator") : null;
                    var shield = shields[i];
                    shield.Background = SettingsBrush(selected ? "PrimaryBrush" : "PageBrush");
                    shield.BorderBrush = SettingsBrush(selected ? "PrimaryBrush" : "FieldBorderBrush");
                    ((FontIcon)shield.Child).Foreground = SettingsBrush(selected ? "OnPrimaryBrush" : "MutedBrush");
                    Highlight(picks[i], selected);
                    AutomationProperties.SetName(picks[i], ((TextBlock)picks[i].Content).Text + (selected ? "　選択中" : ""));
                }
                var level = Levels[requested];
                indicator.Glyph = requested == 0 ? "\uE7BA" : "\uE946";
                summary.Text = level.Summary;
                help.Text = level.Help;
                AutomationProperties.SetHelpText(slider, level.Label + "　" + level.Summary + "。" + level.Help);
                table.Content = Comparison(requested, saved.Supported);
            }
            finally { rendering = false; }
        }

        // Examples only. The host determines the actual review and stop decisions.
        private static Grid Comparison(int current, bool windows)
        {
            var grid = new Grid();
            AutomationProperties.SetName(grid, "確認レベルごとのインポート前の動作");
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new(44, GridUnitType.Star) });
            for (int i = 0; i < Levels.Length; i++)
                grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new(18, GridUnitType.Star), MinWidth = 44 });

            void Row(string name, string minimal, string standard, string strict)
            {
                int index = grid.RowDefinitions.Count;
                grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                string[] cells = [name, minimal, standard, strict];
                for (int column = 0; column < cells.Length; column++)
                {
                    bool selected = current + 1 == column;
                    var label = Paragraph((selected && index == 0 ? "✓ " : "") + cells[column], 13);
                    label.TextAlignment = column == 0 ? TextAlignment.Left : TextAlignment.Center;
                    label.VerticalAlignment = VerticalAlignment.Center;
                    if (index == 0 || selected) label.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
                    if (index > 0 && column > 0)
                        AutomationProperties.SetName(label, name + "　" + Levels[column - 1].Label + "　" + cells[column]);
                    var cell = new Border
                    {
                        Child = label, Padding = new(3, 7, 3, 7),
                        BorderBrush = SettingsBrush("RuleBrush"), BorderThickness = new(0, 0, 0, 1)
                    };
                    if (selected) cell.Background = SettingsBrush("SelectedBrush");
                    Grid.SetColumn(cell, column);
                    Grid.SetRow(cell, index);
                    grid.Children.Add(cell);
                }
            }
            Row("検査結果の例", "最小限", "標準", "厳格");
            Row("参考情報のみ・所見なし", "省略", "省略", "省略");
            Row("エディタ拡張・NDMF のみ", "省略", "省略", "確認");
            Row("通信・ファイル操作", "省略", "確認", "確認");
            Row("外部アプリの起動・パッケージ導入", "確認", "確認", "確認");
            Row("DLL・解析未完了", "確認", "確認", "確認");
            Row("高リスクの所見", "手動選択", "手動選択", "手動選択");
            Row("パッケージの構造不正", "停止", "停止", "停止");
            if (windows) Row("AMSI で脅威を検出・管理者が禁止", "停止", "停止", "停止");
            return grid;
        }
    }
}
