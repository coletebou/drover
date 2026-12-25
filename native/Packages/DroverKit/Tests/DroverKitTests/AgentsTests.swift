import Foundation
import Testing
@testable import DroverKit

/// CONTRACT "Agents" (2026-12-20): one state word per agent on board strips, and one send (`agents.send`) whose
/// refusal carries what the agent asks. Every field is optional on the wire: an older daemon's strip keeps decoding,
/// and its state is read from the lane.
@Suite struct AgentsTests {
    private func strip(_ json: String) throws -> NativeBoard.Strip {
        try JSONDecoder().decode(NativeBoard.Strip.self, from: Data(json.utf8))
    }

    private func sendResult(_ json: String) throws -> AgentSendResult {
        let env = try JSONDecoder().decode(OpEnvelope<AgentSendResult>.self, from: Data(json.utf8))
        return try #require(env.result)
    }

    // MARK: state

    @Test func stripCarriesTheAgentFields() throws {
        let s = try strip(#"""
        {"key":"box-a|s1","id":"s1","name":"demo-build","host":"box-a","engine":"claude","lane":"idle","headline":"",
         "state":"done","stateSource":"engine","stateWhy":"it finished and has not been looked at since","verified":true,
         "channels":["inbox","pane"],"pane":"%12","project":"demo"}
        """#)
        #expect(s.state == .done)
        #expect(s.agentState == .done, "the daemon's word wins over the lane")
        #expect(s.stateSource == "engine")
        #expect(s.stateWhy == "it finished and has not been looked at since")
        #expect(s.verified == true)
        #expect(s.channels == ["inbox", "pane"])
        #expect(s.pane == "%12")
        #expect(s.project == "demo")
    }

    @Test func anOlderDaemonsStripReadsItsStateFromTheLane() throws {
        let wait = try strip(#"{"id":"s1","host":"box-a","lane":"wait","headline":"Allow?"}"#)
        #expect(wait.state == nil)
        #expect(wait.agentState == .blocked)
        #expect(wait.channels == nil && wait.pane == nil && wait.project == nil)
        #expect(try strip(#"{"id":"s2","host":"box-a","lane":"work"}"#).agentState == .working)
        #expect(try strip(#"{"id":"s3","host":"box-a","lane":"idle"}"#).agentState == .idle)
        #expect(try strip(#"{"id":"s4","host":"box-a"}"#).agentState == .idle)
    }

    @Test func aStateWordFromTheFutureFallsBackToTheLane() throws {
        let s = try strip(#"{"id":"s1","host":"box-a","lane":"work","state":"pondering","channels":"inbox"}"#)
        #expect(s.state == nil)
        #expect(s.agentState == .working)
        #expect(s.channels == nil, "a malformed field reads as absent, the strip still decodes")
    }

    @Test func labelsSymbolsAndOrder() {
        #expect(AgentState.allCases.map(\.label) == ["needs you", "failed", "done", "working", "idle", "unknown", "ended"])
        #expect(AgentState.blocked.title == "Needs you")
        #expect(Set(AgentState.allCases.map(\.symbol)).count == AgentState.allCases.count, "every state has its own glyph")
        #expect(AgentState.allCases.sorted { $0.priority > $1.priority }.prefix(4) == [.blocked, .error, .done, .working])
        #expect(AgentState(lane: "wait") == .blocked && AgentState.blocked.lane == .wait)
        #expect(AgentState(wire: "WORKING") == .working)
        #expect(AgentState(wire: nil, lane: "work") == .working)
        let decoded = try? JSONDecoder().decode([AgentState].self, from: Data(#"["idle","later"]"#.utf8))
        #expect(decoded == [.idle, .unknown])
    }

    // MARK: agents.send

    @Test func aDeliveredSendSaysHowItWent() throws {
        let sent = try sendResult(#"{"ok":true,"result":{"ok":true,"via":"inbox","agent":{"id":"s1","name":"demo-build","host":"box-a","engine":"claude","state":"idle"}}}"#)
        #expect(sent.ok && !sent.refused && sent.via == "inbox")
        #expect(sent.agent?.name == "demo-build" && sent.agent?.state == "idle")
        #expect(sent.receipt == "Sent")
        let queued = try sendResult(#"{"ok":true,"result":{"ok":true,"via":"inbox","queued":true}}"#)
        #expect(queued.receipt == "Queued: read at its next step")
        let command = try sendResult(#"{"ok":true,"result":{"ok":true,"via":"pane","command":"/compact"}}"#)
        #expect(command.receipt == "Ran /compact in its terminal")
        let fell = try sendResult(#"{"ok":true,"result":{"ok":true,"via":"pane","fallback":{"from":"inbox","why":"socket closed"}}}"#)
        #expect(fell.fallback?.from == "inbox")
        #expect(fell.receipt == "Sent: typed into its terminal, its inbox did not take it")
        let routed = try sendResult(#"{"ok":true,"result":{"ok":true,"via":"inbox","routedTo":"box-b"}}"#)
        #expect(routed.routedTo == "box-b")
    }

    @Test func aBlockedRefusalCarriesTheAsk() throws {
        let r = try sendResult(#"""
        {"ok":true,"result":{"ok":false,"refused":true,"blocked":true,"via":"inbox",
         "reason":"a dialog is on its screen: answer that first (or queue the message: it is read once the dialog is answered)",
         "agent":{"id":"s1","name":"demo-build","host":"box-a","engine":"claude","state":"blocked"},
         "ask":{"kind":"decision","label":"needs a decision","text":"Allow Bash: rm -rf build?","options":[{"n":1,"label":"Yes"},{"n":2,"label":"No"}]},
         "answer":"keys","keys":["1","2","Escape"],"hash":"h-demo-01",
         "dialog":{"question":"Allow Bash: rm -rf build?","options":[{"n":1,"label":"Yes","selected":true},{"n":2,"label":"No"}]},
         "hint":"answer it first (agents.answer, one of: 1 2 Escape); or send anyway with queue: true"}}
        """#)
        #expect(!r.ok && r.refused && r.blocked && r.isBlockedRefusal)
        #expect(r.canQueue, "the inbox refused: queue gets past it")
        #expect(r.receipt == nil)
        #expect(r.question == "Allow Bash: rm -rf build?")
        #expect(r.options.map(\.label) == ["Yes", "No"])
        #expect(r.answer == .keys && r.keys == ["1", "2", "Escape"] && r.hash == "h-demo-01")
        #expect(r.hint?.hasPrefix("answer it first") == true)

        let pane = try sendResult(#"{"ok":true,"result":{"ok":false,"refused":true,"blocked":true,"via":"pane","reason":"a dialog is on its screen: answer that first","ask":{"kind":"question","text":"Which file?","options":[]}}}"#)
        #expect(pane.isBlockedRefusal && !pane.canQueue, "a terminal has no queue: only force types past it")
        #expect(pane.question == "Which file?" && pane.options.isEmpty)

        let plain = try sendResult(#"{"ok":true,"result":{"ok":false,"refused":true,"via":null,"reason":"nothing to send to: this agent has no inbox and no terminal"}}"#)
        #expect(plain.refused && !plain.blocked && !plain.isBlockedRefusal)
    }

    @Test func aMessageToABlockedAgentWaitsInItsInbox() throws {
        let r = try sendResult(#"""
        {"ok":true,"result":{"ok":true,"via":"inbox","queued":true,"blocked":true,
         "agent":{"id":"s1","name":"demo-build","host":"box-a","engine":"claude","state":"blocked"},
         "ask":{"kind":"decision","text":"Allow Bash: rm -rf build?","options":[{"n":1,"label":"Yes"},{"n":2,"label":"No"}]},
         "answer":"keys","keys":["1","2","Escape"],"hash":"h-demo-02",
         "hint":"it reads this once its dialog is answered: answer it with agents.answer (one of: 1 2 Escape)"}}
        """#)
        #expect(r.ok && !r.refused && r.blocked && r.queued && r.isQueuedBehindAsk)
        #expect(!r.isBlockedRefusal && !r.canQueue, "delivered: nothing to resend")
        #expect(r.receipt == "Queued: read once its question is answered")
        #expect(r.question == "Allow Bash: rm -rf build?" && r.hash == "h-demo-02")
        let forced = try sendResult(#"{"ok":true,"result":{"ok":true,"via":"pane","blocked":true}}"#)
        #expect(!forced.isQueuedBehindAsk && forced.receipt == "Sent", "typed past it: not waiting in an inbox")
    }

    @Test func argumentsLeaveOutWhatIsNotAsked() {
        let a = AgentSend.args(id: "s1", text: "hi", host: "local", actor: "owner")
        #expect(a == ["id": .string("s1"), "text": .string("hi"), "actor": .string("owner")])
        let b = AgentSend.args(id: "work:3", text: "/compact", host: "box-a", queue: true, force: true, via: "pane", key: "k1", actor: "ios")
        #expect(b["host"] == .string("box-a") && b["queue"] == .bool(true) && b["force"] == .bool(true))
        #expect(b["via"] == .string("pane") && b["key"] == .string("k1") && b["actor"] == .string("ios"))
        #expect(AgentSend.args(id: "s1", text: "x", host: nil, via: "auto", actor: "owner")["via"] == nil, "auto is the default: not sent")
        #expect(AgentSend.seenArgs(id: "s1", host: "box-a") == ["id": .string("s1"), "host": .string("box-a")])
    }

    // MARK: an older daemon

    @Test func anOlderDaemonIsToldByItsError() {
        #expect(AgentSend.isUnknownOp("unknown op agents.send"))
        #expect(AgentSend.isUnknownOp("box-a: Unknown op agents.seen"))
        #expect(!AgentSend.isUnknownOp("unknown op native.board"))
        #expect(!AgentSend.isUnknownOp(nil))
        #expect(DroverError.server(status: 400, message: "unknown op agents.send").isUnknownAgentsOp)
        #expect(!DroverError.server(status: 404, message: "session not found").isUnknownAgentsOp)
        #expect(!DroverError.transport("offline").isUnknownAgentsOp)
    }

    @Test func theOldOpsAnswerAsAgentResults() {
        let inbox = AgentSend.fromMessage(queuedBehindTurn: true, warning: "slash commands do not run through the inbox")
        #expect(inbox.ok && inbox.legacy && inbox.via == "inbox" && inbox.queued)
        #expect(inbox.receipt == "Queued: read at its next step")
        #expect(inbox.warning == "slash commands do not run through the inbox")
        let typed = AgentSend.fromPane(refused: false, reason: nil)
        #expect(typed.ok && typed.via == "pane" && typed.receipt == "Sent")
        let refused = AgentSend.fromPane(refused: true, reason: nil)
        #expect(refused.isBlockedRefusal && !refused.canQueue && refused.reason == "a dialog is on its screen: answer that first")
    }
}
