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
}
