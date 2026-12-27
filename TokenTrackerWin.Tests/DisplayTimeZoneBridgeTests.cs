using System.Text.Json;
using Xunit;

namespace TokenTrackerWin.Tests;

/// <summary>
/// Regression tests for the dashboard/quota timezone bridge helpers:
/// read interpretation (missing key / failure vs a real "system" choice), the
/// revision gate that discards stale in-flight reads, and the quota widget's
/// current-value sync script across rapid switches, reload, origin change and a
/// not-yet-ready WebView.
/// </summary>
public sealed class DisplayTimeZoneBridgeTests
{
    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("null")]
    [InlineData("undefined")]
    [InlineData("\"\"")]
    [InlineData("123")]
    [InlineData("{broken")]
    public void InterpretPageValueRejectsMissingOrUnreadableValues(string? raw)
    {
        Assert.Null(DisplayTimeZone.InterpretPageValue(raw));
    }

    [Fact]
    public void InterpretPageValueRejectsNull()
    {
        Assert.Null(DisplayTimeZone.InterpretPageValue(null));
    }

    [Theory]
    [InlineData("\"system\"", "system")]
    [InlineData("\"Asia/Shanghai\"", "Asia/Shanghai")]
    [InlineData("\"America/New_York\"", "America/New_York")]
    public void InterpretPageValueKeepsPresentStrings(string raw, string expected)
    {
        Assert.Equal(expected, DisplayTimeZone.InterpretPageValue(raw));
    }

    [Fact]
    public void InterpretPageValueUnescapesJsonString()
    {
        Assert.Equal("a\"b", DisplayTimeZone.InterpretPageValue("\"a\\\"b\""));
    }

    [Fact]
    public void ReadGateRequiresSuccessfulNavigation()
    {
        var gate = new DisplayTimeZoneReadGate();
        Assert.False(gate.NavigationSucceeded);
        var token = gate.BeginRead();
        Assert.Null(gate.CompleteRead(token, "\"Asia/Shanghai\"", readSucceeded: true));

        gate.BeginNavigation();
        gate.CompleteNavigation(false);
        token = gate.BeginRead();
        Assert.Null(gate.CompleteRead(token, "\"Asia/Shanghai\"", readSucceeded: true));

        gate.CompleteNavigation(true);
        token = gate.BeginRead();
        Assert.Equal("Asia/Shanghai", gate.CompleteRead(token, "\"Asia/Shanghai\"", readSucceeded: true));
    }

    [Fact]
    public void ReadGateTreatsPresentSystemAsRealChoiceButMissingAsNoUpdate()
    {
        var gate = new DisplayTimeZoneReadGate();
        gate.CompleteNavigation(true);

        var token = gate.BeginRead();
        Assert.Equal("system", gate.CompleteRead(token, "\"system\"", readSucceeded: true));

        token = gate.BeginRead();
        Assert.Null(gate.CompleteRead(token, "null", readSucceeded: true));
        token = gate.BeginRead();
        Assert.Null(gate.CompleteRead(token, null, readSucceeded: true));
        token = gate.BeginRead();
        Assert.Null(gate.CompleteRead(token, "\"Asia/Shanghai\"", readSucceeded: false));
    }

    [Fact]
    public void ReadGateDiscardsStaleReadAfterNewerEvents()
    {
        var gate = new DisplayTimeZoneReadGate();
        gate.CompleteNavigation(true);

        var oldToken = gate.BeginRead();     // read started for navigation load
        gate.Invalidate();                   // 'timezone' message arrives
        gate.Invalidate();                   // nativeSetting message arrives
        Assert.Null(gate.CompleteRead(oldToken, "\"America/New_York\"", readSucceeded: true));

        var newToken = gate.BeginRead();
        Assert.Equal("Europe/Berlin", gate.CompleteRead(newToken, "\"Europe/Berlin\"", readSucceeded: true));
    }

    [Fact]
    public void ReadGateDiscardsReadAcrossNavigation()
    {
        var gate = new DisplayTimeZoneReadGate();
        gate.CompleteNavigation(true);
        var token = gate.BeginRead();
        gate.BeginNavigation();
        Assert.Null(gate.CompleteRead(token, "\"Asia/Tokyo\"", readSucceeded: true));
    }

    [Fact]
    public void BuildSetItemScriptWritesNormalizedJsonAndReportsSuccess()
    {
        var script = DisplayTimeZone.BuildSetItemScript("Asia/Shanghai");
        Assert.Contains("tokentracker.display_timezone", script);
        Assert.Contains("\"Asia/Shanghai\"", script);
        Assert.Contains(";true;}catch(e){false;}", script);

        var fallback = DisplayTimeZone.BuildSetItemScript("x');alert(1);//");
        Assert.Contains("\"system\"", fallback);
        Assert.DoesNotContain("alert", fallback);
    }

    [Fact]
    public void SeedStateAtoBThenNewOriginSeedsLatestWithoutOverwritingUserChoice()
    {
        var state = new DisplayTimeZoneSeedState();

        // A: initial registration.
        Assert.True(state.TryPlan("America/New_York", out var removeA, out var scriptA, out var genA));
        Assert.Null(removeA);
        Assert.Contains("\"America/New_York\"", scriptA!);
        Assert.True(state.TryCommit(genA, "script-a"));

        // B: switch replaces the seed script (removes A, registers B).
        Assert.True(state.TryPlan("Asia/Tokyo", out var removeB, out var scriptB, out var genB));
        Assert.Equal("script-a", removeB);
        Assert.Contains("\"Asia/Tokyo\"", scriptB!);
        Assert.DoesNotContain("America/New_York", scriptB!);
        Assert.False(state.TryCommit(genA, "stale-id")); // stale registration ignored
        Assert.True(state.TryCommit(genB, "script-b"));
        Assert.False(state.TryPlan("Asia/Tokyo", out _, out _, out _)); // no redundant registration

        // New origin (key absent) seeds the latest native value B, not A.
        Assert.Equal("Asia/Tokyo", SimulateSeed(scriptB!, null));
        // An existing valid user setting is never overwritten by the seed.
        Assert.Equal("Europe/Berlin", SimulateSeed(scriptB!, "Europe/Berlin"));
    }

    private static string? SimulateSeed(string script, string? existing)
    {
        Assert.Contains("if(!localStorage.getItem('tokentracker.display_timezone'))", script);
        const string marker = "localStorage.setItem('tokentracker.display_timezone',";
        var start = script.IndexOf(marker, StringComparison.Ordinal) + marker.Length;
        var end = script.IndexOf(");", start, StringComparison.Ordinal);
        var value = JsonSerializer.Deserialize<string>(script[start..end]);
        return existing ?? value;
    }

    [Fact]
    public void QuotaSyncBarrierRapidSwitchesOnlyPushLatestSuccess()
    {
        var bridge = new QuotaTimeZoneBridge("system");
        var sync = new QuotaTimeZoneSyncState();
        var gen = sync.Generation;

        Assert.True(bridge.Apply("America/New_York"));
        var seqA = sync.Next();
        Assert.True(bridge.Apply("Asia/Shanghai"));
        var seqB = sync.Next();
        Assert.True(bridge.Apply("Europe/Berlin"));
        var seqC = sync.Next();

        Assert.False(sync.ShouldPushContext(gen, seqA, "true"));
        Assert.False(sync.ShouldPushContext(gen, seqB, "true"));
        Assert.True(sync.ShouldPushContext(gen, seqC, "true"));
        Assert.False(sync.ShouldPushContext(gen, seqC, "false"));
        Assert.False(sync.ShouldPushContext(gen, seqC, "undefined"));
        Assert.False(sync.ShouldPushContext(gen, seqC, null));
        Assert.Contains("\"Europe/Berlin\"", bridge.BuildSyncScript());
    }

    [Fact]
    public void QuotaSyncBarrierInvalidatesOnNavigationStartAndViewRecreation()
    {
        var sync = new QuotaTimeZoneSyncState();
        var gen = sync.Generation;
        var seqBeforeNavigation = sync.Next();

        sync.Invalidate(); // NavigationStarting / ReleaseView / ShowFallback
        Assert.False(sync.ShouldPushContext(gen, seqBeforeNavigation, "true"));
        Assert.False(sync.ShouldPushContext(gen, sync.Next(), "true")); // captured old generation

        var newGen = sync.Generation;
        var seqAfterNavigation = sync.Next();
        Assert.True(sync.ShouldPushContext(newGen, seqAfterNavigation, "true"));
    }

    [Fact]
    public void QuotaBridgeRapidSwitchesKeepLatestValue()
    {
        var bridge = new QuotaTimeZoneBridge("system");
        Assert.True(bridge.Apply("America/New_York"));
        Assert.True(bridge.Apply("Asia/Shanghai"));
        Assert.True(bridge.Apply("Europe/Berlin"));
        Assert.False(bridge.Apply("Europe/Berlin"));
        Assert.Equal("Europe/Berlin", bridge.Preference);
        var script = bridge.BuildSyncScript();
        Assert.Contains("\"Europe/Berlin\"", script);
        Assert.DoesNotContain("America/New_York", script);
        Assert.DoesNotContain("Asia/Shanghai", script);
    }

    [Fact]
    public void QuotaBridgeSyncScriptUsesCurrentValueAfterApplyBeforeReadyReloadOrOriginChange()
    {
        var bridge = new QuotaTimeZoneBridge("America/New_York");
        // Switched while the WebView is not ready (no core yet).
        Assert.True(bridge.Apply("Asia/Tokyo"));
        // Ready handshake / NavigationCompleted after reload, widget recreation
        // or a server-port (origin) change writes the CURRENT value, never the
        // value captured at initialization.
        Assert.Contains("\"Asia/Tokyo\"", bridge.BuildSyncScript());
        Assert.DoesNotContain("America/New_York", bridge.BuildSyncScript());
    }

    [Fact]
    public void QuotaBridgeNormalizesInvalidAndSameValues()
    {
        var bridge = new QuotaTimeZoneBridge(null);
        Assert.Equal("system", bridge.Preference);
        Assert.False(bridge.Apply("system"));
        Assert.False(bridge.Apply("Not/A_Zone"));
        Assert.True(bridge.Apply("Asia/Shanghai"));
        Assert.True(bridge.Apply("Not/A_Zone"));
        Assert.Equal("system", bridge.Preference);
    }
}
