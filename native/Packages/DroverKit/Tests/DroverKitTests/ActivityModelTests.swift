import Foundation
import Testing
@testable import DroverKit

// The shared activity model, Swift side (Shared/ActivityModel.swift). Every case of web/test/ui-activity-model.test.js
// is here with the same inputs and the same expected outputs, so the web, the TUI, Drover Deck and the Apple clients
// say the same thing for the same row. Synthetic rows only.

private let NOW = Date(timeIntervalSince1970: 1_797_746_400)   // 2026-12-20T06:00:00Z
private func ts(_ iso: String) -> DroverTimestamp { DroverTimestamp(iso: iso)! }

private let approval = SessionRequest(id: "rq_1", kind: .approval, tool: "Bash", title: "Bash command", summary: "rm -rf dist", detail: "rm -rf dist",
                                      choices: [.init(id: "allow", label: "Allow"), .init(id: "deny", label: "Deny")], askedAt: ts("2026-12-20T05:59:00Z"),
                                      via: "hook", answer: "hook")
private let question = SessionRequest(id: "rq_2", kind: .question, tool: "AskUserQuestion",
                                      questions: [.init(question: "Which color?", header: "Color", multiSelect: false,
                                                        options: [.init(label: "Red", description: "warm"), .init(label: "Blue")])],
                                      via: "hook", answer: "hook")

private func act(_ state: ActivityState, request: SessionRequest? = nil) -> SessionActivity { SessionActivity(state: state, request: request) }

@Suite struct ActivityModelStateTests {
    @Test func theDaemonsActivityWinsOverTheLane() {
        #expect(ActivityModel.stateOf(.init(activity: act(.working), lane: "idle")) == .working)
        #expect(ActivityModel.stateOf(.init(activity: act(.needsYou, request: approval), lane: "work")) == .needsYou)
    }

    @Test func anOlderDaemonTheLaneThenTheStatus() {
        #expect(ActivityModel.stateOf(.init(lane: "wait")) == .needsYou)
        #expect(ActivityModel.stateOf(.init(lane: "work")) == .working)
        #expect(ActivityModel.stateOf(.init(lane: "idle")) == .idle)
        #expect(ActivityModel.stateOf(.init(status: "busy")) == .working)
        #expect(ActivityModel.stateOf(.init(status: "shell")) == .idle)
        #expect(ActivityModel.stateOf(.init(status: "dead")) == .ended)
        #expect(ActivityModel.stateOf(.init(status: "idle", live: false)) == .ended)
        #expect(ActivityModel.stateOf(.init()) == .unknown)
    }

    @Test func aDoneFromADaemonIsNotTrustedDoneIsPerClient() {
        #expect(ActivityModel.stateOf(.init(activity: act(ActivityState("done")), lane: "idle")) == .idle)
    }

    @Test func aStateThisBuildDoesNotKnowReadsTheLaneAsTheWebDoes() {
        #expect(ActivityModel.stateOf(.init(activity: act(ActivityState("paused")), lane: "work")) == .working)
        #expect(ActivityModel.stateOf(.init(activity: act(ActivityState("paused")))) == .unknown)
    }
}

@Suite struct ActivityModelRollupTests {
    @Test func needsYouBeatsErrorBeatsDoneBeatsWorkingBeatsIdle() {
        #expect(ActivityModel.rollup([.idle, .working, .needsYou]) == .needsYou)
        #expect(ActivityModel.rollup([.idle, .done, .working]) == .done)
        #expect(ActivityModel.rollup([.idle, .error, .done]) == .error)
        #expect(ActivityModel.rollup([.idle, .ended]) == .idle)
        #expect(ActivityModel.rollup([SessionState]()) == .unknown)
    }

