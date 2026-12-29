namespace TokenTrackerWin;

/// <summary>
/// Tray left-click behavior preference (issue #1191). Stored inverted in the
/// shared native-settings.json ("TrayClickOpensDashboard") so the default
/// (missing key) is the compact popover, matching the macOS menu-bar popover.
/// </summary>
internal static class TrayPopoverPreference
{
    private static readonly NativeBooleanPreference Preference = new("TrayClickOpensDashboard");

    public static bool Enabled => !Preference.Enabled;

    public static bool Set(bool enabled) => Preference.Set(!enabled);

    internal static bool EnabledAt(string settingsPath) => !Preference.Read(settingsPath);

    internal static bool Set(bool enabled, string settingsPath, Func<string, string>? readAllText = null)
        => Preference.Set(!enabled, settingsPath, readAllText);
}
