import Foundation

// Regression tests for the client parity pass: answering dialogs with sessions.answer (also reported ones), Grok post
// outcomes, message warnings and the `elsewhere` hint, stale and reconciled statuses, the new engines, the live stream's
// backoff, cancellation, transcript turn fields, host-keyed board lookups and resource alerts. The wire shapes come
// from the shared synthetic fixtures (native/Fixtures), the way FixtureTests reads them.
extension Suites {
    static var paritySuites: [(String, () async throws -> Void)] {
        [("parity dialogs", parityDialogs), ("parity answer http", parityAnswerHTTP), ("parity answer model", parityAnswerModel),
         ("parity post outcome", parityPostOutcome), ("parity warning and elsewhere", parityWarningElsewhere),
         ("parity statuses and engines", parityStatusesEngines), ("parity live stream", parityLiveStream),
         ("parity cancellation", parityCancellation), ("parity turns", parityTurns), ("parity host keys", parityHostKeys),
         ("parity resource alerts", parityResourceAlerts)]
    }

    static func fixtureResult<R: Decodable>(_ file: String, _ op: String, as t: R.Type = R.self) throws -> R {
        guard let d = FixtureTests.data(file) else { throw DroverError.decoding("missing fixture \(file)") }
        return try HTTPDroverAPI.decodeResult(d, op: op, as: t)
    }

    static func waiting(_ s: NativeSummary, _ name: String) throws -> NativeSummary.WaitingItem {
        guard let w = s.waiting.first(where: { $0.name == name }) else { throw DroverError.decoding("no waiting item \(name)") }
        return w
    }

    // MARK: dialogs

