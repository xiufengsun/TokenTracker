using System.IO;
using System.Text.Json.Nodes;

namespace TokenTrackerWin;

/// <summary>
/// Persists the Windows automatic-update preference alongside the other native
/// settings. A missing value intentionally means enabled so existing installs
/// keep their historical update behaviour until the user turns it off.
/// </summary>
internal static class AutoUpdatePolicy
{
    public const string EnabledKey = "UpdateChecker.autoUpdateEnabled";
    public const string OpenAfterUpdateKey = "UpdateChecker.openAfterUpdate";

    private static readonly string SettingsPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "TokenTracker",
        "native-settings.json");

    public static bool IsEnabled() => ResolveEnabled(ReadSettings());

    /// <summary>
    /// Resolve a persisted settings object, defaulting to enabled. A valid
    /// boolean <c>false</c> must survive; only a missing or malformed value
    /// (e.g. persisted as a string by an older build) falls back to enabled.
    /// </summary>
    internal static bool ResolveEnabled(JsonObject? settings)
    {
        if (settings?[EnabledKey] is JsonValue value
            && value.TryGetValue<bool>(out var enabled))
        {
            return enabled;
        }

        return true;
    }

    public static bool IsOpenAfterUpdateEnabled() => ResolveOpenAfterUpdate(ReadSettings());

    /// <summary>
    /// Resolve whether the dashboard should open automatically after an update
    /// relaunch. Defaults to false to keep relaunches quiet in the tray (#1096)
    /// unless the user opts in via Settings.
    /// </summary>
    internal static bool ResolveOpenAfterUpdate(JsonObject? settings)
    {
        if (settings?[OpenAfterUpdateKey] is JsonValue value
            && value.TryGetValue<bool>(out var enabled))
        {
            return enabled;
        }

        return false;
    }

    public static void SetOpenAfterUpdateEnabled(bool enabled) =>
        NativeSettingsFile.TryUpdate(OpenAfterUpdateKey, enabled);

    public static void SetEnabled(bool enabled) =>
        NativeSettingsFile.TryUpdate(EnabledKey, enabled);

    private static JsonObject ReadSettings()
    {
        try
        {
            if (!File.Exists(SettingsPath)) return new JsonObject();
            return JsonNode.Parse(File.ReadAllText(SettingsPath))?.AsObject() ?? new JsonObject();
        }
        catch
        {
            return new JsonObject();
        }
    }
}