    @Test func everyStateHasItsOwnShapeInBothSets() {
        for ascii in [false, true] {
            #expect(Set(ActivityModel.states.map { $0.glyph(ascii: ascii) }).count == ActivityModel.states.count)
        }
        #expect(ActivityModel.glyphOf("needs-you") == "◉")
        #expect(ActivityModel.glyphOf("needs-you", ascii: true) == "!")
        #expect(ActivityModel.glyphOf("nonsense") == "·")
        #expect(ActivityModel.states.map(\.rawValue) == ["needs-you", "error", "done", "working", "idle", "ended", "unknown"])
    }

    @Test func tokensMatchTheWebs() {
        #expect(SessionState.allCases.map(\.token.rawValue) == ["attention", "error", "info", "working", "idle", "muted", "muted"])
        #expect(SessionState.needsYou.words == "needs you")
    }
}

@Suite struct DoneTrackerTests {
    @Test func workingThenIdleIsDoneUntilSeenAFocusedSessionIsNeverDone() {
        var d = DoneTracker()
        d.observe("h|a", .working)
        #expect(d.observe("h|a", .idle) == .done)
        #expect(d.shown("h|a", .idle) == .done)
        d.seen("h|a")
        #expect(d.shown("h|a", .idle) == .idle)
        d.observe("h|b", .working)
        #expect(d.observe("h|b", .idle, focused: true) == .idle)
    }

    @Test func idleFromTheStartIsNotDoneWorkingAgainClearsDoneItSurvivesAReload() throws {
        var d = DoneTracker()
        #expect(d.observe("h|a", .idle) == .idle)
        d.observe("h|a", .working); d.observe("h|a", .idle)
        var again = try JSONDecoder().decode(DoneTracker.self, from: JSONEncoder().encode(d))
        #expect(again.shown("h|a", .idle) == .done)
        again.observe("h|a", .working)
        #expect(again.shown("h|a", .idle) == .idle)
    }

    @Test func savedAsTheWebSavesItAndKeptInTheAppGroupDefaults() throws {
        var d = DoneTracker()
        for k in ["h|a", "h|b"] { d.observe(k, .working); d.observe(k, .ended) }
        let json = try #require(String(data: JSONEncoder().encode(d), encoding: .utf8))
        #expect(json == #"{"done":["h|a","h|b"]}"#, "the JS toJSON shape, so a cache file reads the same")
        let suite = "drover.test.done.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        d.save(defaults, key: "drover.done.test")
        #expect(DoneTracker.load(defaults, key: "drover.done.test").done == ["h|a", "h|b"])
        #expect(DoneTracker.load(defaults, key: "drover.done.other").count == 0)
        // A malformed save reads as nothing done, never a crash.
        defaults.set(Data("{\"done\":[1,\"h|c\"]}".utf8), forKey: "drover.done.bad")
        #expect(DoneTracker.load(defaults, key: "drover.done.bad").done == ["h|c"])
    }

    @Test func keepsTheNewest500() throws {
        var d = DoneTracker()
        for i in 0..<520 { d.observe("h|\(i)", .working); d.observe("h|\(i)", .idle) }
        let back = try JSONDecoder().decode(DoneTracker.self, from: JSONEncoder().encode(d))
        #expect(back.count == 500 && back.done.first == "h|20" && back.done.last == "h|519")
    }
}

@Suite struct ActivityTextTests {
    @Test func workingWithAToolAndTheTurnsElapsedTime() {
        let x = ActivityRow(activity: SessionActivity(state: .working, since: ts("2026-12-20T05:58:48Z"), turn: .init(startedAt: ts("2026-12-20T05:58:48Z")),
                                                      tool: .init(name: "Bash", summary: "npm test")))
        #expect(ActivityModel.activityText(x, now: NOW) == "working · 1m 12s · Bash npm test")
    }

