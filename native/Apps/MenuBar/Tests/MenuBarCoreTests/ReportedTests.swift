import Foundation
import Testing
@testable import MenuBarCore

// Reported dialogs, Grok post outcomes, send warnings, resource alerts, engine labels, per-host keys and the long
// timeouts. Shapes come from the shared synthetic fixtures in native/Fixtures.

private func repo(_ name: String) throws -> Data {
    try #require(SharedFixturesTests.load(name), "native/Fixtures/\(name) is missing")
}

private func summaryResult(_ name: String) throws -> Summary {
    let e = try JSONDecoder().decode(OpEnvelope<Summary>.self, from: repo(name))
    return try #require(e.result)
}

private func decided(_ name: String) throws -> ApprovalAnswerResult {
    try DroverClient.approvalResult(try repo(name), status: 200)
}

@MainActor private func store(_ t: FakeTransport, tokens: [TokenKind: String] = [.main: secret]) -> MenuBarStore {
    MenuBarStore(preferences: { .default }, tokens: StaticTokens(tokens), transport: t)
}

private final class SwapBox: @unchecked Sendable { // lock guards body
    private let lock = NSLock()
    private var _body = Data()
    var body: Data { get { lock.withLock { _body } } set { lock.withLock { _body = newValue } } }
}

@Suite struct ReportedDialogTests {
    @Test func reportedSummaryDecodes() throws {
        let s = try summaryResult("native.summary.reported.json")
        #expect(s.waiting.map(\.engine) == ["hermes", "hermes", "antigravity", "claude"])
        let hermes = s.waiting[0]
        #expect(hermes.reported == true && hermes.answer == .keys)
        #expect(hermes.hash == "h-demo-hermes-01" && hermes.keys == ["1", "2", "3", "4"])
        #expect(hermes.dialog?.options.map(\.label) == ["Allow once", "Allow this session", "Always allow", "Deny"])
        #expect(s.waiting[1].answer == .reply && s.waiting[1].reported == true)
        #expect(s.waiting[2].reported == nil && s.waiting[2].dialog?.selectedOption?.n == 1)
        #expect(s.working.map(\.engine) == ["cursor", "grok"])
    }

