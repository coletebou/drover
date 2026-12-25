import Foundation
import Testing
@testable import DroverKit

/// The contract additions since the first DroverKit: reported dialogs, sessions.answer, board strips, stale statuses,
/// resource alerts, slash warnings, elsewhere hints, post outcomes, features, and the board/summary/manager events.
@Suite struct ContractUpdateTests {
    private func envelope<T: Decodable & Sendable>(_ name: String, as: T.Type = T.self) throws -> T {
        let data = try #require(Fixtures.data(name), "missing fixture \(name)")
        let env = try JSONDecoder().decode(OpEnvelope<T>.self, from: data)
        return try #require(env.result, "\(name) has no result")
    }

    // MARK: engines and kinds

    @Test func engineLabels() {
        #expect(Engine.grok.rawValue == "grok")
        #expect(Engine.cursor.rawValue == "cursor")
        let labels = [Engine.claude, .codex, .hermes, .antigravity, .cursor, .grok, .openclaw, .headless, .shell].map(\.displayLabel)
        #expect(labels == ["Claude", "Codex", "Hermes", "Antigravity", "Cursor", "Grok", "OpenClaw", "Headless", "Shell"])
        #expect(Engine("pi").displayLabel == "Pi")
        #expect(Engine("").displayLabel == "Agent")
    }

    @Test func resourceAlertsAreACategoryAndAKind() throws {
        #expect(NotificationCategory.all.contains(.resource))
        #expect(NotificationCategory.all.count == Set(NotificationCategory.all).count)
        #expect(!NotificationKind.resource.needsYou)
        let n: NativeNotifications = try envelope("native.notifications.resource.json")
        let res = try #require(n.items.first { $0.kind == .resource })
        #expect(res.category == .resource)
        #expect(res.effectiveCategory == .resource)
        #expect(res.sessionId == nil)
        var bare = res
        bare.category = nil
        #expect(bare.effectiveCategory == .resource, "an older daemon's item files by its kind")
    }

    @Test func approvalHeadings() {
        #expect(ApprovalKind.purchase.heading == "Asks to buy")
        #expect(ApprovalKind.post.heading == "Asks to post")
        #expect(ApprovalKind.action.heading == "Asks for your approval")
        #expect(ApprovalKind("future").heading == "Asks for your approval")
    }

    // MARK: reported dialogs and answering

    @Test func summaryCarriesReportedDialogs() throws {
        let s: NativeSummary = try envelope("native.summary.reported.json")
        #expect(s.owner == "owner")
        let hermes = try #require(s.waiting.first { $0.engine == .hermes && $0.answer == .keys })
        #expect(hermes.isReported)
        #expect(hermes.hash == "h-demo-hermes-01")
        #expect(hermes.keys == ["1", "2", "3", "4"])
        #expect(hermes.dialog?.options.map(\.label) == ["Allow once", "Allow this session", "Always allow", "Deny"])
        let ask = try #require(s.waiting.first { $0.answer == .reply })
        #expect(ask.dialog?.options.isEmpty == true)
        let agy = try #require(s.waiting.first { $0.engine == .antigravity })
        #expect(!agy.isReported)
        #expect(agy.dialog?.options.first?.selected == true)
        #expect(Set(s.working.map(\.engine)) == [.cursor, .grok])
        #expect(Set(s.waiting.map(\.hostKey)).count == s.waiting.count)
    }

    @Test func answerRouting() {
        // Claude, Hermes and Antigravity are resolved by session id; so is anything reported or without a window.
        #expect(AnswerRouting.usesSessionsAnswer(engine: .claude, reported: false, tmux: "demo:@1"))
        #expect(AnswerRouting.usesSessionsAnswer(engine: .hermes, reported: false, tmux: nil))
        #expect(AnswerRouting.usesSessionsAnswer(engine: .antigravity, reported: false, tmux: "demo:@4"))
        #expect(AnswerRouting.usesSessionsAnswer(engine: .codex, reported: true, tmux: "demo:@2"))
        #expect(AnswerRouting.usesSessionsAnswer(engine: .codex, reported: false, tmux: nil))
        #expect(AnswerRouting.usesSessionsAnswer(engine: .codex, reported: false, tmux: ""))
        #expect(!AnswerRouting.usesSessionsAnswer(engine: .codex, reported: false, tmux: "demo:@2"))
        #expect(!AnswerRouting.allowsTmuxFallback(reported: true))
        #expect(AnswerRouting.allowsTmuxFallback(reported: false))
    }

