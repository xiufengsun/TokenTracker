using System.IO;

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
