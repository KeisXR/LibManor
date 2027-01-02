using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.Storage.Pickers;

namespace LibManor;

public sealed partial class MainPage
{
    private LibraryPages.HeroActions? AvatarPictures(Avatar avatar)
    {
        if (client.Host is not { } host) return null;
        async Task<string?> Load()
        {
            var result = await host.Send(new JsonObject { ["op"] = "avatarHeroImage", ["id"] = avatar.Id });
            return result.ValueKind == JsonValueKind.String ? result.GetString() : null;
        }
        return new(Load, clear => LiveWork("ヒーロー画像", () => ChangePicture(avatar.Id, null, clear)));
    }

    private async Task<string?> PickPicture()
    {
        var picker = new FileOpenPicker();
        foreach (var extension in new[] { ".png", ".jpg", ".jpeg", ".webp" })
            picker.FileTypeFilter.Add(extension);
#if WINDOWS
        WinRT.Interop.InitializeWithWindow.Initialize(picker, pickerOwner);
#endif
        var file = await picker.PickSingleFileAsync();
        return file == null ? null : LocalImportPath(file.Path);
    }

    private async Task ChangePicture(string id, UnityProject? project, bool clear, bool cover = false)
    {
        var request = new JsonObject
        {
            ["op"] = cover ? "setCover" : project == null ? "avatarHero" : "projectThumbnail",
            ["id"] = id
        };
        if (clear) request["clear"] = true;
        else
        {
            if (await PickPicture() is not { } path) return;
            request["path"] = path;
        }
        await Host.Send(request);
        if (project != null)
        {
            await UpdateProjects(await Request("projects"));
            LiveMessage(project.Name + (clear ? " のサムネイルを外しました。" : " のサムネイルを設定しました。"));
        }
        else
        {
            await ReloadLive();
            LiveMessage(cover
                ? clear ? "商品画像を表紙に戻しました。" : "表紙画像を変更しました。"
                : clear ? "ヒーロー画像をサムネイルに戻しました。" : "ヒーロー画像を変更しました。");
        }
    }
}
