using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private Border CatalogSettings(string title, out FrameworkElement action)
    {
        var owner = Host;
        var info = InspectorNote("対応表を確認しています…");
        var dates = InspectorNote("");
        var retry = new Button { Content = "もう一度読み込む", Visibility = Visibility.Collapsed };
        var caption = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
        caption.Children.Add(InspectorHeading(title));
        caption.Children.Add(info);
        caption.Children.Add(retry);

        var refresh = new Button { Content = "対応表を更新", Style = (Style)Application.Current.Resources["PrimaryButtonStyle"] };
        action = refresh;
        var source = Reference("出典");
        var terms = Reference("利用規約");
        var body = new StackPanel { Spacing = 10 };
        body.Children.Add(LibraryPages.Band(caption, ImportButtons(refresh, source, terms), 640));
        var explanation = new StackPanel { Spacing = 6 };
        explanation.Children.Add(dates);
        explanation.Children.Add(InspectorNote("「対応表を更新」を押すと GitHub から取得し、登録済みの商品との対応を調べ直します。手動で固定した分類や対応は保持します。"));
        explanation.Children.Add(InspectorNote("規約ではコピー、保存、二次利用、商用利用が許されています。正確性の保証はなく、アバターの著作権は各作者にあります。"));
        body.Children.Add(new Expander
        {
            Header = "対応表について詳しく", Content = explanation,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
        });
        var row = new Border { Padding = new(0, 12, 0, 12), Child = body };
        retry.Click += (_, _) => Read();
        refresh.Click += (_, _) => LiveWork("対応表を更新中", Update);
        row.Loaded += (_, _) => Read();
        return row;

        Button Reference(string label)
        {
            var button = new Button { Content = label, IsEnabled = false };
            button.Click += (_, _) =>
            {
                if (button.Tag is not Uri uri || owner != client.Host) return;
                LiveWork(label, async () =>
                {
                    if (!await Windows.System.Launcher.LaunchUriAsync(uri))
                        throw new InvalidOperationException($"{label}を開けませんでした。既定のブラウザを確認してください。");
                }, compact: true);
            };
            return button;
        }

        async void Read()
        {
            if (owner != client.Host || !row.IsLoaded) return;
            retry.Visibility = Visibility.Collapsed;
            try
            {
                var data = await Request("catalogInfo");
                if (owner != client.Host || !row.IsLoaded) return;
                info.Text = $"{data.Text("credit")}（{data.Text("author")}）・{data.Number("count"):N0} 件";
                dates.Text = CatalogDisplay.Dates(data);
                source.Tag = CatalogDisplay.Reference(data, terms: false);
                terms.Tag = CatalogDisplay.Reference(data, terms: true);
                source.IsEnabled = source.Tag != null;
                terms.IsEnabled = terms.Tag != null;
            }
            catch (Exception)
            {
                if (owner != client.Host || !row.IsLoaded) return;
                info.Text = "対応表の情報を読み込めませんでした。";
                retry.Visibility = Visibility.Visible;
            }
        }

        async Task Update()
        {
            if (owner != client.Host || !row.IsLoaded) return;
            refresh.IsEnabled = false;
            try
            {
                var report = await Request("refreshAvatarCatalog");
                if (owner != client.Host) return;
                await ReloadLive();
                if (owner == client.Host)
                    LiveMessage($"対応表を更新しました。新しく {report.Number("added"):N0} 件、合計 {report.Number("total"):N0} 件です。", InfoBarSeverity.Success);
            }
            finally { refresh.IsEnabled = true; }
        }
    }
}
