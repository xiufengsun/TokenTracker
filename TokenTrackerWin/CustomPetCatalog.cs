using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace TokenTrackerWin;

/// <summary>
/// Per-root fault isolation for tray custom-pet menu discovery. An inaccessible
/// root (permission, IO error, or disappearance during lazy enumeration) yields
/// no directories instead of throwing, so a broken private avatar root or
/// ordinary root cannot abort the WinForms menu-opening handler or hide pets in
/// healthy roots.
/// </summary>
internal static class CustomPetCatalog
{
    // Missing ledger is normal before first migration. Invalid/unreadable
    // ledger is uncertain, so suppress only the legacy fallback in this case.
    internal static HashSet<string>? ReadMigratedIds(string root, bool privateAvatar)
    {
        var file = Path.Combine(root, ".migrated-v1-ids.json");
        try
        {
            var attributes = File.GetAttributes(file);
            if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0 ||
                new FileInfo(file).Length > 1024 * 1024) return null;
            var ids = JsonSerializer.Deserialize<string[]>(File.ReadAllText(file));
            if (ids == null || ids.Any(id => id == null ||
                !Regex.IsMatch(id, @"\A[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\z", RegexOptions.CultureInvariant) ||
                id.StartsWith("avatar-", StringComparison.Ordinal) != privateAvatar)) return null;
            return new HashSet<string>(ids, StringComparer.Ordinal);
        }
        catch (FileNotFoundException) { return new HashSet<string>(StringComparer.Ordinal); }
        catch (DirectoryNotFoundException) { return new HashSet<string>(StringComparer.Ordinal); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    internal static bool AllowsLegacyFallback(HashSet<string>? migratedIds, string id) =>
        migratedIds != null && !migratedIds.Contains(id);

    public static IEnumerable<string> EnumerateRoot(
        string sourceRoot, Func<string, IEnumerable<string>> enumerateDirectories)
    {
        IEnumerator<string> enumerator;
        try { enumerator = enumerateDirectories(sourceRoot).GetEnumerator(); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { yield break; }

        using (enumerator)
        {
            while (true)
            {
                string directory;
                try
                {
                    if (!enumerator.MoveNext()) break;
                    directory = enumerator.Current;
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { break; }
                yield return directory;
            }
        }
    }
}
