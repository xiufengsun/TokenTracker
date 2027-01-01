using Xunit;

namespace TokenTrackerWin.Tests;

/// <summary>
/// Pure-function tests for <see cref="DisplayTimeZone"/>: preference normalization,
/// DST-aware offsets, day-key boundaries in the chosen zone, and the 30-day window
/// start. All instants are fixed; nothing reads the machine clock or native settings.
/// </summary>
public sealed class DisplayTimeZoneTests
{
    [Theory]
    [InlineData(null, "system")]
    [InlineData("", "system")]
    [InlineData("   ", "system")]
    [InlineData("system", "system")]
    [InlineData("SYSTEM", "system")]
    [InlineData("UTC", "UTC")]
    [InlineData("Asia/Shanghai", "Asia/Shanghai")]
    [InlineData("America/New_York", "America/New_York")]
    [InlineData("Not/A_Zone", "system")]
    [InlineData("../../etc/passwd", "system")]
    [InlineData("Pacific Standard Time", "system")]
    public void NormalizeAcceptsIanaAndFallsBackToSystem(string? input, string expected)
    {
        Assert.Equal(expected, DisplayTimeZone.Normalize(input));
    }

    [Fact]
    public void ResolveReturnsRequestedZoneAndFallsBackToLocal()
    {
        Assert.Equal(TimeSpan.Zero, DisplayTimeZone.Resolve("UTC").BaseUtcOffset);
        Assert.Equal(TimeSpan.FromHours(8), DisplayTimeZone.Resolve("Asia/Shanghai").BaseUtcOffset);
        Assert.Equal(TimeSpan.FromHours(-5), DisplayTimeZone.Resolve("America/New_York").BaseUtcOffset);

        Assert.Equal(TimeZoneInfo.Local.Id, DisplayTimeZone.Resolve("system").Id);
        Assert.Equal(TimeZoneInfo.Local.Id, DisplayTimeZone.Resolve("Not/A_Zone").Id);
        Assert.Equal(TimeZoneInfo.Local.Id, DisplayTimeZone.Resolve("").Id);
    }

    [Fact]
    public void OffsetMinutesIsDstAwareForNewYork()
    {
        var winter = new DateTimeOffset(2026, 1, 15, 12, 0, 0, TimeSpan.Zero);
        var summer = new DateTimeOffset(2026, 7, 15, 12, 0, 0, TimeSpan.Zero);

        Assert.Equal(-300, DisplayTimeZone.OffsetMinutes(winter, "America/New_York"));
        Assert.Equal(-240, DisplayTimeZone.OffsetMinutes(summer, "America/New_York"));
        Assert.Equal(0, DisplayTimeZone.OffsetMinutes(winter, "UTC"));
        Assert.Equal(480, DisplayTimeZone.OffsetMinutes(winter, "Asia/Shanghai"));
        Assert.Equal(480, DisplayTimeZone.OffsetMinutes(summer, "Asia/Shanghai"));
    }

    [Fact]
    public void DayKeyUsesTheZonesCalendarDay()
    {
        // 00:30 UTC is still the previous evening in New York (UTC-5 in January),
        // already 08:30 the same day in Shanghai.
        var instant = new DateTimeOffset(2026, 1, 15, 0, 30, 0, TimeSpan.Zero);

        Assert.Equal("2026-01-15", DisplayTimeZone.DayKey(instant, "UTC"));
        Assert.Equal("2026-01-14", DisplayTimeZone.DayKey(instant, "America/New_York"));
        Assert.Equal("2026-01-15", DisplayTimeZone.DayKey(instant, "Asia/Shanghai"));

        // Summer (UTC-4): 00:30 UTC is 20:30 the previous day.
        var summer = new DateTimeOffset(2026, 7, 15, 0, 30, 0, TimeSpan.Zero);
        Assert.Equal("2026-07-14", DisplayTimeZone.DayKey(summer, "America/New_York"));
    }

    [Fact]
    public void DayKeyDaysAgoSubtractsCalendarDaysInTheZone()
    {
        var instant = new DateTimeOffset(2026, 1, 15, 0, 30, 0, TimeSpan.Zero);

        Assert.Equal("2025-12-17", DisplayTimeZone.DayKeyDaysAgo(29, instant, "UTC"));
        Assert.Equal("2025-12-17", DisplayTimeZone.DayKeyDaysAgo(29, instant, "Asia/Shanghai"));
        // New York's local day is already 2026-01-14, so 29 days earlier is 2025-12-16.
        Assert.Equal("2025-12-16", DisplayTimeZone.DayKeyDaysAgo(29, instant, "America/New_York"));
        Assert.Equal("2026-01-15", DisplayTimeZone.DayKeyDaysAgo(0, instant, "UTC"));
    }

