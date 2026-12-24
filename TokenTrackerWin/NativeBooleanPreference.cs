using System.IO;
using System.Text.Json;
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
    /// a corrupted file is rebuilt instead of bricking the toggle until the user
    /// deletes it by hand. Returns whether the write landed, so callers can avoid
    /// showing an unsaved value; failures keep the swallow policy (never take the
    /// tray app down).</summary>
    public bool Set(bool value) => Set(value, SettingsPath);

    internal bool Set(bool value, string settingsPath, Func<string, string>? readAllText = null)
    {
        try
        {
            var root = new JsonObject();
            if (File.Exists(settingsPath))
            {
                // Read failures must reach the outer catch without writing: a
                // temporarily unreadable file can still be writable and valid.
                var json = (readAllText ?? File.ReadAllText)(settingsPath);
                try
                {
                    root = JsonNode.Parse(json) as JsonObject ?? root;
                }
                catch (JsonException)
                {
                    // Corrupted JSON: the keys are unreadable anyway, so rebuilding
                    // beats refusing every future write of this switch.
                }
            }
            root[key] = value;
            Directory.CreateDirectory(Path.GetDirectoryName(settingsPath)!);
            File.WriteAllText(settingsPath, root.ToJsonString());
            return true;
        }
        catch
        {
            // Same swallow-as-existing-helpers policy: a failed preference write must
            // never take the tray app down.
            return false;
        }
    }
}
