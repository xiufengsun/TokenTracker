using Xunit;

namespace TokenTrackerWin.Tests;

public sealed class DashboardRecoveryPolicyTests
{
    [Fact]
    public void KeepsCurrentRouteAndQueryOnTheLocalDashboard()
    {
        var path = DashboardRecoveryPolicy.ResolveReloadPath(
            "http://127.0.0.1:17680/limits?app=1&range=7d",
            "http://127.0.0.1:17680");

        Assert.Equal("/limits?app=1&range=7d", path);
    }

    [Fact]
    public void RootRouteReloadsTheNativeDashboardEntryPoint()
    {
        var path = DashboardRecoveryPolicy.ResolveReloadPath(
            "http://127.0.0.1:17680/",
            "http://127.0.0.1:17680");

        Assert.Equal("/?app=1", path);
    }

    [Fact]
    public void NeverReplaysAOneTimeOAuthCallback()
    {
        var path = DashboardRecoveryPolicy.ResolveReloadPath(
            "http://127.0.0.1:17680/auth/callback?insforge_code=abc&app=1",
            "http://127.0.0.1:17680");

        Assert.Null(path);
    }

    [Theory]
    [InlineData("https://example.com/limits?app=1", "http://127.0.0.1:17680")]
    [InlineData("http://127.0.0.1:9999/limits?app=1", "http://127.0.0.1:17680")]
    [InlineData("not a url", "http://127.0.0.1:17680")]
    [InlineData(null, "http://127.0.0.1:17680")]
    [InlineData("http://127.0.0.1:17680/limits", null)]
    public void IgnoresUrlsOutsideTheLocalDashboardOrigin(string? source, string? baseUrl)
    {
        Assert.Null(DashboardRecoveryPolicy.ResolveReloadPath(source, baseUrl));
    }
}
