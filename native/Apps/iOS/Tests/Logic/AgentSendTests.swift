import DroverKit
import Foundation

/// The one send (`agents.send`, CONTRACT.md "Agents"): its arguments, a refusal shown with the existing answer card,
/// receipts, and the old way on a daemon without `agents.*`.
extension Suites {
    static var agentSuites: [(String, () async throws -> Void)] { [("agents send", agentSend)] }

    static func agentSend() async throws {
        let ref = SessionRef(id: "s1", host: "box-a")
        let args = HTTPDroverAPI.agentSendArgs(ref, text: "hi", queue: false, force: false, via: nil)
        expect(args["id"] == .string("s1") && args["text"] == .string("hi") && args["host"] == .string("box-a"), "id, text, host")
        expect(args["queue"] == nil && args["force"] == nil && args["via"] == nil, "nothing that was not asked")
        let anyway = HTTPDroverAPI.agentSendArgs(SessionRef(id: "s1", host: nil), text: "hi", queue: true, force: true, via: "pane")
        expect(anyway["queue"] == .bool(true) && anyway["force"] == .bool(true) && anyway["via"] == .string("pane"), "the anyway resends")
        expect(anyway["host"] == nil, "local: no host")

        let refused = try JSONDecoder().decode(AgentSendResult.self, from: Data("""
        {"ok":false,"refused":true,"blocked":true,"via":"inbox","reason":"a dialog is on its screen: answer that first",
         "agent":{"id":"s1","name":"demo-build","host":"box-a","engine":"claude","state":"blocked"},
         "ask":{"kind":"decision","text":"Allow Bash?","options":[{"n":1,"label":"Yes"},{"n":2,"label":"No"}]},
         "answer":"keys","keys":["1","2","Escape"],"hash":"h-demo-01",
         "dialog":{"question":"Allow Bash?","options":[{"n":1,"label":"Yes","selected":true},{"n":2,"label":"No"}]}}
        """.utf8))
        expect(ComposerText.refusalText(refused) == "Not sent: it is waiting on you. It asks: Allow Bash?", "refusal says what it asks")
        let item = ComposerText.waitingItem(from: refused, ref: ref)
        expect(item?.hash == "h-demo-01" && item?.keys == ["1", "2", "Escape"], "the card answers with the refusal's hash and keys")
        expect(item?.dialog?.options.map(\.label) == ["Yes", "No"] && item?.dialog?.options.first?.selected == true, "its options")
        expect(item.map(DialogAnswer.isAnswerable) == true, "the answer card takes it")
        expect(item?.ref == ref && item?.title == "demo-build", "the agent's ref and name")

        var reply = refused
        reply.answer = AnswerMode.reply
        expect(ComposerText.waitingItem(from: reply, ref: ref) == nil, "a question answered in words has no buttons")
        var noHash = refused
        noHash.hash = nil
        expect(ComposerText.waitingItem(from: noHash, ref: ref) == nil, "no hash, no press")

        let plain = AgentSendResult(ok: false, refused: true, reason: "this agent has no inbox and no terminal")
        expect(ComposerText.refusalText(plain) == "Not sent: this agent has no inbox and no terminal", "another refusal: its reason")

        expect(ComposerText.receipt(AgentSendResult(ok: true, via: "inbox")) == "Sent", "sent")
        expect(ComposerText.receipt(AgentSendResult(ok: true, via: "inbox", queued: true)) == "Queued: read at its next step", "queued")
        expect(ComposerText.receipt(AgentSendResult(ok: true, via: "pane", command: "/compact")) == "Ran /compact in its terminal", "a command")
        expect(ComposerText.receipt(AgentSendResult(ok: true, via: "inbox", routedTo: "box-b")) == "Sent (on box-b)", "routed")

        // An API without agents.* (the mock, a test double): the old way, the inbox or, when asked, the pane.
        let api = MockDroverAPI()
        let viaInbox = try await api.sendToAgent(ref, text: "hi", queue: false, force: false, via: nil, pane: "work:3")
        expect(viaInbox.ok && viaInbox.legacy && viaInbox.via == "inbox", "the old inbox send")
        let viaPane = try await api.sendToAgent(ref, text: "hi", queue: false, force: true, via: "pane", pane: "work:3")
        expect(viaPane.ok && viaPane.via == "pane", "type it anyway: the old pane send")
        let manager = try await api.sendToAgent(.manager, text: "status?", queue: false, force: false, via: nil, pane: nil)
        expect(manager.note?.hasPrefix("Fleet is calm") == true, "the manager's inline reply is kept")
    }
}