    @Test func requestsBackgroundJobsErrors() {
        #expect(ActivityModel.activityText(.init(activity: act(.needsYou, request: approval)), now: NOW) == "asks to run Bash: rm -rf dist")
        #expect(ActivityModel.activityText(.init(activity: act(.needsYou, request: question)), now: NOW) == "asks: Which color?")
        #expect(ActivityModel.activityText(.init(activity: SessionActivity(state: .idle, background: 1)), now: NOW) == "idle · 1 background job")
        #expect(ActivityModel.activityText(.init(activity: SessionActivity(state: .error, error: .init(kind: "limit", text: "usage limit reached"))), now: NOW)
                == "error: usage limit reached")
        #expect(ActivityModel.activityText(.init(activity: act(.idle)), now: NOW) == "")
    }

    @Test func elapsedIsCompact() {
        #expect([ActivityModel.elapsed(45_000), ActivityModel.elapsed(185_000), ActivityModel.elapsed(7_620_000), ActivityModel.elapsed(-1)]
                == ["45s", "3m 05s", "2h 07m", ""])
    }

    @Test func anOlderDaemonsWaitingRowSaysWhatItAsked() {
        #expect(ActivityModel.activityText(.init(lane: "wait", askText: "Do you want to proceed?"), now: NOW) == "Do you want to proceed?")
        #expect(ActivityModel.activityText(.init(lane: "wait"), now: NOW) == "needs you")
        #expect(ActivityModel.activityText(.init(activity: SessionActivity(state: .idle, background: 2)), now: NOW) == "idle · 2 background jobs")
        #expect(ActivityModel.activityText(.init(activity: act(.needsYou, request: approval)), now: NOW, width: 12) == "asks to run…")
    }
}

@Suite struct RequestCardTests {
    private func strip(_ request: SessionRequest) -> ActivityRow {
        ActivityRow(activity: act(.needsYou, request: request), lane: "wait", host: "box-a", id: "s1", sessionId: "s1")
    }

    @Test func anApprovalAllowAndDenyAnsweredByRequestIdWithADecision() throws {
        let m = try #require(ActivityModel.requestModel(strip(approval)))
        #expect(m.kind == .approval)
        #expect(m.choices.map(\.id) == ["allow", "deny"])
        #expect(try ActivityModel.requestAnswer(m, .allow) == RequestAnswer(id: "s1", request: "rq_1", decision: "allow", host: "box-a"))
        #expect(try ActivityModel.requestAnswer(m, .deny, message: "not now") == RequestAnswer(id: "s1", request: "rq_1", decision: "deny", message: "not now", host: "box-a"))
        #expect(throws: RequestAnswerError("not a choice of that request: always")) { try ActivityModel.requestAnswer(m, .decision("always")) }
    }

    @Test func aQuestionOptionsNumberedFrom1AnsweredWithTheLabelFreeTextToo() throws {
        let m = try #require(ActivityModel.requestModel(strip(question)))
        #expect(m.questions[0].options.map { [String($0.n), $0.label] } == [["1", "Red"], ["2", "Blue"]])
        #expect(try ActivityModel.requestAnswer(m, .option(2)) == RequestAnswer(id: "s1", request: "rq_2", answers: ["Which color?": .label("Blue")], host: "box-a"))
        #expect(try ActivityModel.requestAnswer(m, .text("Green")) == RequestAnswer(id: "s1", request: "rq_2", answers: ["Which color?": .label("Green")], host: "box-a"))
        #expect(try ActivityModel.requestAnswer(m, .answers(["Which color?": .labels(["Red", "Blue"])])).answers == ["Which color?": .labels(["Red", "Blue"])])
        #expect(throws: RequestAnswerError("not an option of that question: 3")) { try ActivityModel.requestAnswer(m, .option(3)) }
    }

    @Test func keysMapOntoChoices() throws {
        let a = try #require(ActivityModel.requestModel(strip(approval)))
        let q = try #require(ActivityModel.requestModel(strip(question)))
        #expect(["y", "Enter", "n", "Escape", "1"].map { ActivityModel.requestKey(a, $0) } == [.allow, .allow, .deny, .deny, nil])
        #expect(ActivityModel.requestKey(q, "1") == .option(1))
        #expect(ActivityModel.requestKey(q, "7") == nil)
    }

