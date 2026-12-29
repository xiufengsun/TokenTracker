import Foundation

/// Pure state machine for the app's two presentations:
/// a background menu-bar agent and a foreground Dashboard window.
///
/// Keeping this free of AppKit makes the Dock/close ordering testable without
/// launching an application. `DashboardPresentationCoordinator` applies the
/// returned commands to `NSApp` on the main actor.
enum DashboardPresentationState: Equatable {
    case menuBar
    case dashboard
    case dashboardClosing
    case terminating
}

enum DashboardPresentationCommand: Equatable {
    case useRegularActivationPolicy
    case useAccessoryActivationPolicy
    case showDashboardWindow
}

struct DashboardPresentationPolicy {
    private(set) var state: DashboardPresentationState = .menuBar
    private var reopenAfterClose = false

    /// Presenting the Dashboard turns the menu-bar agent into a foreground app.
    /// Reassert the policy on every request so a prior modal alert cannot leave
    /// an already-created Dashboard window without a Dock tile.
    mutating func presentDashboard() -> [DashboardPresentationCommand] {
        switch state {
        case .menuBar:
            state = .dashboard
            return [.useRegularActivationPolicy, .showDashboardWindow]
        case .dashboard:
            return [.useRegularActivationPolicy, .showDashboardWindow]
        case .dashboardClosing:
            // AppKit has already accepted the close. Defer recreation until its
            // closing turn completes instead of trying to resurrect that window.
            reopenAfterClose = true
            return [.useRegularActivationPolicy]
        case .terminating:
            return []
        }
    }

    /// This is intentionally called from `windowShouldClose`, before AppKit
    /// starts the traffic-light close animation. Changing to `.accessory` from
    /// `windowWillClose` is too late on recent macOS releases and can leave the
    /// Dock tile visible until focus changes.
    mutating func prepareToCloseDashboard() -> [DashboardPresentationCommand] {
        guard state == .dashboard else { return [] }
        state = .dashboardClosing
        return [.useAccessoryActivationPolicy]
    }

    /// Run after the Dashboard's close has completed. Deliberately do not hide
    /// `NSApp`: that is a global operation which also hides the independent
    /// Dynamic Island and desktop-pet panels. `.accessory` already removed the
    /// Dock tile before the window close began.
    mutating func completeDashboardClose() -> [DashboardPresentationCommand] {
        guard state == .dashboardClosing else { return [] }
        if reopenAfterClose {
            reopenAfterClose = false
            state = .dashboard
            return [.useRegularActivationPolicy, .showDashboardWindow]
        }
        state = .menuBar
        return []
    }

    mutating func beginTermination() {
        state = .terminating
        reopenAfterClose = false
    }
}

/// Safe URL builder for local SPA routes opened inside `DashboardWindowController`.
/// Always pins scheme/host/port to `baseURLString`, preserves query items and
/// `#fragment`, deduplicates `app=1`, and percent-encodes raw characters safely.
enum DashboardRouteURLBuilder {
    static func buildURL(baseURLString: String, route: String) -> URL? {
        guard var baseComponents = URLComponents(string: baseURLString) else { return nil }
        let trimmed = route.trimmingCharacters(in: .whitespacesAndNewlines)

        let withoutFragment: String
        let fragment: String?
        if let hashIndex = trimmed.firstIndex(of: "#") {
            withoutFragment = String(trimmed[..<hashIndex])
            let rawFragment = String(trimmed[trimmed.index(after: hashIndex)...])
            fragment = rawFragment.removingPercentEncoding ?? rawFragment
        } else {
            withoutFragment = trimmed
            fragment = nil
        }

        let rawPath: String
        let rawQuery: String?
        if let queryIndex = withoutFragment.firstIndex(of: "?") {
            rawPath = String(withoutFragment[..<queryIndex])
            rawQuery = String(withoutFragment[withoutFragment.index(after: queryIndex)...])
        } else {
            rawPath = withoutFragment
            rawQuery = nil
        }

        let strippedPath = rawPath.drop(while: { $0 == "/" })
        if strippedPath.isEmpty {
            baseComponents.path = ""
        } else {
            let decodedPath = String(strippedPath).removingPercentEncoding ?? String(strippedPath)
            baseComponents.path = "/" + decodedPath
        }

        var queryItems: [URLQueryItem] = []
        if let rawQuery, !rawQuery.isEmpty {
            if let parsed = URLComponents(string: "http://localhost?" + rawQuery)?.queryItems {
                queryItems = parsed
            } else {
                queryItems = rawQuery
                    .split(separator: "&", omittingEmptySubsequences: true)
                    .map { pair in
                        let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                        let rawName = String(parts[0])
                        let name = rawName.removingPercentEncoding ?? rawName
                        let value: String? = parts.count > 1
                            ? (String(parts[1]).removingPercentEncoding ?? String(parts[1]))
                            : nil
                        return URLQueryItem(name: name, value: value)
                    }
            }
        }
        queryItems.removeAll { $0.name == "app" }
        queryItems.append(URLQueryItem(name: "app", value: "1"))
        baseComponents.queryItems = queryItems
        baseComponents.fragment = fragment
        return baseComponents.url
    }
}
