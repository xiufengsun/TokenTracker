using System.IO;

namespace TokenTrackerWin;

/// <summary>
/// Resolves the custom pet directories consistently with Node's
/// <c>src/lib/pet-packages.js</c> (<c>TOKENTRACKER_PETS_DIR</c> and
/// <c>TOKENTRACKER_CODEX_PETS_DIR</c>), so the native tray menu and the
/// embedded Node server never disagree when a custom data directory is set.
/// </summary>
internal static class PetCatalogPaths
{
    public static (string Root, string PrivateRoot, string LegacyRoot) Resolve(
        string home, Func<string, string?> getEnvironmentVariable)
    {
        var custom = getEnvironmentVariable("TOKENTRACKER_PETS_DIR");
        var root = string.IsNullOrWhiteSpace(custom)
            ? Path.Combine(home, ".tokentracker", "pets")
            : Path.GetFullPath(custom);
        // Node uses resolvePetsDir() + "-avatars" (a sibling, not a subdirectory).
        var privateRoot = root + "-avatars";

        var customCodex = getEnvironmentVariable("TOKENTRACKER_CODEX_PETS_DIR");
        var legacyRoot = string.IsNullOrWhiteSpace(customCodex)
            ? Path.Combine(home, ".codex", "pets")
            : Path.GetFullPath(customCodex);

        return (root, privateRoot, legacyRoot);
    }
}
