import Foundation

/// Every failure DroverKit surfaces. Messages never contain a token or request headers.
public enum DroverError: Error, Sendable, Equatable, LocalizedError {
    /// No base URL, or no token stored for the scope.
    case notConfigured
    /// 401: the token is wrong or missing.
    case unauthorized
    /// 403: e.g. the widget token on a main-scope op.
    case forbidden(String?)
    /// `{ ok:false, error }` or another non-2xx answer. `elsewhere`: where the board last saw the session that was not
    /// found (a cross-host hint; the message names it too).
    case server(status: Int, message: String?, elsewhere: [ElsewhereSession]? = nil)
    /// The body did not match the model (message names the op and the field).
    case decoding(String)
    /// The request never got an answer (URLError and friends).
    case transport(String)
    case cancelled

    public var errorDescription: String? {
        switch self {
        case .notConfigured: "Set the server address and token in Settings."
        case .unauthorized: "The server did not accept the token."
        case .forbidden(let m): m.map { "Not allowed: \($0)" } ?? "Not allowed with this token."
        case .server(let status, let m, let elsewhere): Self.serverText(status, m, elsewhere)
        case .decoding(let m): "Unexpected answer from the server (\(m))."
        case .transport(let m): "Could not reach the server: \(m)"
        case .cancelled: "Cancelled."
        }
    }

    /// The daemon predates the op ("unknown op ..."): fall back to what an older client does.
    public var isUnknownOp: Bool {
        if case .server(_, let m, _) = self { return (m ?? "").localizedCaseInsensitiveContains("unknown op") }
        return false
    }

    /// The daemon could not find the session (a window-only agent on an older daemon, a session that ended).
    public var isNotFound: Bool {
        if case .server(let status, let m, _) = self { return status == 404 || (m ?? "").localizedCaseInsensitiveContains("not found") }
        return false
    }

    /// The structured cross-host hint of a "session not found" error, if any.
    public var elsewhere: [ElsewhereSession] {
        if case .server(_, _, let e) = self { return e ?? [] }
        return []
    }

    /// The whole message, never cut: an `elsewhere` hint the daemon's text does not already carry is added.
    private static func serverText(_ status: Int, _ message: String?, _ elsewhere: [ElsewhereSession]?) -> String {
        var text = message.map { "Server error \(status): \($0)" } ?? "Server error \(status)."
        let missing = (elsewhere ?? []).filter { e in !(message ?? "").contains(e.route ?? e.host) }
        if !missing.isEmpty { text += " " + missing.map(\.hint).joined(separator: "; ") + "." }
        return text
    }
}
