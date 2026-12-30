import XCTest

final class ResetRadarIntegrationTests: XCTestCase {

    private let tracker = ResetRadarAlertTracker()

    private func makeEvent(
        id: String,
        provider: String = "codex",
        kind: String = "global_reset",
        scope: String = "all",
        stage: String = "announced",
        announcedAt: String? = "2026-12-29T00:00:00Z",
        verifiedAt: String? = nil,
        newlyConfirmed: Bool = false
    ) -> ResetRadarEvent {
        let resolvedVerifiedAt = verifiedAt ?? (stage == "confirmed" ? "2026-12-29T01:05:00Z" : nil)
        return ResetRadarEvent(
            id: id,
            provider: provider,
            kind: kind,
            scope: scope,
            title: "\(provider.capitalized) Reset",
            summary: "Global quota reset",
            sourceHandle: "@thsottiaux",
            sourceUrl: "https://x.com/thsottiaux/status/1",
            announcedAt: announcedAt,
            effectiveAt: "2026-12-29T01:00:00Z",
            expiresAt: "2026-12-31T01:00:00Z",
            stage: stage,
            verifiedAt: resolvedVerifiedAt,
            newlyConfirmed: newlyConfirmed
        )
    }

    func testDecodesSnakeCaseResetRadarPayload() throws {
        let json = """
        {
          "schema_version": 1,
          "fetched_at": "2026-12-29T06:00:00Z",
          "refresh_interval_seconds": 300,
          "healthy_sources": 2,
          "total_sources": 2,
          "upstream_ok": true,
          "upstream_error": null,
          "source_mode": "direct",
          "events": [
            {
              "id": "reset-beacon:evt-1",
              "provider": "codex",
              "kind": "banked_reset_credit",
              "scope": "banked_credit",
              "title": "Codex Banked Reset Credit",
              "summary": "Added a bonus reset credit to Pro accounts.",
              "source_handle": "@thsottiaux",
              "source_url": "https://x.com/thsottiaux/status/123",
              "announced_at": "2026-12-29T04:00:00Z",
              "effective_at": "2026-12-29T05:00:00Z",
              "expires_at": "2026-12-31T05:00:00Z",
              "stage": "confirmed",
              "verified_at": "2026-12-29T05:10:00Z",
              "newly_confirmed": true
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(ResetRadarResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.schemaVersion, 1)
        XCTAssertEqual(decoded.refreshIntervalSeconds, 300)
        XCTAssertEqual(decoded.events.count, 1)

        let event = try XCTUnwrap(decoded.events.first)
        XCTAssertEqual(event.id, "reset-beacon:evt-1")
        XCTAssertEqual(event.provider, "codex")
        XCTAssertEqual(event.kind, "banked_reset_credit")
        XCTAssertEqual(event.scope, "banked_credit")
        XCTAssertEqual(event.sourceHandle, "@thsottiaux")
        XCTAssertEqual(event.sourceUrl, "https://x.com/thsottiaux/status/123")
        XCTAssertEqual(event.announcedAt, "2026-12-29T04:00:00Z")
        XCTAssertEqual(event.effectiveAt, "2026-12-29T05:00:00Z")
        XCTAssertEqual(event.expiresAt, "2026-12-31T05:00:00Z")
        XCTAssertEqual(event.stage, "confirmed")
        XCTAssertEqual(event.verifiedAt, "2026-12-29T05:10:00Z")
        XCTAssertTrue(event.newlyConfirmed)
    }

    func testColdStartSuppressesSystemNotificationsButShowsPriorityBubble() {
        let announced = makeEvent(id: "evt-announced", stage: "announced")
        let rolling = makeEvent(id: "evt-rolling", stage: "rolling_out")
        let confirmedHistoric = makeEvent(id: "evt-confirmed", stage: "confirmed", newlyConfirmed: false)

        let result = tracker.evaluate(
            events: [announced, rolling, confirmedHistoric],
            snapshot: .init()
        )

        XCTAssertTrue(result.eventsToNotify.isEmpty, "Cold start must not spam system notifications")
        XCTAssertTrue(result.eventsToCelebrate.isEmpty, "Historic confirmed event without newly_confirmed must not celebrate")
        XCTAssertEqual(result.activeBubbleEvent?.id, "evt-confirmed", "Bubble picks confirmed over rolling_out and announced")
        XCTAssertTrue(result.snapshot.hasBaseline)
        XCTAssertEqual(result.snapshot.notifiedStageByEventId["evt-announced"], "announced")
        XCTAssertEqual(result.snapshot.notifiedStageByEventId["evt-rolling"], "rolling_out")
        XCTAssertEqual(result.snapshot.notifiedStageByEventId["evt-confirmed"], "confirmed")

        // Repeated poll with unchanged events stays completely quiet.
        let repeatResult = tracker.evaluate(
            events: [announced, rolling, confirmedHistoric],
            snapshot: result.snapshot
        )
        XCTAssertTrue(repeatResult.eventsToNotify.isEmpty)
        XCTAssertTrue(repeatResult.eventsToCelebrate.isEmpty)
        XCTAssertEqual(repeatResult.activeBubbleEvent?.id, "evt-confirmed")
    }

    func testNewEventNotificationAndStageUpgradeDeduplication() {
        // Establish empty baseline first.
        let baseline = tracker.evaluate(events: [], snapshot: .init()).snapshot
        XCTAssertTrue(baseline.hasBaseline)

        // New announced event notifies once.
        let announced = makeEvent(id: "evt-1", stage: "announced")
        let step1 = tracker.evaluate(events: [announced], snapshot: baseline)
        XCTAssertEqual(step1.eventsToNotify.map(\.id), ["evt-1"])
        XCTAssertTrue(step1.eventsToCelebrate.isEmpty)

        // Same stage again does not re-notify.
        let step1Repeat = tracker.evaluate(events: [announced], snapshot: step1.snapshot)
        XCTAssertTrue(step1Repeat.eventsToNotify.isEmpty)

        // Stage upgrade announced -> rolling_out notifies again.
        let rolling = makeEvent(id: "evt-1", stage: "rolling_out")
        let step2 = tracker.evaluate(events: [rolling], snapshot: step1Repeat.snapshot)
        XCTAssertEqual(step2.eventsToNotify.map(\.stage), ["rolling_out"])
        XCTAssertTrue(step2.eventsToCelebrate.isEmpty)

        // Stage upgrade rolling_out -> confirmed notifies and celebrates once.
        let confirmed = makeEvent(id: "evt-1", stage: "confirmed", newlyConfirmed: false)
        let step3 = tracker.evaluate(events: [confirmed], snapshot: step2.snapshot)
        XCTAssertEqual(step3.eventsToNotify.map(\.stage), ["confirmed"])
        XCTAssertEqual(step3.eventsToCelebrate.map(\.id), ["evt-1"])

        // Stage downgrade noise (confirmed -> rolling_out) must not re-notify or downgrade memory.
        let noisyDowngrade = tracker.evaluate(events: [rolling], snapshot: step3.snapshot)
        XCTAssertTrue(noisyDowngrade.eventsToNotify.isEmpty)
        XCTAssertEqual(noisyDowngrade.snapshot.notifiedStageByEventId["evt-1"], "confirmed")

        // Back to confirmed must not re-notify or re-celebrate.
        let step4 = tracker.evaluate(events: [confirmed], snapshot: noisyDowngrade.snapshot)
        XCTAssertTrue(step4.eventsToNotify.isEmpty)
        XCTAssertTrue(step4.eventsToCelebrate.isEmpty)
    }

    func testNewlyConfirmedCelebratesOnceEvenWithoutPriorStage() {
        let confirmedNow = makeEvent(id: "evt-fresh-confirmed", provider: "claude", stage: "confirmed", newlyConfirmed: true)
        let first = tracker.evaluate(events: [confirmedNow], snapshot: .init())
        XCTAssertEqual(first.eventsToCelebrate.map(\.id), ["evt-fresh-confirmed"])
        XCTAssertTrue(first.snapshot.celebratedEventIds.contains("evt-fresh-confirmed"))

        // Second poll with newlyConfirmed still true must not celebrate again.
        let second = tracker.evaluate(events: [confirmedNow], snapshot: first.snapshot)
        XCTAssertTrue(second.eventsToCelebrate.isEmpty)
    }

    func testDismissBubblePersistsSilencingAndAdvancesToNextEvent() {
        let suiteName = "ResetRadarIntegrationTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertTrue(ResetRadarAlertTracker.alertsEnabled(defaults: defaults))
        defaults.set(false, forKey: ResetRadarAlertTracker.alertsEnabledKey)
        XCTAssertFalse(ResetRadarAlertTracker.alertsEnabled(defaults: defaults))

        let high = makeEvent(id: "evt-high", stage: "rolling_out")
        let low = makeEvent(id: "evt-low", stage: "announced")
        let events = [low, high]

        let initial = tracker.evaluate(events: events, snapshot: ResetRadarAlertTracker.loadSnapshot(defaults: defaults))
        XCTAssertEqual(initial.activeBubbleEvent?.id, "evt-high")
        ResetRadarAlertTracker.saveSnapshot(initial.snapshot, defaults: defaults)

        // Dismiss top event -> switches immediately to the next remaining event.
        let afterFirstDismiss = tracker.dismissBubble(
            id: "evt-high",
            snapshot: ResetRadarAlertTracker.loadSnapshot(defaults: defaults),
            activeEvents: events
        )
        XCTAssertEqual(afterFirstDismiss.activeBubbleEvent?.id, "evt-low")
        ResetRadarAlertTracker.saveSnapshot(afterFirstDismiss.snapshot, defaults: defaults)

        // Reloading snapshot from UserDefaults preserves dismissal across polls/restarts.
        let reloadedEval = tracker.evaluate(
            events: events,
            snapshot: ResetRadarAlertTracker.loadSnapshot(defaults: defaults)
        )
        XCTAssertEqual(reloadedEval.activeBubbleEvent?.id, "evt-low")
        XCTAssertTrue(reloadedEval.snapshot.dismissedBubbleIds.contains("evt-high"))

        // Dismiss remaining event -> bubble becomes nil.
        let afterSecondDismiss = tracker.dismissBubble(
            id: "evt-low",
            snapshot: reloadedEval.snapshot,
            activeEvents: events
        )
        XCTAssertNil(afterSecondDismiss.activeBubbleEvent)
        ResetRadarAlertTracker.saveSnapshot(afterSecondDismiss.snapshot, defaults: defaults)

        let finalEval = tracker.evaluate(
            events: events,
            snapshot: ResetRadarAlertTracker.loadSnapshot(defaults: defaults)
        )
        XCTAssertNil(finalEval.activeBubbleEvent)
    }

    func testSnapshotPrunesHistoryBeyondFiftyEntriesWhileKeepingActiveEvents() {
        var seed = ResetRadarAlertTracker.Snapshot(hasBaseline: true)
        for index in 0..<70 {
            let id = String(format: "hist-%03d", index)
            seed.notifiedStageByEventId[id] = "announced"
            seed.celebratedEventIds.insert(id)
            seed.dismissedBubbleIds.insert(id)
        }
        let active = makeEvent(id: "aaa-active-event", stage: "confirmed", newlyConfirmed: true)
        seed.dismissedBubbleIds.insert(active.id)

        let result = tracker.evaluate(events: [active], snapshot: seed)
        XCTAssertLessThanOrEqual(result.snapshot.notifiedStageByEventId.count, ResetRadarAlertTracker.maxTrackedIDs)
        XCTAssertLessThanOrEqual(result.snapshot.celebratedEventIds.count, ResetRadarAlertTracker.maxTrackedIDs)
        XCTAssertLessThanOrEqual(result.snapshot.dismissedBubbleIds.count, ResetRadarAlertTracker.maxTrackedIDs)
        XCTAssertEqual(result.snapshot.notifiedStageByEventId[active.id], "confirmed")
        XCTAssertTrue(result.snapshot.celebratedEventIds.contains(active.id))
        XCTAssertTrue(result.snapshot.dismissedBubbleIds.contains(active.id))
        XCTAssertNil(result.activeBubbleEvent)
    }

    func testResetRadarLocalizedStringsReturnNonEmptyCopy() {
        XCTAssertFalse(Strings.resetRadarBubble(provider: "codex", stage: "confirmed", kind: "global_reset").isEmpty)
        XCTAssertFalse(Strings.resetRadarBubble(provider: "codex", stage: "rolling_out", kind: "banked_reset_credit").isEmpty)
        XCTAssertFalse(Strings.resetRadarBubble(provider: "claude", stage: "announced", kind: "limit_boost").isEmpty)
        XCTAssertTrue(Strings.resetRadarNotificationTitle(provider: "codex").contains("Codex"))
        XCTAssertFalse(Strings.resetRadarNotificationBody(provider: "claude", stage: "confirmed", kind: "global_reset").isEmpty)
        XCTAssertFalse(Strings.resetRadarCelebrationToast(provider: "codex", kind: "global_reset").isEmpty)
        XCTAssertTrue(Strings.resetRadarNotificationTitle(provider: "").contains("AI"))
        XCTAssertFalse(Strings.resetRadarNotificationTitle(provider: "").contains("Codex"))
        XCTAssertTrue(Strings.resetRadarNotificationTitle(provider: "unknown").contains("AI"))
    }

    func testOfflineOrUnhealthyResponseIsRejectedBeforeBaselineUpdate() throws {
        let offlineJSON = """
        {
          "schema_version": 1,
          "healthy_sources": 0,
          "total_sources": 2,
          "upstream_ok": false,
          "upstream_error": "network_error",
          "events": []
        }
        """
        let offline = try JSONDecoder().decode(ResetRadarResponse.self, from: Data(offlineJSON.utf8))
        XCTAssertEqual(offline.upstreamOk, false)
        XCTAssertEqual(offline.healthySources, 0)
        XCTAssertFalse(offline.isUsableForBaseline)

        let zeroHealthyEmpty = ResetRadarResponse(healthySources: 0, upstreamOk: true, events: [])
        XCTAssertFalse(zeroHealthyEmpty.isUsableForBaseline)

        let healthyEmpty = ResetRadarResponse(healthySources: 2, upstreamOk: true, events: [])
        XCTAssertTrue(healthyEmpty.isUsableForBaseline)

        let zeroHealthyWithCachedEvent = ResetRadarResponse(
            healthySources: 0,
            upstreamOk: true,
            events: [makeEvent(id: "evt-1")]
        )
        XCTAssertTrue(zeroHealthyWithCachedEvent.isUsableForBaseline)

        // Caller gating on `isUsableForBaseline` leaves an uninitialized snapshot untouched.
        var snapshot = ResetRadarAlertTracker.Snapshot()
        if offline.isUsableForBaseline {
            snapshot = tracker.evaluate(events: offline.events, snapshot: snapshot).snapshot
        }
        XCTAssertFalse(snapshot.hasBaseline)
    }

    func testLossyDecodingSkipsMalformedEventsAndPreservesMissingProvider() throws {
        let json = """
        {
          "schema_version": 1,
          "healthy_sources": 2,
          "upstream_ok": true,
          "events": [
            { "provider": "codex", "stage": "announced" },
            "corrupted-string-entry",
            null,
            { "id": 12345, "provider": "codex" },
            {
              "id": "valid-missing-provider",
              "stage": "announced",
              "kind": "global_reset"
            },
            {
              "id": "claude:valid-1",
              "provider": "claude",
              "stage": "confirmed",
              "newly_confirmed": true
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(ResetRadarResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.events.map(\.id), ["valid-missing-provider", "claude:valid-1"])
        XCTAssertEqual(decoded.events[0].provider, "", "Missing provider must not be fabricated as codex")
        XCTAssertEqual(decoded.events[1].provider, "claude")
    }

    func testLRUPruningKeepsRecentClaudeEventsOverOlderLexicographicallyLargerIDs() {
        var seed = ResetRadarAlertTracker.Snapshot(hasBaseline: true)
        // 55 older "zz-codex-*" entries (lexicographically greater than "claude:*")
        for index in 0..<55 {
            let id = String(format: "zz-codex-%03d", index)
            seed.notifiedStageByEventId[id] = "announced"
            seed.celebratedEventIds.insert(id)
            seed.dismissedBubbleIds.insert(id)
            seed.lastSeenAtByEventId[id] = Double(100 + index)
        }
        // A recent claude event that is no longer in the active feed but was seen much more recently.
        let recentClaudeID = "claude:recent-2026"
        seed.notifiedStageByEventId[recentClaudeID] = "confirmed"
        seed.celebratedEventIds.insert(recentClaudeID)
        seed.dismissedBubbleIds.insert(recentClaudeID)
        seed.lastSeenAtByEventId[recentClaudeID] = 9_999

        let active = makeEvent(id: "codex:live-now", stage: "announced")
        let result = tracker.evaluate(events: [active], snapshot: seed, now: 10_000)

        XCTAssertEqual(result.snapshot.notifiedStageByEventId.count, ResetRadarAlertTracker.maxTrackedIDs)
        XCTAssertEqual(result.snapshot.notifiedStageByEventId[recentClaudeID], "confirmed")
        XCTAssertTrue(result.snapshot.celebratedEventIds.contains(recentClaudeID))
        XCTAssertTrue(result.snapshot.dismissedBubbleIds.contains(recentClaudeID))
        XCTAssertNil(result.snapshot.notifiedStageByEventId["zz-codex-000"], "Oldest entries should be evicted first")
    }

    func testSameStageBubbleSelectionPrefersMostRecentVerifiedOrAnnouncedTimestamp() {
        let olderConfirmed = makeEvent(
            id: "evt-older",
            stage: "confirmed",
            announcedAt: "2026-12-29T01:00:00Z",
            verifiedAt: "2026-12-29T02:00:00Z"
        )
        let newerConfirmed = makeEvent(
            id: "evt-newer",
            stage: "confirmed",
            announcedAt: "2026-12-29T00:30:00Z",
            verifiedAt: "2026-12-29T05:00:00.500Z"
        )
        let evalConfirmed = tracker.evaluate(
            events: [olderConfirmed, newerConfirmed],
            snapshot: .init()
        )
        XCTAssertEqual(evalConfirmed.activeBubbleEvent?.id, "evt-newer")

        let olderAnnounced = makeEvent(
            id: "ann-older",
            stage: "announced",
            announcedAt: "2026-12-29T01:00:00Z",
            verifiedAt: nil
        )
        let newerAnnounced = makeEvent(
            id: "ann-newer",
            stage: "announced",
            announcedAt: "2026-12-29T06:00:00Z",
            verifiedAt: nil
        )
        let evalAnnounced = tracker.evaluate(
            events: [olderAnnounced, newerAnnounced],
            snapshot: .init()
        )
        XCTAssertEqual(evalAnnounced.activeBubbleEvent?.id, "ann-newer")
    }

    func testCannotDeliverNotificationsDoesNotConsumeNotificationSlot() {
        let baseline = tracker.evaluate(events: [], snapshot: .init()).snapshot
        XCTAssertTrue(baseline.hasBaseline)

        let announced = makeEvent(id: "evt-pending-perm", stage: "announced")

        // While permission is .notDetermined / disabled, do not notify and do not mark as notified.
        let blocked = tracker.evaluate(
            events: [announced],
            snapshot: baseline,
            canDeliverNotifications: false
        )
        XCTAssertTrue(blocked.eventsToNotify.isEmpty)
        XCTAssertNil(blocked.snapshot.notifiedStageByEventId["evt-pending-perm"])
        XCTAssertEqual(blocked.activeBubbleEvent?.id, "evt-pending-perm")

        // Once permission is granted, the event is delivered without being lost.
        let granted = tracker.evaluate(
            events: [announced],
            snapshot: blocked.snapshot,
            canDeliverNotifications: true
        )
        XCTAssertEqual(granted.eventsToNotify.map(\.id), ["evt-pending-perm"])
        XCTAssertEqual(granted.snapshot.notifiedStageByEventId["evt-pending-perm"], "announced")
    }

    func testGlobalResetConfirmedBubbleIncludesTapCTAAndFrenchGlobaleAcrossLocales() {
        let previousPref = NativeLocalization.currentPreference
        defer { NativeLocalization.storePreference(previousPref) }

        let expectations: [(locale: String, expectedCTA: String, extraSubstring: String?)] = [
            ("en", "Tap to view", nil),
            ("zh-CN", "点我查看", nil),
            ("zh-TW", "點我查看", nil),
            ("ja", "タップで確認", nil),
            ("ko", "눌러서 확인", nil),
            ("fr", "Cliquez pour voir", "globale"),
        ]

        for item in expectations {
            NativeLocalization.storePreference(item.locale)
            let bubble = Strings.resetRadarBubble(provider: "codex", stage: "confirmed", kind: "global_reset")
            XCTAssertTrue(bubble.contains(item.expectedCTA), "Missing CTA in locale \(item.locale): \(bubble)")
            if let extra = item.extraSubstring {
                XCTAssertTrue(bubble.lowercased().contains(extra), "Missing '\(extra)' in locale \(item.locale): \(bubble)")
            }
            let unknownBubble = Strings.resetRadarBubble(provider: "", stage: "announced", kind: "limit_boost")
            XCTAssertTrue(unknownBubble.contains("AI"), "Expected AI fallback in locale \(item.locale): \(unknownBubble)")
            XCTAssertFalse(unknownBubble.contains("Codex"), "Unexpected Codex fallback in locale \(item.locale): \(unknownBubble)")
        }
    }
}