    [Fact]
    public void ToZoneConvertsTheInstantAndKeepsTheOffset()
    {
        var utc = new DateTimeOffset(2026, 1, 15, 0, 30, 0, TimeSpan.Zero);
        var ny = DisplayTimeZone.ToZone(utc, "America/New_York");

        Assert.Equal(utc, ny.ToUniversalTime());
        Assert.Equal(TimeSpan.FromHours(-5), ny.Offset);
        Assert.Equal(new DateTime(2026, 1, 14, 19, 30, 0), ny.DateTime);

        var summer = DisplayTimeZone.ToZone(new DateTimeOffset(2026, 7, 15, 0, 30, 0, TimeSpan.Zero), "America/New_York");
        Assert.Equal(TimeSpan.FromHours(-4), summer.Offset);
        Assert.Equal(new DateTime(2026, 7, 14, 20, 30, 0), summer.DateTime);
    }

    [Fact]
    public void IanaIdReturnsThePreferenceOrTheLocalZonesIanaId()
    {
        Assert.Equal("UTC", DisplayTimeZone.IanaId("UTC"));
        Assert.Equal("Asia/Shanghai", DisplayTimeZone.IanaId("Asia/Shanghai"));
        Assert.Equal("America/New_York", DisplayTimeZone.IanaId("America/New_York"));

        var system = DisplayTimeZone.IanaId("system");
        Assert.False(string.IsNullOrWhiteSpace(system));
        Assert.True(TimeZoneInfo.FindSystemTimeZoneById(system).HasIanaId);
        Assert.Equal(system, DisplayTimeZone.IanaId("Not/A_Zone"));
    }

    [Theory]
    [InlineData("fixed:120", 120)]
    [InlineData("fixed:-300", -300)]
    [InlineData("fixed:330", 330)]
    [InlineData("fixed:345", 345)]
    [InlineData("fixed:525", 525)]
    [InlineData("fixed:-720", -720)]
    [InlineData("fixed:840", 840)]
    public void NormalizeAcceptsStrictFixedOffsets(string input, int minutes)
    {
        Assert.Equal(input, DisplayTimeZone.Normalize(input));
        Assert.Equal(minutes, DisplayTimeZone.TryFixedMinutes(input));
        Assert.True(DisplayTimeZone.IsFixed(input));
        Assert.Null(DisplayTimeZone.TryIanaId(input));
    }

    [Theory]
    [InlineData("fixed:121")]
    [InlineData("fixed:-721")]
    [InlineData("fixed:841")]
    [InlineData("fixed:abc")]
    [InlineData("fixed:")]
    [InlineData("fixed:120:00")]
    public void InvalidFixedOffsetsFallBackToSystem(string input)
    {
        Assert.Equal("system", DisplayTimeZone.Normalize(input));
        Assert.Null(DisplayTimeZone.TryFixedMinutes(input));
        Assert.False(DisplayTimeZone.IsFixed(input));
    }

    [Fact]
    public void FixedOffsetStaysConstantAcrossDstAndShiftsDayKeys()
    {
        var winter = new DateTimeOffset(2026, 1, 15, 12, 0, 0, TimeSpan.Zero);
        var summer = new DateTimeOffset(2026, 7, 15, 12, 0, 0, TimeSpan.Zero);
        Assert.Equal(-300, DisplayTimeZone.OffsetMinutes(winter, "America/New_York"));
        Assert.Equal(-240, DisplayTimeZone.OffsetMinutes(summer, "America/New_York"));
        Assert.Equal(120, DisplayTimeZone.OffsetMinutes(winter, "fixed:120"));
        Assert.Equal(120, DisplayTimeZone.OffsetMinutes(summer, "fixed:120"));
        Assert.Equal(345, DisplayTimeZone.OffsetMinutes(summer, "fixed:345"));
        Assert.False(DisplayTimeZone.Resolve("fixed:120").SupportsDaylightSavingTime);
        Assert.Equal("2026-07-01", DisplayTimeZone.DayKey(new DateTimeOffset(2026, 6, 30, 22, 30, 0, TimeSpan.Zero), "fixed:120"));
        Assert.Equal(new DateTime(2026, 7, 1, 2, 30, 0), DisplayTimeZone.ToZone(new DateTimeOffset(2026, 7, 1, 0, 30, 0, TimeSpan.Zero), "fixed:120").DateTime);
        Assert.Contains("fixed:120", DisplayTimeZone.BuildSetItemScript("fixed:120"));
        Assert.Contains("system", DisplayTimeZone.BuildSetItemScript("fixed:121"));
    }
}
