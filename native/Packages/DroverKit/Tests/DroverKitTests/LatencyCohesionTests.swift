import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import DroverKit

/// CONTRACT additions 2026-12 (feat/latency-cohesion): attention, freshness, manager reachability, identity, partial
/// prompts, focus and sweep. Every new field is optional on the wire: old-shape fixtures must keep decoding too.
@Suite struct LatencyCohesionTests {
    private func envelope<T: Decodable & Sendable>(_ name: String, as: T.Type = T.self) throws -> T {
        let data = try #require(Fixtures.data(name), "missing fixture \(name)")
        return try #require(try JSONDecoder().decode(OpEnvelope<T>.self, from: data).result, "\(name) has no result")
    }

    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    // MARK: models

    @Test func summaryCarriesAttentionStaleHostsAndManagerReachability() throws {
        let s: NativeSummary = try envelope("native.summary.attention.json")
        let a = try #require(s.attention)
        #expect(a.count == 4 && a.waiting == 2 && a.stalled == 2)
        #expect(a.items.map(\.kind?.rawValue) == ["decision", "question", "unfinished", "unsent-input"])
        #expect(a.stalledItems.map(\.name) == ["demo-lint", "demo-notes"])
        #expect(a.waitingItems.count == 2)
        #expect(s.attentionCount == 4, "the daemon's number, not totals.waiting")
        #expect(s.totals.waiting == 2)
        let box = try #require(s.hosts.first { $0.name == "demo-box" })
        #expect(box.isStale && box.asOf != nil && box.error == "demo-box: sessions.list timed out" && !box.up)
        #expect(s.hosts.first { $0.name == "local" }?.isStale == false)
        #expect(s.manager.reachable == false && s.manager.lastSeenAt != nil && s.manager.host == "demo-box")
        #expect(s.manager.presence.state == .unreachable)
        #expect(s.waiting[0].identity?.title == "demo-build" && s.waiting[0].identity?.folder == "demo")
        #expect(s.working[0].identity?.host == "demo-box")
    }

    @Test func boardCarriesStaleStripsIdentityAndAttention() throws {
        let b: NativeBoard = try envelope("native.board.stale.json")
        #expect(b.attentionCount == 2 && b.attention?.stalled == 1)
        #expect(b.hosts.first { $0.name == "demo-box" }?.isStale == true)
        #expect(b.hosts.first { $0.name == "demo-box" }?.asOf != nil)
        let stale = b.strips.filter { $0.stale == true }
        #expect(stale.map(\.host) == ["demo-box", "demo-box"], "the stale host's rows stay, marked")
        #expect(b.strips[0].identity?.window == "demo:1")
        #expect(b.strips[1].identity?.title == "Fix the demo parser", "the title is not the strip's name")
        #expect(b.manager.presence.state == .unreachable && b.manager.host == "demo-box")
    }

    @Test func oldShapesStillDecodeWithoutTheNewFields() throws {
        let s: NativeSummary = try envelope("native.summary.json")
        #expect(s.attention == nil && s.attentionCount == s.totals.waiting, "falls back to the waiting lane")
        #expect(s.hosts.allSatisfy { $0.stale == nil && $0.asOf == nil && $0.error == nil })
        #expect(s.manager.reachable == nil && s.manager.lastSeenAt == nil)
        #expect(s.manager.presence.state == .up, "an older daemon reads as reachable")
        #expect(s.waiting.allSatisfy { $0.identity == nil })
        let b: NativeBoard = try envelope("native.board.json")
        #expect(b.attention == nil && b.attentionCount == b.totals.waiting)
        #expect(b.strips.allSatisfy { $0.stale == nil && $0.identity == nil })
        let down = NativeSummary.ManagerState(up: false, lastNoteAt: nil)
        #expect(down.presence.state == .down)
    }