    @Test func noRequestTheAppsScreenDialogCard() {
        // The JS falls back to answerModel (mode 'keys'); the Apple apps keep their own dialog card for it.
        #expect(ActivityModel.requestModel(.init(lane: "wait", host: "local", id: "s1")) == nil)
        #expect(ActivityModel.requestModel(.init(activity: act(.needsYou, request: SessionRequest(id: "", kind: .approval)), lane: "wait")) == nil)
        #expect(ActivityModel.requestModel(.init(activity: act(.needsYou, request: SessionRequest(id: "rq", kind: RequestKind("upload"))))) == nil)
    }

    @Test func theAnswerGoesToTheRequestsHostAsSessionsAnswerArguments() throws {
        let m = try #require(ActivityModel.requestModel(strip(approval)))
        let args = try ActivityModel.requestAnswer(m, .allow).arguments(actor: "mac")
        #expect(args == ["id": "s1", "request": "rq_1", "decision": "allow", "actor": "mac", "host": "box-a"])
        let q = try #require(ActivityModel.requestModel(ActivityRow(activity: act(.needsYou, request: question), host: "local", id: "s2")))
        let qargs = try ActivityModel.requestAnswer(q, .answers(["Which color?": .labels(["Red", "Blue"])])).arguments(actor: "ios")
        #expect(qargs == ["id": "s2", "request": "rq_2", "answers": ["Which color?": ["Red", "Blue"]], "actor": "ios"], "local sends no host")
    }

    @Test func defaultsFillWhatTheDaemonLeftOut() throws {
        let m = try #require(ActivityModel.requestModel(.init(request: SessionRequest(id: "rq_9", kind: .approval, tool: "Write"))))
        #expect(m.title == "Write request" && m.summary == "" && m.via == "hook" && m.answer == "hook" && m.host == "local")
        #expect(m.choices == [.init(id: "allow", label: "Allow"), .init(id: "deny", label: "Deny")])
        let long = SessionRequest(id: "rq_8", kind: .approval, detail: (1...16).map(String.init).joined(separator: "\n"))
        #expect(ActivityModel.requestModel(.init(request: long))?.detailFolds == true)
        #expect(ActivityModel.requestModel(.init(request: approval))?.detailFolds == false)
    }
}

@Suite struct ReceiptTests {
    @Test func eachTransportSaysWhatHappened() {
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true, via: "typed")) == Receipt("typed into the pane", .ok))
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true, via: "inbox", queuedBehindTurn: true)) == Receipt("queued: it runs after the current turn", .queued))
        #expect(ActivityModel.receiptText(MessageDelivery(ok: false, queued: true, mailbox: "m1", host: "box-b")) == Receipt("waiting in box-b's mailbox until it is collected", .queued))
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true, warning: "arrived as text")) == Receipt("arrived as text", .warn))
        #expect(ActivityModel.receiptText(MessageDelivery(ok: false, refused: "request", request: approval)).kind == .refused)
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true)) == Receipt("sent", .ok))
        #expect(ActivityModel.receiptText(nil) == Receipt("sent", .ok))
        // An engine's own method names are read too.
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true, via: "tmux paste")) == Receipt("typed into the pane", .ok))
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true, via: "codex queue")) == Receipt("queued for the thread", .queued))
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true, via: "hermes prompt.submit", status: "queued")) == Receipt("queued: it runs after the current turn", .queued))
    }

    @Test func aRefusalForARequestWithoutAReasonSaysToAnswerIt() {
        #expect(ActivityModel.receiptText(MessageDelivery(ok: false, refused: "request", request: approval)).text == "the session is waiting on a request: answer it first")
        #expect(ActivityModel.receiptText(MessageDelivery(ok: false, refused: "true")).text == "refused")
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true, via: "queue")) == Receipt("queued for the thread", .queued))
        #expect(ActivityModel.receiptText(MessageDelivery(ok: true, pending: true)) == Receipt("sent, the reply streams", .ok))
    }
}

