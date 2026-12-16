import DroverKit
import Foundation
import Testing
@testable import MenuBarCore

// Latency and cohesion (CONTRACT additions 2026-12): attention, freshness, sticky manager host, sweep and focus events, the
// notifications loop surviving a 401, lifecycle reconnects. Old daemons' shapes keep decoding.

private func summaryBody(_ s: Summary) -> Data {
    okBody(String(decoding: (try? JSONEncoder().encode(s)) ?? Data(), as: UTF8.self))
}

@MainActor
@Suite struct CohesionDecodeTests {
    @Test(.enabled(if: SharedFixturesTests.load("native.summary.attention.json") != nil))
    func attentionFixtureDecodes() throws {
        let e = try JSONDecoder().decode(MenuBarCore.OpEnvelope<Summary>.self, from: #require(SharedFixturesTests.load("native.summary.attention.json")))
        let s = try #require(e.result)
        #expect(s.attentionCount == 4)
        #expect(s.attention?.stalled == 2 && s.attention?.waiting == 2)
        #expect(s.attention?.stalledItems.count == 2)
        #expect(s.hosts.first { $0.name == "demo-box" }?.isStale == true)
        #expect(s.hosts.first { $0.name == "local" }?.isStale == false)
        #expect(s.manager?.presence.state == ManagerPresence.State.unreachable)
        #expect(s.manager?.host == "demo-box")
        // Identity: the title first, then folder and host.
        let w = try #require(s.waiting.first)
        #expect(w.label.primary == "demo-build")
        #expect(w.label.secondary.contains("demo"))
    }

    @Test(.enabled(if: SharedFixturesTests.load("native.summary.json") != nil))
    func oldShapeKeepsDecodingAndCountsWaiting() throws {
        let e = try JSONDecoder().decode(MenuBarCore.OpEnvelope<Summary>.self, from: #require(SharedFixturesTests.load("native.summary.json")))
        let s = try #require(e.result)
        #expect(s.attention == nil)
        #expect(s.attentionCount == s.totals.waiting)
        #expect(s.hosts.allSatisfy { !$0.isStale })
        #expect(BadgeState(summary: s, connection: .live).count == s.totals.waiting)
    }

    @Test func malformedNewFieldsNeverFailTheSummary() throws {
        let json = #"""
        {"generatedAt":"t","hosts":[{"name":"a","up":true,"waiting":0,"working":0,"idle":0,"stale":"yes","asOf":5}],
         "waiting":[{"id":"1","name":"n","host":"a","engine":"claude","kind":"question","headline":"h","identity":"oops"}],
         "working":[],"totals":{"waiting":1,"working":0,"idle":0,"hosts":1},
         "manager":{"up":true,"reachable":"maybe","lastSeenAt":12},"attention":{"count":"x"}}
        """#
        let s = try JSONDecoder().decode(Summary.self, from: Data(json.utf8))
        #expect(s.waiting.count == 1)
        #expect(s.attentionCount >= 0)
        #expect(s.manager?.up == true)
    }

    @Test(.enabled(if: SharedFixturesTests.load("native.summary.attention.json") != nil))
    func badgeUsesTheDaemonsCountAndSaysTheSplit() throws {
        let e = try JSONDecoder().decode(MenuBarCore.OpEnvelope<Summary>.self, from: #require(SharedFixturesTests.load("native.summary.attention.json")))
        let badge = BadgeState(summary: e.result, connection: .live)
        #expect(badge.count == 4)
        #expect(badge.accessibilityLabel.contains("2 waiting") && badge.accessibilityLabel.contains("2 stalled"))
    }
}

@MainActor
@Suite struct CohesionStoreTests {
    private func store(_ t: FakeTransport, tokens: [TokenKind: String] = [.main: secret]) -> MenuBarStore {
        let s = MenuBarStore(preferences: { .default }, tokens: StaticTokens(tokens), transport: t)
        s.sleep = { _ in try await Task.sleep(for: .milliseconds(2)) }
        return s
    }

    nonisolated private static func summary(managerHost: String?) -> Summary {
        var s = Summary.preview
        s.manager = ManagerState(up: true, lastNoteAt: nil, host: managerHost)
        return s
    }

    @Test func freshnessIsLiveOnlyWithAnOpenStreamAndFreshData() async throws {
        let t = FakeTransport(data: { _ in (200, summaryBody(.preview)) })
        let s = store(t)
        #expect(s.freshness().kind == .notConfigured || s.freshness().kind == .loading)
        await s.refresh()
        // Data landed but no stream is open: not "Live".
        let f = s.freshness()
        #expect(f.kind == .reconnecting)
        #expect(f.label == "Reconnecting…")
        // Old data reads as its age.
        let later = s.freshness(now: Date().addingTimeInterval(150))
        #expect(later.label != "Live")
    }

    @Test func aFailedRefreshKeepsTheDataAndSaysOffline() async throws {
        let ok = Counter()
        let t = FakeTransport(data: { _ in ok.next() == 0 ? (200, summaryBody(.preview)) : (500, Data()) })
        let s = store(t)
        await s.refresh()
        await s.refresh()
        #expect(s.summary == .preview, "the last good board stays")
        #expect(s.freshness().kind == .failed)
    }

    @Test func managerHostIsStickyAcrossASummaryThatLeavesItOut() async throws {
        let calls = Counter()
        let t = FakeTransport(data: { r in
            switch r.url?.path {
            case "/api/op/native.summary": return (200, summaryBody(calls.next() == 0 ? Self.summary(managerHost: "demo-box") : Self.summary(managerHost: nil)))
            case "/api/op/openclaw.sweep": return (200, okBody("{}"))
            default: return (404, Data())
            }
        })
        let s = store(t)
        await s.refresh()
        await s.refresh()
        try await s.sweepManager()
        let sweep = try #require(t.requests(path: "/api/op/openclaw.sweep").first)
        #expect(try bodyJSON(sweep.httpBody)["host"] as? String == "demo-box")
        // Never fell back to the board lookup that would say "local".
        #expect(t.requests(path: "/api/op/native.board").isEmpty)
        #expect(s.sweepNote == "Sweep requested")
    }

    @Test func aFailedBoardLookupIsNotCachedAsLocal() async throws {
        let board = Counter()
        let t = FakeTransport(data: { r in
            switch r.url?.path {
            case "/api/op/native.board": return board.next() == 0 ? (500, Data()) : (200, okBody(#"{"manager":{"up":true,"host":"demo-box"}}"#))
            case "/api/op/openclaw.sweep": return (200, okBody("{}"))
            default: return (404, Data())
            }
        })
        let s = store(t)
        try await s.sweepManager()
        try await s.sweepManager()
        let sweeps = t.requests(path: "/api/op/openclaw.sweep")
        #expect(sweeps.count == 2)
        #expect(try bodyJSON(sweeps[0].httpBody)["host"] == nil)
        #expect(try bodyJSON(sweeps[1].httpBody)["host"] as? String == "demo-box", "the failed lookup did not stick")
    }

    @Test func sweepEventsReplaceTheNoteInTheManagersOwnWords() throws {
        let s = store(FakeTransport())
        // The manager's host is known from the summary; an event from another host's manager is not this one's.
        let body = String(decoding: try JSONEncoder().encode(Self.summary(managerHost: "demo-box")), as: UTF8.self)
        s.handle(SSEEvent(event: "summary", data: body, id: nil))
        s.handle(SSEEvent(event: "manager", data: #"{"type":"sweep","phase":"requested","host":"other-box"}"#, id: nil))
        #expect(s.sweepNote == nil)
        s.handle(SSEEvent(event: "manager", data: #"{"type":"sweep","phase":"requested","host":"demo-box"}"#, id: nil))
        #expect(s.sweepNote == "Sweep requested")
        s.handle(SSEEvent(event: "manager", data: #"{"type":"sweep","phase":"accepted","host":"demo-box"}"#, id: nil))
        #expect(s.sweepNote == "Sweep accepted by the manager")
        s.handle(SSEEvent(event: "manager", data: #"{"type":"sweep","phase":"failed","host":"demo-box","error":"timed out"}"#, id: nil))
        #expect(s.sweepNote?.hasPrefix("Sweep failed") == true)
        #expect(s.sweepNote?.contains("sweeping") == false)
        // A sweep event never becomes a reply.
        #expect(s.manager.isEmpty)
    }

    @Test func focusFromAnotherSurfaceIsFollowedAndOwnIsIgnored() throws {
        let s = store(FakeTransport())
        s.handle(SSEEvent(event: "focus", data: #"{"id":"abc","host":"demo-box","name":"demo-lint","source":"menubar","at":1}"#, id: nil))
        #expect(s.followedFocus == nil, "its own announcement coming back is not news")
        let tick = s.focusTick
        s.handle(SSEEvent(event: "focus", data: #"{"id":"abc","host":"demo-box","name":"demo-lint","source":"mac","at":2}"#, id: nil))
        #expect(s.followedFocus?.source == .mac)
        #expect(s.focusTick == tick + 1)
        #expect(s.isFollowed(id: "abc", host: "demo-box"))
        #expect(!s.isFollowed(id: "abc", host: "other"))
        // Garbage is ignored.
        s.handle(SSEEvent(event: "focus", data: "{nope", id: nil))
        #expect(s.followedFocus?.id == "abc")
    }

    @Test func announcingFocusTellsTheDaemonAndToleratesItBeingUnknown() async throws {
        let t = FakeTransport(data: { _ in (404, Data()) })
        let s = store(t)
        s.announceFocus(id: "abc", host: "demo-box", name: "demo-lint")
        for _ in 0..<200 where t.requests(path: "/api/op/focus.set").isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        let req = try #require(t.requests(path: "/api/op/focus.set").first)
        let body = try bodyJSON(req.httpBody)
        #expect(body["source"] as? String == "menubar")
        #expect(body["id"] as? String == "abc" && body["host"] as? String == "demo-box")
        #expect(s.lastError == nil, "a daemon without focus.set is not an error to show")
    }

    @Test func notificationsLoopSurvivesA401AndSaysSoWhileItFails() async throws {
        let n = Counter()
        let t = FakeTransport(data: { r in
            guard r.url?.path == "/api/op/native.notifications" else { return (404, Data()) }
            // Baseline works; then three 401s; then it works again.
            let i = n.next()
            if i >= 1 && i <= 3 { return (401, Data()) }
            return (200, okBody(#"{"cursor":"c\#(i)","items":[]}"#))
        })
        let s = store(t)
        var sawIssue = false
        s.start()
        for _ in 0..<600 where n.value < 8 {
            if s.notificationsIssue == .unauthorized { sawIssue = true }
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(n.value >= 8, "the loop kept asking after the 401s instead of ending")
        #expect(sawIssue, "it said the token was rejected while it failed")
        #expect(s.notificationsIssue == nil, "and cleared that once a request worked")
        s.stop()
    }

    @Test func notificationsLoopSurvivesATransientError() async throws {
        let n = Counter()
        let t = FakeTransport(data: { r in
            guard r.url?.path == "/api/op/native.notifications" else { return (404, Data()) }
            return n.next() == 1 ? (500, Data()) : (200, okBody(#"{"cursor":"c","items":[]}"#))
        })
        let s = store(t)
        s.start()
        for _ in 0..<600 where n.value < 5 { try await Task.sleep(for: .milliseconds(5)) }
        #expect(n.value >= 5)
        #expect(s.notificationsIssue == nil)
        s.stop()
    }

    @Test func wakeReconnectsTheStreamAndRefreshesAtOnce() async throws {
        let t = FakeTransport(data: { r in
            r.url?.path == "/api/op/native.summary" ? (200, summaryBody(.preview)) : (200, okBody(#"{"cursor":"c","items":[]}"#))
        }, lines: { _, _ in (200, ["event: hello", #"data: {"host":"demo-mini"}"#, ""]) })
        let s = store(t)
        s.start()
        for _ in 0..<400 where t.requests(path: "/api/stream").isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        let streams = t.requests(path: "/api/stream").count
        let summaries = t.requests(path: "/api/op/native.summary").count
        #expect(streams >= 1)
        s.lifecycle(.wokeFromSleep, now: Date().addingTimeInterval(120))
        for _ in 0..<400 where t.requests(path: "/api/stream").count <= streams { try await Task.sleep(for: .milliseconds(5)) }
        #expect(t.requests(path: "/api/stream").count > streams, "a new stream opened without waiting out a backoff")
        for _ in 0..<400 where t.requests(path: "/api/op/native.summary").count <= summaries { try await Task.sleep(for: .milliseconds(5)) }
        #expect(t.requests(path: "/api/op/native.summary").count > summaries, "and the board was fetched at once")
        s.stop()
    }

    @Test func lifecycleSignalsBeforeStartDoNothing() {
        let t = FakeTransport()
        let s = store(t)
        s.lifecycle(.wokeFromSleep)
        s.networkPath("satisfied|en0")
        #expect(t.requests.isEmpty)
    }
}