    @Test func malformedNewFieldsDropThemselvesNeverTheBoard() throws {
        let json = #"""
        {"generatedAt":"2026-12-16T06:30:00.000Z",
         "hosts":[{"name":"a","up":true,"waiting":0,"working":0,"idle":0,"stale":"yes","asOf":{"x":1},"error":7}],
         "waiting":[{"id":"1","name":"n","host":"a","engine":"claude","since":null,"kind":"decision","headline":"h","identity":"oops"}],
         "working":[{"id":"2","name":"w","host":"a","engine":"codex","headline":"x","identity":5}],
         "totals":{"waiting":1,"working":1,"idle":0,"hosts":1},
         "manager":{"up":true,"reachable":"maybe","lastSeenAt":"not a time"},
         "attention":"lots","somethingNew":{"a":1}}
        """#
        let s = try JSONDecoder().decode(NativeSummary.self, from: Data(json.utf8))
        #expect(s.attention == nil && s.attentionCount == 1)
        #expect(s.hosts[0].stale == nil && s.hosts[0].asOf == nil && s.hosts[0].error == nil)
        #expect(s.waiting[0].identity == nil && s.working[0].identity == nil)
        #expect(s.manager.reachable == nil && s.manager.lastSeenAt == nil)
    }

    @Test func attentionToleratesOddItemsAndUnknownKinds() throws {
        let a = try JSONDecoder().decode(Attention.self, from: Data(#"""
        {"count":3,"waiting":1,"stalled":2,"oldestSince":null,
         "items":[{"id":"a","kind":"future-kind","headline":"h"},{"nope":1},{"id":"b","kind":"held","since":"2026-12-16T06:00:00.000Z"}]}
        """#.utf8))
        #expect(a.items.map(\.id) == ["a", "b"], "an item without an id is dropped, not the list")
        #expect(a.items[0].isStalled && a.items[0].kind?.phrase == "future-kind")
        #expect(a.items[1].isStalled == false)
        // A count the daemon left out is the sum of its parts.
        let b = try JSONDecoder().decode(Attention.self, from: Data(#"{"waiting":2,"stalled":3}"#.utf8))
        #expect(b.count == 5 && b.items.isEmpty)
    }

    @Test func summaryAndBoardRoundTripTheirNewFields() throws {
        let s: NativeSummary = try envelope("native.summary.attention.json")
        let again = try JSONDecoder().decode(NativeSummary.self, from: JSONEncoder().encode(s))
        #expect(again == s, "the widget cache file keeps attention, stale hosts and identity")
        let b: NativeBoard = try envelope("native.board.stale.json")
        #expect(try JSONDecoder().decode(NativeBoard.self, from: JSONEncoder().encode(b)) == b)
    }

    @Test func promptsPartialAndSessionTitle() throws {
        let l: PromptsList = try envelope("prompts.list.partial.json")
        #expect(l.partial == true && l.isPartial)
        #expect(l.unansweredHosts == ["demo-box", "demo-lab"])
        #expect(l.partialNote == "2 hosts did not answer (demo-box, demo-lab)")
        #expect(l.prompts[0].sessionTitle == "Fix the demo parser")
        #expect(l.prompts[0].rowLabel == SessionLabel(primary: "Fix the demo parser", secondary: "demo · demo-mac"))
        // No sessionTitle: the label, then folder and host from the cwd.
        #expect(l.prompts[1].rowLabel == SessionLabel(primary: "work", secondary: "webapp · demo-mac"))
        let old: PromptsList = try envelope("prompts.list.json")
        #expect(old.partial == nil && old.prompts.allSatisfy { $0.sessionTitle == nil && $0.identity == nil })
        #expect(old.unansweredHosts == ["demo-spare"], "a sink copy is still a host that did not answer")
        #expect(old.downHosts.isEmpty)
    }

    @Test func promptsPartialNoteWordsOneHost() {
        let l = PromptsList(prompts: [], perHost: [.init(host: "a", ok: true), .init(host: "b", ok: false)], partial: true)
        #expect(l.partialNote == "b did not answer")
        #expect(PromptsList(prompts: [], partial: true).partialNote == "A host did not answer")
        #expect(PromptsList(prompts: []).partialNote == nil && !PromptsList(prompts: []).isPartial)
    }

    @Test func focusAndSweepResults() throws {
        let set: FocusSetResult = try envelope("focus.set.json")
        let f = try #require(set.focus)
        #expect(f.source == .web && f.name == "demo-build" && f.opHost == "local")
        #expect(f.affordance == "Opened in the web UI: demo-build")
        #expect(f.isFrom(.web) && !f.isFrom(.mac))
        #expect(f.names(id: "00000000-demo-4000-8000-000000000001", host: nil), "a missing host is local")
        #expect(!f.names(id: "00000000-demo-4000-8000-000000000001", host: "demo-box"))
        let got: FocusEnvelope = try envelope("focus.get.json")
        #expect(got.focus == f)
        let empty: FocusEnvelope = try envelope("focus.get.empty.json")
        #expect(empty.focus == nil)
        let sweep: SweepResult = try envelope("openclaw.sweep.json")
        #expect(sweep.sweepId == "sw-0000000000a1" && sweep.host == "demo-box" && sweep.requestedAt != nil)
        #expect(sweep.requestedNote == "Sweep requested")
        let older = try JSONDecoder().decode(SweepResult.self, from: Data(#"{"queued":"sweep now"}"#.utf8))
        #expect(older.sweepId == nil && older.queued == "sweep now")
    }

    @Test func sweepAndFocusEventsOffTheStream() throws {
        let events = SSEParserTests.parse(try #require(Fixtures.all["events.manager.sweep.sse.txt"]))
        let manager = events.filter { $0.kind == .manager }
        #expect(manager.count == 3)
        let sweeps = manager.compactMap(\.sweepEvent)
        #expect(sweeps.map(\.phase) == [.requested, .accepted], "a reply's delta is not a sweep")
        #expect(sweeps.map(\.wording) == ["Sweep requested", "Sweep accepted by the manager"])
        #expect(sweeps[0].sweepId == "sw-0000000000a1" && sweeps[0].host == "demo-box")
        let delta = try manager[2].decode(ServerEvent.ManagerDelta.self)
        #expect(delta.host == "demo-box" && delta.phase == "delta" && delta.type == nil)
        let focus = try #require(events.first { $0.kind == .focus }?.focusEvent)
        #expect(focus.source == .web)
        #expect(SweepPhase.failed.wording(error: "the gateway is down") == "Sweep failed: the gateway is down")
        #expect(SweepPhase.failed.wording(error: nil) == "Sweep failed")
        #expect(SweepPhase("later").wording(error: nil) == "Sweep: later")
    }

    // MARK: attention badge

    @Test func badgeUsesTheDaemonsNumberWhenPresent() {
        let a = Attention(count: 7, waiting: 2, stalled: 5)
        #expect(AttentionBadge.count(a, fallbackWaiting: 2) == 7)
        #expect(AttentionBadge.count(nil, fallbackWaiting: 2) == 2)
        #expect(AttentionBadge.count(nil, fallbackWaiting: -1) == 0)
        #expect(AttentionBadge.split(a) == "2 waiting · 5 stalled")
        #expect(AttentionBadge.split(Attention(count: 2, waiting: 2, stalled: 0)) == "2 waiting")
        #expect(AttentionBadge.split(Attention(count: 0, waiting: 0, stalled: 0)) == nil && AttentionBadge.split(nil) == nil)
        #expect(AttentionBadge.badgeLabel(0) == nil && AttentionBadge.badgeLabel(7) == "7")
        #expect(AttentionBadge.tooltip(a, fallbackWaiting: 0) == "7 need you: 2 waiting · 5 stalled")
        #expect(AttentionBadge.tooltip(Attention(count: 1, waiting: 1, stalled: 0), fallbackWaiting: 0) == "1 needs you")
        #expect(AttentionBadge.tooltip(nil, fallbackWaiting: 3) == "3 need you")
        #expect(AttentionBadge.tooltip(nil, fallbackWaiting: 0) == "Nothing needs you")
    }

    // MARK: freshness

    private func fresh(_ i: DataFreshness.Input, now: Date? = nil) -> DataFreshness { DataFreshness.evaluate(i, now: now ?? t0) }

    @Test func liveOnlyWhenStreamOpenRequestOkAndDataYoung() {
        let young = t0.addingTimeInterval(-30)
        let live = fresh(.init(hasData: true, streamOpen: true, dataAsOf: young))
        #expect(live.kind == .live && live.label == "Live" && live.isLive && live.detail == nil)
        // Stream down: reconnecting, with the age of what is shown.
        let down = fresh(.init(hasData: true, streamOpen: false, dataAsOf: t0.addingTimeInterval(-130)))
        #expect(down.kind == .reconnecting && down.label == "Reconnecting…" && down.detail == "Updated 2 min ago" && !down.isLive)
        // Stream open but the data is a minute old: not live.
        let old = fresh(.init(hasData: true, streamOpen: true, dataAsOf: t0.addingTimeInterval(-61)))
        #expect(old.kind == .old && old.label == "Updated 1 min ago" && old.isOld)
        // The edge: 59 s is live, 60 s is not.
        #expect(fresh(.init(hasData: true, streamOpen: true, dataAsOf: t0.addingTimeInterval(-59))).isLive)
        #expect(!fresh(.init(hasData: true, streamOpen: true, dataAsOf: t0.addingTimeInterval(-60))).isLive)
        // A failed request is never live, whatever the stream says; the data stays and its age is said.
        let failed = fresh(.init(hasData: true, streamOpen: true, requestError: "demo-box: sessions.list timed out", dataAsOf: young))
        #expect(failed.kind == .failed && failed.label == "Offline: demo-box: sessions.list timed out" && failed.detail == "Updated 30 s ago")
        // The first load in flight is loading, not empty and not offline.
        let loading = fresh(.init(hasData: false, streamOpen: false, dataAsOf: nil))
        #expect(loading.kind == .loading && loading.label == "Connecting…" && loading.dataAge == nil)
        #expect(fresh(.init(hasData: false, streamExpected: false, streamOpen: false, dataAsOf: nil)).label == "Loading…")
        // A failed first load says the error.
        #expect(fresh(.init(hasData: false, streamOpen: false, requestError: "no route", dataAsOf: nil)).label == "Offline: no route")
        // A rejected token says to pair again, and wins over a stale error.
        let denied = fresh(.init(hasData: true, streamOpen: false, requestError: "401", unauthorized: true, dataAsOf: young))
        #expect(denied.kind == .unauthorized && denied.label == "Token rejected: pair again")
        #expect(fresh(.init(configured: false, hasData: false, streamOpen: false, dataAsOf: nil)).kind == .notConfigured)
    }

    @Test func pollingOnlySurfacesAreLiveOnALastGoodPoll() {
        let poll = fresh(.init(hasData: true, streamExpected: false, streamOpen: false, dataAsOf: t0.addingTimeInterval(-10)))
        #expect(poll.isLive, "no stream is expected, so a closed one is not a reason")
        #expect(fresh(.init(hasData: true, streamExpected: false, streamOpen: false, dataAsOf: t0.addingTimeInterval(-300))).label == "Updated 5 min ago")
    }

    @Test func hostFreshnessWordsLastKnown() {
        #expect(HostFreshness.lastKnown(host: "box-a", asOf: t0.addingTimeInterval(-180), now: t0) == "box-a: last known 3 min ago")
        #expect(HostFreshness.lastKnown(host: "box-a", asOf: nil, now: t0) == "box-a: last known")
        #expect(HostFreshness.lastKnown(host: "box-a", asOf: t0.addingTimeInterval(-2), now: t0) == "box-a: last known just now")
        #expect(HostFreshness.age(stale: true, asOf: t0.addingTimeInterval(-7200), now: t0) == "2 h ago")
        #expect(HostFreshness.age(stale: false, asOf: t0.addingTimeInterval(-7200), now: t0) == nil)
        let old = t0.addingTimeInterval(-500), older = t0.addingTimeInterval(-900)
        #expect(HostFreshness.oldestStale([(true, old), (true, older), (false, t0.addingTimeInterval(-9999))]) == older)
        #expect(HostFreshness.oldestStale([(false, old)]) == nil)
    }

    // MARK: relative time

    @Test func relativeTimeIsLocaleFreeAndShared() {
        func ago(_ s: TimeInterval) -> String { RelativeTime.ago(t0.addingTimeInterval(-s), now: t0) }
        #expect(ago(3) == "now" && ago(9.9) == "now" && ago(-30) == "now", "the future reads as now")
        #expect(ago(10) == "10 s ago" && ago(59) == "59 s ago")
        #expect(ago(60) == "1 min ago" && ago(300) == "5 min ago" && ago(3599) == "60 min ago")
        #expect(ago(3600) == "1 h ago" && ago(3 * 3600) == "3 h ago")
        #expect(ago(86_400) == "1 d ago" && ago(5 * 86_400) == "5 d ago")
        #expect(RelativeTime.updated(t0.addingTimeInterval(-130), now: t0) == "Updated 2 min ago")
        #expect(RelativeTime.updated(t0, now: t0) == "Updated now")
        #expect(RelativeTime.compact(t0.addingTimeInterval(-300), now: t0) == "5m")
        #expect(RelativeTime.elapsed(0) == "0 s" && RelativeTime.elapsed(12.9) == "12 s" && RelativeTime.elapsed(65) == "1 min 5 s")
        #expect(RelativeTime.elapsed(600) == "10 min" && RelativeTime.elapsed(3700) == "1 h 1 min" && RelativeTime.elapsed(7200) == "2 h")
        #expect(PromptsStatus.ago(t0.addingTimeInterval(-300), now: t0) == "5m", "the prompts status line keeps its words")
    }

    // MARK: reconnect policy

    @Test func reconnectPolicyBacksOffAndStartsOverOnlyAfterAStableStream() {
        #expect(StreamReconnect.attempt(after: 0, openFor: nil) == 1)
        #expect(StreamReconnect.attempt(after: 3, openFor: 2) == 4, "opened and dropped within seconds: keep backing off")
        #expect(StreamReconnect.attempt(after: 3, openFor: 9.9) == 4)
        #expect(StreamReconnect.attempt(after: 3, openFor: 10) == 1)
        #expect((1...8).map { StreamReconnect.delay(attempt: $0) } == [1, 2, 4, 8, 16, 30, 30, 30])
        #expect(StreamReconnect.delay(attempt: 2, jitter: 1.2) == 2.4)
        #expect(StreamReconnect.delay(attempt: 0) == 1, "attempt 0 is read as the first")
        #expect(StreamReconnect.isAuthFailure(status: 401) && StreamReconnect.isAuthFailure(status: 403))
        #expect(!StreamReconnect.isAuthFailure(status: 502) && !StreamReconnect.isAuthFailure(status: 404))
        #expect(StreamReconnect.authFailureMessage(status: 401) == "The daemon rejected the token.")
        #expect(StreamReconnect.authFailureMessage(status: 500) == nil)
    }

    // MARK: manager

    @Test func managerPresenceHasThreeStates() {
        #expect(ManagerPresence(up: true, reachable: nil).state == .up)
        #expect(ManagerPresence(up: true, reachable: true).label == "Up")
        #expect(ManagerPresence(up: true, reachable: false).label == "Host unreachable, retrying")
        #expect(ManagerPresence(up: false, reachable: false).state == .unreachable, "unreachable wins over up: the read failed")
        #expect(ManagerPresence(up: false, reachable: nil).label == "Down")
        #expect(ManagerPresence(up: false, reachable: true).state == .down)
    }

    @Test func managerHostIsStickyAcrossFailedReads() {
        var m = ManagerHostMemory()
        #expect(m.host == nil)
        m.observe("box-a")
        m.observe(nil)
        m.observe("")
        #expect(m.host == "box-a", "one failed read never clears it")
        m.observe("box-b")
        #expect(m.host == "box-b")
        m.reset()
        #expect(m.host == nil)
    }

    @Test func managerReplyPolicyPollsOnlyWhenNoEventCame() {
        let sent = t0
        #expect(ManagerReplyPolicy.shouldPoll(sentAt: sent, lastEventAt: nil, now: sent.addingTimeInterval(19)) == false)
        #expect(ManagerReplyPolicy.shouldPoll(sentAt: sent, lastEventAt: nil, now: sent.addingTimeInterval(20)))
        #expect(ManagerReplyPolicy.shouldPoll(sentAt: sent, lastEventAt: sent.addingTimeInterval(15), now: sent.addingTimeInterval(30)) == false, "events are arriving")
        #expect(ManagerReplyPolicy.shouldPoll(sentAt: sent, lastEventAt: sent.addingTimeInterval(1), now: sent.addingTimeInterval(30)), "they stopped")
        #expect(ManagerReplyPolicy.timerLabel(elapsed: 12, streaming: false) == "thinking… 12 s")
        #expect(ManagerReplyPolicy.timerLabel(elapsed: 65, streaming: true) == "answering… 1 min 5 s")
    }

    // MARK: identity

    @Test func sessionLabelIsTitleThenFolderAndHost() {
        let id = SessionIdentity(title: "Fix the demo parser", folder: "demo", host: "box-a", window: "work:3")
        #expect(SessionLabel.session(name: "demo-docs", identity: id, host: "local") == SessionLabel(primary: "Fix the demo parser", secondary: "demo · box-a"))
        #expect(SessionLabel.session(name: "demo-docs", identity: id, host: "local", includeWindow: true).secondary == "demo · box-a · work:3")
        // Without identity: the name, the cwd's last component, the host.
        #expect(SessionLabel.session(name: "demo-docs", identity: nil, host: "box-a", cwd: "~/code/demo/") == SessionLabel(primary: "demo-docs", secondary: "demo · box-a"))
        #expect(SessionLabel.session(name: nil, identity: nil, host: nil).primary == "Session")
        #expect(SessionLabel.session(name: "n", identity: nil, host: "box-a", window: "w:1", includeWindow: true).secondary == "box-a · w:1")
        #expect(SessionLabel.session(name: "n", identity: SessionIdentity(title: "  "), host: "h").primary == "n", "a blank title is no title")
        #expect(SessionLabel.folder(ofCwd: "/") == nil && SessionLabel.folder(ofCwd: "~") == nil && SessionLabel.folder(ofCwd: nil) == nil)
        #expect(SessionLabel.folder(ofCwd: "/Users/x/code/demo") == "demo")
        #expect(SessionLabel.prompt(sessionTitle: nil, label: "work", identity: nil, host: "box-a", cwd: nil) == SessionLabel(primary: "work", secondary: "box-a"))
        #expect(SessionLabel.prompt(sessionTitle: "T", label: "work", identity: SessionIdentity(title: "I"), host: "h", cwd: nil).primary == "T")
        #expect(SessionLabel.prompt(sessionTitle: nil, label: "work", identity: SessionIdentity(title: "I"), host: "h", cwd: nil).primary == "I")
    }

}

// Its own suite, named ...ClientTests: it needs the URLProtocol mock, which the Linux run cannot use and skips by
// that name (`swift test --skip ClientTests`, .github/workflows/build.yml). It runs in the Apple job.
@Suite struct LatencyCohesionClientTests {
    @Test func clientSendsFocusAndSweepAsTheContractSays() async throws {
        let s = MockServer.session()
        let c = MockServer.client(scope: .main, session: s)
        let r = try await c.setFocus(id: "demo-1", host: nil, source: .mac, name: "demo-build")
        #expect(r.focus?.id == "00000000-demo-4000-8000-000000000001", "the mock answers its fixture")
        let sent = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(sent.url.path == "/api/op/focus.set")
        #expect(sent.bodyJSON == ["id": "demo-1", "source": "mac", "host": "local", "name": "demo-build"])
        #expect(try await c.focus()?.name == "demo-build")
        let sweep = try await c.sweepManager(host: "demo-box")
        #expect(sweep.sweepId == "sw-0000000000a1")
        let b = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(b.url.path == "/api/op/openclaw.sweep" && b.bodyJSON?["host"] == "demo-box" && b.timeout == 120)
        // Writes are main-token only: a widget client refuses before anything leaves.
        let w = MockServer.client(scope: .widget, session: MockServer.session())
        await #expect(throws: DroverError.self) { _ = try await w.setFocus(id: "x", host: nil, source: .menubar) }
        await #expect(throws: DroverError.self) { _ = try await w.sweepManager() }
    }
}

@Suite struct LifecycleGateTests {
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    @Test func wakeReconnectsOnceForABurst() {
        var g = LifecycleGate()
        #expect(g.signal(.wokeFromSleep, now: t0, streamLive: true, dataAge: 1) == .reconnectAndRefresh, "a stream that looks open after a sleep may be dead")
        #expect(g.signal(.wokeFromSleep, now: t0.addingTimeInterval(1), streamLive: true, dataAge: 1) == nil)
        #expect(g.networkPath("wifi", now: t0.addingTimeInterval(1.5)) == nil, "the first path only records")
        #expect(g.networkPath("wifi,vpn", now: t0.addingTimeInterval(1.6)) == nil, "the network change right after the wake is the same burst")
        #expect(g.networkPath("none", now: t0.addingTimeInterval(10)) == .reconnectAndRefresh)
    }

    @Test func identicalPathsAreNotChanges() {
        var g = LifecycleGate()
        #expect(g.networkPath("wifi", now: t0) == nil)
        #expect(g.networkPath("wifi", now: t0.addingTimeInterval(30)) == nil)
        #expect(g.networkPath("ethernet", now: t0.addingTimeInterval(60)) == .reconnectAndRefresh)
    }

    @Test func becomingActiveRefreshesAtOnceOrReconnects() {
        var g = LifecycleGate()
        #expect(g.signal(.becameActive, now: t0, streamLive: false, dataAge: 5) == .reconnectAndRefresh, "no live stream: reconnect")
        #expect(g.signal(.becameActive, now: t0.addingTimeInterval(30), streamLive: true, dataAge: 5) == nil, "live and fresh: leave it")
        #expect(g.signal(.becameActive, now: t0.addingTimeInterval(60), streamLive: true, dataAge: 45) == .refreshOnly, "live but old: refresh, keep the stream")
        #expect(g.signal(.becameActive, now: t0.addingTimeInterval(60.5), streamLive: true, dataAge: 45) == nil, "coalesced")
        #expect(g.signal(.becameActive, now: t0.addingTimeInterval(100), streamLive: true, dataAge: nil) == .refreshOnly, "no data yet counts as old")
    }
}
