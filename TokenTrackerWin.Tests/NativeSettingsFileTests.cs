using System.Text.Json.Nodes;
using Xunit;

namespace TokenTrackerWin.Tests;

/// <summary>
/// Tests for the shared native-settings.json writer: updates merge with existing
/// keys, writes are serialized and atomic, and unreadable or corrupted files are
/// never overwritten.
/// </summary>
public sealed class NativeSettingsFileTests : IDisposable
{
    private readonly string _directory = Path.Combine(
        Path.GetTempPath(), "tokentracker-native-settings-" + Guid.NewGuid().ToString("N"));

    private string SettingsPath => Path.Combine(_directory, "native-settings.json");

    public NativeSettingsFileTests() => Directory.CreateDirectory(_directory);

    public void Dispose()
    {
        try { Directory.Delete(_directory, recursive: true); } catch { /* best effort */ }
    }

    [Fact]
    public void UpdatePreservesOtherKeys()
    {
        File.WriteAllText(SettingsPath, "{\"Locale\":\"zh\",\"PetVisible\":true}");

        Assert.True(NativeSettingsFile.TryUpdateAt(SettingsPath, "DisplayTimeZone", "Asia/Shanghai"));

        var saved = JsonNode.Parse(File.ReadAllText(SettingsPath))!;
        Assert.Equal("zh", saved["Locale"]!.GetValue<string>());
        Assert.True(saved["PetVisible"]!.GetValue<bool>());
        Assert.Equal("Asia/Shanghai", saved["DisplayTimeZone"]!.GetValue<string>());
    }

    [Fact]
    public void MutateOverloadMergesMultipleKeys()
    {
        File.WriteAllText(SettingsPath, "{\"Locale\":\"zh\"}");

        Assert.True(NativeSettingsFile.TryUpdateAt(SettingsPath, root =>
        {
            root["CurrencySymbol"] = "¥";
            root["CurrencyRate"] = 6.5m;
        }));

        var saved = JsonNode.Parse(File.ReadAllText(SettingsPath))!;
        Assert.Equal("zh", saved["Locale"]!.GetValue<string>());
        Assert.Equal("¥", saved["CurrencySymbol"]!.GetValue<string>());
        Assert.Equal(6.5m, saved["CurrencyRate"]!.GetValue<decimal>());
    }

    [Fact]
    public void UpdateCreatesMissingFileAndDirectory()
    {
        var nested = Path.Combine(_directory, "nested", "deeper", "native-settings.json");

        Assert.True(NativeSettingsFile.TryUpdateAt(nested, "DisplayTimeZone", "UTC"));

        Assert.Equal("UTC", JsonNode.Parse(File.ReadAllText(nested))!["DisplayTimeZone"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("{broken")]
    [InlineData("[]")]
    [InlineData("null")]
    [InlineData("")]
    public void CorruptedFileIsLeftUntouched(string json)
    {
        File.WriteAllText(SettingsPath, json);

        Assert.False(NativeSettingsFile.TryUpdateAt(SettingsPath, "DisplayTimeZone", "Asia/Shanghai"));
        Assert.Equal(json, File.ReadAllText(SettingsPath));
    }

    [Fact]
    public void ReadFailureLeavesFileUntouched()
    {
        const string original = "{\"Locale\":\"zh\"}";
        File.WriteAllText(SettingsPath, original);

        Assert.False(NativeSettingsFile.TryUpdateAt(
            SettingsPath, "DisplayTimeZone", "Asia/Shanghai",
            _ => throw new IOException("Injected transient read error")));
        Assert.Equal(original, File.ReadAllText(SettingsPath));
    }

    [Fact]
    public async Task ConcurrentUpdatesKeepEveryKey()
    {
        File.WriteAllText(SettingsPath, "{\"Locale\":\"zh\"}");

        var tasks = Enumerable.Range(0, 24)
            .Select(i => Task.Run(() =>
                Assert.True(NativeSettingsFile.TryUpdateAt(SettingsPath, "Key" + i, "v" + i))))
            .ToArray();
        await Task.WhenAll(tasks);

        var saved = JsonNode.Parse(File.ReadAllText(SettingsPath))!;
        Assert.Equal("zh", saved["Locale"]!.GetValue<string>());
        for (var i = 0; i < 24; i++)
            Assert.Equal("v" + i, saved["Key" + i]!.GetValue<string>());
    }

    [Fact]
    public void UpdateLeavesNoTemporaryFiles()
    {
        Assert.True(NativeSettingsFile.TryUpdateAt(SettingsPath, "DisplayTimeZone", "UTC"));

        Assert.Empty(Directory.GetFiles(_directory, "*.tmp-*"));
        Assert.Equal(new[] { SettingsPath }, Directory.GetFiles(_directory));
    }

    [Fact]
    public async Task BooleanPreferenceAndOtherWritersShareLockAndAtomicWrite()
    {
        File.WriteAllText(SettingsPath, "{\"Locale\":\"zh\"}");

        var tasks = new List<Task>();
        for (var i = 0; i < 12; i++)
        {
            var n = i;
            tasks.Add(Task.Run(() =>
                Assert.True(new NativeBooleanPreference("Flag" + n).Set(true, SettingsPath))));
            tasks.Add(Task.Run(() =>
                Assert.True(NativeSettingsFile.TryUpdateAt(SettingsPath, "Key" + n, "v" + n))));
        }
        await Task.WhenAll(tasks);

        var saved = JsonNode.Parse(File.ReadAllText(SettingsPath))!;
        Assert.Equal("zh", saved["Locale"]!.GetValue<string>());
        for (var i = 0; i < 12; i++)
        {
            Assert.True(saved["Flag" + i]!.GetValue<bool>());
            Assert.Equal("v" + i, saved["Key" + i]!.GetValue<string>());
        }
        Assert.Empty(Directory.GetFiles(_directory, "*.tmp-*"));
    }
}
