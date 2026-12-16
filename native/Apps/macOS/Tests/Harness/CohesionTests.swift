import DroverKit
import Foundation

// The latency + cohesion contract additions (CONTRACT-ADDITIONS): attention, stale hosts, manager reachability, identity,
// freshness, lifecycle, manager waiting, sweep wording and focus. Old shapes keep decoding (BoardDecodeTests has them).
@MainActor
enum CohesionTests {
    static let board = #"""
    {"generatedAt":"2026-12-16T06:30:00.000Z",
     "hosts":[{"name":"local","up":true,"waiting":1,"working":0,"idle":0},
              {"name":"box-a","up":false,"waiting":0,"working":1,"idle":1,"error":"timed out","stale":true,"asOf":"2026-12-16T06:20:00.000Z"}],
     "strips":[
      {"id":"s1","name":"demo-build","host":"local","engine":"claude","lane":"wait","status":"idle","kind":"session",
       "headline":"Proceed?","identity":{"title":"Fix the demo parser","folder":"demo","host":"local","window":"demo:1"}},
      {"id":"s2","name":"demo-lint","host":"box-a","engine":"codex","lane":"work","status":"busy","kind":"session","stale":true},
      {"id":"manager","name":"manager","host":"box-a","engine":"openclaw","lane":"idle","status":"ready","kind":"session"}],
     "totals":{"waiting":1,"working":1,"idle":1,"hosts":2},
     "attention":{"count":4,"waiting":1,"stalled":3,"oldestSince":"2026-12-16T05:00:00.000Z",
       "items":[{"id":"s9","name":"demo-notes","host":"box-a","kind":"unfinished","since":"2026-12-16T05:00:00.000Z","headline":"Left half done"}]},
     "manager":{"up":false,"host":"box-a","reachable":false,"lastSeenAt":"2026-12-16T06:10:00.000Z"}}
    """#

    static func model(_ svc: MockDroverService = MockDroverService()) -> AppModel {
        AppModel(settings: AppSettings(defaults: UserDefaults(suiteName: "harness-\(UUID())")!, group: nil),
                 tokens: MemoryTokenStore("x"), service: svc, managerDefaults: UserDefaults(suiteName: "harness-\(UUID())")!)
    }

    static func run() async {
        await T.suite("contract additions: the board decodes them, and old shapes still decode") {
            let b = BoardDecoder.snapshot(T.json(board))
            T.eq(b.attention?.count, 4); T.eq(b.attention?.stalled, 3)
            T.eq(b.attention?.stalledItems.map(\.name), ["demo-notes"])
            T.eq(b.attentionCount, 4, "the daemon's number, not the waiting lane's 1")
            T.eq(b.hosts[1].stale, true); T.check(b.hosts[1].asOf != nil, "asOf")
            T.eq(b.manager.reachable, false); T.check(b.manager.lastSeenAt != nil, "lastSeenAt")
            T.eq(b.manager.presence.state, .unreachable)
            T.eq(b.sessions[0].identity?.title, "Fix the demo parser")
            T.eq(b.sessions[1].stale, true); T.eq(b.sessions[0].stale, false)
            T.eq(b.sessions[0].label, SessionLabel(primary: "Fix the demo parser", secondary: "demo · local · demo:1"))
            T.eq(b.sessions[1].label.primary, "demo-lint", "no identity: the name")
            // An old board: no attention, today's counts.
            let old = BoardDecoder.snapshot(T.json(BoardDecodeTests.board))
            T.eq(old.attention, nil); T.eq(old.attentionCount, old.sessions.filter { $0.lane == .waiting }.count)
            T.eq(old.manager.reachable, nil); T.eq(old.manager.presence.state, .up)
            // Malformed new fields read as absent, never fail the board.
            let odd = BoardDecoder.snapshot(T.json(#"{"hosts":[],"strips":[{"id":"x","host":"h","identity":5,"stale":"yes"}],"attention":"many","manager":{"up":true,"reachable":"maybe"}}"#))
            T.eq(odd.attention, nil); T.eq(odd.sessions.count, 1); T.eq(odd.sessions[0].identity, nil); T.eq(odd.sessions[0].stale, false)
            T.eq(odd.manager.reachable, nil)
            T.check(!b.sameContent(as: old), "attention is part of the board's content")
        }

        await T.suite("stale hosts: rows stay, labelled with their age") {
            let b = BoardDecoder.snapshot(T.json(board))
            let now = JSONValue.string("2026-12-16T06:30:00.000Z").date!
            T.eq(BoardFormat.hostCaption(b.hosts[1], now: now), "offline · timed out")
            var h = b.hosts[1]; h.up = true
            T.eq(BoardFormat.hostCaption(h, now: now), "1 working · last known 10 min ago")
            T.eq(BoardFormat.staleNote(b.sessions[1], hosts: b.hosts, now: now), "last known 10 min ago", "the strip is of a stale host")
            T.eq(BoardFormat.staleNote(b.sessions[0], hosts: b.hosts, now: now), nil)
            T.eq(b.sessions.count, 3, "no row dropped: totals do not fall")
        }

        await T.suite("dock badge and counts use the attention count") {
            let m = model()
            m.apply(board: BoardDecoder.snapshot(T.json(board)))
            T.eq(m.attentionCount, 4)
            T.eq(AttentionBadge.badgeLabel(m.attentionCount), "4")
            T.eq(AttentionBadge.tooltip(m.board.attention, fallbackWaiting: 1), "4 need you: 1 waiting · 3 stalled")
            m.apply(board: BoardDecoder.snapshot(T.json(BoardDecodeTests.board)))
            T.eq(m.attentionCount, 3, "an older daemon: the waiting lane, as before")
        }

        await T.suite("manager: the host is sticky, three states, nothing cleared by a failed read") {
            let svc = MockDroverService()
            let m = model(svc)
            m.apply(board: BoardDecoder.snapshot(T.json(board)))
            T.eq(m.managerHost, "box-a")
            T.eq(m.manager.presence, .unreachable); T.eq(m.manager.statusText, "Host unreachable, retrying")
            T.check(m.manager.statusDetail(now: JSONValue.string("2026-12-16T06:13:00.000Z").date!)?.hasPrefix("last seen 3 min ago") == true, "last seen")
            await m.manager.refresh()
            let shown = m.manager.conversation.display.count
            T.check(shown > 0, "the conversation is read")
            // A board whose manager lost its host (the read failed): the host stays, the conversation stays.
            var b = m.board
            b.manager = ManagerInfo(up: false, host: nil, lastNoteAt: nil, reachable: false, lastSeenAt: nil)
            b.sessions.removeAll { $0.isManager }
            m.apply(board: b)
            T.eq(m.managerHost, "box-a", "one failed read never clears the host, nor falls back to the local daemon")
            svc.managerOnlyAt = "box-z"   // the next read fails
            await m.manager.refresh()
            T.check(m.manager.error != nil, "the failure is said")
            T.eq(m.manager.conversation.display.count, shown, "a failed read never clears the transcript")
            // Up again.
            b.manager = ManagerInfo(up: true, host: "box-a", lastNoteAt: nil, reachable: true)
            m.apply(board: b)
            T.eq(m.manager.presence, .up)
            b.manager = ManagerInfo(up: false, host: "box-a", lastNoteAt: nil, reachable: true)
            m.apply(board: b)
            T.eq(m.manager.presence, .down); T.eq(m.manager.statusText, "Down")
            // Another server forgets the host.
            m.reconfigure()
            T.eq(m.managerHost, nil, "a new server starts over")
            m.stop()
        }

        await T.suite("freshness: Live only with an open stream, a good request and data under a minute old") {
            let svc = MockDroverService()
            let m = model(svc)
            let t0 = Date()
            T.eq(m.freshness(now: t0).kind, .notConfigured, "before start there is no connection to speak of")
            m.start()
            await m.refresh()
            for _ in 0..<100 where !m.streamOpen { try? await Task.sleep(for: .milliseconds(10)) }
            T.check(m.streamOpen, "the mock's stream is open")
            T.eq(m.freshness(now: Date()).label, "Live")
            T.eq(m.freshness(now: Date().addingTimeInterval(90)).kind, .old, "an old read is not live")
            T.eq(m.freshness(now: Date().addingTimeInterval(130)).label, "Updated 2 min ago")
            m.stop()
            T.eq(m.freshness().label, "Reconnecting…", "stream stopped: not live, with the age")
        }

        await T.suite("lifecycle: a wake reconnects the stream and reads the board at once") {
            let svc = MockDroverService()
            let m = model(svc)
            m.start()
            await m.refresh()
            let before = svc.streamsOpened
            let t = Date()
            m.lifecycle(.wokeFromSleep, now: t)
            T.eq(svc.streamsOpened, before + 1, "a new stream")
            m.lifecycle(.wokeFromSleep, now: t.addingTimeInterval(0.5))
            T.eq(svc.streamsOpened, before + 1, "a burst is one reconnect")
            m.networkPath("wifi", now: t.addingTimeInterval(5))
            T.eq(svc.streamsOpened, before + 1, "the first path only records")
            m.networkPath("ethernet", now: t.addingTimeInterval(9))
            T.eq(svc.streamsOpened, before + 2, "a network change reconnects")
            try? await Task.sleep(for: .milliseconds(100))   // the new stream reports itself open
            m.lifecycle(.becameActive, now: t.addingTimeInterval(60))
            T.eq(svc.streamsOpened, before + 2, "active again with a live stream: no reconnect")
            m.stop()
            let idle = model(MockDroverService())
            idle.lifecycle(.wokeFromSleep)   // never started: nothing to reconnect, and no crash
        }

        await T.suite("sweep and focus events") {
            func map(_ event: String, _ data: String) -> ServerEvent { ServerEventMapper.map(SSEParser.Message(event: event, data: data)) }
            if case .sweep(let e) = map("manager", #"{"type":"sweep","phase":"requested","sweepId":"sw-1","host":"box-a"}"#) {
                T.eq(e.wording, "Sweep requested"); T.eq(e.sweepId, "sw-1")
            } else { T.fail("a sweep event maps to .sweep") }
            if case .sweep(let e) = map("manager", #"{"type":"sweep","phase":"accepted","sweepId":"sw-1"}"#) {
                T.eq(e.wording, "Sweep accepted by the manager")
            } else { T.fail("accepted") }
            if case .manager(let e) = map("manager", #"{"turnId":"t1","phase":"delta","delta":"hi","thread":"main"}"#) {
                T.eq(e.delta, "hi")
            } else { T.fail("a reply delta is still a reply") }
            if case .focus(let f) = map("focus", #"{"id":"s1","host":"local","name":"demo-build","source":"web","at":1790000000000}"#) {
                T.eq(f.affordance, "Opened in the web UI: demo-build")
            } else { T.fail("focus event") }
            if case .unknown = map("focus", "not json") {} else { T.fail("a malformed focus event is ignored") }
            T.check(ServerEventMapper.topics.contains("focus"), "subscribes to focus")

            let m = model()
            m.apply(board: BoardDecoder.snapshot(T.json(board)))
            m.manager.apply(sweep: SweepEvent(phase: .requested, host: "box-a"))
            T.eq(m.manager.notice, "Sweep requested")
            m.manager.apply(sweep: SweepEvent(phase: .accepted, host: "box-a"))
            T.eq(m.manager.notice, "Sweep accepted by the manager", "never 'is sweeping'")
            m.manager.apply(sweep: SweepEvent(phase: .failed, host: "box-a", error: "the gateway is down"))
            T.eq(m.manager.notice, "Sweep failed: the gateway is down")
            m.manager.apply(sweep: SweepEvent(phase: .accepted, host: "box-b"))
            T.eq(m.manager.notice, "Sweep failed: the gateway is down", "another host's manager is not this one")
        }

        await T.suite("focus: the Mac window is primary, announces its own opens and only offers others'") {
            let svc = MockDroverService()
            let m = model(svc)
            m.apply(board: BoardDecoder.snapshot(T.json(board)))
            m.select(m.board.sessions[0])
            try? await Task.sleep(for: .milliseconds(900))
            T.check(svc.messagesSent.contains("focus local|s1"), "focus.set sent for the opened session: \(svc.messagesSent)")
            m.select(m.board.sessions[1]); m.select(m.board.sessions[0])
            try? await Task.sleep(for: .milliseconds(900))
            T.eq(svc.messagesSent.filter { $0.hasPrefix("focus") }.count, 2, "a quick walk announces where it stopped")
            // Our own event: ignored. Another's: offered, never opened for us.
            let own = Focus(id: "s2", host: "box-a", name: "demo-lint", source: .mac, at: nil)
            m.apply(focus: own); T.eq(m.remoteFocus, nil)
            let web = Focus(id: "s2", host: "box-a", name: "demo-lint", source: .web, at: nil)
            m.apply(focus: web)
            T.eq(m.remoteFocus?.affordance, "Opened in the web UI: demo-lint")
            T.eq(m.selectedSession?.id, "s1", "non-modal: the selection did not move")
            m.followRemoteFocus()
            T.eq(m.selectedSession?.id, "s2"); T.eq(m.remoteFocus, nil)
            m.apply(focus: web)
            T.eq(m.remoteFocus, nil, "already looking at it: nothing to offer")
            m.stop()
        }

        await T.suite("manager: waiting for the reply is visible and ends with it") {
            let svc = MockDroverService()
            svc.streamStep = 0
            let m = model(svc)
            m.start()
            await m.refresh()
            await m.manager.refresh()
            T.eq(m.manager.waitingSince, nil)
            m.manager.send("Who is waiting on me?")
            T.check(m.manager.waitingSince != nil, "the timer starts at once")
            T.check(m.manager.conversation.display.contains { $0.text == "Who is waiting on me?" && $0.role == .user }, "the turn shows at once")
            for _ in 0..<300 where m.manager.waitingSince != nil { try? await Task.sleep(for: .milliseconds(10)) }
            T.eq(m.manager.waitingSince, nil, "the reply landed: the timer ends")
            // A failed send reports the server's words as they are and stops waiting.
            svc.messageError = "manager host unreachable: box-a"
            m.manager.send("again")
            for _ in 0..<300 where m.manager.waitingSince != nil { try? await Task.sleep(for: .milliseconds(10)) }
            T.eq(m.manager.waitingSince, nil)
            T.check(m.manager.conversation.display.contains { $0.text.contains("Not delivered") && $0.text.contains("manager host unreachable: box-a") }, "the server's error, as is")
            m.stop()
        }

        await T.suite("relative time and the reconnect policy are DroverKit's") {
            let now = Date()
            T.eq(BoardFormat.relative(now.addingTimeInterval(-300), now: now), "5 min ago")
            T.eq(BoardFormat.relative(now.addingTimeInterval(-3 * 3600), now: now), "3 h ago")
            T.eq(SSEReconnect.stableAfter, StreamReconnect.stableAfter)
            T.eq(LiveDroverService.promptsTimeout, 20, "prompts.list waits 20 s, not 40")
        }
    }
}
