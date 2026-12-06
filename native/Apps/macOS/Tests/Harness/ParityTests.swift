import DroverKit
import Foundation

// Client parity with the 2026-12 daemon: reported dialogs (Hermes, Antigravity), Grok bot post outcomes, send warnings and
// the elsewhere hint, status caveats, engine labels, Antigravity tools, the event stream's retry rules, resource alerts,
// queued and via turns. The wire shapes come from the shared synthetic fixtures (native/Fixtures, built into DroverKit).
@MainActor
enum ParityTests {
    /// The `result` of a fixture's response envelope.
    static func result(_ name: String) -> JSONValue {
        guard let data = Fixtures.data(name), let json = try? JSONValue.parse(data) else {
            T.fail("fixture \(name) missing")
            return .null
        }
        return json["result"] ?? .null
    }

    static func model(_ service: MockDroverService = MockDroverService()) -> AppModel {
        AppModel(settings: AppSettings(defaults: UserDefaults(suiteName: "harness-\(UUID())")!, group: nil),
                 tokens: MemoryTokenStore("x"), service: service, managerDefaults: UserDefaults(suiteName: "harness-\(UUID())")!)
    }

    /// A Hermes approval strip as the board sends it: no pane, answered through the session.
    static func hermes(reported: Bool = true, tmux: String? = nil) -> SessionItem {
        SessionItem(id: "00000000-demo-4000-8000-000000000021", name: "demo-hermes", host: "local", engine: "hermes", status: "waiting",
                    cwd: nil, tmuxTarget: tmux, live: true, updatedAt: nil, lane: .waiting, waitKind: .decision, headline: nil,
                    dialog: MockDroverService.buildDialog, hash: MockDroverService.buildHash, keys: ["1", "2", "3"], answerMode: .keys,
                    reported: reported)
    }