    @Test func answerResults() throws {
        let ok: AnswerResult = try envelope("sessions.answer.json")
        #expect(ok.ok && !ok.wasRefused)
        #expect(ok.key == "1")
        #expect(ok.target == "demo:@1")
        #expect(ok.dialog?.options.count == 3)
        let no: AnswerResult = try envelope("sessions.answer.refused.json")
        #expect(no.wasRefused)
        #expect(no.reason == "the screen changed since you read it; read it again")
        #expect(no.hash == "h-demo-claude-02")
        // A Hermes gateway answer names no target and may leave ok out.
        let hermes = try JSONDecoder().decode(AnswerResult.self, from: Data(#"{"key":"1"}"#.utf8))
        #expect(hermes.ok && hermes.target == nil)
    }

    @Test func notificationsCarryReportedAnswers() throws {
        let n: NativeNotifications = try envelope("native.notifications.resource.json")
        let keys = try #require(n.items.first { $0.answer == .keys })
        #expect(keys.reported == true && keys.hash == "h-demo-hermes-01" && keys.keys?.count == 4)
        let reply = try #require(n.items.first { $0.answer == .reply })
        #expect((reply.dialog?.question?.count ?? 0) > 140, "the whole question, not a headline")
    }

    @Test func malformedNewerFieldsDropOnlyThemselves() throws {
        let json = #"""
        {"generatedAt":"2026-12-06T10:00:00.000Z","hosts":[],"working":[],"totals":{"waiting":1,"working":0,"idle":0,"hosts":0},
         "manager":{"up":false,"lastNoteAt":null},
         "waiting":[{"id":"a","name":"demo","host":"local","engine":"claude","kind":"decision","headline":"h",
                     "dialog":"not an object","keys":7,"approval":{"nope":true},"reported":"yes"}]}
        """#
        let s = try JSONDecoder().decode(NativeSummary.self, from: Data(json.utf8))
        let w = try #require(s.waiting.first)
        #expect(w.dialog == nil && w.keys == nil && w.approval == nil && w.reported == nil)
        #expect(w.headline == "h")
    }

    // MARK: board

    @Test func boardStrips() throws {
        let b: NativeBoard = try envelope("native.board.json")
        #expect(b.owner == "owner")
        #expect(b.manager.host == "local" && b.manager.status == "idle")
        #expect(b.hosts.first { $0.name == "demo-box" }?.stale == true)
        #expect(Set(b.strips.map(\.key)).count == b.strips.count, "keys are unique across hosts")
        let hermes = try #require(b.strips.first { $0.engine == .hermes })
        #expect(hermes.isReported && hermes.tmux == nil)
        #expect(hermes.usesSessionsAnswer)
        #expect(!hermes.readsScreen, "a reported dialog is never read from the pane")
        let claude = try #require(b.strips.first { $0.engine == .claude && $0.lane == .wait })
        #expect(claude.readsScreen && claude.usesSessionsAnswer)
        let stale = try #require(b.strips.first { $0.statusStale == true })
        #expect(stale.status == "busy")
        let bot = try #require(b.strips.first { $0.engine == .grok })
        #expect(bot.unread == 2)
        #expect(bot.statusReconciled?.from == "busy")
        #expect(bot.statusReconciled?.note.hasPrefix("Was busy: the registry said busy") == true)
    }

    // MARK: sessions, messages, transcripts

    @Test func sessionsListStatusFields() throws {
        let l: SessionList = try envelope("sessions.list.reconciled.json")
        let stale = try #require(l.sessions.first { $0.isStatusStale })
        #expect(stale.status == "busy")
        let fixed = try #require(l.sessions.first { $0.statusReconciled != nil })
        #expect(fixed.status == "idle" && fixed.statusReconciled?.from == "busy")
        #expect(l.sessions.first { $0.engine == .grok }?.unread == 2)
        #expect(l.sessions.contains { $0.engine == .cursor })
        // Round trip keeps the new fields.
        let again = try JSONDecoder().decode(SessionList.self, from: JSONEncoder().encode(l))
        #expect(again == l)
    }

    @Test func messageWarning() throws {
        let m: MessageDelivery = try envelope("sessions.message.warning.json")
        #expect(m.ok)
        #expect(m.warning?.hasPrefix("/compact was delivered through the session's inbox as plain user text") == true)
        let plain: MessageDelivery = try envelope("sessions.message.json")
        #expect(plain.warning == nil)
        // The manager (wait: false) answers {pending, event, turnId} with no ok.
        let manager = try JSONDecoder().decode(MessageDelivery.self, from: Data(#"{"pending":true,"event":"ev-1","turnId":"t-1"}"#.utf8))
        #expect(manager.ok && manager.pending == true && manager.turnId == "t-1")
        let failed = try JSONDecoder().decode(MessageDelivery.self, from: Data(#"{"error":"no socket"}"#.utf8))
        #expect(!failed.ok)
        let resolved = try JSONDecoder().decode(MessageDelivery.self, from: Data(#"{"ok":true,"resolvedFrom":"a","resolvedTo":{"id":"b","host":"demo-box"},"resolvedWhy":"handoff"}"#.utf8))
        #expect(resolved.resolvedTo?["id"] == "b")
    }

    @Test func transcriptTurnFields() throws {
        let json = #"""
        {"turns":[
          {"role":"user","text":"run the demo","via":"queued","queued":true,"actor":"owner","id":"u1"},
          {"role":"user","text":"from the coordinator","via":"coordinator","from":"coordinator","queued":true},
          {"role":"assistant","tools":[{"id":"tu1","name":"run_command","input":{"CommandLine":"make demo"},"summary":"make demo"}]},
          {"role":"tool_result","results":[{"toolUseId":"tu1","isError":false,"text":"ok","chars":2}],"count":1},
          {"role":"assistant","text":"thinking","pending":true,"inReplyTo":"u1"},
          {"role":"user","text":"","meta":true}
        ]}
        """#
        let t = try JSONDecoder().decode(Transcript.self, from: Data(json.utf8))
        #expect(t.turns[0].queued == true && t.turns[0].via == "queued" && t.turns[0].id == "u1")
        #expect(t.turns[1].from == "coordinator")
        #expect(t.turns[2].tools?.first?.input?["CommandLine"] == "make demo")
        #expect(t.turns[3].results?.first?.toolUseId == "tu1")
        #expect(t.turns[4].pending == true && t.turns[4].inReplyTo == "u1")
        #expect(t.turns.map(\.isVisible) == [true, true, true, true, true, false], "tool-only and tool_result turns stay visible")
    }

    @Test func antigravityTurnIdsAreNumbers() throws {
        let json = #"""
        {"engine":"antigravity","offset":2,"turns":[
          {"role":"user","ts":"2027-01-15T08:00:00.000Z","text":"do the thing","id":0},
          {"role":"assistant","ts":"2027-01-15T08:00:10.000Z","text":"On it.","tools":[],"model":"demo-model","id":2}
        ]}
        """#
        let t = try JSONDecoder().decode(Transcript.self, from: Data(json.utf8))
        #expect(t.turns.map(\.id) == ["0", "2"])
        #expect(t.turns.map(\.text) == ["do the thing", "On it."])
    }

    @Test func handoffNamesWhoTheMessageWasFor() throws {
        let json = #"""
        {"ok":true,"resolvedFrom":{"given":"demo-build","id":"a","name":"demo-build","gen":1,"state":"dead"},
         "resolvedTo":{"id":"b","name":"demo-build-2","gen":2,"chain":"demo"},"resolvedWhy":"demo-build is not live (dead)"}
        """#
        let d = try JSONDecoder().decode(MessageDelivery.self, from: Data(json.utf8))
        #expect(d.ok && d.resolvedFrom == "demo-build")
    }

    // MARK: errors

    @Test func elsewhereErrors() throws {
        let data = try #require(Fixtures.data("error.elsewhere.json"))
        let env = try JSONDecoder().decode(OpEnvelope<JSONValue>.self, from: data)
        let e = try #require(env.elsewhere?.first)
        #expect(e.host == "demo-box" && e.route == "demo-box" && e.engine == .claude && e.seenAgoS == 12)
        #expect(e.hint == "demo-build is live on demo-box: resend with host demo-box")
        let err = DroverError.server(status: 404, message: env.error, elsewhere: env.elsewhere)
        #expect(err.elsewhere == env.elsewhere)
        // The daemon's text already names the host: shown whole, nothing added, nothing cut.
        #expect(err.errorDescription == "Server error 404: \(env.error!)")
        // A bare message gets the hint added.
        let bare = DroverError.server(status: 404, message: "session not found", elsewhere: env.elsewhere)
        #expect(bare.errorDescription == "Server error 404: session not found demo-build is live on demo-box: resend with host demo-box.")
        #expect(DroverError.server(status: 500, message: nil).elsewhere.isEmpty)
    }

    // MARK: Grok bot post approvals

    @Test func postOutcomesNeverClaimAPostThatDidNotHappen() throws {
        let posted: ApprovalAnswerResult = try envelope("approvals.answer.post.json")
        #expect(posted.request.kind == .post)
        #expect(posted.request.outcome?.state == .done)
        #expect(posted.request.outcome?.summary(kind: .post) == "Posted to team")
        #expect(posted.delivery?.ok == true)
        #expect(posted.request.decision?.via == "ios")
        #expect(posted.request.action?.channel == "team")
        #expect(!posted.request.answerableInOneTap, "a post always has details: never one tap")

        let failed: ApprovalAnswerResult = try envelope("approvals.answer.post-failed.json")
        let f = try #require(failed.request.outcome)
        #expect(f.state == .failed && f.isError && !f.isWarning)
        #expect(f.summary(kind: .post) == "Not sent: the channel's webhook answered HTTP 404")

        let unknown: ApprovalAnswerResult = try envelope("approvals.answer.post-unknown.json")
        let u = try #require(unknown.request.outcome)
        #expect(u.ok == nil && u.state == .unknown && u.isWarning)

        let running: ApprovalList = try envelope("approvals.list.post-running.json")
        let r = try #require(running.items.first?.outcome)
        #expect(r.state == .running)
        #expect(running.keepsBots == true)

        for o in [f, u, r, ApprovalOutcome(ok: nil)] {
            #expect(!o.summary(kind: .post).lowercased().contains("posted"), "only ok == true may say posted: \(o)")
        }
        #expect(ApprovalOutcome(ok: true).summary(kind: .post) == "Posted")
        #expect(ApprovalOutcome(ok: true).summary(kind: .purchase) == "Done")
    }

    @Test func approvalOneTapRule() {
        let opts = [ApprovalRequest.Option(n: 1, label: "Yes"), .init(n: 2, label: "No")]
        #expect(ApprovalRequest(id: "a", kind: .action, question: "Restart?", options: opts, complete: true).answerableInOneTap)
        #expect(!ApprovalRequest(id: "a", kind: .action, question: "Restart?", options: opts, complete: nil).answerableInOneTap)
        #expect(!ApprovalRequest(id: "a", kind: .action, question: "Restart?", options: opts, details: "why", complete: true).answerableInOneTap)
    }

    // MARK: features

    @Test func features() throws {
        let l: FeatureList = try envelope("features.list.json")
        #expect(l.total == 9 && l.matched == 2)
        #expect(l.features.first?.needsOwner == true)
        #expect(l.features.last?.state == .shipped && l.features.last?.notes == nil)
        let f: Feature = try envelope("features.upsert.json")
        #expect(f.notes?.hasSuffix("Picked A on the phone.") == true)
        #expect(f.links?.contains("#13") == true && f.event == "ev-demo-0120")
        #expect(FeatureQuery.needsOwner.arguments == ["state": "in-progress", "titlePrefix": "needs-owner:"])
        #expect(FeatureQuery().arguments.isEmpty)
        #expect(FeatureQuery(q: "", limit: 5, compact: true).arguments == ["limit": 5, "compact": true])
        let up = FeatureUpsert(fid: "f-demo-0002", appendNotes: "Picked A", addLinks: ["#13"]).arguments(actor: "ios")
        #expect(up == ["fid": "f-demo-0002", "appendNotes": "Picked A", "addLinks": ["#13"], "actor": "ios"])
        #expect(FeatureUpsert(appendNotes: "", addLinks: []).arguments(actor: "owner") == ["actor": "owner"])
    }

    // MARK: stream events

    @Test func boardSummaryAndManagerEvents() throws {
        let text = String(decoding: try TestFixtures.data("events.board.sse.txt"), as: UTF8.self)
        let events = SSEParserTests.parse(text)
        #expect(events.map(\.kind) == [.board, .summary, .manager])
        let board = try events[0].decode(NativeBoard.self)
        #expect(board.strips.first?.engine == .cursor)
        let summary = try events[1].decode(NativeSummary.self)
        #expect(summary.working.first?.name == "demo-cursor")
        let delta = try events[2].decode(ServerEvent.ManagerDelta.self)
        #expect(delta.phase == "delta" && delta.turnId == "t-demo-01" && delta.inReplyTo == "u-demo-01")
    }
}
