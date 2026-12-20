import DroverKit
import Foundation

/// `native.board` result (and the SSE `board` event, which carries the same object) -> BoardSnapshot. Pure.
///
/// `{ generatedAt, hosts: [{ name, up, waiting, working, idle, error?, stale? }], strips: [...], totals,
///    manager: { up, host?, lastNoteAt } }`, strips in board order (ux spec "native.board").
enum BoardDecoder {
    static func snapshot(_ r: JSONValue, now: Date = Date()) -> BoardSnapshot {
        let hosts = r["hosts"]?.array.compactMap(host) ?? []
        let sessions = r["strips"]?.array.compactMap(strip) ?? []
        let m = r["manager"]
        let manager = managerInfo(m)
        return BoardSnapshot(generatedAt: r["generatedAt"]?.date ?? now, hosts: hosts, sessions: sessions,
                             usedNativeSummary: true, manager: manager, source: .board, attention: attention(r["attention"]))
    }

    /// `manager {up, host?, lastNoteAt?, reachable?, lastSeenAt?}`. `reachable` and `lastSeenAt` are newer: absent reads as
    /// today (reachable unknown).
    static func managerInfo(_ m: JSONValue?) -> ManagerInfo {
        ManagerInfo(up: m?["up"]?.bool ?? false, host: m?["host"]?.text, lastNoteAt: m?["lastNoteAt"]?.date,
                    reachable: flagOrNil(m?["reachable"]), lastSeenAt: m?["lastSeenAt"]?.date)
    }

    /// `attention {count, waiting, stalled, oldestSince, items[]}`: decoded by DroverKit's lenient model so every client
    /// reads it the same way. Anything malformed reads as absent (the waiting lane is then the number).
    static func attention(_ v: JSONValue?) -> Attention? {
        guard let v, v.object != nil, let data = try? JSONEncoder().encode(v) else { return nil }
        return try? JSONDecoder().decode(Attention.self, from: data)
    }

    /// `identity {title, folder, host, window}` on strips and items; an empty or malformed one reads as absent.
    static func identity(_ v: JSONValue?) -> SessionIdentity? {
        guard let v, v.object != nil, let data = try? JSONEncoder().encode(v),
              let id = try? JSONDecoder().decode(SessionIdentity.self, from: data), !id.isEmpty else { return nil }
        return id
    }

    /// `activity {state, since, source, turn?, tool?, background?, request?, error?, hooks?}`: decoded by DroverKit's lenient
    /// model, as every client reads it. Anything malformed reads as absent (the lane and status decide, as on an older
    /// daemon).
    static func activity(_ v: JSONValue?) -> SessionActivity? {
        guard let v, v.object != nil, let data = try? JSONEncoder().encode(v) else { return nil }
        return try? JSONDecoder().decode(SessionActivity.self, from: data)
    }

    /// A JSON boolean, or nil for anything else (absent, null, a string).
    static func flagOrNil(_ v: JSONValue?) -> Bool? {
        if case .bool(let b)? = v { return b }
        return nil
    }

    static func host(_ h: JSONValue) -> HostItem? {
        guard let name = (h["name"] ?? h["host"])?.text else { return nil }
        return HostItem(name: name, up: h["up"]?.bool ?? true, waiting: h["waiting"]?.int ?? 0,
                        working: h["working"]?.int ?? 0, idle: h["idle"]?.int ?? 0, error: h["error"]?.text,
                        stale: h["stale"].map { $0.isPresent && $0.bool != false } ?? false, asOf: h["asOf"]?.date)
    }