    static func run() async {
        await T.suite("native.board fixture: reported, stale, reconciled and unread strips") {
            let board = BoardDecoder.snapshot(result("native.board.json"))
            @MainActor func strip(_ name: String) -> SessionItem? { board.sessions.first { $0.name == name } }
            guard let h = strip("demo-hermes"), let agy = strip("demo-agy"), let docs = strip("demo-docs"), let grok = strip("Demo-alpha"),
                  let cursor = strip("demo-cursor"), let claude = strip("demo-build") else { return T.fail("strips missing") }
            T.check(h.reported, "a Hermes dialog is reported"); T.eq(h.tmuxTarget, nil, "and has no pane")
            T.eq(h.keys, ["1", "2", "3", "4"]); T.eq(h.answerMode, .keys); T.eq(h.hash, "h-demo-hermes-01")
            T.check(!agy.reported && !claude.reported, "a dialog drawn in a pane is not")
            T.eq(agy.engine, "antigravity"); T.eq(agy.tmuxTarget, "demo:@4")
            T.eq(cursor.engine, "cursor")
            T.check(docs.statusStale, "statusStale"); T.eq(docs.statusReconciled, nil)
            T.eq(BoardFormat.statusText(docs), "busy (stale)"); T.eq(BoardFormat.statusMarker(docs), "stale")
            T.check(BoardFormat.statusHelp(docs)?.contains("may be out of date") == true)
            T.eq(grok.unread, 2); T.check(!grok.statusStale)
            T.eq(grok.statusReconciled, StatusReconciled(from: "busy", why: "the registry said busy with no status change or transcript write for 60 min, and the screen is idle"))
            T.eq(BoardFormat.statusText(grok), "idle (was busy)"); T.eq(BoardFormat.statusMarker(grok), "corrected")
            T.check(BoardFormat.statusHelp(grok)?.contains("corrected this status from busy") == true)
            T.eq(claude.unread, 0); T.eq(BoardFormat.statusText(claude), "waiting"); T.eq(BoardFormat.statusMarker(claude), nil)
            T.check(board.hosts.contains { $0.name == "demo-box" && $0.stale })
            // Older daemons send none of it: nothing changes.
            let plain = BoardDecoder.strip(T.json(#"{"id":"s","host":"local","name":"n","engine":"claude","lane":"idle"}"#))
            T.check(plain.map { !$0.reported && !$0.statusStale && $0.statusReconciled == nil && $0.unread == 0 } == true)
            // Only JSON booleans count.
            let odd = BoardDecoder.strip(T.json(#"{"id":"s","host":"local","reported":"true","statusStale":1,"statusReconciled":{"from":"busy"}}"#))
            T.check(odd.map { !$0.reported && !$0.statusStale && $0.statusReconciled == nil } == true, "strings, numbers and half a reconciliation read as absent")
        }

        await T.suite("native.notifications fixture: reported alerts, the whole question, resource alerts") {
            let items = (result("native.notifications.resource.json")["items"]?.array ?? []).compactMap(ServerEventMapper.notifyItem)
            guard items.count == 3 else { return T.fail("three alerts expected, got \(items.count)") }
            let decision = items[0], ask = items[1], resource = items[2]
            T.check(decision.reported); T.eq(decision.answerMode, .keys); T.eq(decision.keys, ["1", "2", "3", "4"])
            T.check(ask.reported); T.eq(ask.answerMode, .reply)
            T.check(ask.dialog?.question?.count ?? 0 > 120, "the long question arrives whole")
            T.eq(resource.category, .resource); T.eq(resource.kind, "resource"); T.eq(resource.sessionId, nil); T.eq(resource.host, "demo-box")
            T.check(!resource.reported)
            // The reply hint shows all of it, from the strip that carries the same dialog.
            var strip = hermes(); strip.dialog = ask.dialog; strip.answerMode = .reply; strip.headline = "Which demo branch should I rebase onto?"
            T.eq(BoardFormat.replyQuestion(strip), ask.dialog?.question, "dialog.question, not the headline")
            strip.dialog = nil; strip.askText = "asked text"
            T.eq(BoardFormat.replyQuestion(strip), "asked text"); strip.askText = nil
            T.eq(BoardFormat.replyQuestion(strip), "Which demo branch should I rebase onto?"); strip.headline = nil
            T.eq(BoardFormat.replyQuestion(strip), nil)

            // A press made later still goes by the session: the alert carries that.
            let c = NotificationContentBuilder.content(for: decision)
            T.eq(c.userInfo["reported"], "1"); T.eq(c.actions.count, 4)
            T.check(NotificationAction(c.userInfo).reported, "the response's info says so")
            let plainItem = NotificationContentBuilder.content(for: NotificationTests.item(dialog: MockDroverService.buildDialog, keys: ["1"]))
            T.eq(plainItem.userInfo["reported"], nil); T.check(!NotificationAction(plainItem.userInfo).reported)

            // Resource alerts: on by default, with a sound of their own; quiet hours still hold them back.
            let rules = NotificationRules()
            T.check(rules.rule(for: .resource).enabled, "enabled by default"); T.check(rules.rule(for: .resource).sound != nil)
            T.check(rules.rule(for: .resource).sound != rules.rule(for: .error).sound, "not the error sound")
            T.check(rules.shouldNotify(resource, at: Date()), "a resource alert posts")
            var quiet = NotificationRules(); quiet.quietHours.enabled = true; quiet.quietHours.startMinutes = 0; quiet.quietHours.endMinutes = 24 * 60 - 1
            T.check(!quiet.shouldNotify(resource, at: Calendar.current.startOfDay(for: Date()).addingTimeInterval(3600)), "quiet hours hold it back")
            let old = try JSONDecoder().decode(NotificationRules.self, from: Data(#"{"categories":{"needs-you":{"enabled":true,"sound":"Glass"}}}"#.utf8))
            T.check(old.rule(for: .resource).enabled, "settings saved before resource existed still get it")
            T.eq(NotifyCategory(wire: "resource"), .resource); T.eq(NotifyCategory.resource.title, "Resources")
            T.check(NotifyCategory.allCases.contains(.resource), "listed in Settings")
            let content = NotificationContentBuilder.content(for: resource)
            T.eq(content.title, "demo-box is short of memory"); T.eq(content.categoryId, "drover.info"); T.eq(content.threadId, "resource")
        }

        await T.suite("AnswerRoute: a reported dialog goes by the session and never falls back to the pane") {
            @MainActor func choose(_ engine: String?, _ tmux: String?, reported: Bool = false) -> AnswerRoute.Choice {
                AnswerRoute.choose(id: "sid", engine: engine, tmuxTarget: tmux, reported: reported)
            }
            T.eq(choose("claude", "work:1"), .init(id: "sid", allowTmuxFallback: true))
            T.eq(choose("codex", "work:2"), .init(id: "work:2", allowTmuxFallback: true), "a Codex dialog is answered on its window")
            T.eq(choose("codex", nil), .init(id: "sid", allowTmuxFallback: true), "no pane: the session")
            T.eq(choose("hermes", "work:3"), .init(id: "sid", allowTmuxFallback: true), "Hermes goes through its gateway")
            T.eq(choose("antigravity", "demo:@4"), .init(id: "sid", allowTmuxFallback: true), "Antigravity: the daemon verifies the pid")
            T.eq(choose("hermes", nil, reported: true), .init(id: "sid", allowTmuxFallback: false))
            T.eq(choose("codex", "work:2", reported: true), .init(id: "sid", allowTmuxFallback: false), "reported beats the engine")
            T.eq(choose("hermes", "work:3", reported: true).allowTmuxFallback, false)
            T.eq(choose(nil, "work:4"), .init(id: "work:4", allowTmuxFallback: true), "an agent seen only as a window")
            // The notification path: the strip when the board still has it, else what the alert carried.
            let strip = hermes(tmux: nil)
            T.eq(NotificationCoordinator.answerRoute(id: strip.id, session: strip, target: nil, reportedByAlert: false),
                 .init(id: strip.id, allowTmuxFallback: false))
            T.eq(NotificationCoordinator.answerRoute(id: "sid", session: nil, target: "work:1", reportedByAlert: true),
                 .init(id: "sid", allowTmuxFallback: false), "session gone from the board: the alert's own flag")
            T.eq(NotificationCoordinator.answerRoute(id: "sid", session: nil, target: "work:1", reportedByAlert: false),
                 .init(id: "sid", allowTmuxFallback: true), "an unknown session keeps its id, as before")
            var cl = MockDroverService.sessions[0]; cl.engine = "claude"
            T.eq(NotificationCoordinator.answerRoute(id: cl.id, session: cl, target: "work:1", reportedByAlert: false),
                 .init(id: cl.id, allowTmuxFallback: true))
            // The daemon-side fallback: only for an unmapped session with a window, never for a reported dialog.
            T.check(LiveDroverService.fallsBackToTmux(allowed: true, target: "work:1", error: "session not found (asked local)"))
            T.check(!LiveDroverService.fallsBackToTmux(allowed: false, target: "work:1", error: "session not found (asked local)"), "reported: never")
            T.check(!LiveDroverService.fallsBackToTmux(allowed: true, target: nil, error: "session not found"), "no window to press in")
            T.check(!LiveDroverService.fallsBackToTmux(allowed: true, target: "work:1", error: "the screen changed"), "only for a session the daemon cannot map")
        }

        await T.suite("AppModel.answer on a reported dialog: by id, no tmux fallback, no pane reads") {
            let mock = MockDroverService()
            let m = model(mock)
            let s = hermes(tmux: "work:1")   // even with a pane that shows a dialog of its own
            await m.answer(s, key: "1")
            T.check(mock.messagesSent.contains("answer \(s.id) 1 expect \(MockDroverService.buildHash) no-tmux"),
                    "sessions.answer with the session id, tmux fallback off: \(mock.messagesSent)")
            T.eq(m.liveDialogs[s.key]?.boardDecides, true); T.eq(m.liveDialogs[s.key]?.pressed, MockDroverService.buildHash)
            T.check(!m.showsAnswerCard(s), "the answered dialog is put away at once")

            // The pane is never read for it (the control: the same strip not reported does read it).
            let m2 = model()
            let pane = hermes(reported: true, tmux: "work:1")
            await m2.readScreen(pane)
            T.check(m2.liveDialogs[pane.key] == nil, "a reported dialog's pane is not read")
            m2.note(reading: nil, for: pane)
            T.check(m2.liveDialogs[pane.key] == nil, "and a reading of it (the Screen tab) does not wipe the card")
            var drawn = pane; drawn.reported = false
            await m2.readScreen(drawn)
            T.check(m2.liveDialogs[drawn.key] != nil, "control: a dialog drawn in the pane is read")

            // After the press the board decides: the next dialog (a new hash) shows at once, the answered one stays hidden.
            let live = LiveDialog(reading: nil, at: Date(), pressed: "h1", boardDecides: true)
            var next = hermes(); next.hash = "h2"
            var same = hermes(); same.hash = "h1"
            T.eq(DialogResolver.state(board: next, live: live)?.hash, "h2", "the next approval is not held back")
            T.check(DialogResolver.state(board: same, live: live) == nil, "the board lagging: still hidden")
            T.check(DialogResolver.keep(live, board: same), "kept while the board shows the answered dialog")
            T.check(!DialogResolver.keep(live, board: next), "dropped once the board moved on")
            var gone = same; gone.keys = []; gone.dialog = nil; gone.answerMode = nil
            T.check(!DialogResolver.keep(live, board: gone), "dropped once the dialog is gone")
        }

        await T.suite("Grok bot post approvals: outcome decode, wording, heading, timeout") {
            @MainActor func decided(_ name: String) -> ApprovalAnswerResult? {
                guard let data = Fixtures.data(name) else { return nil }
                return try? LiveDroverService.approvalResult(data: data, status: 200)
            }
            @MainActor func outcome(_ name: String) -> (text: String, isError: Bool)? {
                decided(name).map { ApprovalFormat.outcome(.success($0), botName: "Demo-alpha") }
            }
            guard case .decided(let label, _, _, _, let ok?)? = decided("approvals.answer.post.json") else { return T.fail("post fixture") }
            T.eq(label, "Post it"); T.eq(ok.state, .posted); T.eq(ok.done, "posted to team"); T.check(ok.at != nil)
            guard case .decided(_, _, _, _, let failed?)? = decided("approvals.answer.post-failed.json"),
                  case .decided(_, _, _, _, let unknown?)? = decided("approvals.answer.post-unknown.json") else { return T.fail("post fixtures") }
            T.eq(failed.state, .failed); T.eq(failed.error, "the channel's webhook answered HTTP 404")
            T.eq(unknown.state, .unknown); T.eq(unknown.unknown, true); T.eq(unknown.ok, nil, "null reads as nil")
            T.eq(outcome("approvals.answer.post.json")?.text, "Answered \"Post it\". Posted to team. Demo-alpha is told now.")
            T.eq(outcome("approvals.answer.post.json")?.isError, false)
            T.eq(outcome("approvals.answer.post-failed.json")?.text,
                 "Answered \"Post it\". Not posted: the channel's webhook answered HTTP 404. Demo-alpha is told now.")
            T.eq(outcome("approvals.answer.post-failed.json")?.isError, true, "an error toast")
            T.eq(outcome("approvals.answer.post-unknown.json")?.text,
                 "Answered \"Post it\". It may have been posted, but Drover could not confirm it (the channel's webhook did not answer in time). Check the channel before you ask again. Demo-alpha is told now.")
            T.eq(outcome("approvals.answer.post-unknown.json")?.isError, true, "a warning stands out")
            // Never "Posted" unless ok is true.
            for name in ["approvals.answer.post-failed.json", "approvals.answer.post-unknown.json"] {
                T.check(outcome(name)?.text.contains("Posted") == false, "\(name) never says Posted")
            }
            for o in [ApprovalOutcome(ok: nil, running: true), ApprovalOutcome(ok: nil), ApprovalOutcome(ok: false), ApprovalOutcome(ok: nil, unknown: true, running: true)] {
                T.check(!ApprovalFormat.outcomeText(o).text.contains("Posted"), "\(o) does not read as posted")
                T.check(o.state != .posted)
            }
            T.eq(ApprovalFormat.outcomeText(ApprovalOutcome(ok: true)).text, "Posted.", "ok with nothing to add")
            T.eq(ApprovalFormat.outcomeText(ApprovalOutcome(ok: nil, running: true)).text, "Posting now.")
            T.eq(ApprovalFormat.outcomeText(ApprovalOutcome(ok: false)).text, "Not posted.")
            T.eq(BoardDecoder.approvalOutcome(T.json(#"{"ok":"true","done":"posted"}"#))?.state, .unknown, "only a JSON boolean is ok")
            T.eq(BoardDecoder.approvalOutcome(T.json(#"{"ok":1}"#))?.state, .unknown)
            T.eq(BoardDecoder.approvalOutcome(nil), nil); T.eq(BoardDecoder.approvalOutcome(.null), nil)
            // A request read while Drover is still posting it, and a reviewed one that was decided.
            let running = (result("approvals.list.post-running.json")["items"]?.array ?? []).compactMap(BoardDecoder.approvalInfo)
            T.eq(running.first?.outcome?.state, .running); T.eq(running.first?.kind, "post")
            T.eq(running.first.flatMap(ApprovalFormat.closedText), "Answered already: \"Post it\" (menubar). Posting now.")
            if let failedAnswer = BoardDecoder.approvalInfo(result("approvals.answer.post-failed.json")) {
                T.eq(ApprovalFormat.closedText(failedAnswer), "Answered already: \"Post it\" (mac). Not posted: the channel's webhook answered HTTP 404.")
            } else { T.fail("approval info of the failed answer") }
            // What the card says until the board drops the request, and the notification title.
            if let d = decided("approvals.answer.post-failed.json") {
                T.eq(ApprovalFormat.settledText(d), "Answered \"Post it\". Not posted: the channel's webhook answered HTTP 404.")
                T.eq(ApprovalFormat.attentionTitle(.success(d)), "Answered, not posted")
            }
            if let d = decided("approvals.answer.post-unknown.json") { T.eq(ApprovalFormat.attentionTitle(.success(d)), "Answered, post not confirmed") }
            T.eq(ApprovalFormat.attentionTitle(.success(.closed(message: "x"))), "Not answered")
            T.eq(ApprovalFormat.attentionTitle(.success(.decided(label: "a", delivered: false, queued: false, error: nil))), "Answered, not delivered")
            T.eq(decided("approvals.answer.post.json").map(ApprovalFormat.settledText), "Answered \"Post it\". Posted to team.")
            // The heading and the request's wait.
            T.eq(ApprovalFormat.heading(kind: "post"), "Asks to post"); T.eq(ApprovalFormat.heading(kind: "purchase"), "Asks to buy")
            T.eq(ApprovalFormat.heading(kind: "action"), "Asks for your approval"); T.eq(ApprovalFormat.heading(kind: nil), "Asks for your approval")
            T.check(LiveDroverService.approvalAnswerTimeout >= 75, "the post can take a while: do not cut the call at 40 s")
            let texts = ["posted", "Asks to post"] + [ApprovalFormat.outcomeText(unknown).text, ApprovalFormat.outcomeText(failed).text]
            T.check(!texts.contains { $0.contains("\u{2014}") || $0.contains("\u{2013}") }, "no em dash")
        }

        await T.suite("send warning, the elsewhere hint, seenBy") {
            let warned = LiveDroverService.messageResult(result("sessions.message.warning.json"))
            T.check(warned.warning?.hasPrefix("/compact was delivered through the session's inbox as plain user text") == true)
            T.eq(LiveDroverService.messageResult(result("sessions.message.json")).warning, nil)
            T.check(!warned.queuedBehindTurn)
            let withPane = ComposerLogic.warningNotice(warned.warning, body: "/compact", hasPane: true)
            T.eq(withPane?.paneText, "/compact", "Send to pane types the same text"); T.eq(withPane?.text, warned.warning)
            T.eq(ComposerLogic.warningNotice(warned.warning, body: "/compact", hasPane: false)?.paneText, nil, "no pane, no offer")
            T.check(ComposerLogic.warningNotice(nil, body: "x", hasPane: true) == nil); T.check(ComposerLogic.warningNotice("  ", body: "x", hasPane: true) == nil)

            // error.elsewhere.json: the daemon's words already name the host, so they stay.
            guard let data = Fixtures.data("error.elsewhere.json") else { return T.fail("error.elsewhere") }
            let resp = HTTPURLResponse(url: URL(string: "http://127.0.0.1:7337/api/op/sessions.message")!, statusCode: 404, httpVersion: nil, headerFields: nil)!
            do { _ = try LiveDroverService.unwrap(data: data, response: resp); T.fail("an error body must throw") }
            catch let e as DroverError {
                if case .server(let m) = e { T.check(m.contains("resend with host \"demo-box\""), "the daemon's hint survives: \(m)") } else { T.fail("server error expected, got \(e)") }
            } catch { T.fail("\(error)") }
            let hints = ErrorHints.elsewhere(T.json(#"[{"host":"demo-box","route":"demo-box","id":"s1","name":"demo-build","engine":"claude","status":"idle","seenAgoS":12},{"id":"no-host"},{"host":"h2","id":"s2"}]"#))
            T.eq(hints.count, 2, "an entry without a host is dropped"); T.eq(hints[0].seenAgoS, 12); T.eq(hints[1].name, nil)
            T.eq(ErrorHints.describe(hints[0]), "demo-box: demo-build (Claude, idle), 12 s ago"); T.eq(ErrorHints.describe(hints[1]), "h2: s2")
            let elsewhere = T.json(#"[{"host":"demo-box","id":"s1","name":"demo-build","engine":"claude","status":"idle","seenAgoS":600}]"#)
            T.eq(ErrorHints.message("session not found (asked local)", elsewhere: elsewhere),
                 "session not found (asked local). Last seen on demo-box: demo-build (Claude, idle), 10 min ago.", "added when the error does not name the host")
            T.eq(ErrorHints.message("session not found on demo-box", elsewhere: elsewhere), "session not found on demo-box")
            T.eq(ErrorHints.message("nope", elsewhere: nil), "nope"); T.eq(ErrorHints.message("nope", elsewhere: JSONValue.array([])), "nope")

            T.eq(LiveDroverService.seenBy(for: "grok:demo-alpha"), "mac"); T.eq(LiveDroverService.seenBy(for: "00000000-demo-4000-8000-000000000001"), nil)
            T.eq(LiveDroverService.seenBy(for: "manager"), nil)
        }

        await T.suite("engine labels") {
            let labels = ["claude", "codex", "hermes", "antigravity", "cursor", "grok", "openclaw", "headless", "shell", "Claude", "agy"].map(BoardFormat.engineLabel)
            T.eq(labels, ["Claude", "Codex", "Hermes", "Antigravity", "Cursor", "Grok", "OpenClaw", "Headless", "Shell", "Claude", "Antigravity"])
            T.eq(BoardFormat.engineLabel("pi"), "Pi", "unknown: capitalized"); T.eq(BoardFormat.engineLabel("some-agent"), "Some-agent")
            T.eq(BoardFormat.engineLabel(""), "Unknown"); T.eq(BoardFormat.engineLabel(" "), "Unknown")
            var s = hermes(); s.tmuxTarget = "demo:@1"
            T.eq(BoardFormat.subtitle(s), "local · Hermes · demo:@1")
        }

        await T.suite("Antigravity tools: verbs and one-line summaries") {
            T.eq(["run_command", "read_file", "write_to_file", "replace_file_content", "grep_search", "find_by_name", "list_dir", "search_web"].map { ChatLayout.verb($0) },
                 [.commands, .reads, .edits, .edits, .searches, .searches, .lists, .fetches])
            T.eq(ChatLayout.title(["run_command", "run_command", "read_file", "list_dir", "search_web", "replace_file_content"]),
                 "Ran 2 commands, read 1 file, listed 1 folder, fetched 1 page, edited 1 file")
            T.eq(ChatLayout.title(["list_dir", "list_dir"]), "Listed 2 folders")
            if case .other(let n) = ChatLayout.verb("something_new") { T.eq(n, "something_new") } else { T.fail("unknown tools stay named") }
            @MainActor func s(_ name: String, _ json: String) -> String { ToolSummary.summary(name: name, input: T.json(json)) }
            T.eq(s("run_command", #"{"CommandLine":"npm test","Cwd":"/home/demo/code/demo"}"#), "npm test")
            T.eq(s("run_command", #"{"command":"make build"}"#), "make build", "a lowercase key too")
            T.eq(s("read_file", #"{"AbsolutePath":"/home/demo/code/demo/main.go"}"#), "~/code/demo/main.go")
            T.eq(s("write_to_file", #"{"TargetFile":"/home/demo/x.md","CodeContent":"hello"}"#), "~/x.md")
            T.eq(s("replace_file_content", #"{"TargetFile":"/home/demo/y.go","TargetContent":"a","ReplacementContent":"b"}"#), "~/y.go")
            T.eq(s("grep_search", #"{"Query":"TODO","SearchPath":"src"}"#), "\"TODO\" in src")
            T.eq(s("grep_search", #"{"Query":"TODO"}"#), "\"TODO\"", "no path")
            T.eq(s("find_by_name", #"{"Pattern":"*.swift","SearchDirectory":"Sources"}"#), "\"*.swift\" in Sources")
            T.eq(s("list_dir", #"{"DirectoryPath":"/home/demo/code"}"#), "~/code")
            T.eq(s("search_web", #"{"query":"swift concurrency"}"#), "swift concurrency")
            // Missing keys read as nothing, never a crash or another key's value.
            for name in ["run_command", "read_file", "write_to_file", "replace_file_content", "grep_search", "find_by_name", "list_dir", "search_web"] {
                T.eq(s(name, #"{"Other":1}"#), "", "\(name) without its keys")
            }
            // An old daemon's input is JSON cut to a string: the keys are dug out of it.
            T.eq(ToolSummary.summary(name: "run_command", input: .string(#"{"CommandLine":"ls -la","Cwd":"/x"}"#)), "ls -la")
        }

        await T.suite("event stream: retry rules") {
            T.eq(SSEReconnect.attempt(after: 0, openFor: nil), 1, "never opened: back off")
            T.eq(SSEReconnect.attempt(after: 3, openFor: nil), 4)
            T.eq(SSEReconnect.attempt(after: 3, openFor: 2), 4, "opened and dropped within seconds: keep backing off")
            T.eq(SSEReconnect.attempt(after: 3, openFor: 9.9), 4)
            T.eq(SSEReconnect.attempt(after: 3, openFor: 10), 1, "open for 10 s: start over")
            T.eq(SSEReconnect.attempt(after: 6, openFor: 3600), 1)
            T.eq((1...8).map { SSEReconnect.delay(attempt: $0, jitter: 1) }, [1, 2, 4, 8, 16, 30, 30, 30])
            T.eq(SSEReconnect.delay(attempt: 2, jitter: 1.2), 2.4)
            T.check(SSEReconnect.authFailure(DroverError.unauthorized) != nil, "401: stop and say so")
            T.eq(SSEReconnect.authFailure(SSEConnection.Failure.status(401)), "The daemon rejected the token.")
            T.check(SSEReconnect.authFailure(SSEConnection.Failure.status(403))?.contains("refused this token") == true, "403: stop too")
            T.eq(SSEReconnect.authFailure(SSEConnection.Failure.status(502)), nil, "a gateway error may pass")
            T.eq(SSEReconnect.authFailure(SSEConnection.Failure.status(404)), nil)
            T.eq(SSEReconnect.authFailure(SSEConnection.Failure.status(500)), nil)
            T.eq(SSEReconnect.authFailure(URLError(.timedOut)), nil, "a dropped connection retries")
            T.eq(SSEReconnect.authFailure(DroverError.server("boom")), nil)
        }

        await T.suite("transcript turns: queued and via, never hidden") {
            @MainActor func turn(_ json: String) -> TranscriptTurn? { TranscriptMapper.turn(T.json(json)) }
            let q = turn(#"{"role":"user","uuid":"u1","text":"stop and rebase","queued":true,"via":"queued"}"#)
            T.check(q?.queued == true); T.eq(q?.via, "queued"); T.eq(q?.actor, nil)
            T.eq(ChatLayout.pills(queued: q?.queued ?? false, via: q?.via), ["queued"], "one pill, not two")
            let coordinator = turn(#"{"role":"user","uuid":"u2","text":"use the cache","queued":true,"via":"coordinator","actor":"coordinator"}"#)
            T.eq(coordinator?.actor, "coordinator")
            T.eq(ChatLayout.pills(queued: coordinator?.queued ?? false, via: coordinator?.via), ["queued", "via coordinator"])
            let drover = turn(#"{"role":"user","uuid":"u3","text":"hi","via":"drover","actor":"owner"}"#)
            T.check(drover?.queued == false); T.eq(drover?.via, "drover"); T.eq(drover?.actor, nil, "the owner through Drover is still you")
            T.eq(ChatLayout.pills(queued: false, via: "drover"), ["via drover"])
            let peer = turn(#"{"role":"user","uuid":"u4","text":"done","via":"peer","from":"demo-review"}"#)
            T.eq(peer?.actor, "demo-review"); T.eq(ChatLayout.pills(queued: false, via: peer?.via), ["via peer"])
            let plain = turn(#"{"role":"user","uuid":"u5","text":"typed"}"#)
            T.check(plain?.queued == false); T.eq(plain?.via, nil); T.eq(ChatLayout.pills(queued: false, via: nil), [])
            T.eq(ChatLayout.pills(queued: false, via: "typed"), [], "other values add nothing")
            T.eq(ChatLayout.pills(queued: true, via: nil), ["queued"])
            T.check(turn(#"{"role":"assistant","uuid":"a","text":"x","queued":true,"via":"drover"}"#).map { !$0.queued && $0.via == nil } == true, "only user turns")
            // Shown, with its pills, even when the owner hides tool and meta turns.
            let built = ChatLayout.build([q, coordinator, drover].compactMap { $0 }).items
            guard built.count == 3, case .user(let m0) = built[0], case .user(let m1) = built[1], case .user(let m2) = built[2] else { return T.fail("three user rows: \(built.count)") }
            T.eq(m0.pills, ["queued"]); T.eq(m1.pills, ["queued", "via coordinator"]); T.eq(m2.pills, ["via drover"])
            T.eq(m1.sender, "coordinator")
        }

        await T.suite("board events: the owner, reported strips") {
            Owner.remember(summary: T.json("{}"))
            let event = #"{"generatedAt":"2026-12-06T10:00:00.000Z","hosts":[{"name":"local","up":true,"waiting":1,"working":0,"idle":0}],"strips":[{"key":"local|h","id":"h","name":"demo-hermes","host":"local","engine":"hermes","lane":"wait","status":"waiting","kind":"session","headline":"Run it?","answer":"keys","dialog":{"question":"Run it?","options":[{"n":1,"label":"Allow once"},{"n":4,"label":"Deny"}]},"hash":"h1","keys":["1","4"],"reported":true,"unread":1}],"totals":{"waiting":1,"working":0,"idle":0,"hosts":1},"manager":{"up":false,"host":null,"lastNoteAt":null},"owner":"Demo-Owner"}"#
            var parser = SSEParser()
            var message: SSEParser.Message?
            for line in ["event: board", "data: \(event)", ""] { if let m = parser.feed(line: line) { message = m } }
            guard let message, case .board(let snap) = ServerEventMapper.map(message) else { return T.fail("board event") }
            T.check(snap.sessions.first?.reported == true); T.eq(snap.sessions.first?.unread, 1)
            T.check(Owner.isOwner("demo-owner"), "a board event names the owner, as a summary does")
            // A board that names none leaves it (an older daemon's board has no owner field).
            Owner.remember(board: T.json(#"{"strips":[]}"#))
            T.check(Owner.isOwner("demo-owner"), "no owner field: unchanged")
            Owner.remember(board: T.json(#"{"strips":[],"owner":"Other"}"#))
            T.check(Owner.isOwner("other") && !Owner.isOwner("demo-owner"))
            Owner.remember(summary: T.json("{}"))
            T.check(!Owner.isOwner("other"), "reset")
        }
    }
}
