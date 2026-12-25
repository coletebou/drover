import Foundation
import Testing
@testable import MenuBarCore

// A reply from a row is one send (agents.send, native/CONTRACT.md "Agents"): delivered, refused because a dialog is on
// the agent's screen (shown under its row, text kept, the two ways past it), and an older daemon asked once.

@MainActor private func store(_ t: FakeTransport) -> MenuBarStore {
    MenuBarStore(preferences: { .default }, tokens: StaticTokens([.main: secret]), transport: t)
}

private func body(_ json: String) -> Data { Data(json.utf8) }

private let refusal = #"""
{"ok":true,"result":{"ok":false,"refused":true,"blocked":true,"via":"inbox","reason":"a dialog is on its screen: answer that first",
 "agent":{"id":"s-1","name":"demo-build","host":"local","engine":"claude","state":"blocked"},
 "ask":{"kind":"decision","text":"Allow Bash?","options":[{"n":1,"label":"Yes"},{"n":2,"label":"No"}]},
 "answer":"keys","keys":["1","2","Escape"],"hash":"h-demo-01",
 "dialog":{"question":"Allow Bash?","options":[{"n":1,"label":"Yes","selected":true},{"n":2,"label":"No"}]}}}
"""#

@Suite struct AgentSendTests {
    @MainActor @Test func aReplyGoesThroughAgentsSend() async throws {
        let sum = okBody(String(decoding: try JSONEncoder().encode(Summary.preview), as: UTF8.self))
        let t = FakeTransport(data: { r in
            r.url?.path == "/api/op/agents.send" ? (200, body(#"{"ok":true,"result":{"ok":true,"via":"inbox","queued":true}}"#)) : (200, sum)
        })
        let s = store(t)
        let item = Summary.preview.waiting[0]
        let r = try #require(try await s.reply(to: item, text: "go ahead"))
        #expect(r.ok && r.queued && r.receipt == "Queued: read at its next step")
        #expect(t.requests(path: "/api/op/sessions.message").isEmpty, "never the old op when the new one answers")
        let sent = try #require(t.requests(path: "/api/op/agents.send").first?.httpBody)
        let args = try #require(try JSONSerialization.jsonObject(with: sent) as? [String: Any])
        #expect(args["id"] as? String == item.id && args["text"] as? String == "go ahead")
        #expect(args["queue"] == nil && args["force"] == nil && args["via"] == nil, "nothing that was not asked")
        #expect(s.refusal(for: item) == nil)
    }

    @MainActor @Test func aRefusalShowsUnderItsRowAndTheWaysPastItAreSent() async throws {
        let sum = okBody(String(decoding: try JSONEncoder().encode(Summary.preview), as: UTF8.self))
        let ok = body(#"{"ok":true,"result":{"ok":true,"via":"pane"}}"#)
        let box = SwapLines()
        box.body = body(refusal)
        let t = FakeTransport(data: { r in r.url?.path == "/api/op/agents.send" ? (200, box.body) : (200, sum) })
        let s = store(t)
        let item = Summary.preview.waiting[0]
        let r = try #require(try await s.reply(to: item, text: "ship it"))
        #expect(!r.ok && r.isBlockedRefusal && r.canQueue)
        #expect(ReplyRefusalText.text(r) == "Not sent: it is waiting on you. It asks: Allow Bash? (1 Yes \u{00B7} 2 No)")
        #expect(s.refusal(for: item) == r, "shown under the row it was sent from")
        #expect(s.refusal(for: Summary.preview.waiting[1]) == nil, "never under another row")
        #expect(s.refusal(for: item, now: Date().addingTimeInterval(s.refusalSeconds + 1)) == nil, "not forever")

        box.body = ok
        let typed = try #require(try await s.reply(to: item, text: "ship it", force: true, via: "pane"))
        #expect(typed.ok)
        let last = try #require(t.requests(path: "/api/op/agents.send").last?.httpBody)
        let args = try #require(try JSONSerialization.jsonObject(with: last) as? [String: Any])
        #expect(args["force"] as? Bool == true && args["via"] as? String == "pane")
        #expect(s.refusal(for: item) == nil, "a send that went clears it")

        #expect(ReplyRefusalText.text(.init(ok: false, refused: true, reason: "no such agent")) == "Not sent: no such agent")
    }

    @MainActor @Test func anOlderDaemonIsAskedOnceThenSentToTheOldWay() async throws {
        let sum = okBody(String(decoding: try JSONEncoder().encode(Summary.preview), as: UTF8.self))
        let t = FakeTransport(data: { r in
            switch r.url?.path {
            case "/api/op/agents.send": (400, body(#"{"ok":false,"error":"unknown op agents.send"}"#))
            case "/api/op/sessions.message": (200, body(#"{"ok":true,"result":{"ok":true}}"#))
            default: (200, sum)
            }
        })
        let s = store(t)
        let item = Summary.preview.waiting[0]
        let first = try #require(try await s.reply(to: item, text: "yes"))
        _ = try await s.reply(to: item, text: "again")
        #expect(first.ok && first.legacy)
        #expect(!s.agentsSendSupported)
        #expect(t.requests(path: "/api/op/agents.send").count == 1, "asked once")
        #expect(t.requests(path: "/api/op/sessions.message").count == 2)

        // Any other error is not taken for an older daemon.
        let down = FakeTransport(data: { r in r.url?.path == "/api/op/agents.send" ? (500, body(#"{"ok":false,"error":"boom"}"#)) : (200, sum) })
        let s2 = store(down)
        await #expect(throws: DroverError.server("boom")) { try await s2.reply(to: item, text: "yes") }
        #expect(s2.agentsSendSupported && down.requests(path: "/api/op/sessions.message").isEmpty)
    }
}

private final class SwapLines: @unchecked Sendable { // lock guards body
    private let lock = NSLock()
    private var _body = Data()
    var body: Data { get { lock.withLock { _body } } set { lock.withLock { _body = newValue } } }
}
