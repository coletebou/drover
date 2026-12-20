import Foundation

/// `native.notifications`: alerts newer than a cursor, oldest first.
public struct NativeNotifications: Sendable, Hashable, Codable {
    /// Opaque; pass back as `since`.
    public var cursor: String?
    public var items: [NotificationItem]
    public init(cursor: String?, items: [NotificationItem]) { self.cursor = cursor; self.items = items }
}

public struct NotificationItem: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var at: DroverTimestamp
    public var kind: NotificationKind
    public var category: NotificationCategory?
    public var title: String
    public var body: String?
    public var sessionId: String?
    public var host: String?
    /// True for `notify.test` alerts.
    public var test: Bool?
    /// A dialog item: how to answer it from the notification (CONTRACT.md "Ops added 2026-10-20").
    public var answer: AnswerMode?
    public var dialog: DialogInfo?
    public var hash: String?
    public var keys: [String]?
    /// The session reports the dialog itself (a Hermes prompt): answer with sessions.answer only.
    public var reported: Bool?
    public var approval: ApprovalRequest?
    /// The request a needs-you item waits on, widget-sized: `{ id, kind, tool, summary }`.
    public var request: SessionRequest?

    public init(id: String, at: DroverTimestamp, kind: NotificationKind, category: NotificationCategory? = nil, title: String, body: String? = nil, sessionId: String? = nil, host: String? = nil, test: Bool? = nil, answer: AnswerMode? = nil, dialog: DialogInfo? = nil, hash: String? = nil, keys: [String]? = nil, reported: Bool? = nil, approval: ApprovalRequest? = nil, request: SessionRequest? = nil) {
        self.id = id; self.at = at; self.kind = kind; self.category = category; self.title = title; self.body = body; self.sessionId = sessionId; self.host = host; self.test = test
        self.answer = answer; self.dialog = dialog; self.hash = hash; self.keys = keys; self.reported = reported; self.approval = approval; self.request = request
    }

    private enum CodingKeys: String, CodingKey { case id, at, kind, category, title, body, sessionId, host, test, answer, dialog, hash, keys, reported, approval, request }
    /// Lenient on the newer fields: a malformed dialog or approval drops that field, never the item.
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        at = try c.decode(DroverTimestamp.self, forKey: .at)
        kind = try c.decode(NotificationKind.self, forKey: .kind)
        category = try c.decodeIfPresent(NotificationCategory.self, forKey: .category)
        title = try c.decode(String.self, forKey: .title)
        body = try c.decodeIfPresent(String.self, forKey: .body)
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
        host = try c.decodeIfPresent(String.self, forKey: .host)
        test = try c.decodeIfPresent(Bool.self, forKey: .test)
        answer = try? c.decodeIfPresent(AnswerMode.self, forKey: .answer)
        dialog = try? c.decodeIfPresent(DialogInfo.self, forKey: .dialog)
        hash = try? c.decodeIfPresent(String.self, forKey: .hash)
        keys = try? c.decodeIfPresent([String].self, forKey: .keys)
        reported = try? c.decodeIfPresent(Bool.self, forKey: .reported)
        approval = try? c.decodeIfPresent(ApprovalRequest.self, forKey: .approval)
        request = try? c.decodeIfPresent(SessionRequest.self, forKey: .request)
    }

    /// The request card for this item, when it carries one (an approval: allow and deny).
    public var requestCard: RequestCard? {
        ActivityModel.requestModel(ActivityRow(host: host, id: sessionId, request: request))
    }

    /// The category to file it under: the item's own, else one that fits its kind (older daemons send no category).
    public var effectiveCategory: NotificationCategory {
        if let category { return category }
        switch kind {
        case .decision, .question: return .needsYou
        case .finished: return .finished
        case .resource: return .resource
        case .mr: return .mr
        case .launch: return .launch
        case .manager: return .manager
        default: return .error
        }
    }
}
