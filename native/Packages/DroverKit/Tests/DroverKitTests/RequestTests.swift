import Foundation
import Testing
@testable import DroverKit

/// CONTRACT "Agents": a strip (and a refused or queued send) carries the request a session's hook holds, answered by
/// its id with `agents.answer`, never with keys. A strip without one keeps its keys; an older daemon's strip decodes.
@Suite struct RequestTests {
    private func strip(_ json: String) throws -> NativeBoard.Strip {
        try JSONDecoder().decode(NativeBoard.Strip.self, from: Data(json.utf8))
    }

    private let approvalStrip = #"""
    {"key":"box-a|s1","id":"s1","name":"demo-build","host":"box-a","engine":"claude","lane":"wait","headline":"npm test",
     "state":"blocked","stateSource":"report","reported":true,"answer":"keys","hash":"rq_0a1b2c3d","keys":["1","2","Enter","Escape"],
     "dialog":{"question":"Run a command: npm test","options":[{"n":1,"label":"Allow"},{"n":2,"label":"Deny"}]},
     "request":{"id":"rq_0a1b2c3d","kind":"approval","tool":"Bash","title":"Run a command","summary":"npm test",
       "detail":"npm test\n# Run the suite","choices":[{"id":"allow","label":"Allow"},{"id":"deny","label":"Deny"}],
       "askedAt":"2026-12-20T10:00:00.000Z","answer":"hook"}}
    """#

    private let questionStrip = #"""
    {"id":"s2","host":"box-a","lane":"wait","headline":"Which fruit?",
     "request":{"id":"rq_99aa88bb","kind":"question","tool":"AskUserQuestion","title":"Fruit","summary":"Which fruit?","answer":"keys",
       "questions":[{"question":"Which fruit?","header":"Fruit","multiSelect":false,"options":[{"label":"Apple","description":"red"},{"label":"Pear"}]}]}}
    """#

    @Test func aStripCarriesItsRequestWholeBesideItsKeys() throws {
        let s = try strip(approvalStrip)
        let r = try #require(s.request)
        #expect(r.id == "rq_0a1b2c3d")
        #expect(r.kind == .approval)
        #expect(r.tool == "Bash")
        #expect(r.headline == "Run a command")
        #expect(r.extraDetail == "npm test\n# Run the suite")
        #expect(r.answer == "hook")
        #expect(s.keys == ["1", "2", "Enter", "Escape"], "a client that does not know requests keeps its keys")
        let q = try #require(try strip(questionStrip).request)
        #expect(q.singleQuestion?.options.map(\.label) == ["Apple", "Pear"])
        #expect(q.singleQuestion?.options.first?.description == "red")
        #expect(q.headline == "Which fruit?")
    }

    @Test func noRequestOrAMalformedOneLeavesTheStripAsItWas() throws {
        let plain = try strip(#"{"id":"s3","host":"box-a","lane":"wait","headline":"Allow?","keys":["1","Enter"],"hash":"h1"}"#)
        #expect(plain.request == nil)
        #expect(plain.keys == ["1", "Enter"])
        let odd = try strip(#"{"id":"s4","host":"box-a","lane":"wait","headline":"x","request":{"id":"rq_1","kind":"other"}}"#)
        #expect(odd.request == nil, "a kind this client does not know is no request, and never fatal to the strip")
        let multi = try strip(#"{"id":"s5","host":"box-a","lane":"wait","headline":"x","request":{"id":"rq_2","kind":"question","summary":"Pick","questions":[{"question":"Pick","multiSelect":true,"options":[{"label":"A"}]}]}}"#)
        #expect(multi.request?.singleQuestion == nil, "boxes to tick are answered on the board's card or in the terminal")
    }

    @Test func theSummaryAndARefusedSendCarryTheRequest() throws {
        let item = try JSONDecoder().decode(NativeSummary.WaitingItem.self, from: Data(#"""
        {"id":"s1","name":"demo-build","host":"box-a","engine":"claude","kind":"decision","headline":"npm test",
         "request":{"id":"rq_0a1b2c3d","kind":"approval","tool":"Bash","summary":"npm test"}}
        """#.utf8))
        #expect(item.request?.id == "rq_0a1b2c3d")
        #expect(item.request?.detail == nil)
        let env = try JSONDecoder().decode(OpEnvelope<AgentSendResult>.self, from: Data(#"""
        {"ok":true,"result":{"ok":false,"refused":true,"blocked":true,"via":"pane","reason":"a dialog is on its screen",
         "hash":"rq_0a1b2c3d","request":{"id":"rq_0a1b2c3d","kind":"approval","tool":"Bash","summary":"npm test"}}}
        """#.utf8))
        #expect(try #require(env.result).request?.id == "rq_0a1b2c3d")
    }

    @Test func eachChoiceIsAnAgentsAnswerForThatRequest() throws {
        let a = try #require(try strip(approvalStrip).request)
        #expect(try RequestAnswer.args(id: "s1", request: a, choice: .allow, host: "box-a", actor: "mac")
                == ["id": .string("s1"), "request": .string("rq_0a1b2c3d"), "actor": .string("mac"), "host": .string("box-a"), "decision": .string("allow")])
        #expect(try RequestAnswer.args(id: "s1", request: a, choice: .deny(message: "  not on prod "), host: "local", actor: "ios")
                == ["id": .string("s1"), "request": .string("rq_0a1b2c3d"), "actor": .string("ios"), "decision": .string("deny"), "message": .string("not on prod")])
        #expect(throws: RequestAnswer.Failure.self) { try RequestAnswer.args(id: "s1", request: a, choice: .option(1), host: nil, actor: "mac") }
        let q = try #require(try strip(questionStrip).request)
        #expect(try RequestAnswer.args(id: "s2", request: q, choice: .option(2), host: nil, actor: "watch")["answers"] == .object(["Which fruit?": .string("Pear")]))
        #expect(try RequestAnswer.args(id: "s2", request: q, choice: .words(" a mango "), host: nil, actor: "mac")["answers"] == .object(["Which fruit?": .string("a mango")]))
        #expect(throws: RequestAnswer.Failure.self) { try RequestAnswer.args(id: "s2", request: q, choice: .allow, host: nil, actor: "mac") }
        #expect(throws: RequestAnswer.Failure.self) { try RequestAnswer.args(id: "s2", request: q, choice: .option(3), host: nil, actor: "mac") }
    }

    @Test func theReceiptSaysWhatWasDoneOrWhyNot() throws {
        let a = try #require(try strip(approvalStrip).request)
        #expect(RequestAnswer.receipt(AnswerResult(ok: true), request: a, choice: .allow) == "Allowed Bash")
        var keys = AnswerResult(ok: true); keys.via = "keys"
        #expect(RequestAnswer.receipt(keys, request: a, choice: .deny()) == "Denied Bash (typed into its dialog)")
        let refused = try JSONDecoder().decode(AnswerResult.self, from: Data(#"{"ok":false,"refused":true,"reason":"that request was already settled (answered in the pane)","request":"rq_0a1b2c3d"}"#.utf8))
        #expect(refused.request == "rq_0a1b2c3d")
        #expect(RequestAnswer.receipt(refused, request: a, choice: .allow) == "Not answered: that request was already settled (answered in the pane)")
    }
}
