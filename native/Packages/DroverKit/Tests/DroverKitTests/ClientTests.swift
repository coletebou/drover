import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import DroverKit

@Suite struct ClientTests {
    private func make(scope: TokenScope = .main, overrides: [String: String] = [:]) -> (DroverClient, URLSession) {
        let s = MockServer.session(overrides: overrides)
        return (MockServer.client(scope: scope, session: s), s)
    }

    @Test func summary() async throws {
        let (c, s) = make()
        let sum = try await c.summary()
        #expect(!sum.hosts.isEmpty)
        let r = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(r.method == "POST")
        #expect(r.url.path == "/api/op/native.summary")
        #expect(r.header("Authorization") == "Bearer mock-token")
        #expect(r.header("Content-Type") == "application/json")
        #expect(r.header("Accept") == "application/json")
        #expect(r.url.query == nil)
        #expect(!r.url.absoluteString.contains("mock-token"))
    }

    @Test func notificationsOmitNilArgs() async throws {
        let (c, s) = make()
        let n = try await c.notifications(since: nil)
        #expect(!n.items.isEmpty)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == .object([:]))
        _ = try await c.notifications(since: "abc", limit: 5, wait: 10)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["since": "abc", "limit": 5, "wait": 10])
    }

    @Test func sessionsSendIncludeRecentFalse() async throws {
        let (c, s) = make()
        let l = try await c.sessions()
        #expect(!l.sessions.isEmpty)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["includeRecent": false])
        _ = try await c.sessions(host: "")
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["includeRecent": false])
        _ = try await c.sessions(host: "demo-box")
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON?["host"] == "demo-box")
    }

    @Test func hostsAndTranscript() async throws {
        let (c, s) = make()
        #expect(try await c.hosts().isEmpty == false)
        let t = try await c.transcript(id: "abc")
        #expect(!t.turns.isEmpty)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["id": "abc"])
    }

    @Test func sendMessageCarriesActor() async throws {
        let (c, s) = make()
        let m = try await c.sendMessage(id: "abc", text: "hi")
        #expect(m.ok)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["id": "abc", "text": "hi", "actor": "owner"])
    }

    @Test func answerByRequestIdGoesToAgentsAnswerAndFallsBackOnAnOlderDaemon() async throws {
        let request = AgentRequest(id: "rq_0a1b2c3d", kind: .approval, tool: "Bash", title: "Run a command", summary: "npm test")
        let (c, s) = make(overrides: ["agents.answer": #"{"ok":true,"result":{"ok":true,"via":"hook","request":"rq_0a1b2c3d","decision":"allow"}}"#])
        let r = try await c.answer(id: "s1", request: request, choice: .allow, host: "box-a")
        #expect(r.ok && r.via == "hook" && r.request == "rq_0a1b2c3d")
        let sent = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(sent.url.path == "/api/op/agents.answer")
        #expect(sent.bodyJSON == ["id": "s1", "request": "rq_0a1b2c3d", "decision": "allow", "actor": "owner", "host": "box-a"])
        // No agents.answer on the mock's fixtures: an older daemon answers "unknown op agents.answer".
        let (old, os) = make()
        _ = try await old.answer(id: "s1", request: request, choice: .deny(message: "not now"))
        let fell = try #require(MockURLProtocol.lastRequest(in: os))
        #expect(fell.url.path == "/api/op/sessions.answer")
        #expect(fell.bodyJSON == ["id": "s1", "request": "rq_0a1b2c3d", "decision": "deny", "message": "not now", "actor": "owner"])
    }

    @Test func paneOps() async throws {
        let (c, s) = make()
        let cap = try await c.capture(target: "demo:@3")
        #expect(!cap.text.isEmpty)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["target": "demo:@3"])
        let r = try await c.sendToPane(target: "demo:@3", text: "x")
        #expect(r.ok)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["target": "demo:@3", "text": "x", "enter": true, "force": false, "actor": "owner"])
        _ = try await c.sendKeys(target: "demo:@3", keys: ["Enter"])
        #expect(MockURLProtocol.lastRequest(in: s)?.url.path == "/api/op/tmux.keys")
        _ = try await c.answer(target: "demo:@3", key: "1", expect: "h")
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["target": "demo:@3", "key": "1", "expect": "h", "actor": "owner"])
        let reply = try await c.lastReply(id: "abc")
        #expect(reply["text"] != nil)
    }

    @Test func refusedDecodes() async throws {
        let (c, _) = make(overrides: ["tmux.send": try #require(Fixtures.all["tmux.send.refused.json"])])
        let r = try await c.sendToPane(target: "demo:@3", text: "x")
        #expect(r.refused == true)
    }

    @Test func promptOps() async throws {
        let (c, s) = make()
        let l = try await c.prompts(PromptsQuery(scope: .all, q: "lexer"))
        #expect(l.prompts.count == 5)
        var r = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(r.method == "POST")
        #expect(r.url.path == "/api/op/prompts.list")
        #expect(r.bodyJSON == ["q": "lexer", "limit": 200, "who": "all"])
        _ = try await c.prompts(PromptsQuery().after(l.prompts.last))
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["limit": 200, "before": "p_4d5e6f708192a3b4"])
        let st = try await c.promptsStatus()
        #expect(st.records == 1204)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == .object([:]))
        let sync = try await c.syncPrompts(sinks: ["work"], host: "demo-box")
        #expect(sync.added == 3)
        r = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(r.url.path == "/api/op/prompts.sync")
        #expect(r.bodyJSON == ["actor": "owner", "host": "demo-box", "sinks": ["work"]])
        #expect(r.header("Authorization") == "Bearer mock-token")
        #expect(r.timeout == 150)
    }

    @Test func promptOpsRefuseTheWidgetToken() async {
        let (c, s) = make(scope: .widget)
        await #expect(throws: DroverError.forbidden("prompts.sync needs the main token")) { try await c.syncPrompts() }
        #expect(MockURLProtocol.lastRequest(in: s) == nil, "nothing was sent")
    }

    @Test func emptyStoreIsNotConfigured() async {
        let s = MockServer.session()
        let c = DroverClient(baseURL: MockServer.baseURL, tokens: InMemoryTokenStore(), session: s)
        await #expect(throws: DroverError.notConfigured) { try await c.summary() }
        #expect(MockURLProtocol.lastRequest(in: s) == nil)
    }

    @Test func wrongTokenIsUnauthorized() async {
        let c = DroverClient(baseURL: MockServer.baseURL, tokens: InMemoryTokenStore([.main: "nope"]), session: MockServer.session())
        await #expect(throws: DroverError.unauthorized) { try await c.summary() }
    }

    @Test func widgetScope() async throws {
        let (c, _) = make(scope: .widget)
        _ = try await c.summary()
        await #expect(throws: DroverError.forbidden("widget token: read-only scope")) { try await c.sessions() }
        let main = c.scoped(.main)
        #expect(main.scope == .main)
        _ = try await main.sessions()
    }

    @Test func okFalseIsServerError() async {
        let (c, _) = make(overrides: ["sessions.message": #"{ "ok": false, "error": "session not found" }"#])
        await #expect(throws: DroverError.server(status: 200, message: "session not found")) {
            try await c.sendMessage(id: "x", text: "y")
        }
    }

    @Test func decodingErrorNamesOp() async {
        let (c, _) = make(overrides: ["native.summary": #"{ "ok": true, "result": { "hosts": 1 } }"#])
        do {
            _ = try await c.summary()
            Issue.record("expected failure")
        } catch DroverError.decoding(let m) {
            #expect(m.hasPrefix("native.summary:"))
        } catch {
            Issue.record("wrong error \(error)")
        }
    }

    @Test func emptyResult() async {
        let (c, _) = make(overrides: ["native.summary": #"{ "ok": true }"#])
        await #expect(throws: DroverError.decoding("native.summary: empty result")) { try await c.summary() }
    }

    @Test func unknownOpIsServerError() async {
        let (c, _) = make()
        await #expect(throws: DroverError.server(status: 400, message: "unknown op nope")) {
            try await c.call("nope", as: JSONValue.self)
        }
    }

    @Test func pathPrefixIsKept() async throws {
        let s = MockServer.session()
        let store = InMemoryTokenStore([.main: "mock-token"])
        for base in ["http://drover.mock/prefix/", "http://drover.mock/prefix"] {
            let c = DroverClient(baseURL: URL(string: base)!, tokens: store, session: s)
            _ = try await c.summary()
            #expect(MockURLProtocol.lastRequest(in: s)?.url.path == "/prefix/api/op/native.summary")
        }
    }

    @Test func getPutsQueryInURL() async throws {
        let (c, s) = make()
        _ = try await c.get("native.summary", ["a": "b"], as: NativeSummary.self)
        let r = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(r.method == "GET")
        #expect(r.url.query == "a=b")
        #expect(r.body == nil)
    }

    @Test func streamRequestHeaders() async throws {
        let (c, _) = make()
        let r = try await c.streamRequest()
        #expect(r.url?.path == "/api/stream")
        #expect(r.value(forHTTPHeaderField: "Authorization") == "Bearer mock-token")
        #expect(r.value(forHTTPHeaderField: "Accept") == "text/event-stream")
        #expect(r.value(forHTTPHeaderField: "Cache-Control") == "no-cache")
        #expect(r.timeoutInterval == 90)
        #expect(r.url?.query == nil)
    }

    @Test func waitExtendsTimeout() async throws {
        let (c, s) = make()
        _ = try await c.notifications(since: nil, wait: 25)
        #expect(MockURLProtocol.lastRequest(in: s)?.timeout == 55)
    }
}

/// Client calls for the contract additions (macOS only: URLProtocol mocking).
@Suite struct ClientContractUpdateTests {
    private func make(scope: TokenScope = .main, overrides: [String: String] = [:]) -> (DroverClient, URLSession) {
        let s = MockServer.session(overrides: overrides)
        return (MockServer.client(scope: scope, session: s), s)
    }

    @Test func sessionsAnswerSendsIdKeyExpectHostActor() async throws {
        let (c, s) = make()
        let r = try await c.answer(id: "00000000-demo-4000-8000-000000000021", key: "1", expect: "h-demo-hermes-01", host: "demo-box")
        #expect(r.ok)
        let req = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(req.url.path == "/api/op/sessions.answer")
        #expect(req.bodyJSON == ["id": "00000000-demo-4000-8000-000000000021", "key": "1", "expect": "h-demo-hermes-01", "host": "demo-box", "actor": "owner"])
        _ = try await c.answer(id: "x", key: "2")
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["id": "x", "key": "2", "actor": "owner"])
    }

    @Test func sessionsAnswerRefusalIsAResult() async throws {
        let (c, _) = make(overrides: ["sessions.answer": try #require(Fixtures.all["sessions.answer.refused.json"])])
        let r = try await c.answer(id: "x", key: "1", expect: "old")
        #expect(r.wasRefused && r.reason != nil)
    }

    @Test func widgetScopeNeverSendsMainOps() async throws {
        let (c, s) = make(scope: .widget)
        await #expect(throws: DroverError.self) { _ = try await c.answer(id: "x", key: "1") }
        await #expect(throws: DroverError.self) { _ = try await c.board() }
        await #expect(throws: DroverError.self) { _ = try await c.answerApproval(id: "a", choice: 1, via: "ios") }
        await #expect(throws: DroverError.self) { _ = try await c.features() }
        #expect(MockURLProtocol.lastRequest(in: s) == nil)
    }

    @Test func boardAndFeatures() async throws {
        let (c, s) = make()
        let b = try await c.board()
        #expect(b.strips.contains { $0.isReported })
        let l = try await c.features(.needsOwner)
        #expect(l.features.first?.needsOwner == true)
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["state": "in-progress", "titlePrefix": "needs-owner:"])
        let f = try await c.upsertFeature(FeatureUpsert(fid: "f-demo-0002", appendNotes: "Picked A", addLinks: ["#13"]))
        #expect(f.fid == "f-demo-0002")
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["fid": "f-demo-0002", "appendNotes": "Picked A", "addLinks": ["#13"], "actor": "owner"])
        _ = try await c.feature(fid: "f-demo")
        #expect(MockURLProtocol.lastRequest(in: s)?.url.path == "/api/op/features.get")
    }

    @Test func approvalAnswerPathBodyAndOutcome() async throws {
        let (c, s) = make()
        let r = try await c.answerApproval(id: "ap_0000000000p1", choice: 1, via: "ios")
        #expect(r.request.outcome?.state == .done)
        let req = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(req.method == "POST")
        #expect(req.url.path == "/api/approvals/answer")
        #expect(req.bodyJSON == ["id": "ap_0000000000p1", "choice": 1, "via": "ios"])
        #expect(DroverClient.approvalAnswerTimeout >= 75)
        let list = try await c.approvals(id: "ap_0000000000p4")
        #expect(list.items.first?.outcome?.state == .running)
        let get = try #require(MockURLProtocol.lastRequest(in: s))
        #expect(get.method == "GET" && get.url.path == "/api/approvals" && get.url.query == "id=ap_0000000000p4")
    }

    @Test func approvalAnsweredElsewhereIsAServerError() async throws {
        let (c, _) = make(overrides: ["approvals.answer": #"{"ok":false,"error":"answered already"}"#, "approvals.answer#status": "409"])
        await #expect(throws: DroverError.server(status: 409, message: "answered already")) {
            _ = try await c.answerApproval(id: "a", choice: 1, via: "mac")
        }
    }

    @Test func notFoundCarriesElsewhere() async throws {
        let body = try #require(Fixtures.all["error.elsewhere.json"])
        let (c, _) = make(overrides: ["sessions.message": body, "sessions.message#status": "404"])
        do {
            _ = try await c.sendMessage(id: "demo-build", text: "hi")
            Issue.record("expected an error")
        } catch let e as DroverError {
            #expect(e.elsewhere.first?.route == "demo-box")
            #expect(e.errorDescription?.contains("resend with host \"demo-box\"") == true, "the hint is not cut")
        }
    }

    @Test func messageWarningAndSeenBy() async throws {
        let (c, s) = make(overrides: ["sessions.message": try #require(Fixtures.all["sessions.message.warning.json"])])
        let m = try await c.sendMessage(id: "x", text: "/compact")
        #expect(m.warning != nil)
        _ = try await c.transcript(id: "grok:demo-alpha", seenBy: "mac")
        #expect(MockURLProtocol.lastRequest(in: s)?.bodyJSON == ["id": "grok:demo-alpha", "seenBy": "mac"])
    }

    @Test func streamTopics() async throws {
        let (c, _) = make()
        let all = try await c.streamRequest()
        #expect(all.url?.query == nil)
        let some = try await c.streamRequest(topics: ["board", "summary"])
        #expect(some.url?.path == "/api/stream")
        #expect(some.url?.query == "topics=board,summary")
    }
}
