import XCTest

final class DashboardPresentationPolicyTests: XCTestCase {
    func testPresentingDashboardPromotesMenuBarAgentToRegularApp() {
        var policy = DashboardPresentationPolicy()

        XCTAssertEqual(
            policy.presentDashboard(),
            [.useRegularActivationPolicy, .showDashboardWindow]
        )
        XCTAssertEqual(policy.state, .dashboard)
    }

    func testTrafficLightCloseDemotesBeforeTheWindowFinishesClosingWithoutHidingPanels() {
        var policy = DashboardPresentationPolicy()
        _ = policy.presentDashboard()

        XCTAssertEqual(policy.prepareToCloseDashboard(), [.useAccessoryActivationPolicy])
        XCTAssertEqual(policy.state, .dashboardClosing)
        XCTAssertEqual(policy.completeDashboardClose(), [])
        XCTAssertEqual(policy.state, .menuBar)
    }

    func testReopeningBeforeCloseCompletionDefersFreshWindowPresentation() {
        var policy = DashboardPresentationPolicy()
        _ = policy.presentDashboard()
        _ = policy.prepareToCloseDashboard()

        XCTAssertEqual(policy.presentDashboard(), [.useRegularActivationPolicy])
        XCTAssertEqual(
            policy.completeDashboardClose(),
            [.useRegularActivationPolicy, .showDashboardWindow]
        )
        XCTAssertEqual(policy.state, .dashboard)
    }

    func testTerminationDoesNotScheduleBackgroundPresentation() {
        var policy = DashboardPresentationPolicy()
        _ = policy.presentDashboard()

        policy.beginTermination()

        XCTAssertEqual(policy.state, .terminating)
        XCTAssertEqual(policy.prepareToCloseDashboard(), [])
        XCTAssertEqual(policy.completeDashboardClose(), [])
        XCTAssertEqual(policy.presentDashboard(), [])
    }

    func testDashboardRouteURLBuilderPreservesQueryFragmentDeduplicatesAppAndEncodesSafely() throws {
        let base = "http://127.0.0.1:3721"

        let basic = try XCTUnwrap(DashboardRouteURLBuilder.buildURL(baseURLString: base, route: "/reset-radar"))
        XCTAssertEqual(basic.absoluteString, "http://127.0.0.1:3721/reset-radar?app=1")

        let dedupAndFragment = try XCTUnwrap(
            DashboardRouteURLBuilder.buildURL(
                baseURLString: base,
                route: "/reset-radar?app=1&provider=claude&app=0#evt-42"
            )
        )
        let comps = try XCTUnwrap(URLComponents(url: dedupAndFragment, resolvingAgainstBaseURL: false))
        XCTAssertEqual(comps.path, "/reset-radar")
        XCTAssertEqual(comps.fragment, "evt-42")
        XCTAssertEqual(comps.queryItems, [
            URLQueryItem(name: "provider", value: "claude"),
            URLQueryItem(name: "app", value: "1"),
        ])

        let withSpaces = try XCTUnwrap(
            DashboardRouteURLBuilder.buildURL(
                baseURLString: base,
                route: "reset-radar?q=hello world#top section"
            )
        )
        XCTAssertEqual(withSpaces.host, "127.0.0.1")
        XCTAssertEqual(withSpaces.port, 3721)
        let spaceComps = try XCTUnwrap(URLComponents(url: withSpaces, resolvingAgainstBaseURL: false))
        XCTAssertEqual(spaceComps.queryItems?.first(where: { $0.name == "q" })?.value, "hello world")
        XCTAssertEqual(spaceComps.queryItems?.filter { $0.name == "app" }.count, 1)
        XCTAssertEqual(spaceComps.fragment, "top section")

        let doubleSlash = try XCTUnwrap(
            DashboardRouteURLBuilder.buildURL(baseURLString: base, route: "//evil.com/phish")
        )
        XCTAssertEqual(doubleSlash.host, "127.0.0.1")
        XCTAssertEqual(doubleSlash.port, 3721)
        XCTAssertEqual(doubleSlash.path, "/evil.com/phish")
    }
}
