namespace TokenTrackerWin;

/// <summary>
/// Pure placement math for the tray popover (issue #1191). The popover opens
/// near the tray click point and stays inside the monitor's working area.
/// </summary>
internal static class TrayPopoverPlacement
{
    public const int Margin = 8;
    public const int AnchorOffset = 12;

    public static (int Left, int Top) Compute(
        int anchorX,
        int anchorY,
        int workLeft,
        int workTop,
        int workRight,
        int workBottom,
        int width,
        int height,
        int margin = Margin)
    {
        var minLeft = workLeft + margin;
        var maxLeft = workRight - width - margin;
        var left = anchorX - width + AnchorOffset;
        left = maxLeft < minLeft ? workLeft : Math.Clamp(left, minLeft, maxLeft);

        var minTop = workTop + margin;
        var maxTop = workBottom - height - margin;
        int top;
        if (anchorY >= workBottom)
            top = maxTop; // bottom taskbar: open above it
        else if (anchorY <= workTop)
            top = minTop; // top taskbar: open below it
        else
            top = anchorY - height / 2;
        top = maxTop < minTop ? workTop : Math.Clamp(top, minTop, maxTop);

        return (left, top);
    }

    /// <summary>
    /// Cap a DPI-scaled popover size so it fits inside the monitor's working area
    /// with the same margin used by <see cref="Compute"/>. Without this, 150%
    /// scaling turns the 500-DIP height into 750 px, taller than a 720 px work area.
    /// </summary>
    public static (int Width, int Height) Fit(
        int width,
        int height,
        int workWidth,
        int workHeight,
        int margin = Margin)
    {
        var maxWidth = Math.Max(1, workWidth - margin * 2);
        var maxHeight = Math.Max(1, workHeight - margin * 2);
        return (Math.Min(width, maxWidth), Math.Min(height, maxHeight));
    }
}
