using Xunit;

namespace TokenTrackerWin.Tests;

/// <summary>
/// Custom pet directory resolution must match Node's pet-packages.js overrides
/// (sibling "-avatars" store, no accidental nesting or Codex writes).
/// </summary>
public sealed class PetCatalogPathsTests
{
    private const string Home = @"C:\home\user";

    [Fact]
    public void DefaultsMatchHomeDotTokenTrackerAndCodexPets()
    {
        var (root, privateRoot, legacyRoot) = PetCatalogPaths.Resolve(Home, _ => null);

        Assert.Equal(Path.Combine(Home, ".tokentracker", "pets"), root);
        Assert.Equal(root + "-avatars", privateRoot);
        Assert.Equal(Path.Combine(Home, ".codex", "pets"), legacyRoot);
    }

    [Fact]
    public void CustomPetsDirUsesSiblingAvatarsStoreAndCustomCodexDir()
    {
        var env = new Dictionary<string, string?>
        {
            ["TOKENTRACKER_PETS_DIR"] = @"D:\data\pets",
            ["TOKENTRACKER_CODEX_PETS_DIR"] = @"D:\data\codex-pets",
        };

        var (root, privateRoot, legacyRoot) = PetCatalogPaths.Resolve(
            Home, key => env.TryGetValue(key, out var value) ? value : null);

        Assert.Equal(Path.GetFullPath(@"D:\data\pets"), root);
        Assert.Equal(Path.GetFullPath(@"D:\data\pets") + "-avatars", privateRoot);
        Assert.Equal(Path.GetFullPath(@"D:\data\codex-pets"), legacyRoot);
    }

    [Fact]
    public void TrailingSeparatorKeepsPrivateRootAsSibling()
    {
        var (root, privateRoot, _) = PetCatalogPaths.Resolve(Home, _ => @"D:\data\pets\");
        Assert.Equal(@"D:\data\pets", root);
        Assert.Equal(@"D:\data\pets-avatars", privateRoot);
    }

    [Fact]
    public void EmptyOverrideFallsBackToHomeDefault()
    {
        var (root, privateRoot, _) = PetCatalogPaths.Resolve(Home, _ => "");

        Assert.Equal(Path.Combine(Home, ".tokentracker", "pets"), root);
        Assert.Equal(root + "-avatars", privateRoot);
    }

    [Fact]
    public void NonEmptyOverrideIsNotTrimmed()
    {
        // Node uses `env || default`: only empty falls back, never trim user paths.
        const string custom = "  D:\\data\\pets  ";
        var (root, privateRoot, _) = PetCatalogPaths.Resolve(Home, _ => custom);

        Assert.Equal(Path.GetFullPath(custom), root);
        Assert.Equal(root + "-avatars", privateRoot);
    }

    [Fact]
    public void WhitespaceOnlyOverrideDoesNotThrow()
    {
        // Windows Path.GetFullPath rejects whitespace-only paths; the menu must
        // fall back safely instead of throwing.
        var (root, privateRoot, _) = PetCatalogPaths.Resolve(Home, _ => "   ");

        Assert.False(string.IsNullOrEmpty(root));
        Assert.Equal(root + "-avatars", privateRoot);
    }

    [Fact]
    public void InvalidPathFallsBackWithoutThrowingIntoMenu()
    {
        var (root, privateRoot, legacyRoot) = PetCatalogPaths.Resolve(
            Home, key => key == "TOKENTRACKER_PETS_DIR" ? "D:\\bad\0path" : null);

        Assert.Equal(Path.Combine(Home, ".tokentracker", "pets"), root);
        Assert.Equal(root + "-avatars", privateRoot);
        Assert.Equal(Path.Combine(Home, ".codex", "pets"), legacyRoot);
    }
}