    @MainActor @Test func reportedDialogIsAnsweredWithItsKeysAndHash() async throws {
        let s = try summaryResult("native.summary.reported.json")
        let hermes = s.waiting[0]
        #expect(AnswerModel.plan(for: hermes).buttons.map(\.key) == ["1", "2", "3", "4"])
        let t = FakeTransport(data: { r in
            r.url?.path == "/api/op/sessions.answer" ? (200, okBody(#"{"ok":true,"key":"4"}"#)) : (200, okBody("{}"))
        })
        let st = store(t)
        await st.answer(hermes, key: "4")
        let req = try #require(t.requests(path: "/api/op/sessions.answer").first)
        let body = try bodyJSON(req.httpBody)
        #expect(body["id"] as? String == hermes.id && body["key"] as? String == "4")
        #expect(body["expect"] as? String == "h-demo-hermes-01", "the screen the row showed, so a changed dialog refuses")
        #expect(body["host"] as? String == "local")
        #expect(t.requests(path: "/api/op/sessions.message").isEmpty, "never into the inbox")
        #expect(st.answerState(for: hermes)?.message == "Sent 4.")
        // A key the daemon did not list is never sent.
        await st.answer(hermes, key: "9")
        #expect(t.requests(path: "/api/op/sessions.answer").count == 1)
        // A question the session asks itself is answered with a reply, never with keys.
        #expect(AnswerModel.plan(for: s.waiting[1]) == .reply)
    }

    @Test func reportedAlertsDecode() throws {
        let e = try JSONDecoder().decode(OpEnvelope<NotificationsPage>.self, from: repo("native.notifications.resource.json"))
        let items = try #require(e.result).items
        #expect(items.map(\.kind) == ["decision", "question", "resource"])
        #expect(items[0].reported == true && items[0].keys == ["1", "2", "3", "4"] && items[0].hash == "h-demo-hermes-01")
        #expect(items[1].answer == .reply && items[1].reported == true)
        #expect(items[2].isResource && items[2].category == "resource" && items[2].sessionId == nil && !items[2].isNeedsYou)
    }

    @Test func replyItemShowsItsWholeQuestion() throws {
        // The dialog's question is longer than a headline may be: the row shows it in full, not a clipped headline.
        let items = try JSONDecoder().decode(OpEnvelope<NotificationsPage>.self, from: repo("native.notifications.resource.json")).result!.items
        let long = try #require(items[1].dialog?.question)
        #expect(long.count > 140)
        var w = WaitingItem(id: "s", name: "demo", host: "local", engine: "hermes", since: nil, kind: .question, headline: "Which demo branch should I rebase onto?")
        w.answer = .reply
        #expect(w.displayQuestion == "Which demo branch should I rebase onto?", "no dialog: the headline")
        w.dialog = DialogInfo(question: long, options: [])
        #expect(w.displayQuestion == long)
        w.dialog = DialogInfo(question: "  ", options: [])
        #expect(w.displayQuestion == "Which demo branch should I rebase onto?", "a blank question falls back")
        let s = try summaryResult("native.summary.reported.json")
        #expect(s.waiting[1].displayQuestion == "Which demo branch should I rebase onto?")
    }
}

@Suite struct PostOutcomeTests {
    @Test func postedOnlyWhenOkIsTrue() throws {
        let ok = try decided("approvals.answer.post.json")
        guard case .decided(let label, _, let outcome) = ok else { Issue.record("decided"); return }
        #expect(label == "Post it" && outcome?.ok == true && outcome?.done == "posted to team")
        let o = ApprovalFormat.outcome(.success(ok), botName: "Demo-alpha")
        #expect(o.text == "Answered \"Post it\". Posted to team." && !o.isError)

        let failed = ApprovalFormat.outcome(.success(try decided("approvals.answer.post-failed.json")), botName: "Demo-alpha")
        #expect(failed.text == "Answered \"Post it\". Not sent: the channel's webhook answered HTTP 404." && failed.isError)
        #expect(!failed.text.lowercased().contains("posted"))

        let unknownResult = try decided("approvals.answer.post-unknown.json")
        guard case .decided(_, _, let unknown) = unknownResult else { Issue.record("decided"); return }
        #expect(unknown?.ok == nil && unknown?.unknown == true && unknown?.state == .unknown)
        let u = ApprovalFormat.outcome(.success(unknownResult), botName: "Demo-alpha")
        #expect(u.text == "Answered \"Post it\". It may have gone out: the channel's webhook did not answer in time. Check the channel before you try again.")
        #expect(u.isError && !u.text.lowercased().contains("posted"))
    }

    @Test func runningRequestSaysPosting() throws {
        let e = try JSONDecoder().decode(OpEnvelope<ApprovalLookup>.self, from: repo("approvals.list.post-running.json"))
        let r = try #require(e.result?.items.first)
        #expect(r.kind == "post" && r.outcome?.running == true && r.outcome?.ok == nil && r.outcome?.state == .running)
        #expect(ApprovalFormat.closedText(r) == "Answered already: \"Post it\" (menubar). Posting now.")
        #expect(!(ApprovalFormat.closedText(r) ?? "").lowercased().contains("posted"))
        #expect(ApprovalOutcome().state == .unknown, "an outcome that says nothing is not a post")
        #expect(ApprovalOutcome(ok: true).state == .posted)
    }

    @Test func settledTextCarriesTheOutcome() throws {
        #expect(ApprovalFormat.settledText(try decided("approvals.answer.post-failed.json"))
                == "Answered \"Post it\". Not sent: the channel's webhook answered HTTP 404.")
        #expect(ApprovalFormat.settledText(try decided("approvals.answer.post.json")) == "Answered \"Post it\". Posted to team.")
        #expect(ApprovalFormat.settledText(.decided(label: "Buy it", delivery: ApprovalDelivery(ok: true))) == "Answered \"Buy it\".")
        let odd = try JSONDecoder().decode(ApprovalOutcome.self, from: Data(#"{"ok":"yes","done":3,"unknown":"x"}"#.utf8))
        #expect(odd.state != .posted, "a malformed ok is not a post")
    }

    @Test func headingForAPost() {
        #expect(ApprovalFormat.heading(kind: "post") == "Asks to post")
        #expect(ApprovalFormat.heading(kind: "purchase") == "Asks to buy")
        #expect(ApprovalFormat.heading(kind: "action") == "Asks for your approval")
        #expect(ApprovalFormat.heading(kind: nil) == "Asks for your approval")
    }

    @Test func answerWaitsOnTheLongSession() async throws {
        let t = FakeTransport(data: { _ in (200, okBody(#"{"id":"ap_1","status":"decided","decision":{"n":1,"label":"Post it"},"delivery":{"ok":true},"outcome":{"ok":true,"done":"posted to team"}}"#)) })
        let r = try await client(t).answerApproval(id: "ap_1", choice: 1)
        let req = try #require(t.requests.first)
        #expect(req.timeoutInterval >= 75, "a post is sent to its channel before the daemon answers")
        #expect(req.timeoutInterval > 60, "above 60 s: URLSessionTransport sends it on its long session")
        #expect(DroverClient.approvalAnswerTimeout == req.timeoutInterval)
        guard case .decided(_, _, let outcome) = r else { Issue.record("decided"); return }
        #expect(outcome?.ok == true && outcome?.done == "posted to team")
        // The default read keeps the default timeout.
        let read = FakeTransport(data: { _ in (200, okBody(#"{"keepsBots":true,"items":[]}"#)) })
        _ = try await client(read).approval(id: "ap_1")
        #expect(read.requests.first?.timeoutInterval == 60)
    }

    @MainActor @Test func storeSettlesWithTheOutcome() async throws {
        let body = try repo("approvals.answer.post-failed.json")
        let sum = okBody(String(decoding: try JSONEncoder().encode(Summary.empty), as: UTF8.self))
        let t = FakeTransport(data: { r in r.url?.path == "/api/approvals/answer" ? (200, body) : (200, sum) })
        let s = store(t)
        let result = try await s.answerApproval(id: "ap_0000000000p2", choice: 1)
        guard case .decided(_, _, let outcome) = result else { Issue.record("decided"); return }
        #expect(outcome?.ok == false)
        // The summary no longer lists it, so the settled line is already let go: the outcome text is what the notice used.
        let o = ApprovalFormat.outcome(.success(result), botName: "Demo-alpha")
        #expect(o.isError && o.text.contains("Not sent"))
    }
}

@Suite struct SendWarningTests {
    @Test func sessionsMessageWarningDecodes() async throws {
        let t = FakeTransport(data: { _ in (200, (try? repo("sessions.message.warning.json")) ?? Data()) })
        let w = try await client(t).sendMessage(id: "s-1", host: "local", text: "/compact")
        let text = try #require(w)
        #expect(text.hasPrefix("/compact was delivered through the session's inbox as plain user text"))
        #expect(text.hasSuffix("(its window is demo:@1)."))
        let plain = FakeTransport(data: { _ in (200, (try? repo("sessions.message.json")) ?? Data()) })
        #expect(try await client(plain).sendMessage(id: "s-1", host: "local", text: "yes") == nil)
        let blank = FakeTransport(data: { _ in (200, okBody(#"{"ok":true,"warning":"  "}"#)) })
        #expect(try await client(blank).sendMessage(id: "s-1", host: "local", text: "yes") == nil)
        let bare = FakeTransport(data: { _ in (200, Data(#"{"ok":true}"#.utf8)) })
        #expect(try await client(bare).sendMessage(id: "s-1", host: "local", text: "yes") == nil, "no result at all is no warning")
    }

    @MainActor @Test func storeKeepsTheWarningForItsRowThenAbove() async throws {
        let warn = try repo("sessions.message.warning.json")
        let item = Summary.preview.waiting[0]
        var after = Summary.preview
        after.waiting = Array(after.waiting.dropFirst())
        let sum = okBody(String(decoding: try JSONEncoder().encode(after), as: UTF8.self))
        // An older daemon: no agents.send, so the reply goes through sessions.message as before.
        let t = FakeTransport(data: { r in
            r.url?.path == "/api/op/sessions.message" ? (200, warn)
                : r.url?.path == "/api/op/agents.send" ? (400, Data(#"{"ok":false,"error":"unknown op agents.send"}"#.utf8)) : (200, sum)
        })
        let s = store(t)
        let returned = try await s.reply(to: item, text: "/compact")?.warning
        #expect(returned?.hasPrefix("/compact was delivered") == true)
        #expect(s.messageWarning(for: item) == returned, "shown under the row it was sent from")
        #expect(s.messageWarning(for: Summary.preview.waiting[1]) == nil, "never under another row")
        let other = WaitingItem(id: item.id, name: item.name, host: "demo-box", engine: "claude", since: nil, kind: .decision, headline: "h")
        #expect(s.messageWarning(for: other) == nil, "same id on another host is another row")
        // The reply moved the session on: its row is gone, so the warning shows above the list.
        #expect(s.summary?.waiting.contains { $0.id == item.id } == false)
        #expect(s.detachedMessageWarning() == returned)
        s.dismissMessageWarning()
        #expect(s.detachedMessageWarning() == nil && s.messageWarning(for: item) == nil)
    }

    @MainActor @Test func aCleanSendClearsAndAWarningExpires() async throws {
        let warn = try repo("sessions.message.warning.json")
        let plain = try repo("sessions.message.json")
        let box = SwapBox()
        box.body = warn
        let sum = okBody(String(decoding: try JSONEncoder().encode(Summary.preview), as: UTF8.self))
        let t = FakeTransport(data: { r in
            r.url?.path == "/api/op/sessions.message" ? (200, box.body)
                : r.url?.path == "/api/op/agents.send" ? (400, Data(#"{"ok":false,"error":"unknown op agents.send"}"#.utf8)) : (200, sum)
        })
        let s = store(t)
        s.messageWarningSeconds = 0.05
        let item = Summary.preview.waiting[0]
        try await s.reply(to: item, text: "/compact")
        #expect(s.messageWarning(for: item) != nil)
        try await Task.sleep(for: .milliseconds(200))
        #expect(s.messageWarning(for: item) == nil && s.lastMessageWarning == nil, "a warning does not stay forever")
        s.messageWarningSeconds = 30
        try await s.reply(to: item, text: "/compact")
        box.body = plain
        try await s.reply(to: item, text: "yes")
        #expect(s.messageWarning(for: item) == nil, "the next clean send clears it")
        #expect(try await s.reply(to: item, text: "   ") == nil)
    }
}

@Suite struct EngineLabelTests {
    @Test func humanNames() {
        let names = ["claude", "codex", "hermes", "antigravity", "cursor", "grok", "openclaw", "headless", "shell"].map(EngineLabel.human)
        #expect(names == ["Claude", "Codex", "Hermes", "Antigravity", "Cursor", "Grok", "OpenClaw", "Headless", "Shell"])
        #expect(EngineLabel.human("mystery") == "Mystery")
        #expect(EngineLabel.human("GROK") == "Grok")
        #expect(EngineLabel.human("") == "Agent" && EngineLabel.human(nil) == "Agent")
    }

    @Test func rowsAndWorkingRowsUseThem() throws {
        let s = try summaryResult("native.summary.reported.json")
        #expect(s.waiting.map(\.engineLabel) == ["Hermes", "Hermes", "Antigravity", "Claude"])
        #expect(s.working.map(\.engineLabel) == ["Cursor", "Grok"])
        #expect(!s.waiting.contains { $0.engineLabel == $0.engine }, "none shows the raw id")
    }
}

@Suite struct ResourceAlertTests {
    private func resource(_ id: String = "r-1", kind: String = "resource", category: String? = "resource") -> NotificationItem {
        NotificationItem(id: id, at: "", kind: kind, title: "demo-box is short of memory", body: "1.2 GB free of 16 GB; swap 90% used",
                         sessionId: nil, host: "demo-box", category: category, test: nil)
    }

    private func plan(_ items: [NotificationItem], prefs: MenuBarPreferences = .default) -> [PlannedNotification] {
        NotificationPlanner.plan(items, preferences: prefs, mutedUntil: nil, now: Date(), alreadyPosted: [])
    }

    @Test func plannerPostsThem() throws {
        let p = try #require(plan([resource()]).first)
        #expect(p.identifier == "drover.notify.r-1" && p.title == "demo-box is short of memory")
        #expect(p.body == "1.2 GB free of 16 GB; swap 90% used" && p.host == "demo-box" && p.sessionId == nil)
        #expect(!p.canReply && p.actions.isEmpty && p.categoryID == PlannedNotification.infoCategory)
        // By category alone (a daemon that sends another kind), and still not for the other quiet kinds.
        #expect(plan([resource("r-2", kind: "error", category: "resource")]).count == 1)
        #expect(plan([resource("r-3", kind: "launch", category: "launch"), resource("r-4", kind: "mr", category: "mr")]).isEmpty)
        var off = MenuBarPreferences.default
        off.notifyOnWaiting = false
        #expect(plan([resource()], prefs: off).isEmpty)
    }

    @Test func fixtureAlertIsPlannedBesideTheDialogs() throws {
        let items = try #require(JSONDecoder().decode(OpEnvelope<NotificationsPage>.self, from: repo("native.notifications.resource.json")).result).items
        let planned = NotificationPlanner.plan(items, preferences: .default, mutedUntil: nil, now: Date(), alreadyPosted: [], maxIndividual: 10)
        #expect(planned.map(\.identifier) == ["drover.notify.ev-demo-0101", "drover.notify.ev-demo-0102", "drover.notify.ev-demo-0103"])
        #expect(planned[2].title == "demo-box is short of memory")
    }

    @MainActor @Test func categoriesListAndMuteIt() async throws {
        #expect(MenuBarStore.alertCategories.contains("resource") && MenuBarStore.alertCategories.contains("needs-you"))
        let t = FakeTransport(data: { _ in (200, okBody("{}")) })
        try await store(t).muteAlerts(minutes: 5)
        let targets = try t.requests(path: "/api/op/notify.mute").map { try #require(bodyJSON($0.httpBody)["target"] as? String) }
        #expect(targets.contains("resource") && targets == MenuBarStore.alertCategories)
    }

    @Test func waitingKindToleratesResource() throws {
        let item = try JSONDecoder().decode(WaitingItem.self, from: Data(#"{"id":"r","name":"demo-box","host":"demo-box","engine":"","kind":"resource","headline":"short of memory"}"#.utf8))
        #expect(item.kind == .resource)
        let odd = try JSONDecoder().decode(WaitingItem.self, from: Data(#"{"id":"r","name":"n","host":"h","engine":"claude","kind":"somethingnew","headline":""}"#.utf8))
        #expect(odd.kind == .unknown)
    }
}

@MainActor @Suite struct MultiHostTests {
    private func summary(_ items: [(host: String, id: String)]) throws -> Data {
        var s = Summary.empty
        s.generatedAt = "t"
        s.waiting = items.map { WaitingItem(id: $0.id, name: $0.id, host: $0.host, engine: "claude", since: nil, kind: .question, headline: "h") }
        s.working = items.map { WorkingItem(id: $0.id, name: $0.id, host: $0.host, engine: "codex", headline: "h") }
        s.totals.waiting = items.count
        return okBody(String(decoding: try JSONEncoder().encode(s), as: UTF8.self))
    }

    @Test func keysAreHostAndId() {
        let a = WaitingItem(id: "s1", name: "a", host: "local", engine: "claude", since: nil, kind: .question, headline: "")
        var b = a
        b.host = "demo-box"
        #expect(a.id == b.id && a.answerKey != b.answerKey)
        let wa = WorkingItem(id: "s1", name: "a", host: "local", engine: "claude", headline: "")
        var wb = wa
        wb.host = "demo-box"
        #expect(wa.key != wb.key && Set([wa.key, wb.key]).count == 2)
    }

    @Test func aSecondHostWithTheSameSessionIdIsNews() async throws {
        let box = SwapBox()
        box.body = try summary([(host: "local", id: "s1")])
        let t = FakeTransport(data: { _ in (200, box.body) })
        let s = store(t)
        var fresh: [[WaitingItem]] = []
        s.onNewWaiting = { fresh.append($0) }
        await s.refresh()
        #expect(fresh.isEmpty, "the first summary is a baseline")
        box.body = try summary([(host: "local", id: "s1"), (host: "demo-box", id: "s1")])
        await s.refresh()
        #expect(fresh.count == 1 && fresh[0].map(\.host) == ["demo-box"], "same id, another host: a new waiting session")
        #expect(s.summary?.waiting.count == 2)
    }

    @Test func pressStateIsPerHost() async throws {
        let t = FakeTransport(data: { _ in (200, okBody(#"{"ok":true,"key":"1"}"#)) })
        let s = store(t)
        var local = Summary.preview.waiting[0]
        local.host = "local"
        var other = local
        other.host = "demo-box"
        s.previewAnswerState(local, RowAnswerState(pressing: "1", at: Date()))
        #expect(s.answerState(for: local)?.pressing == "1")
        #expect(s.answerState(for: other) == nil, "a press on one host's row never shows on the other's")
    }
}

@Suite struct LongPollTimeoutTests {
    @Test func notificationsOutlastTheirWait() async throws {
        let t = FakeTransport(data: { _ in (200, okBody(#"{"cursor":"c","items":[]}"#)) })
        _ = try await client(t).notifications(since: "c0", wait: 25, limit: 50, token: .main)
        let req = try #require(t.requests.first)
        #expect(req.timeoutInterval == 55, "wait + 30 s, longer than the 25 s the daemon holds the request")
        #expect(try bodyJSON(req.httpBody)["wait"] as? Int == 25)
        let quick = FakeTransport(data: { _ in (200, okBody(#"{"cursor":"c","items":[]}"#)) })
        _ = try await client(quick).notifications(since: nil, wait: nil, limit: 50, token: .widget)
        #expect(quick.requests.first?.timeoutInterval == 60, "no wait: the default timeout stays")
    }
}
