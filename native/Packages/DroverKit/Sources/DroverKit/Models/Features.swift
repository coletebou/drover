import Foundation

/// A feature's state in the truth file.
public struct FeatureState: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let notStarted = FeatureState("not-started")
    public static let inProgress = FeatureState("in-progress")
    public static let shipped = FeatureState("shipped")
    public static let abandoned = FeatureState("abandoned")
}

/// One feature (`features.list`, `features.get`, `features.upsert`).
public struct Feature: Sendable, Hashable, Codable, Identifiable {
    public var fid: String
    public var state: FeatureState?
    public var title: String?
    public var repo: String?
    public var notes: String?
    public var links: [String]?
    public var created: DroverTimestamp?
    public var updated: DroverTimestamp?
    /// The truth-file event an upsert recorded.
    public var event: String?
    public var id: String { fid }

    public init(fid: String, state: FeatureState? = nil, title: String? = nil, repo: String? = nil, notes: String? = nil, links: [String]? = nil, created: DroverTimestamp? = nil, updated: DroverTimestamp? = nil, event: String? = nil) {
        self.fid = fid; self.state = state; self.title = title; self.repo = repo; self.notes = notes; self.links = links; self.created = created; self.updated = updated; self.event = event
    }

    /// The marker of a decision only the owner can make (title prefix `needs-owner:`).
    public static let needsOwnerPrefix = "needs-owner:"
    public var needsOwner: Bool { title?.hasPrefix(Self.needsOwnerPrefix) ?? false }
}

/// `features.list` result.
public struct FeatureList: Sendable, Hashable, Codable {
    public var features: [Feature]
    /// Every feature in the truth file.
    public var total: Int?
    /// How many matched before `limit`.
    public var matched: Int?
    public init(features: [Feature], total: Int? = nil, matched: Int? = nil) { self.features = features; self.total = total; self.matched = matched }
}

/// `features.list` filters. Empty: every feature, newest update first.
public struct FeatureQuery: Sendable, Hashable {
    public var fid: String?
    public var state: FeatureState?
    public var repo: String?
    /// "needs-owner:" finds the decisions waiting on the owner.
    public var titlePrefix: String?
    /// Words in fid, title, repo, notes or links.
    public var q: String?
    public var limit: Int?
    public var compact: Bool?

    public init(fid: String? = nil, state: FeatureState? = nil, repo: String? = nil, titlePrefix: String? = nil, q: String? = nil, limit: Int? = nil, compact: Bool? = nil) {
        self.fid = fid; self.state = state; self.repo = repo; self.titlePrefix = titlePrefix; self.q = q; self.limit = limit; self.compact = compact
    }

    /// The decisions waiting on the owner.
    public static var needsOwner: FeatureQuery { FeatureQuery(state: .inProgress, titlePrefix: Feature.needsOwnerPrefix) }

    public var arguments: [String: JSONValue] {
        var a: [String: JSONValue] = [:]
        if let fid, !fid.isEmpty { a["fid"] = .string(fid) }
        if let state { a["state"] = .string(state.rawValue) }
        if let repo, !repo.isEmpty { a["repo"] = .string(repo) }
        if let titlePrefix, !titlePrefix.isEmpty { a["titlePrefix"] = .string(titlePrefix) }
        if let q, !q.isEmpty { a["q"] = .string(q) }
        if let limit { a["limit"] = .number(Double(limit)) }
        if let compact { a["compact"] = .bool(compact) }
        return a
    }
}

/// `features.upsert` arguments. `fid` nil creates a feature. `notes` replaces the notes; `appendNotes` adds a line under
/// them, and `addLinks` joins the links already there, so neither needs the feature read first.
public struct FeatureUpsert: Sendable, Hashable {
    public var fid: String?
    public var state: FeatureState?
    public var title: String?
    public var repo: String?
    public var notes: String?
    public var appendNotes: String?
    public var addLinks: [String]?

    public init(fid: String? = nil, state: FeatureState? = nil, title: String? = nil, repo: String? = nil, notes: String? = nil, appendNotes: String? = nil, addLinks: [String]? = nil) {
        self.fid = fid; self.state = state; self.title = title; self.repo = repo; self.notes = notes; self.appendNotes = appendNotes; self.addLinks = addLinks
    }

    public func arguments(actor: String) -> [String: JSONValue] {
        var a: [String: JSONValue] = ["actor": .string(actor)]
        if let fid, !fid.isEmpty { a["fid"] = .string(fid) }
        if let state { a["state"] = .string(state.rawValue) }
        if let title { a["title"] = .string(title) }
        if let repo { a["repo"] = .string(repo) }
        if let notes { a["notes"] = .string(notes) }
        if let appendNotes, !appendNotes.isEmpty { a["appendNotes"] = .string(appendNotes) }
        if let addLinks, !addLinks.isEmpty { a["addLinks"] = .array(addLinks.map { .string($0) }) }
        return a
    }
}
