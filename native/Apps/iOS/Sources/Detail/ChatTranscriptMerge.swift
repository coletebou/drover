import DroverKit
import Foundation

/// Pure transcript merge rules for the chat view (no UI, testable with plain swiftc).
enum ChatMerge {
    static let maxTurns = 500
    static let pageLimit = 200

    /// Claude offsets are byte offsets, so only Claude can be read incrementally. Codex returns offset 0
    /// and the full list; openclaw offsets are turn counts; headless agents (any engine) answer a rolling
    /// snapshot. Those are re-fetched in full.
    static func isIncremental(engine: Engine?, offset: Int, headless: Bool = false) -> Bool {
        engine == .claude && !headless && offset > 0
    }

    /// The `since` argument for the next fetch (nil = full re-fetch).
    static func since(engine: Engine?, offset: Int, headless: Bool = false) -> Int? {
        isIncremental(engine: engine, offset: offset, headless: headless) ? offset : nil
    }

    /// Appends `new` to `existing`, dropping turns whose id is already present, then caps to `maxTurns` (newest kept).
    static func append(_ existing: [Turn], _ new: [Turn]) -> [Turn] {
        var seen = Set(existing.map(\.id))
        var out = existing
        for t in new where seen.insert(t.id).inserted { out.append(t) }
        return cap(out)
    }

    static func cap(_ turns: [Turn]) -> [Turn] {
        turns.count > maxTurns ? Array(turns.suffix(maxTurns)) : turns
    }

    /// Applies a fetched page. `usedSince` says whether the request was incremental.
    static func apply(page: TranscriptPage, to existing: [Turn], usedSince: Bool) -> [Turn] {
        usedSince ? append(existing, page.turns) : cap(dedupe(page.turns))
    }

    static func dedupe(_ turns: [Turn]) -> [Turn] {
        var seen = Set<String>()
        return turns.filter { seen.insert($0.id).inserted }
    }

    /// Turns the chat shows: user turns with meta are skipped, and empty turns (except thinking). A turn with no words
    /// still shows when it carries tool calls (an assistant turn that only ran tools) or tool results (a tool_result
    /// turn whose output is in `results`): hiding them hid what the agent did.
    static func isVisible(_ t: Turn) -> Bool {
        if t.role == "user", t.meta == true { return false }
        if t.role == "thinking" { return true }
        if !(t.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        if !t.toolNames.isEmpty { return true }
        return !t.resultText.isEmpty
    }

    /// A small label on a user turn that did not reach the session the usual way: sent while a turn ran ("Sent
    /// mid-turn", by the coordinator or the owner), relayed from another session, or a manager reply still arriving.
    /// nil for an ordinary turn.
    static func pill(for t: Turn) -> String? {
        if t.pending == true { return "Replying" }
        if t.role != "user" { return nil }
        let who = [t.from, t.actor].compactMap { $0 }.first { !$0.isEmpty }
        if t.via == "coordinator" { return t.queued == true ? "From the coordinator, mid-turn" : "From the coordinator" }
        if t.queued == true {
            if t.via == "peer", let who { return "Sent mid-turn from \(who)" }
            return "Sent mid-turn"
        }
        if t.via == "peer" { return who.map { "From \($0)" } ?? "From another session" }
        return nil
    }

    static func visible(_ turns: [Turn]) -> [Turn] { turns.filter(isVisible) }

    /// Plain-text export: "user: ...\nassistant: ..." for user and assistant turns that have words.
    static func plainText(_ turns: [Turn]) -> String {
        visible(turns).compactMap { t -> String? in
            guard t.role == "user" || t.role == "assistant" else { return nil }
            let words = (t.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            // A turn that only ran tools shows in the chat but has no words to export.
            return words.isEmpty ? nil : "\(t.role): \(words)"
        }.joined(separator: "\n")
    }
}

/// A message the user just sent that the transcript has not echoed back yet.
struct ChatPending: Identifiable, Hashable, Sendable {
    enum Status: Hashable, Sendable { case sending, sent, queued }
    let id: UUID
    var text: String
    var status: Status
    var createdAt: Date
    /// How the daemon delivered it (CONTRACT "One session": "typed into the pane", "queued: it runs after the current
    /// turn"), once it answered.
    var receipt: Receipt? = nil

    init(id: UUID = UUID(), text: String, status: Status = .sending, createdAt: Date = Date()) {
        self.id = id; self.text = text; self.status = status; self.createdAt = createdAt
    }

    var statusLabel: String {
        if status != .sending, let receipt { return receipt.text.prefix(1).uppercased() + receipt.text.dropFirst() }
        return switch status {
        case .sending: "Sending"
        case .sent: "Sent"
        case .queued: "Queued: the session is busy and reads this after its turn"
        }
    }

    /// Drops pending messages whose text now appears as a user turn. Messages still being sent are kept.
    static func reconcile(_ pending: [ChatPending], with turns: [Turn]) -> [ChatPending] {
        let sent = Set(turns.filter { $0.role == "user" }.map { normalize($0.text ?? "") })
        return pending.filter { p in
            p.status == .sending || !sent.contains(normalize(p.text))
        }
    }

    static func normalize(_ s: String) -> String {
        s.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}
