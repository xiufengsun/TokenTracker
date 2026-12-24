namespace TokenTrackerWin;

/// <summary>Keep the next launch in the tray instead of showing a panel.</summary>
internal static class SilentStart
{
    private static readonly NativeBooleanPreference Preference = new("StartSilently");
    public static bool Enabled => Preference.Enabled;
    public static bool Set(bool value) => Preference.Set(value);

    internal static bool Set(bool value, string settingsPath, Func<string, string>? readAllText = null) =>
        Preference.Set(value, settingsPath, readAllText);
}
