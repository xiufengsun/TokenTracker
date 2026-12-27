using System.IO;
using System.Text.Json.Nodes;

namespace TokenTrackerWin;

/// <summary>A default-off flag in the Windows app's shared native-settings.json.</summary>
internal sealed class NativeBooleanPreference(string key)
{
    private static readonly string SettingsPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "TokenTracker", "native-settings.json");

    /// <summary>Missing file/key or corrupted JSON falls back to false.</summary>
    public bool Enabled => Read(SettingsPath);

    internal bool Read(string settingsPath)
    {
        try
        {
            var settings = JsonNode.Parse(File.ReadAllText(settingsPath)) as JsonObject;
            return settings?[key] is JsonValue value && value.TryGetValue<bool>(out var enabled) && enabled;
        }
        catch { return false; }
    }

    /// <summary>Read-modify-write so the other keys in the shared file survive;
    /// valid JSON goes through <see cref="NativeSettingsFile"/>'s in-process lock
    /// and atomic replacement, while a corrupted file is still rebuilt under its
    /// existing policy instead of bricking the toggle until the user deletes it
    /// by hand. Returns whether the write landed, so callers can avoid showing an
    /// unsaved value; failures keep the swallow policy (never take the tray app
    /// down).</summary>
    public bool Set(bool value) => Set(value, SettingsPath);

    internal bool Set(bool value, string settingsPath, Func<string, string>? readAllText = null) =>
        NativeSettingsFile.TryUpdateAt(
            settingsPath, key, value, readAllText, rebuildOnMalformed: true);
}