    static func parityDialogs() throws {
        let s: NativeSummary = try fixtureResult("native.summary.reported.json", "native.summary")
        let hermes = try waiting(s, "demo-hermes")
        expect(hermes.answer == "keys" && hermes.reported == true && hermes.hash == "h-demo-hermes-01"
               && hermes.keys == ["1", "2", "3", "4"], "a reported Hermes approval decodes: answer, reported, hash, keys")
        expect(hermes.dialog?.question == "Run the demo migration script?" && hermes.dialog?.options.map(\.label)
               == ["Allow once", "Allow this session", "Always allow", "Deny"], "its dialog question and options")
        expect(hermes.engine == .hermes && hermes.ref.hostArg == nil, "engine hermes, on this machine")
        let agy = try waiting(s, "demo-agy")
        expect(agy.dialog?.options.first?.selected == true && agy.reported == nil, "selected option decodes; not reported")
        let box = try waiting(s, "demo-build")
        expect(box.host == "demo-box" && box.ref.hostArg == "demo-box" && box.keys == ["1", "2", "3"], "a Claude dialog on another host")
        let ask = try waiting(s, "demo-hermes-ask")
        expect(ask.answer == "reply" && ask.keys == nil && ask.dialog?.options.isEmpty == true && ask.reported == true, "a reported question to reply to")

        // Buttons come from the daemon's keys and the dialog's options, in display order.
        expect(DialogAnswer.isAnswerable(hermes) && DialogAnswer.isAnswerable(agy) && DialogAnswer.isAnswerable(box), "keys: answerable")
        expect(!DialogAnswer.isAnswerable(ask), "a reply question has no buttons")
        let hb = DialogAnswer.buttons(dialog: hermes.dialog, keys: hermes.keys)
        expect(hb.map(\.key) == ["1", "2", "3", "4"] && hb.map(\.title) == ["Allow once", "Allow this session", "Always allow", "Deny"],
               "hermes buttons: \(hb)")
        let ab = DialogAnswer.buttons(dialog: agy.dialog, keys: agy.keys)
        expect(ab.map(\.key) == ["1", "2"] && ab.map(\.title) == ["Yes", "No"] && ab[0].selected && !ab[1].selected,
               "numbered options say yes and no already, so y and n add nothing: \(ab)")
        let yn = DialogAnswer.buttons(dialog: SessionDialog(question: "Continue?"), keys: ["y", "n", "Enter", "y"])
        expect(yn.map(\.key) == ["y", "n", "Enter"] && yn.map(\.title) == ["Yes", "No", "Enter"], "y and n alone, keys as sent, no duplicates: \(yn)")
        expect(DialogAnswer.prefersHorizontalLayout(ab), "2 short buttons use horizontal layout")
        expect(DialogAnswer.prefersHorizontalLayout(yn), "3 short buttons use horizontal layout")
        expect(!DialogAnswer.prefersHorizontalLayout(hb), "4 buttons or long labels stack vertically")
        expect(!DialogAnswer.prefersHorizontalLayout([ab[0]]), "single button uses vertical layout")
        expect(DialogAnswer.buttons(dialog: box.dialog, keys: nil).isEmpty && DialogAnswer.buttons(dialog: nil, keys: []).isEmpty, "no keys, no buttons")
        expect(DialogAnswer.buttons(dialog: nil, keys: ["2"]).first?.title == "Option 2", "a key without its option")
        expect(DialogAnswer.question(hermes) == "Run the demo migration script?", "the dialog's question")
        var noDialog = hermes; noDialog.dialog = nil
        expect(DialogAnswer.question(noDialog) == "Run the demo migration script?", "else the headline")

        // A malformed dialog never fails the summary.
        let odd = try decode(NativeSummary.WaitingItem.self, #"{"id":"s1","dialog":{"question":7,"options":[{"n":"x"},{"n":2,"label":"Two"}]},"keys":"1","hash":4,"reported":"yes"}"#)
        expect(odd.dialog?.options == [.init(n: 2, label: "Two")] && odd.keys == nil && odd.hash == nil && odd.reported == nil, "tolerant decode")
        // The widget cache is re-encoded from the model: the new fields round-trip.
        let rt = try JSONDecoder().decode(NativeSummary.self, from: JSONEncoder().encode(s))
        expect(rt == s, "the summary with dialogs round-trips")

        // Notification items carry the same fields.
        let feed: NotificationFeed = try fixtureResult("native.notifications.resource.json", "native.notifications")
        let n = feed.items[0]
        expect(n.answer == "keys" && n.reported == true && n.hash == "h-demo-hermes-01" && n.keys == ["1", "2", "3", "4"]
               && n.dialog?.options.count == 4, "a notification's dialog decodes")
        expect(feed.items[1].answer == "reply" && feed.items[1].keys == nil, "a reply notification")

        // What a press came to, in words.
        let ok = DialogAnswer.outcome(.success(SessionAnswerResult(ok: true, key: "4", screenState: "idle")), key: "4", dialog: hermes.dialog)
        expect(ok.text == "Answered \"Deny\"." && !ok.isError && !ok.isWarning, ok.text)
        let more = DialogAnswer.outcome(.success(SessionAnswerResult(ok: true, key: "1", screenState: "dialog")), key: "1", dialog: box.dialog)
        expect(more.text == "Answered \"Yes\". A dialog is still on screen." && more.isWarning && !more.isError, more.text)
        let refused = DialogAnswer.outcome(.success(SessionAnswerResult(ok: false, refused: true, reason: "the screen changed since you read it; read it again")),
                                           key: "1", dialog: box.dialog)
        expect(refused.text == "Not answered: the screen changed since you read it; read it again." && refused.isError, refused.text)
        let bare = DialogAnswer.outcome(.success(SessionAnswerResult(ok: false, refused: true)), key: "1", dialog: nil)
        expect(bare.text == "Not answered: the daemon refused." && bare.isError, bare.text)
        let failed = DialogAnswer.outcome(.failure(DroverError.transport("The network connection was lost.")), key: "y", dialog: nil)
        expect(failed.text == "Not answered: The network connection was lost." && failed.isError, failed.text)
        expect(DialogAnswer.outcome(.success(SessionAnswerResult(ok: true)), key: "n", dialog: nil).text == "Answered \"No\".", "y and n named")
    }

    // MARK: sessions.answer over HTTP

    static func parityAnswerHTTP() async throws {
        let api = HTTPDroverAPI(baseURL: URL(string: "http://127.0.0.1:7337")!, token: { "tok-SECRET-3" }, session: ApprovalStub.session())
        func sent() throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: ApprovalStub.recorded.last?.body ?? Data()) as? [String: Any] ?? [:]
        }
        ApprovalStub.reply = (200, String(decoding: try need(FixtureTests.data("sessions.answer.json")), as: UTF8.self))
        let r = try await api.answer(id: "00000000-demo-4000-8000-000000000001", host: "demo-box", key: "1", expect: "h-demo-claude-01")
        expect(r.ok == true && r.key == "1" && r.screenState == "dialog" && r.hash == "h-demo-claude-01" && r.dialog?.options.count == 3,
               "the answered fixture decodes: \(r)")
        let req = ApprovalStub.recorded.last
        expect(req?.url == "http://127.0.0.1:7337/api/op/sessions.answer" && req?.method == "POST" && req?.auth == "Bearer tok-SECRET-3",
               "an op call with the main token, never sessions.message")
        let body = try sent()
        expect(body["id"] as? String == "00000000-demo-4000-8000-000000000001" && body["host"] as? String == "demo-box"
               && body["key"] as? String == "1" && body["expect"] as? String == "h-demo-claude-01" && body.count == 4, "args: \(body)")

        // This machine sends no host; no hash sends no expect.
        ApprovalStub.reply = (200, String(decoding: try need(FixtureTests.data("sessions.answer.refused.json")), as: UTF8.self))
        let refused = try await api.answer(id: "s1", host: "local", key: "y", expect: nil)
        expect(refused.refused == true && refused.ok == false && refused.reason == "the screen changed since you read it; read it again",
               "a refusal is a normal answer: \(refused)")
        let local = try sent()
        expect(local["host"] == nil && local["expect"] == nil && local["key"] as? String == "y", "local host and no hash are left out: \(local)")
        expect(HTTPDroverAPI.answerArgs(id: "s", host: nil, key: "1", expect: "")["expect"] == nil, "an empty hash is not a wildcard")

