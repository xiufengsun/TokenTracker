using Xunit;

namespace TokenTrackerWin.Tests;

/// <summary>
/// Per-root fault isolation for tray custom-pet menu discovery: an inaccessible
/// private avatar root or ordinary root must not abort enumeration, and a lazy
/// directory stream that fails mid-iteration must not throw into menu opening.
/// </summary>
public sealed class CustomPetCatalogTests
{
    [Fact]
    public void InaccessibleRootYieldsNothingWithoutThrowing()
    {
        Assert.Empty(CustomPetCatalog.EnumerateRoot(
            @"C:\home\.tokentracker\pets-avatars",
            _ => throw new UnauthorizedAccessException("private root denied")));
        Assert.Empty(CustomPetCatalog.EnumerateRoot(
            @"C:\home\.tokentracker\pets",
            _ => throw new IOException("ordinary root locked")));
    }

    [Fact]
    public void HealthyRootsAreStillEnumeratedAfterAFailedRoot()
    {
        var roots = new[]
        {
            @"C:\home\.tokentracker\pets-avatars",
            @"C:\home\.tokentracker\pets",
            @"C:\home\.codex\pets",
        };
        var results = new List<string>();
        foreach (var root in roots)
        {
            var source = root;
            results.AddRange(CustomPetCatalog.EnumerateRoot(source, r =>
                r == roots[0]
                    ? throw new UnauthorizedAccessException("private root denied")
                    : r == roots[1]
                        ? new[] { r + @"\rocky" }
                        : new[] { r + @"\seedy" }));
        }
        Assert.Equal(new[] { roots[1] + @"\rocky", roots[2] + @"\seedy" }, results);
    }

    [Fact]
    public void MidEnumerationFailureKeepsAlreadyYieldedDirectories()
    {
        var results = CustomPetCatalog.EnumerateRoot(
            @"C:\home\.tokentracker\pets",
            _ => ThrowAfterFirst(@"C:\home\.tokentracker\pets\rocky")).ToArray();

        Assert.Equal(new[] { @"C:\home\.tokentracker\pets\rocky" }, results);
    }

    private static IEnumerable<string> ThrowAfterFirst(string first)
    {
        yield return first;
        throw new IOException("directory vanished during enumeration");
    }

    [Fact]
    public void NormalRootYieldsEveryDirectory()
    {
        var dirs = new[] { @"C:\pets\a", @"C:\pets\b" };
        Assert.Equal(dirs, CustomPetCatalog.EnumerateRoot(@"C:\pets", _ => dirs));
    }
}
