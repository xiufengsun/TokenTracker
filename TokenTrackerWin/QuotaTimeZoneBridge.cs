namespace TokenTrackerWin;

/// <summary>
/// The quota widget's current display-timezone preference and the script that
/// mirrors it into the widget page's localStorage. Kept free of WPF/WebView2 so
/// the rapid-switch / reload / origin-change behaviour is unit-testable.
/// </summary>
internal sealed class QuotaTimeZoneBridge
{
    private string _preference;

    public QuotaTimeZoneBridge(string? initial) =>
        _preference = DisplayTimeZone.Normalize(initial);

    public string Preference => _preference;

    /// <summary>Returns true when the normalized preference actually changed.</summary>
    public bool Apply(string? preference)
    {
        var normalized = DisplayTimeZone.Normalize(preference);
        if (normalized == _preference) return false;
        _preference = normalized;
        return true;
    }

    /// <summary>Script that writes the CURRENT preference into the page's localStorage.</summary>
    public string BuildSyncScript() => DisplayTimeZone.BuildSetItemScript(_preference);
}