/// The new fixtures (Fixtures/*.json) decode into the models, leniently, and the model reads them as the contract says.
@Suite struct OneSessionFixtureTests {
    private func envelope<T: Decodable & Sendable>(_ name: String, as: T.Type = T.self) throws -> T {
        let data = try #require(Fixtures.data(name), "missing fixture \(name)")
        return try #require(try JSONDecoder().decode(OpEnvelope<T>.self, from: data).result, "\(name) has no result")
    }

    @Test func aBoardWithEachStateDecodesAndReadsAsTheContractSays() throws {
        let b: NativeBoard = try envelope("native.board.activity.json")
        let byName = Dictionary(uniqueKeysWithValues: b.strips.map { ($0.name, $0) })
        // A request strip keeps the dialog's keys for older clients; new code reads activity.request first.
        #expect(byName["demo-approve"]?.state == .needsYou && byName["demo-approve"]?.answer == .keys && byName["demo-approve"]?.isReported == true)
        #expect(byName["demo-approve"]?.keys == ["1", "2", "Enter", "Escape"] && byName["demo-approve"]?.dialog?.options.map(\.label) == ["Allow", "Deny"] && byName["demo-approve"]?.requestCard?.id == "rq_demo_0001")
        #expect(byName["demo-ask"]?.state == .needsYou)
        #expect(byName["demo-work"]?.state == .working)
        #expect(byName["demo-shell"]?.state == .idle && byName["demo-shell"]?.activity?.background == 1)
        #expect(byName["demo-limit"]?.state == .error)
        #expect(byName["demo-gone"]?.state == .ended)
        #expect(byName["demo-cursor"]?.activity?.isFromScreen == true, "a screen-sourced state says so")
        #expect(byName["demo-legacy"]?.activity == nil && byName["demo-legacy"]?.state == .needsYou, "an older strip: the lane")
        #expect(byName["demo-legacy"]?.requestCard == nil, "a screen dialog keeps the key card")
        // An unknown state, an unknown source and a malformed background: the strip stays, its lane decides.
        let future = try #require(byName["demo-future"])
        #expect(future.activity?.state?.rawValue == "paused" && future.activity?.source?.rawValue == "a-new-source" && future.activity?.background == nil)
        #expect(future.state == .working)
        #expect(ActivityModel.rollup(b.strips.map(\.state)) == .needsYou)

        let work = try #require(byName["demo-work"])
        #expect(ActivityModel.activityText(ActivityRow(work), now: NOW) == "working · 1m 12s · Bash npm test")

        let card = try #require(byName["demo-approve"]?.requestCard)
        #expect(card.title == "Bash command" && card.summary == "rm -rf dist" && card.detail?.contains("clean build") == true)
        #expect(card.host == "local" && card.sessionId == "00000000-demo-4000-8000-000000000101")
        let q = try #require(byName["demo-ask"]?.requestCard)
        #expect(q.kind == .question && q.host == "demo-box" && q.questions.first?.options.map(\.label) == ["Amber", "Steel"])
        #expect(q.questions.first?.options.first?.description == "Matches the attention colour")
        #expect(try ActivityModel.requestAnswer(q, .option(1)).arguments(actor: "owner")
                == ["id": "00000000-demo-4000-8000-000000000102", "request": "rq_demo_0002", "host": "demo-box",
                    "answers": ["Which color should the demo badge be?": "Amber"], "actor": "owner"])
    }

    @Test func messageResultsCarryTheirTransport() throws {
        let typed: MessageDelivery = try envelope("sessions.message.typed.json")
        #expect(ActivityModel.receiptText(typed) == Receipt("typed into the pane", .ok))
        let queued: MessageDelivery = try envelope("sessions.message.queued.json")
        #expect(ActivityModel.receiptText(queued).kind == .queued)
        let refused: MessageDelivery = try envelope("sessions.message.refused.json")
        #expect(!refused.ok && refused.isRefused && refused.isRefusedForRequest)
        #expect(refused.request?.id == "rq_demo_0001" && refused.request?.isCard == true)
        #expect(ActivityModel.receiptText(refused).text.hasPrefix("demo-approve is waiting on a request"))
        let waiting: MessageDelivery = try envelope("sessions.message.waiting.json")
        #expect(waiting.ok && !waiting.isRefused && waiting.waitingOn?.id == "rq_demo_0001" && waiting.waitingOn?.summary == "rm -rf dist")
        let dialog = try JSONDecoder().decode(MessageDelivery.self, from: Data(#"{"ok":false,"refused":"dialog","reason":"a dialog is on screen"}"#.utf8))
        #expect(dialog.isRefused && !dialog.isRefusedForRequest && ActivityModel.receiptText(dialog) == Receipt("a dialog is on screen", .refused))
        let input = try JSONDecoder().decode(MessageDelivery.self, from: Data(#"{"ok":false,"refused":"input"}"#.utf8))
        #expect(input.refused == "input" && ActivityModel.receiptText(input).text == "refused")
        let old: MessageDelivery = try envelope("sessions.message.json")
        #expect(!old.isRefused && ActivityModel.receiptText(old) == Receipt("sent", .ok), "an older daemon's via says nothing new")
    }

    @Test func answersInterruptsAndARowRead() throws {
        let a: AnswerResult = try envelope("sessions.answer.request.json")
        #expect(a.ok && a.via == "hook" && !a.wasRefused)
        let gone: AnswerResult = try envelope("sessions.answer.request-refused.json")
        #expect(gone.wasRefused && gone.reason == "that request was already answered in the pane")
        let stop: InterruptResult = try envelope("sessions.interrupt.json")
        #expect(stop.ok && stop.via == "keys" && stop.refused == nil)
        let row: SessionInfo = try envelope("sessions.get.json")
        #expect(ActivityModel.stateOf(ActivityRow(row)) == .needsYou)
        #expect(ActivityModel.requestModel(ActivityRow(row, host: "demo-box"))?.host == "demo-box")
        let refusedStop = try JSONDecoder().decode(InterruptResult.self, from: Data(#"{"ok":false,"refused":"idle","reason":"demo-work is not working"}"#.utf8))
        #expect(!refusedStop.ok && refusedStop.refused == true && refusedStop.reason == "demo-work is not working")
    }

    @Test func widgetPayloadsCarryTheOneLineRequest() throws {
        let s: NativeSummary = try envelope("native.summary.request.json")
        let a = try #require(s.waiting.first?.requestCard)
        #expect(a.kind == .approval && a.summary == "rm -rf dist" && a.detail == nil && a.choices.map(\.id) == ["allow", "deny"])
        let q = try #require(s.waiting.last?.requestCard)
        #expect(q.kind == .question && q.questions.isEmpty, "a question's options are not on the widget payload: open the app")
        #expect(s.waiting.first?.answer == .keys && s.waiting.first?.hash == "rq_demo_0001", "an older client answers it with keys")
        // Old summaries have no request: nothing changes.
        #expect(try TestFixtures.summary().waiting.allSatisfy { $0.request == nil })
    }

    @Test func activityEventsDecodeFromTheStream() throws {
        let raw = try #require(Fixtures.all["events.activity.sse.txt"])
        var parser = SSEParser()
        var events: [ServerEvent] = []
        for line in (raw + "\n").split(separator: "\n", omittingEmptySubsequences: false) {
            if let e = parser.feed(line: String(line)) { events.append(e) }
        }
        let acts = events.compactMap(\.activityEvent)
        #expect(acts.count == 3)
        #expect(acts[0].key == "local|00000000-demo-4000-8000-000000000103" && acts[0].activity?.tool?.name == "Bash")
        #expect(acts[1].key == "demo-box|00000000-demo-4000-8000-000000000102" && acts[1].activity?.state == .idle)
        #expect(acts[2].key == "local|00000000-demo-4000-8000-000000000101" && acts[2].activity == nil, "no host is local; no activity is tolerated")
    }
}
