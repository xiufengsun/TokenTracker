using Xunit;

namespace TokenTrackerWin;

public sealed class DashboardClosePolicyTests
{
    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public void DefaultOrOAuthCloseHidesWithoutQuitting(bool quitOnClose, bool oauthInFlight)
    {
        var policy = new DashboardClosePolicy { QuitOnClose = quitOnClose };
        int hides = 0, quits = 0;
        policy.Request(oauthInFlight, () => hides++, () => quits++);
        Assert.Equal(1, hides);
        Assert.Equal(0, quits);
    }

    [Fact]
    public void OptedInCloseQueuesOneQuitAfterOAuthCompletes()
    {
        var policy = new DashboardClosePolicy { QuitOnClose = true };
        int hides = 0, quits = 0;
        policy.Request(true, () => hides++, () => quits++);
        policy.Request(false, () => hides++, () => quits++);
        policy.Request(false, () => hides++, () => quits++);
        Assert.Equal(1, hides);
        Assert.Equal(1, quits);
    }

    [Fact]
    public void QuitOnCloseIsOptInAndPersistsAcrossInstances()
    {
        var dir = Directory.CreateTempSubdirectory("tt-close-");
        try
        {
            var path = Path.Combine(dir.FullName, "native-settings.json");
            var setting = new NativeBooleanPreference("QuitOnClose");
            Assert.False(setting.Read(path));
            File.WriteAllText(path, """{"QuitOnClose":"true","StartSilently":true}""");
            Assert.False(setting.Read(path));
            Assert.True(setting.Set(true, path));
            Assert.True(new NativeBooleanPreference("QuitOnClose").Read(path));
            Assert.True(setting.Set(false, path));
            Assert.False(new NativeBooleanPreference("QuitOnClose").Read(path));
            Assert.True(new NativeBooleanPreference("StartSilently").Read(path));
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }
}
