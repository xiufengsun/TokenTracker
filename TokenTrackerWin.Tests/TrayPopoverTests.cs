using Xunit;

namespace TokenTrackerWin.Tests;

public sealed class TrayPopoverTests
{
    [Fact]
    public void PlacementOpensAboveBottomTaskbarAndClampsToWorkingArea()
    {
        var work = (Left: 0, Top: 0, Right: 1920, Bottom: 1040);
        var (left, top) = TrayPopoverPlacement.Compute(
            anchorX: 1500, anchorY: 1060,
            work.Left, work.Top, work.Right, work.Bottom,
            width: 360, height: 500);

        Assert.InRange(left, work.Left + TrayPopoverPlacement.Margin, work.Right - 360 - TrayPopoverPlacement.Margin);
        Assert.Equal(work.Bottom - 500 - TrayPopoverPlacement.Margin, top);
    }

    [Fact]
    public void PlacementClampsLeftEdgeWhenAnchorNearLeftOfTray()
    {
        var (left, top) = TrayPopoverPlacement.Compute(
            anchorX: 10, anchorY: 1060,
            workLeft: 0, workTop: 0, workRight: 1920, workBottom: 1040,
            width: 360, height: 500);

        Assert.Equal(TrayPopoverPlacement.Margin, left);
        Assert.True(top >= TrayPopoverPlacement.Margin);
    }

    [Fact]
    public void PlacementAnchorsNearSideTaskbarInsideWorkingArea()
    {
        var (left, top) = TrayPopoverPlacement.Compute(
            anchorX: 1900, anchorY: 600,
            workLeft: 0, workTop: 0, workRight: 1920, workBottom: 1080,
            width: 360, height: 500);

        Assert.Equal(1920 - 360 - TrayPopoverPlacement.Margin, left);
        Assert.Equal(600 - 250, top);
    }

    [Fact]
    public void PlacementReturnsOriginWhenPopoverLargerThanWorkArea()
    {
        var (left, top) = TrayPopoverPlacement.Compute(
            anchorX: 100, anchorY: 100,
            workLeft: 0, workTop: 0, workRight: 200, workBottom: 300,
            width: 360, height: 500);

        Assert.Equal(0, left);
        Assert.Equal(0, top);
    }

    [Fact]
    public void FitCapsScaledHeightToWorkingArea()
    {
        var (width, height) = TrayPopoverPlacement.Fit(
            width: 540, height: 750, workWidth: 1920, workHeight: 720);

        Assert.Equal(540, width);
        Assert.Equal(720 - TrayPopoverPlacement.Margin * 2, height);
    }

    [Fact]
    public void FitKeepsSizeWhenItAlreadyFits()
    {
        var (width, height) = TrayPopoverPlacement.Fit(
            width: 360, height: 500, workWidth: 1920, workHeight: 1040);

        Assert.Equal((360, 500), (width, height));
    }

    [Fact]
    public void PreferenceDefaultsToCompactPopoverEnabled()
    {
        var path = Path.Combine(Path.GetTempPath(), $"tt-tray-popover-{Guid.NewGuid():N}.json");
        try
        {
            Assert.True(TrayPopoverPreference.EnabledAt(path));
            Assert.True(TrayPopoverPreference.Set(false, path));
            Assert.False(TrayPopoverPreference.EnabledAt(path));
            Assert.True(TrayPopoverPreference.Set(true, path));
            Assert.True(TrayPopoverPreference.EnabledAt(path));
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public void PreferencePreservesOtherSettings()
    {
        var path = Path.Combine(Path.GetTempPath(), $"tt-tray-popover-{Guid.NewGuid():N}.json");
        try
        {
            File.WriteAllText(path, "{\"QuitOnClose\":true}");
            Assert.True(TrayPopoverPreference.Set(false, path));
            using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(path));
            Assert.True(doc.RootElement.GetProperty("QuitOnClose").GetBoolean());
            Assert.True(doc.RootElement.GetProperty("TrayClickOpensDashboard").GetBoolean());
            Assert.False(TrayPopoverPreference.EnabledAt(path));
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }
}