        // The mock answers like the daemon: a stale hash is refused.
        let mock = MockDroverAPI(delay: .zero)
        let stale = try await mock.answer(id: "s", host: nil, key: "1", expect: "h-old")
        expect(stale.refused == true, "mock: stale hash refused")
        let good = try await mock.answer(id: "s", host: nil, key: "1", expect: "h-demo-claude-01")
        expect(good.ok == true, "mock: current hash answered")
        do { _ = try await UnconfiguredDroverAPI().answer(id: "s", host: nil, key: "1", expect: nil); expect(false, "unconfigured throws") }
        catch DroverError.notConfigured { expect(true, "unconfigured: not configured") }
    }

    @MainActor
    static func parityAnswerModel() async throws {
        let m = AppModel(api: MockDroverAPI(delay: .zero))
        await m.refreshAll()
        let ref = SessionRef(id: "11111111-aaaa-4bbb-8ccc-000000000001", host: "local")
        guard let item = m.dialogItem(for: ref) else { expect(false, "the fixture board lists demo-build's dialog"); return }
        expect(item.keys == ["1", "2", "3"] && item.hash == "h-demo-claude-01" && m.waitingItem(for: ref)?.id == item.id, "dialog item found")
        expect(m.dialogItem(for: SessionRef(id: ref.id, host: "demo-box")) == nil, "another host's session of the same id is not it")
        await m.answerDialog(item, key: "1")
        expect(m.dialogNotices[ref.key]?.text == "demo-build: Answered \"Yes\"." && m.dialogNotices[ref.key]?.isError == false,
               "answered: \(m.dialogNotices[ref.key]?.text ?? "nil")")
        expect(m.answeringDialogs.isEmpty, "the buttons are free again")
        m.dismissDialogNotice(for: ref)
        expect(m.dialogNotices.isEmpty, "dismissed")
        // The screen changed since the board was read: the reason is shown.
        var stale = item; stale.hash = "h-old"
        await m.answerDialog(stale, key: "2")
        expect(m.dialogNotices[ref.key]?.text == "demo-build: Not answered: the screen changed since you read it; read it again."
               && m.dialogNotices[ref.key]?.isError == true, "refused: \(m.dialogNotices[ref.key]?.text ?? "nil")")
        m.dismissDialogNotice(forKey: ref.key)
        expect(m.dialogNotices.isEmpty, "dismissed by key")
    }

    // MARK: Grok post approvals

    static func parityPostOutcome() async throws {
        let posted: ApprovalAnswerPayload = try fixtureResult("approvals.answer.post.json", "approvals.answer")
        expect(posted.outcome?.ok == true && posted.outcome?.done == "posted to team" && posted.outcome?.at != nil, "ok: posted")
        let failed: ApprovalAnswerPayload = try fixtureResult("approvals.answer.post-failed.json", "approvals.answer")
        expect(failed.outcome?.ok == false && failed.outcome?.error == "the channel's webhook answered HTTP 404", "ok false: not posted")
        let unknown: ApprovalAnswerPayload = try fixtureResult("approvals.answer.post-unknown.json", "approvals.answer")
        expect(unknown.outcome?.ok == nil && unknown.outcome?.unknown == true && unknown.outcome?.state == .unknown, "ok null, unknown")
        let list: ApprovalLookup = try fixtureResult("approvals.list.post-running.json", "approvals")
        expect(list.items.first?.outcome?.running == true && list.items.first?.outcome?.state == .running && list.items.first?.kind == "post",
               "a request read while it posts says running")

        func answer(_ file: String) throws -> ApprovalAnswerResult {
            try HTTPDroverAPI.approvalAnswerResult(try need(FixtureTests.data(file)), status: 200)
        }
        let a = ApprovalFormat.outcome(.success(try answer("approvals.answer.post.json")), botName: "Alpha")
        expect(a.text == "Answered \"Post it\". Posted to team." && !a.isError && !a.isWarning, a.text)
        let b = ApprovalFormat.outcome(.success(try answer("approvals.answer.post-failed.json")), botName: "Alpha")
        expect(b.text == "Answered \"Post it\". Not sent: the channel's webhook answered HTTP 404." && b.isError, b.text)
        let c = ApprovalFormat.outcome(.success(try answer("approvals.answer.post-unknown.json")), botName: "Alpha")
        expect(c.text == "Answered \"Post it\". It may have gone out (the channel's webhook did not answer in time). Check the channel before you ask again."
               && c.isWarning && !c.isError, c.text)
        let running = ApprovalFormat.outcome(.success(.decided(label: "Post it", delivery: ApprovalDelivery(ok: true), outcome: ApprovalOutcome(running: true))), botName: "Alpha")
        expect(running.text == "Answered \"Post it\". Posting now. Check back in a moment." && running.isWarning, running.text)
        // "Posted" is said only when ok is true.
        for (name, text) in [("failed", b.text), ("unknown", c.text), ("running", running.text)] {
            expect(!text.lowercased().contains("posted"), "\(name) never says posted: \(text)")
        }
        expect(ApprovalFormat.outcomeLine(nil) == nil && ApprovalFormat.outcomeLine(ApprovalOutcome()) == nil, "no outcome, no line")
        expect(ApprovalFormat.outcomeLine(ApprovalOutcome(ok: true))?.text == "Posted.", "ok without where")
        // A purchase has no outcome: the delivery wording is unchanged.
        let purchase = ApprovalFormat.outcome(.success(.decided(label: "Buy it", delivery: ApprovalDelivery(ok: true))), botName: "Alpha")
        expect(purchase.text == "Answered \"Buy it\". Alpha is told now." && !purchase.isWarning, purchase.text)
        let settled = ApprovalFormat.settledText(try answer("approvals.answer.post-failed.json"))
        expect(settled
               == "Answered \"Post it\". Not sent: the channel's webhook answered HTTP 404.", "the settled card says what came of it")
        // A reviewed request that is decided says what became of the post, too.
        var full = try need(list.items.first)
        expect(ApprovalFormat.closedText(full) == "Answered already: \"Post it\" (menubar). Posting now. Check back in a moment.", ApprovalFormat.closedText(full) ?? "nil")
        full.outcome = ApprovalOutcome(ok: true, done: "posted to team")
        expect(ApprovalFormat.closedText(full) == "Answered already: \"Post it\" (menubar). Posted to team.", "posted")

        // Heading and timeout.
        expect(ApprovalFormat.heading(kind: "post") == "Asks to post" && ApprovalFormat.heading(kind: "purchase") == "Asks to buy", "headings")
        let req = try HTTPDroverAPI.approvalAnswerRequest(baseURL: URL(string: "http://127.0.0.1:7337")!, token: "t", id: "ap_1", choice: 1, via: "ios")
        expect(req.timeoutInterval >= 75, "the answer may wait for the post: \(req.timeoutInterval) s")
        // The outcome round-trips through the model's own encoding (the summary cache).
        let rt = try JSONDecoder().decode(ApprovalRequest.self, from: JSONEncoder().encode(full))
        expect(rt.outcome == full.outcome, "outcome round-trips")
    }

    // MARK: warning and elsewhere

    static func parityWarningElsewhere() async throws {
        let msg: MessageResult = try fixtureResult("sessions.message.warning.json", "sessions.message")
        expect(msg.ok == true && msg.warning?.hasPrefix("/compact was delivered through the session's inbox as plain user text") == true
               && msg.warning?.hasSuffix("(its window is demo:@1).") == true, "warning decodes whole: \(msg.warning ?? "nil")")
        let plain: MessageResult = try fixtureResult("sessions.message.json", "sessions.message")
        expect(plain.warning == nil, "no warning on an ordinary send")
        let blank = try decode(MessageResult.self, #"{"ok":true,"warning":"  "}"#)
        let nested = try decode(MessageResult.self, #"{"delivery":{"ok":true,"warning":"w"}}"#)
        expect(blank.warning == nil, "a blank warning is none")
        expect(nested.warning == "w", "a nested warning")
        let w = ComposerText.warning(for: msg, message: "/compact", pane: "demo:@1")
        expect(w?.canSendToPane == true && w?.message == "/compact" && w?.pane == "demo:@1" && w?.text == msg.warning, "with a pane: Send to pane")
        let noPane = ComposerText.warning(for: msg, message: "/compact", pane: nil)
        expect(noPane != nil && noPane?.canSendToPane == false, "without tmux: the warning, no action")
        expect(ComposerText.warning(for: plain, message: "hi", pane: "demo:@1") == nil, "no warning, no notice")

        // `elsewhere` on an op's error body reaches the message, in full.
        let data = try need(FixtureTests.data("error.elsewhere.json"))
        do { let _: MessageResult = try HTTPDroverAPI.decodeResult(data, op: "sessions.message"); expect(false, "throws") }
        catch DroverError.server(let m) {
            expect(m.hasPrefix("session not found (asked local); the board last saw a live session \"demo-build\"") && m.contains("resend with host \"demo-box\""),
                   "the daemon's own words are kept whole: \(m)")
            expect(m.components(separatedBy: "resend with host").count == 2, "not repeated when the message already names it: \(m)")
        }
        let hint = try JSONDecoder().decode(ErrorBody.self, from: data).elsewhere[0]
        expect(hint.route == "demo-box" && hint.id == "00000000-demo-4000-8000-000000000001" && hint.name == "demo-build"
               && hint.engine == "claude" && hint.status == "idle" && hint.seenAgoS == 12, "the hint's fields")
        expect(hint.sentence == "Seen on demo-box as \"demo-build\" (claude, idle) 12 s ago: resend with host \"demo-box\".", hint.sentence ?? "nil")
        let short = ElsewhereHint.message("session not found", elsewhere: [hint])
        expect(short == "session not found. Seen on demo-box as \"demo-build\" (claude, idle) 12 s ago: resend with host \"demo-box\".", short)
        expect(ElsewhereHint.message("nope", elsewhere: nil) == "nope" && ElsewhereHint.message("nope", elsewhere: []) == "nope", "no hints, no change")
        expect(ElsewhereHint(route: "b", seenAgoS: 300).sentence == "Seen on b 5 min ago: resend with host \"b\".", "minutes")
        // Over HTTP, an error status carries the hint into the thrown error as well, and an unparseable `elsewhere` is ignored.
        let api = HTTPDroverAPI(baseURL: URL(string: "http://127.0.0.1:7337")!, token: { "t" }, session: ApprovalStub.session())
        ApprovalStub.reply = (404, #"{"ok":false,"error":"session not found (asked local)","elsewhere":[{"route":"demo-box","name":"demo-build"},"junk"]}"#)
        do { _ = try await api.message(SessionRef(id: "s"), text: "hi"); expect(false, "404 throws") }
        catch DroverError.server(let m) {
            expect(m == "session not found (asked local). Seen on demo-box as \"demo-build\": resend with host \"demo-box\".", "404 with a hint: \(m)")
        }
        ApprovalStub.reply = (404, #"{"ok":false,"error":"gone","elsewhere":"nonsense"}"#)
        do { _ = try await api.message(SessionRef(id: "s"), text: "hi"); expect(false, "404 throws") }
        catch DroverError.server(let m) { expect(m == "gone", "a malformed elsewhere is ignored: \(m)") }
    }

    private struct ErrorBody: Decodable { var elsewhere: [ElsewhereHint] }

    // MARK: statuses and engines

    static func parityStatusesEngines() throws {
        let list: SessionList = try fixtureResult("sessions.list.reconciled.json", "sessions.list")
        let stale = try need(list.sessions.first { $0.name == "demo-docs" })
        expect(stale.statusStale == true && stale.statusReconciled == nil && stale.statusNote == "stale"
               && stale.statusExplanation == "This status has not changed for a long while and may be out of date.", "statusStale")
        let fixed = try need(list.sessions.first { $0.name == "demo-lint" })
        expect(fixed.statusReconciled?.from == "busy" && fixed.status == "idle" && fixed.statusNote == "was busy", "statusReconciled: \(fixed.statusNote ?? "nil")")
        expect(fixed.statusExplanation == "Drover corrected this status from busy after reading the screen: the registry said busy with no status change or transcript write for 60 min, and the screen is idle.",
               fixed.statusExplanation ?? "nil")
        let plain = try need(list.sessions.first { $0.name == "demo-hermes" })
        expect(plain.statusNote == nil && plain.statusExplanation == nil, "a plain status has no note")
        expect(SessionInfo(id: "x", engine: .claude, statusReconciled: .init(from: nil, why: nil)).statusNote == "corrected", "reconciled without from")
        let odd = try decode(SessionInfo.self, #"{"id":"s","engine":"claude","statusStale":"yes","statusReconciled":"busy"}"#)
        expect(odd.statusStale == nil && odd.statusReconciled == nil, "malformed fields read as absent")

        // Engines: hermes, cursor and grok are named; a new one is tolerated.
        expect(list.sessions.map(\.engine) == [.claude, .claude, .hermes, .cursor, .grok], "engines of the fixture: \(list.sessions.map(\.engine))")
        expect(Engine.hermes.label == "Hermes" && Engine.cursor.label == "Cursor" && Engine.grok.label == "Grok bot", "labels")
        expect(Engine.allCases.filter { $0 != .unknown }.allSatisfy { $0.label != "Agent" }, "every known engine has its own label")
        let future = try decode(SessionInfo.self, #"{"id":"s","engine":"quantum-agent"}"#)
        expect(future.engine == .unknown && Engine.unknown.label == "Agent", "unknown tolerated")
        let hermes = try decode(Engine.self, "\"hermes\""), cursor = try decode(Engine.self, "\"cursor\"")
        expect(hermes == .hermes && cursor == .cursor, "decode by name")
    }

    // MARK: live stream

    static func parityLiveStream() throws {
        // Backoff resets only after the stream stayed open long enough.
        var b = LiveBackoff()
        var waits: [Double] = []
        for open in [Duration.zero, .seconds(1), .seconds(9), .milliseconds(9999)] { waits.append(b.delayAfterStream(openFor: open)) }
        expect(waits == [1, 2, 4, 8], "a stream that opens and drops at once is not a success: \(waits)")
        expect(b.delayAfterStream(openFor: .seconds(10)) == 1, "open for 10 s: back to 1 s")
        expect(b.delayAfterStream(openFor: .zero) == 2 && b.delayAfterStream(openFor: .zero) == 4, "and doubling again")
        var capped = LiveBackoff()
        for _ in 0..<12 { _ = capped.delayAfterStream(openFor: .zero) }
        expect(capped.delayAfterStream(openFor: .zero) == 60, "capped at 60 s")
        expect(LiveBackoff.healthyAfter == .seconds(10), "the rule is 10 s")

        // Event names: summary and board are handled; unknown names are not.
        expect(LiveEventKind(name: "summary") == .summary && LiveEventKind(name: "board") == .board, "summary and board events")
        expect(LiveEventKind(name: "mutation") == .board && LiveEventKind(name: "notify") == .alerts && LiveEventKind(name: "hello") == .ignore
               && LiveEventKind(name: "manager") == .ignore && LiveEventKind(name: "future-thing") == .ignore, "the rest as before")
        let sse = try need(FixtureTests.data("events.board.sse.txt"))
        var parser = SSEParser(), lines = SSELineBuffer(), names: [String] = []
        for byte in sse { if let l = lines.feed(byte), let ev = parser.feed(l) { names.append(ev.name) } }
        if let ev = parser.flush() { names.append(ev.name) }
        expect(names == ["board", "summary", "manager"] && names.map { LiveEventKind(name: $0) } == [.board, .summary, .ignore],
               "the board fixture's events: \(names)")
    }

    // MARK: cancellation

    static func parityCancellation() async throws {
        expect(HTTPDroverAPI.transportError(CancellationError()) is CancellationError, "CancellationError passes through")
        expect((HTTPDroverAPI.transportError(URLError(.cancelled)) as? URLError)?.code == .cancelled, "URLError.cancelled passes through")
        expect(HTTPDroverAPI.transportError(URLError(.timedOut)) as? DroverError == .transport(URLError(.timedOut).localizedDescription),
               "other failures are transport errors")
        expect(HTTPDroverAPI.isCancellation(CancellationError()) && HTTPDroverAPI.isCancellation(URLError(.cancelled))
               && !HTTPDroverAPI.isCancellation(URLError(.notConnectedToInternet)) && !HTTPDroverAPI.isCancellation(DroverError.http(500)), "isCancellation")

        // A cancelled request, over the stubbed URLSession, reaches the caller as it is, on every path.
        let api = HTTPDroverAPI(baseURL: URL(string: "http://127.0.0.1:7337")!, token: { "t" }, session: ApprovalStub.session())
        ApprovalStub.failure = .cancelled
        defer { ApprovalStub.failure = nil }
        func cancelled(_ what: String, _ work: () async throws -> Void) async {
            do { try await work(); expect(false, "\(what) throws") }
            catch { expect((error as? URLError)?.code == .cancelled, "\(what): not wrapped as a DroverError (\(error))") }
        }
        await cancelled("an op") { _ = try await api.summary() }
        await cancelled("sessions.answer") { _ = try await api.answer(id: "s", host: nil, key: "1", expect: nil) }
        await cancelled("the approval answer") { _ = try await api.answerApproval(id: "ap_1", choice: 1, via: "ios") }
        await cancelled("the approval lookup") { _ = try await api.approval(id: "ap_1") }
        await cancelled("prompts.mark") { _ = try await api.markPrompts(ids: ["p"], mine: true) }
        ApprovalStub.failure = .timedOut
        do { _ = try await api.summary(); expect(false, "timeout throws") }
        catch { expect(error as? DroverError == .transport(URLError(.timedOut).localizedDescription), "a timeout is still a transport error") }
        ApprovalStub.failure = nil

        // A screen that went away leaves the board as it was, not "cancelled" in its error line.
        let m = await MainActor.run { AppModel(api: CancellingAPI()) }
        await m.refreshSummary()
        let err = await MainActor.run { (m.summaryError, m.connection) }
        expect(err.0 == nil && err.1 == .connecting, "a cancelled summary is no error: \(err)")
    }

    /// Every call fails the way URLSession does when its task is cancelled.
    struct CancellingAPI: DroverAPI {
        let base = MockDroverAPI(delay: .zero)
        func summary() async throws -> NativeSummary { throw URLError(.cancelled) }
        func notifications(since cursor: String?, wait: Int?) async throws -> NotificationFeed { throw URLError(.cancelled) }
        func sessions(host: String?) async throws -> [SessionInfo] { throw URLError(.cancelled) }
        func transcript(_ ref: SessionRef, since: Int?, limit: Int) async throws -> TranscriptPage { throw URLError(.cancelled) }
        func lastReply(_ ref: SessionRef) async throws -> LastReply { throw URLError(.cancelled) }
        func message(_ ref: SessionRef, text: String) async throws -> MessageResult { throw URLError(.cancelled) }
        func capture(host: String?, target: String, lines: Int) async throws -> ScreenCapture { throw URLError(.cancelled) }
        func sendKeys(host: String?, target: String, keys: [PaneKey]) async throws -> PaneSendResult { throw URLError(.cancelled) }
        func answer(id: String, host: String?, key: String, expect: String?) async throws -> SessionAnswerResult { throw URLError(.cancelled) }
        func sendToPane(host: String?, target: String, text: String, enter: Bool) async throws -> PaneSendResult { throw URLError(.cancelled) }
        func upload(_ ref: SessionRef, name: String, mime: String, data: Data) async throws -> UploadResult { throw URLError(.cancelled) }
        func managerStatus(host: String?) async throws -> JSONValue { throw URLError(.cancelled) }
        func managerFeed(host: String?, limit: Int) async throws -> JSONValue { throw URLError(.cancelled) }
        func managerSweep(host: String?) async throws -> JSONValue { throw URLError(.cancelled) }
        func answerApproval(id: String, choice: Int, via: String) async throws -> ApprovalAnswerResult { throw URLError(.cancelled) }
        func approval(id: String) async throws -> ApprovalRequest? { throw URLError(.cancelled) }
        func events() -> AsyncThrowingStream<ServerEvent, Error> { base.events() }
    }

    // MARK: transcript turns

    static func parityTurns() throws {
        let page = try decode(TranscriptPage.self, """
        {"engine":"claude","offset":10,"turns":[
         {"role":"assistant","id":"turn-1","ts":"2026-12-06T10:00:00Z","text":"","tools":[{"id":"tu1","name":"Bash","input":{},"summary":"npm test","description":"Run the tests"}]},
         {"role":"tool_result","id":"turn-2","results":[{"toolUseId":"tu1","isError":false,"text":"12 passed","chars":9},{"toolUseId":"tu2","isError":true,"text":"boom","chars":4}]},
         {"role":"user","id":"turn-3","text":"keep going","via":"queued","queued":true},
         {"role":"user","id":"turn-4","text":"also this","via":"coordinator","queued":true,"actor":"coordinator"},
         {"role":"user","id":"turn-5","text":"from a peer","via":"peer","from":"demo-review"},
         {"role":"user","id":"turn-6","text":"typed in drover","via":"drover","actor":"ios"},
         {"role":"assistant","id":"m-1","text":"Two sessions wai","pending":true},
         {"role":"assistant","id":"turn-7","text":""},
         {"role":"tool_result","id":"turn-8","text":"","results":[]},
         {"role":"user","text":"meta","meta":true},
         {"role":"assistant","uuid":"u-9","text":"fine","results":"junk","queued":"yes"}]}
        """)
        let t = page.turns
        expect(t[0].turnID == "turn-1" && t[0].id == "turn-1" && t[0].toolNames == ["Bash"], "the turn's own id, and no uuid, identifies it")
        expect(t[0].toolLines == ["Bash: npm test"], "tool line: \(t[0].toolLines)")
        expect(t[1].results?.count == 2 && t[1].results?[1].isError == true && t[1].results?[0].toolUseId == "tu1" && t[1].results?[0].chars == 9,
               "results decode")
        expect(t[1].resultText == "12 passed\nboom", "a tool_result with no text reads its results: \(t[1].resultText)")
        expect(t[2].via == "queued" && t[2].queued == true && t[3].actor == "coordinator" && t[4].from == "demo-review" && t[5].actor == "ios"
               && t[6].pending == true, "via, actor, from, queued, pending")
        expect(t[10].uuid == "u-9" && t[10].id == "u-9" && t[10].results == nil && t[10].queued == nil, "malformed fields read as absent")
        // Tool-only and tool_result turns stay visible; empty ones and meta still go.
        expect(ChatMerge.isVisible(t[0]), "an assistant turn that only ran tools shows")
        expect(ChatMerge.isVisible(t[1]), "a tool_result turn whose output is in results shows")
        expect(!ChatMerge.isVisible(t[7]) && !ChatMerge.isVisible(t[8]) && !ChatMerge.isVisible(t[9]), "empty turns and meta stay hidden")
        expect(ChatMerge.visible(t).count == 8, "visible: \(ChatMerge.visible(t).count)")
        expect(ChatMerge.plainText([t[0], t[1], t[2]]) == "user: keep going", "the export stays words only")
        // Queued and relayed turns carry a pill; ordinary ones do not.
        expect(ChatMerge.pill(for: t[2]) == "Sent mid-turn" && ChatMerge.pill(for: t[3]) == "From the coordinator, mid-turn"
               && ChatMerge.pill(for: t[4]) == "From demo-review" && ChatMerge.pill(for: t[5]) == nil && ChatMerge.pill(for: t[6]) == "Replying"
               && ChatMerge.pill(for: t[0]) == nil, "pills")
        var peerQueued = t[4]; peerQueued.queued = true
        expect(ChatMerge.pill(for: peerQueued) == "Sent mid-turn from demo-review", "a queued peer message")
        // Dedupe by the turn's id.
        let again = ChatMerge.append([t[0]], [t[0], t[1]])
        expect(again.map(\.id) == ["turn-1", "turn-2"], "dedupe by id: \(again.map(\.id))")
        let rt = try JSONDecoder().decode([Turn].self, from: JSONEncoder().encode(Array(t[0...6])))
        expect(Array(rt.map(\.turnID)) == t[0...6].map(\.turnID) && rt[1].results == t[1].results, "turns round-trip")
    }

    // MARK: host keys

    @MainActor
    static func parityHostKeys() async throws {
        // The same session id on two hosts: the board state of one is not the other's.
        let id = "00000000-demo-4000-8000-000000000099"
        var board = MockDroverAPI.summaryFixture
        board.waiting = [.init(id: id, name: "dup", host: "demo-box", engine: .claude, kind: "decision", headline: "Allow?")]
        board.working = [.init(id: id, name: "dup", host: "local", engine: .claude, headline: "Working")]
        let m = AppModel(api: MockDroverAPI(delay: .zero, summaryResult: board))
        await m.refreshSummary()
        expect(m.boardState(for: SessionRef(id: id, host: "demo-box")) == .waiting, "waiting on demo-box")
        expect(m.boardState(for: SessionRef(id: id, host: "local")) == .working && m.boardState(for: SessionRef(id: id, host: nil)) == .working,
               "working on this machine, not waiting because demo-box waits")
        expect(m.boardState(for: SessionRef(id: id, host: "demo-spare")) == .idle, "a third host knows neither")
        // Rows are keyed by host and id (BoardView's ForEach id): unique where the ids alone are not.
        let keys = (board.waiting.map(\.ref.key) + board.working.map(\.ref.key))
        expect(Set(keys).count == 2 && keys == ["demo-box/\(id)", "local/\(id)"], "keys: \(keys)")
        expect(SessionRef(id: id, host: "local").key == SessionRef(id: id, host: nil).key, "local is local, named or not")
        // The session behind a ref: an id alone names it only when no other host lists it.
        let a = SessionInfo(id: "same", engine: .claude, name: "a", host: "local"), b = SessionInfo(id: "same", engine: .codex, name: "b", host: "demo-box")
        let lone = SessionInfo(id: "lone", engine: .claude, name: "lone", host: "demo-box")
        let sessions = [a, b, lone]
        struct SessionsAPI: DroverAPI {
            var all: [SessionInfo]
            let base = MockDroverAPI(delay: .zero)
            func summary() async throws -> NativeSummary { try await base.summary() }
            func notifications(since cursor: String?, wait: Int?) async throws -> NotificationFeed { try await base.notifications(since: cursor, wait: wait) }
            func sessions(host: String?) async throws -> [SessionInfo] { all.filter { ($0.host ?? "local") == (host ?? "local") } }
            func transcript(_ ref: SessionRef, since: Int?, limit: Int) async throws -> TranscriptPage { try await base.transcript(ref, since: since, limit: limit) }
            func lastReply(_ ref: SessionRef) async throws -> LastReply { try await base.lastReply(ref) }
            func message(_ ref: SessionRef, text: String) async throws -> MessageResult { try await base.message(ref, text: text) }
            func capture(host: String?, target: String, lines: Int) async throws -> ScreenCapture { try await base.capture(host: host, target: target, lines: lines) }
            func sendKeys(host: String?, target: String, keys: [PaneKey]) async throws -> PaneSendResult { try await base.sendKeys(host: host, target: target, keys: keys) }
            func answer(id: String, host: String?, key: String, expect: String?) async throws -> SessionAnswerResult { try await base.answer(id: id, host: host, key: key, expect: expect) }
            func sendToPane(host: String?, target: String, text: String, enter: Bool) async throws -> PaneSendResult { try await base.sendToPane(host: host, target: target, text: text, enter: enter) }
            func upload(_ ref: SessionRef, name: String, mime: String, data: Data) async throws -> UploadResult { try await base.upload(ref, name: name, mime: mime, data: data) }
            func managerStatus(host: String?) async throws -> JSONValue { try await base.managerStatus(host: host) }
            func managerFeed(host: String?, limit: Int) async throws -> JSONValue { try await base.managerFeed(host: host, limit: limit) }
            func managerSweep(host: String?) async throws -> JSONValue { try await base.managerSweep(host: host) }
            func answerApproval(id: String, choice: Int, via: String) async throws -> ApprovalAnswerResult { try await base.answerApproval(id: id, choice: choice, via: via) }
            func approval(id: String) async throws -> ApprovalRequest? { try await base.approval(id: id) }
            func events() -> AsyncThrowingStream<ServerEvent, Error> { base.events() }
        }
        let s = AppModel(api: SessionsAPI(all: sessions))
        await s.refreshAll()
        expect(s.session(for: SessionRef(id: "same", host: "demo-box"))?.name == "b" && s.session(for: SessionRef(id: "same", host: nil))?.name == "a",
               "each host's own session")
        expect(s.session(for: SessionRef(id: "same", host: "demo-spare")) == nil, "an id on two hosts is not guessed for a third")
        expect(s.session(for: SessionRef(id: "lone", host: nil))?.name == "lone", "an id only one host lists still resolves")
    }

    // MARK: resource alerts

    static func parityResourceAlerts() throws {
        expect(SettingsNotificationKind.all.contains { $0.id == "resource" && $0.label == "Resources" }, "a Resources toggle")
        expect(SettingsNotificationKind.all.map(\.id) == ["decision", "question", "finished", "error", "resource", "mr", "launch", "manager"], "display order")
        expect(NotificationPlan.soundKinds.contains("resource") && NotificationPlan.presentsBanner(kind: "resource"), "a resource alert sounds and shows")
        expect(NotificationPlan.presentsBanner(kind: "decision") && NotificationPlan.presentsBanner(kind: "question"), "decisions and questions as before")
        expect(!NotificationPlan.presentsBanner(kind: "finished") && !NotificationPlan.presentsBanner(kind: nil) && !NotificationPlan.presentsBanner(kind: "mr"),
               "the rest only land in the list")
        let feed: NotificationFeed = try fixtureResult("native.notifications.resource.json", "native.notifications")
        let item = try need(feed.items.first { $0.kind == "resource" })
        expect(item.category == "resource" && item.host == "demo-box", "the resource item")
        let planned = NotificationPlan.planned(item)
        expect(planned.kind == "resource" && planned.playsSound && NotificationPlan.presentsBanner(kind: planned.kind), "it is planned with sound and a banner")
        // Muting the kind (or its category) drops it.
        let plan = NotificationPlan.make(feed: feed, storedCursor: "c0", mutedKinds: ["resource"], postedRing: [])
        expect(!plan.notifications.contains { $0.kind == "resource" } && plan.notifications.count == 2, "muted: \(plan.notifications.map(\.kind))")
        expect(Set(NotificationPlan.make(feed: feed, storedCursor: "c0", mutedKinds: [], postedRing: []).notifications.map(\.kind)) == ["decision", "question", "resource"],
               "unmuted: all three")
    }
}
