using Xunit;

namespace TokenTrackerWin;

public sealed class UpdateCheckerSilentInstallTests
{
    [Fact]
    public void SilentInstallerArgumentsRelaunchOnlyAfterASuccessfulInstall()
    {
        var arguments = UpdateChecker.BuildSilentInstallerArguments(
            @"C:\Users\user\AppData\Local\TokenTracker\updates\TokenTracker-Setup-1.5.19.exe",
            @"C:\Users\user\AppData\Local\Programs\TokenTracker\TokenTracker.exe");

        Assert.Contains("/VERYSILENT", arguments, StringComparison.Ordinal);
        Assert.Contains("/FORCECLOSEAPPLICATIONS", arguments, StringComparison.Ordinal);
        Assert.Contains("&& start \"\"", arguments, StringComparison.Ordinal);
        Assert.DoesNotMatch(@"[^&]& start ", arguments);
        Assert.Contains("--startup", arguments, StringComparison.Ordinal);
        Assert.DoesNotContain(UpdateChecker.PostUpdateArgument, arguments, StringComparison.Ordinal);
        Assert.StartsWith("/c ", arguments, StringComparison.Ordinal);
    }

    [Fact]
    public void SilentInstallerArgumentsQuoteTheSetupAndAppPaths()
    {
        var setup = @"C:\Program Files\TokenTracker\TokenTracker-Setup.exe";
        var app = @"C:\Program Files\TokenTracker\TokenTracker.exe";
        var defaultArguments = UpdateChecker.BuildSilentInstallerArguments(setup, app);
        var openAfterUpdateArguments = UpdateChecker.BuildSilentInstallerArguments(
            setup, app, openDashboardAfterUpdate: true);

        Assert.Contains($"\"{setup}\"", defaultArguments, StringComparison.Ordinal);
        Assert.Contains($"\"{app}\" --startup", defaultArguments, StringComparison.Ordinal);
        Assert.Contains($"\"{app}\" {UpdateChecker.PostUpdateArgument}", openAfterUpdateArguments, StringComparison.Ordinal);
    }

    [Fact]
    public void PostUpdateLaunchOpensDashboardEvenWhenSilentStartIsEnabled()
    {
        Assert.True(UpdateChecker.HasPostUpdateArgument(["--updated"]));
        Assert.True(UpdateChecker.HasPostUpdateArgument(["--UPDATED"]));
        Assert.False(UpdateChecker.HasPostUpdateArgument(["--startup"]));

        Assert.True(UpdateChecker.ShouldOpenDashboardOnLaunch(
            hasDeepLink: false,
            launchedAtStartup: false,
            silentStartEnabled: true,
            launchedAfterUpdate: true));

        Assert.False(UpdateChecker.ShouldOpenDashboardOnLaunch(
            hasDeepLink: false,
            launchedAtStartup: true,
            silentStartEnabled: false,
            launchedAfterUpdate: false));

        Assert.False(UpdateChecker.ShouldOpenDashboardOnLaunch(
            hasDeepLink: false,
            launchedAtStartup: false,
            silentStartEnabled: true,
            launchedAfterUpdate: false));

        Assert.True(UpdateChecker.ShouldOpenDashboardOnLaunch(
            hasDeepLink: false,
            launchedAtStartup: false,
            silentStartEnabled: false,
            launchedAfterUpdate: false));

        Assert.False(UpdateChecker.ShouldOpenDashboardOnLaunch(
            hasDeepLink: true,
            launchedAtStartup: false,
            silentStartEnabled: false,
            launchedAfterUpdate: true));
    }
}
