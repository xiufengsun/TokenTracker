using System.IO;

namespace TokenTrackerWin;

/// <summary>
/// Resolves the custom pet directories consistently with Node's
/// <c>src/lib/pet-packages.js</c> (<c>TOKENTRACKER_PETS_DIR</c> and
/// <c>TOKENTRACKER_CODEX_PETS_DIR</c>), so the native tray menu and the
/// embedded Node server never disagree when a custom data directory is set.
/// Empty string falls back to the home default (matching Node's <c>env || default</c>);
/// non-empty values are used verbatim without trimming. Invalid paths fall back
/// rather than throwing into the WinForms menu-opening handler.
/// </summary>
internal static class PetCatalogPaths
{
    public static (string Root, string PrivateRoot, string LegacyRoot) Resolve(
        string home, Func<string, string?> getEnvironmentVariable)
    {
        var defaultRoot = Path.Combine(home, ".tokentracker", "pets");
        var defaultLegacy = Path.Combine(home, ".codex", "pets");
        try
        {
            var root = ResolvePath(getEnvironmentVariable("TOKENTRACKER_PETS_DIR"), defaultRoot);
            // Node uses resolvePetsDir() + "-avatars" (a sibling, not a subdirectory).
            var privateRoot = root + "-avatars";
            var legacyRoot = ResolvePath(getEnvironmentVariable("TOKENTRACKER_CODEX_PETS_DIR"), defaultLegacy);
            return (root, privateRoot, legacyRoot);
        }
        catch
        {
            return (defaultRoot, defaultRoot + "-avatars", defaultLegacy);
        }
    }

    private static string ResolvePath(string? custom, string fallback)
    {
        if (string.IsNullOrEmpty(custom)) return fallback;
        try { return Path.TrimEndingDirectorySeparator(Path.GetFullPath(custom)); }
        catch { return fallback; }
    }
}
