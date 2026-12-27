using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace TokenTrackerWin;

/// <summary>
/// Serialized, atomic read-modify-write access to the shared
/// <c>native-settings.json</c>. Several native preference caches (theme, locale,
/// currency, token units, display timezone, pet placement, update toggles) write
/// the same file. A plain ReadAllText + WriteAllText pair can (a) lose another
/// writer's key when two writers interleave, (b) show a truncated JSON document
/// to a concurrent reader, and (c) silently replace a corrupted file with an
/// object holding only the current key.
///
/// This helper serializes writes **in-process only** (no cross-process lock is
/// claimed), replaces the file atomically via a temp file in the same directory,
/// and refuses to write when the existing file cannot be read or is not a JSON
/// object — the original bytes stay untouched. <see cref="NativeBooleanPreference"/>
/// opts into its existing rebuild-on-malformed-JSON policy while sharing the same
/// lock and atomic replacement for valid JSON.
/// </summary>
internal static class NativeSettingsFile
{
    private static readonly object Gate = new();

    private static readonly string DefaultPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "TokenTracker", "native-settings.json");

    /// <summary>Update one key in the default shared settings file.</summary>
    public static bool TryUpdate(string key, JsonNode? value) =>
        TryUpdateAt(DefaultPath, key, value);

    /// <summary>Update multiple keys in one atomic write in the default shared settings file.</summary>
    public static bool TryUpdate(Action<JsonObject> mutate) =>
        TryUpdateAt(DefaultPath, mutate);

    /// <summary>Explicit-path overload for tests / non-default settings locations.</summary>
    internal static bool TryUpdateAt(
        string settingsPath, string key, JsonNode? value,
        Func<string, string>? readAllText = null, bool rebuildOnMalformed = false) =>
        TryUpdateAt(settingsPath, root => root[key] = value, readAllText, rebuildOnMalformed);

    internal static bool TryUpdateAt(
        string settingsPath, Action<JsonObject> mutate,
        Func<string, string>? readAllText = null, bool rebuildOnMalformed = false)
    {
        lock (Gate)
        {
            try
            {
                var root = new JsonObject();
                if (File.Exists(settingsPath))
                {
                    // Read failures (locked / unauthorized / transient) and malformed
                    // JSON must reach the outer catch without writing: the original
                    // file may still hold recoverable preferences. Only callers that
                    // explicitly opt into their historic rebuild policy may replace
                    // a malformed document.
                    var json = (readAllText ?? File.ReadAllText)(settingsPath);
                    JsonObject? existing = null;
                    try { existing = JsonNode.Parse(json) as JsonObject; }
                    catch (JsonException)
                    {
                        // Corrupted JSON: only callers opting into their historic
                        // rebuild policy may proceed; everyone else leaves the
                        // original file untouched.
                        if (!rebuildOnMalformed) return false;
                    }
                    if (existing is not null) root = existing;
                    else if (!rebuildOnMalformed) return false; // e.g. "null" or "[]"
                }

                mutate(root);

                var directory = Path.GetDirectoryName(settingsPath);
                if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);

                var temp = settingsPath + ".tmp-" + Guid.NewGuid().ToString("N");
                try
                {
                    File.WriteAllText(temp, root.ToJsonString());
                    File.Move(temp, settingsPath, overwrite: true);
                }
                finally
                {
                    try { if (File.Exists(temp)) File.Delete(temp); } catch { /* best effort */ }
                }
                return true;
            }
            catch
            {
                // Same swallow-as-existing-helpers policy: a failed preference write
                // must never take the tray app down, and must leave the file alone.
                return false;
            }
        }
    }
}
