import DroverKit
import Foundation
import Testing
@testable import MenuBarCore

// One session (CONTRACT "One session"): a waiting row's request, answered by its id. Synthetic rows only.
@Suite struct RequestPlanTests {
    private func item(_ json: String) throws -> WaitingItem { try JSONDecoder().decode(WaitingItem.self, from: Data(json.utf8)) }

    private let approval = #"""
    {"id":"s1","name":"demo-clean","host":"local","engine":"claude","kind":"decision","headline":"asks to run Bash: rm -rf dist",
     "answer":"keys","reported":true,"hash":"rq_demo_0001","keys":["1","2","Enter","Escape"],
     "dialog":{"question":"Bash command: rm -rf dist","options":[{"n":1,"label":"Allow"},{"n":2,"label":"Deny"}]},
     "request":{"id":"rq_demo_0001","kind":"approval","tool":"Bash","summary":"rm -rf dist"}}
    """#

    @Test func anApprovalIsAllowAndDenyByItsId() throws {
        let w = try item(approval)
        #expect(w.answerableRequest?.id == "rq_demo_0001")
        guard case .keys(let q, let buttons) = AnswerModel.plan(for: w) else { Issue.record("no plan"); return }
        #expect(q == "Bash: rm -rf dist")
        #expect(buttons.map(\.key) == ["allow", "deny"] && buttons.map(\.title) == ["Allow", "Deny"])
        #expect(DroverClient.answerRequestArgs(id: "s1", host: "box-a", request: "rq_demo_0001", choice: "deny")
                == ["id": .string("s1"), "host": .string("box-a"), "request": .string("rq_demo_0001"), "decision": .string("deny"), "actor": .string(AppIdentifiers.actor)])
        #expect(AnswerOutcome.sent(key: "allow").message == "Allowed.")
    }

    @Test func aQuestionIsItsOptionsByNumber() throws {
        let w = try item(#"""
        {"id":"s2","name":"demo-badge","host":"local","engine":"claude","kind":"question","headline":"asks: Which color?",
         "answer":"keys","hash":"rq_demo_0002","keys":["1","2","Escape"],
         "dialog":{"question":"Which color?","options":[{"n":1,"label":"Amber"},{"n":2,"label":"Steel"}]},
         "request":{"id":"rq_demo_0002","kind":"question","tool":"AskUserQuestion","summary":"Which color?"}}
        """#)
        guard case .keys(let q, let buttons) = AnswerModel.plan(for: w) else { Issue.record("no plan"); return }
        #expect(q == "Which color?" && buttons.map(\.key) == ["1", "2"])
        #expect(DroverClient.answerRequestArgs(id: "s2", host: "", request: "rq_demo_0002", choice: "2")["key"] == .string("2"))
    }

    @Test func noRequestKeepsTheDialogKeys() throws {
        var json = approval
        json = json.replacingOccurrences(of: #",\s*"request":\{[^}]*\}"#, with: "", options: .regularExpression)
        let w = try item(json)
        #expect(w.request == nil)
        #expect(AnswerModel.plan(for: w).buttons.map(\.key) == ["1", "2", "Enter", "Escape"], "an older daemon: the dialog's keys")
        let odd = try item(approval.replacingOccurrences(of: #""kind":"approval""#, with: #""kind":"upload""#))
        #expect(odd.answerableRequest == nil, "a kind this build does not answer falls back to the keys")
    }
}
