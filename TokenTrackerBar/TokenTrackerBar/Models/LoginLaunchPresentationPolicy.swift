import Foundation

/// Decides whether a macOS process launch should open the Dashboard window.
///
/// Finder/Dock opens arrive with a launch Apple Event and should present the
/// Dashboard. Legacy login items set `keyAELaunchedAsLogInItem` on that event
/// and must stay quiet. `SMAppService.mainApp` login launches have **no**
/// launch Apple Event at all (`currentAppleEvent` is nil), which previously
/// collapsed to the "open Dashboard" branch (#989). Direct/dev launches with
/// no event and no registered login item still open the Dashboard so local
/// runs stay convenient.
enum LoginLaunchPresentationPolicy {
    static func shouldOpenDashboardOnLaunch(
        launchAppleEventPresent: Bool,
        launchedAsLoginItem: Bool,
        loginItemRegistered: Bool,
        launchedWithStartupArgument: Bool = false,
        launchedAfterUpdate: Bool = false
    ) -> Bool {
        // User-confirmed interactive updates pass `--updated` so the relaunched
        // app surfaces the dashboard and post-update release notes.
        if launchedAfterUpdate {
            return true
        }
        // Silent auto-update relaunch passes --startup so it stays quiet like a login
        // start, even though `open -n` still delivers a regular launch Apple Event
        // (#1096). Finder/Dock launches do not include that argument.
        if launchedWithStartupArgument || launchedAsLoginItem {
            return false
        }
        if launchAppleEventPresent {
            return true
        }
        // No launch Apple Event: quiet only when Launch at Login is registered
        // (the SMAppService login path). Otherwise treat as a direct/dev open.
        return !loginItemRegistered
    }
}