    static func strip(_ s: JSONValue) -> SessionItem? {
        guard let id = s["id"]?.text, let host = s["host"]?.text else { return nil }
        let lane: Lane = switch s["lane"]?.text {
        case "wait": .waiting
        case "work": .working
        default: .idle
        }
        let kind = s["kind"]?.text ?? "session"
        let sessionId = s["sessionId"]?.text
        let ask = s["ask"]
        let askKind = ask?["kind"]?.text
        let dialog = dialogInfo(s["dialog"])
        let held = s["held"]?.bool ?? false
        var keys = s["keys"]?.strings ?? []
        let answer = s["answer"]?.text.flatMap(AnswerMode.init(rawValue:))
        let approval = approvalInfo(s["approval"])
        // A daemon without `keys` (the fleet fallback has none either): the options and Enter / Escape.
        if keys.isEmpty, answer != .reply, approval == nil, dialog != nil || held { keys = DialogKeys.defaultKeys(dialog) }
        let finished = s["finished"].flatMap { f -> FinishedNote? in
            guard let t = f["text"]?.text else { return nil }
            return FinishedNote(text: t, at: f["ts"]?.date)
        }
        return SessionItem(
            id: id,
            name: s["name"]?.text ?? s["windowName"]?.text ?? String(id.prefix(8)),
            host: host,
            engine: s["engine"]?.text ?? "unknown",
            status: s["status"]?.text?.lowercased() ?? (lane == .working ? "busy" : "idle"),
            cwd: s["cwd"]?.text,
            tmuxTarget: s["tmux"]?.text.map(BoardBuilder.stripPane),
            live: true,
            updatedAt: s["since"]?.date,
            lane: lane,
            waitKind: lane == .waiting ? (askKind == "question" ? .question : .decision) : nil,
            headline: (s["headline"]?.text ?? ask?["text"]?.text ?? s["tail"]?.strings.last).map { String($0.prefix(140)) },
            // A window strip whose agent matched no session is drawn faded; one with a session has it as `id`.
            windowOnly: kind == "window" && (s["faded"]?.bool ?? (sessionId == nil && id.contains(":"))),
            sessionId: sessionId != id ? sessionId : nil,
            screen: s["screen"]?.text.flatMap(ScreenState.init(rawValue:)) ?? .unknown,
            dialog: dialog,
            hash: s["hash"]?.text,
            keys: keys,
            answerMode: approval != nil ? .approval : answer ?? (lane == .waiting && !keys.isEmpty ? .keys : nil),
            held: held,
            heldFrom: s["heldFrom"]?.text,
            askLabel: ask?["label"]?.text,
            askText: ask?["text"]?.text,
            tail: s["tail"]?.strings ?? [],
            finished: finished,
            windowName: s["windowName"]?.text,
            approval: approval,
            moreApprovals: max(0, s["moreApprovals"]?.int ?? 0),
            reported: flag(s["reported"]),
            statusStale: flag(s["statusStale"]),
            statusReconciled: statusReconciled(s["statusReconciled"]),
            unread: max(0, s["unread"]?.int ?? 0),
            stale: flag(s["stale"]),
            identity: identity(s["identity"]),
            activity: activity(s["activity"]))
    }

    /// A JSON boolean that is true. Anything else (absent, null, a string) reads as false, so an older daemon's strip is
    /// unchanged.
    static func flag(_ v: JSONValue?) -> Bool {
        if case .bool(let b)? = v { return b }
        return false
    }

    /// `statusReconciled {from, why}`: both are needed to say anything.
    static func statusReconciled(_ v: JSONValue?) -> StatusReconciled? {
        guard let v, v.object != nil, let from = v["from"]?.text, let why = v["why"]?.text else { return nil }
        return StatusReconciled(from: from, why: why)
    }

    /// `outcome {ok, at, done?, error?, unknown?, running?}` of a decided `post` request. `ok` is a JSON boolean or null:
    /// any other value reads as null, so it can never read as posted.
    static func approvalOutcome(_ v: JSONValue?) -> ApprovalOutcome? {
        guard let v, v.object != nil else { return nil }
        func bool(_ k: String) -> Bool? { if case .bool(let b)? = v[k] { b } else { nil } }
        return ApprovalOutcome(ok: bool("ok"), done: v["done"]?.text, error: v["error"]?.text, unknown: bool("unknown"),
                               running: bool("running"), at: v["at"]?.date)
    }

    /// `approval {id, bot, kind, question, options[{n, label}], details?, createdAt, expiresAt}` on strips and alerts.
    /// An id is all it needs; a malformed or repeated option is dropped; anything else malformed reads as absent.
    static func approvalInfo(_ v: JSONValue?) -> ApprovalInfo? {
        guard let v, v.object != nil, let id = v["id"]?.text else { return nil }
        var seen = Set<Int>()
        let options = (v["options"]?.array ?? []).compactMap { o -> ApprovalOption? in
            let n: Int?
            switch o["n"] {
            case .number(let d)?: n = d == d.rounded() ? Int(exactly: d) : nil
            case .string(let s)?: n = Int(s.trimmingCharacters(in: .whitespaces))
            default: n = nil
            }
            guard let n, n >= 1, seen.insert(n).inserted else { return nil }
            return ApprovalOption(n: n, label: o["label"]?.string ?? "")
        }
        // complete only as a JSON boolean: anything else (or nothing, an older daemon) reads as not complete.
        let complete: Bool? = if case .bool(let b)? = v["complete"] { b } else { nil }
        return ApprovalInfo(id: id, bot: v["bot"]?.text, kind: v["kind"]?.text, question: v["question"]?.string ?? "",
                            options: options, details: v["details"]?.text, createdAt: v["createdAt"]?.date,
                            expiresAt: v["expiresAt"]?.date, complete: complete, status: v["status"]?.text,
                            decisionLabel: v["decision"]?["label"]?.text, via: v["via"]?.text,
                            outcome: approvalOutcome(v["outcome"]))
    }

    static func dialogInfo(_ v: JSONValue?) -> DialogInfo? {
        guard let v, v.object != nil else { return nil }
        let options = v["options"]?.array.compactMap { o -> DialogOption? in
            guard let n = o["n"]?.int, let label = o["label"]?.text else { return nil }
            return DialogOption(n: n, label: label, selected: o["selected"]?.bool ?? false)
        } ?? []
        let question = v["question"]?.text
        if question == nil && options.isEmpty { return nil }
        return DialogInfo(question: question, options: options)
    }
}
