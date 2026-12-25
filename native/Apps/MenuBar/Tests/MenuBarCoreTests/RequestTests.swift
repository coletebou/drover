import DroverKit
import Foundation
import Testing
@testable import MenuBarCore

// A waiting row whose session's hook holds a request (CONTRACT "Agents"): answered by its id, never with the dialog's
// keys. A row without one keeps its keys. Synthetic rows only.
@Suite struct RequestPlanTests {
    private func item(_ json: String) throws -> WaitingItem { try JSONDecoder().decode(WaitingItem.self, from: Data(json.utf8)) }

    private let approval = #"""
    {"id":"s1","name":"demo-clean","host":"local","engine":"claude","kind":"decision","headline":"Run a command: rm -rf dist",
     "answer":"keys","reported":true,"hash":"rq_0a1b2c3d","keys":["1","2","Enter","Escape"],
     "dialog":{"question":"Run a command: rm -rf dist","options":[{"n":1,"label":"Allow"},{"n":2,"label":"Deny"}]},
     "request":{"id":"rq_0a1b2c3d","kind":"approval","tool":"Bash","summary":"rm -rf dist"}}
    """#

    @Test func anApprovalIsAllowAndDenyByItsId() throws {
        let w = try item(approval)
        #expect(w.request?.id == "rq_0a1b2c3d")
        guard case .keys(let q, let buttons) = AnswerModel.plan(for: w) else { Issue.record("no plan"); return }
        #expect(q == "Bash: rm -rf dist")
        #expect(buttons.map(\.key) == ["allow", "deny"] && buttons.map(\.title) == ["Allow", "Deny"], "no key buttons for the same dialog")
        #expect(DroverClient.answerRequestArgs(id: "s1", host: "box-a", request: "rq_0a1b2c3d", choice: "deny")
                == ["id": .string("s1"), "host": .string("box-a"), "request": .string("rq_0a1b2c3d"), "decision": .string("deny"), "actor": .string(AppIdentifiers.actor)])
        #expect(AnswerOutcome.sent(key: "allow").message == "Allowed.")
        #expect(AnswerOutcome.sent(key: "deny").message == "Denied.")
    }

    @Test func aQuestionIsItsOptionsByNumber() throws {
        let w = try item(#"""
        {"id":"s2","name":"demo-badge","host":"local","engine":"claude","kind":"question","headline":"Which color?",
         "answer":"keys","hash":"rq_99aa88bb","keys":["1","2","Escape"],
         "dialog":{"question":"Which color?","options":[{"n":1,"label":"Amber"},{"n":2,"label":"Steel"}]},
         "request":{"id":"rq_99aa88bb","kind":"question","tool":"AskUserQuestion","summary":"Which color?"}}
        """#)
        guard case .keys(let q, let buttons) = AnswerModel.plan(for: w) else { Issue.record("no plan"); return }
        #expect(q == "Which color?" && buttons.map(\.key) == ["1", "2"])
        #expect(DroverClient.answerRequestArgs(id: "s2", host: "", request: "rq_99aa88bb", choice: "2")["key"] == .string("2"))
    }

    @Test func noRequestKeepsTheDialogKeys() throws {
        let plain = approval.replacingOccurrences(of: #",\s*"request":\{[^}]*\}"#, with: "", options: .regularExpression)
        let w = try item(plain)
        #expect(w.request == nil)
        #expect(AnswerModel.plan(for: w).buttons.map(\.key) == ["1", "2", "Enter", "Escape"], "the dialog's keys, as before")
        let odd = try item(approval.replacingOccurrences(of: #""kind":"approval""#, with: #""kind":"upload""#))
        #expect(odd.request == nil, "a kind this build does not know falls back to the keys")
        #expect(AnswerModel.plan(for: odd).buttons.map(\.key) == ["1", "2", "Enter", "Escape"])
    }
}
