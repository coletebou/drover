import Foundation
import Observation

/// Root state of the app: configuration, the cached board summary, the fleet's sessions,
/// navigation (tab and selection) and the live SSE subscription. One instance, injected with
/// `.environment(model)`. Feature screens own their own per-screen state (chat, manager, ...).
@MainActor
@Observable
final class AppModel {
    /// The tab bar follows the workspaces every client shares (docs/specs/2026-11-21-cohesion-overhaul.md): one Agents
    /// tab shows `board` (Agents › Lanes) or `sessions` (Agents › List), picked at its top; then Prompts, Manager,
    /// Settings. `board` and `sessions` stay separate values so deep links and `--mock-tab` keep their meaning.
    enum Tab: String, Hashable, CaseIterable { case board, sessions, prompts, manager, settings }

    enum Connection: Equatable {
        case unconfigured
        case connecting
        case online
        /// Only the widget token is configured: board works, actions need the main token.
        case readOnly
        case failed(String)
    }

    // Navigation
    var selectedTab: Tab = .board { didSet { if selectedTab == .board || selectedTab == .sessions { lastAgentsTab = selectedTab } } }
    /// The Agents view shown last (Lanes or List): tapping the Agents tab goes back to it.
    private(set) var lastAgentsTab: Tab = .board
    var boardSelection: SessionRef?
    var sessionsSelection: SessionRef?
    /// Daemon address from a `drover://pair?url=` link. Settings fills it in, pairs and clears it.
    var pendingPairURL: URL?

    // Data
    private(set) var summary: NativeSummary?
    private(set) var summaryError: String?
    private(set) var sessions: [SessionInfo] = []
    private(set) var sessionsError: String?
    private(set) var isRefreshing = false
    private(set) var connection: Connection = .unconfigured
    private(set) var lastRefresh: Date?
    /// Approval requests being answered (id -> the option pressed), so their buttons wait for the daemon.
    private(set) var answeringApprovals: [String: Int] = [:]
    /// What the last approval answer came to, shown above the waiting list until dismissed or replaced.
    private(set) var approvalNotice: ApprovalNotice?
    /// An approval request to review at once (its notification was tapped): the bot's detail loads it in full.
    var reviewApprovalID: String?
    /// Requests answered here or closed elsewhere (id -> what the card says instead of its buttons), until the board
    /// drops them: the daemon's board can lag an answer by seconds, and must not invite a second one meanwhile.
    private(set) var settledApprovals: [String: String] = [:]
    /// Dialogs being answered (session key `host/id` -> the key pressed), so their buttons wait for the daemon.
    private(set) var answeringDialogs: [String: String] = [:]
    /// What the last answer to each session's dialog came to (session key -> notice), shown on its row and detail
    /// until dismissed or replaced.
    private(set) var dialogNotices: [String: ApprovalNotice] = [:]

    /// The Prompts tab.
    let prompts = PromptsStore()

    // Configuration
    private(set) var api: any DroverAPI
    let vault: TokenVault
    let settings: SharedSettings
    private let isMock: Bool
    private var liveTask: Task<Void, Never>?
    /// Bumped on every start, so a task that ends late never clears the task that replaced it.
    private var liveGeneration = 0
    /// True while the scene is active, so a reconnect can resume the SSE subscription.
    private var liveWanted = false
    /// One request in flight per channel; a call made meanwhile waits for it and triggers one rerun,
    /// so bursts never pile up, never apply an older response last, and never starve each other.
    private let summaryFlight = SingleFlight()
    private let sessionsFlight = SingleFlight()
    /// Called (coalesced) when the stream reports new alerts; NotificationManager uses it to poll.
    var onAlertEvent: (@MainActor () -> Void)?

    init(api: (any DroverAPI)? = nil, vault: TokenVault = TokenVault(), settings: SharedSettings = SharedSettings()) {
        self.vault = vault
        self.settings = settings
        self.isMock = api != nil
        // A write interrupted by a crash leaves the revision odd forever: the app is the only writer, so heal it.
        if api == nil, settings.configRevision % 2 != 0 { settings.configRevision &+= 1 }
        self.api = api ?? AppModel.makeAPI(vault: vault, settings: settings) ?? UnconfiguredDroverAPI()
        self.summary = isMock ? nil : SummaryCache.load()
        self.connection = isMock || AppModel.makeAPI(vault: vault, settings: settings) != nil ? .connecting : .unconfigured
        prompts.app = self
    }

    /// The tab bar's selection: Lanes and List are one Agents tab (it reopens the one shown last).
    var tabBarSelection: Tab {
        get { selectedTab == .sessions ? .board : selectedTab }
        set { selectedTab = newValue == .board ? lastAgentsTab : newValue }
    }

    static func preview() -> AppModel { AppModel(api: MockDroverAPI(delay: .zero)) }

    /// A `--mock` launch (DroverApp): synthetic data, no Keychain, settings kept out of the App Group.
    /// `--mock-tab <tab>` and `--mock-session <id>` pick the first screen, for screenshots.
    static func mock(arguments: [String]) -> AppModel {
        let m = AppModel(api: MockDroverAPI(), vault: TokenVault(usesKeychain: false),
                         settings: SharedSettings(suiteName: "drover.mock"))
        func value(_ flag: String) -> String? {
            arguments.firstIndex(of: flag).flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil }
        }
        if let tab = value("--mock-tab").flatMap(Tab.init(rawValue:)) { m.selectedTab = tab }
        if let id = value("--mock-session") {
            m.open(MockDroverAPI.sessionsFixture.first { $0.id == id }?.ref ?? SessionRef(id: id), in: m.selectedTab)
        }
        return m
    }

    var isConfigured: Bool { connection != .unconfigured }
    var hasMainToken: Bool { isMock || (isConfigured && vault.has(.main)) }

    /// Builds a live client, preferring the main token, else the read-only widget token. The URL and the
    /// token are captured together, so a client built for one server never sends another server's token.
    nonisolated static func makeAPI(vault: TokenVault = TokenVault(), settings: SharedSettings = SharedSettings()) -> (any DroverAPI)? {
        // Sequence lock with `configure`: an odd or changed revision means a write was in progress, so the
        // URL and token might belong to different servers. Give up (callers retry on their next tick)
        // rather than ever send one server's token to another.
        let before = settings.configRevision
        guard before % 2 == 0,
              let url = settings.baseURL,
              let token = vault.read(.main).flatMap({ $0.isEmpty ? nil : $0 }) ?? vault.read(.widget).flatMap({ $0.isEmpty ? nil : $0 }),
              settings.configRevision == before
        else { return nil }
        return HTTPDroverAPI(baseURL: url, token: { token })
    }

    // MARK: configuration

    /// Saves the server address and what to do with each token (keep, store, delete), then reconnects.
    func configure(baseURL raw: String, mainToken: TokenVault.Change, widgetToken: TokenVault.Change) throws {
        guard let url = SharedSettings.normalizedURL(raw) else { throw DroverError.server("Enter a valid http or https address.") }
        settings.configRevision &+= 1  // odd: write in progress, makeAPI refuses to build
        do {
            settings.baseURL = url
            try vault.apply(mainToken, for: .main)
            try vault.apply(widgetToken, for: .widget)
        } catch {
            // Fail closed: after a partial write the stored tokens may belong to different servers, so
            // forget the address (no client can be built, nothing is sent anywhere) and leave the tokens
            // as they are. The user enters the address again.
            settings.baseURL = nil
            settings.configRevision &+= 1
            reconnect()
            throw DroverError.server("Saving failed (\(error.localizedDescription)). The server address was cleared so no token goes to the wrong server; enter it again.")
        }
        settings.configRevision &+= 1  // even: consistent again, before reconnect builds the client
        reconnect()
    }

    /// Rebuilds the client from stored settings and refreshes.
    func reconnect() {
        guard !isMock else { return }
        cancelLive()
        prompts.reset()
        if let api = AppModel.makeAPI(vault: vault, settings: settings) {
            self.api = api
            connection = .connecting
            Task {
                await refreshAll()
                // Re-read the foreground intent after the await: the scene may have gone to the background.
                if liveWanted { startLive() }
            }
        } else {
            api = UnconfiguredDroverAPI()
            connection = .unconfigured
            summary = nil
            sessions = []
        }
    }

    // MARK: refresh

    func refreshAll() async {
        await refreshSummary()
        await refreshSessions()
    }

    func refreshSummary() async {
        await summaryFlight.run { [weak self] in await self?.fetchSummary() }
    }

    private func fetchSummary() async {
        guard isConfigured else { return }
        isRefreshing = true
        defer { isRefreshing = false; lastRefresh = Date() }
        do {
            let s = try await api.summary()
            summary = s
            summaryError = nil
            if !settledApprovals.isEmpty {
                // Settled requests the board no longer lists are done with.
                let listed = Set(s.waiting.compactMap { $0.approval?.id })
                settledApprovals = settledApprovals.filter { listed.contains($0.key) }
            }
            if !isMock { SummaryCache.store(s) }
            connection = hasMainToken ? .online : .readOnly
        } catch where HTTPDroverAPI.isCancellation(error) {
            return
        } catch {
            summaryError = error.localizedDescription
            if case DroverError.unauthorized = error { connection = .failed(error.localizedDescription) }
            else if summary == nil { connection = .failed(error.localizedDescription) }
        }
    }

    /// Lists sessions on every host the summary says is up (plus local), in parallel.
    func refreshSessions() async {
        await sessionsFlight.run { [weak self] in await self?.fetchSessions() }
    }

    private func fetchSessions() async {
        guard isConfigured, hasMainToken else { sessions = []; return }
        let hosts = Set((summary?.hosts.filter(\.up).map(\.name) ?? []) + [localHostName])
        let api = self.api
        var merged: [SessionInfo] = []
        var errors: [String] = []
        await withTaskGroup(of: (String, Result<[SessionInfo], Error>).self) { group in
            for h in hosts {
                group.addTask {
                    do { return (h, .success(try await api.sessions(host: h == localHostName ? nil : h))) }
                    catch { return (h, .failure(error)) }
                }
            }
            for await (h, r) in group {
                switch r {
                case .success(let list): merged += list.map { var s = $0; s.host = h; return s }
                case .failure(let e): if !HTTPDroverAPI.isCancellation(e) { errors.append("\(h): \(e.localizedDescription)") }
                }
            }
        }
        sessions = merged.sorted { ($0.isLive ? 0 : 1, $0.title.lowercased()) < ($1.isLive ? 0 : 1, $1.title.lowercased()) }
        sessionsError = errors.isEmpty ? nil : errors.sorted().joined(separator: "\n")
    }

    /// The session on `ref`'s host. An id alone names a session only when no other host lists the same id.
    func session(for ref: SessionRef) -> SessionInfo? {
        if let exact = sessions.first(where: { $0.id == ref.id && $0.ref.displayHost == ref.displayHost }) { return exact }
        let sameID = sessions.filter { $0.id == ref.id }
        return sameID.count == 1 ? sameID[0] : nil
    }

    /// The waiting item of a Grok bot with an approval request, when the summary lists one for `ref`.
    func approvalItem(for ref: SessionRef) -> NativeSummary.WaitingItem? {
        summary?.waiting.first { $0.approval != nil && $0.id == ref.id && $0.ref.displayHost == ref.displayHost }
    }

    /// The waiting item of `ref` (a session on that host), whatever it waits for.
    func waitingItem(for ref: SessionRef) -> NativeSummary.WaitingItem? {
        summary?.waiting.first { $0.id == ref.id && $0.ref.displayHost == ref.displayHost }
    }

    /// The waiting item of `ref` whose dialog buttons answer it (`sessions.answer`), when the summary lists one.
    func dialogItem(for ref: SessionRef) -> NativeSummary.WaitingItem? {
        summary?.waiting.first { DialogAnswer.isAnswerable($0) && $0.id == ref.id && $0.ref.displayHost == ref.displayHost }
    }

    // MARK: dialogs

    /// Presses `key` on the dialog `item` shows (`sessions.answer`, with the dialog's `hash` as `expect`, on the item's
    /// host), says what came of it, and refreshes: a refusal (the screen changed) is a normal answer whose reason is
    /// shown. One press per session at a time. Never a message: that would type into the session's inbox.
    func answerDialog(_ item: NativeSummary.WaitingItem, key: String) async {
        let sessionKey = item.ref.key
        guard answeringDialogs[sessionKey] == nil else { return }
        answeringDialogs[sessionKey] = key
        let result: Result<SessionAnswerResult, Error>
        do {
            // A request its hook holds goes by its id; a screen dialog by its key and hash.
            if let r = item.request {
                result = .success(try await api.answerRequest(id: item.id, host: item.ref.hostArg, request: r.id, choice: key))
            } else {
                result = .success(try await api.answer(id: item.id, host: item.ref.hostArg, key: key, expect: item.hash))
            }
        }
        catch { result = .failure(error) }
        answeringDialogs[sessionKey] = nil
        let o = DialogAnswer.outcome(result, key: key, dialog: item.dialog)
        // The row that held the buttons goes with the answer, so the notice names the session itself.
        let notice = ApprovalNotice(text: "\(item.title): \(o.text)", isError: o.isError, isWarning: o.isWarning)
        dialogNotices[sessionKey] = notice
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(12))
            if self?.dialogNotices[sessionKey]?.id == notice.id { self?.dialogNotices[sessionKey] = nil }
        }
        await refreshAll()
    }

    func dismissDialogNotice(for ref: SessionRef) { dialogNotices[ref.key] = nil }
    func dismissDialogNotice(forKey key: String) { dialogNotices[key] = nil }

    // MARK: approvals

    /// Answers a Grok bot's approval request with `option` (`via` ios), says what came of it, and refreshes the board:
    /// the card goes, or the bot's next request takes its place. One press per request at a time.
    func answerApproval(_ approval: ApprovalRequest, option: ApprovalRequest.Option, botName: String?) async {
        guard answeringApprovals[approval.id] == nil else { return }
        answeringApprovals[approval.id] = option.n
        let result: Result<ApprovalAnswerResult, Error>
        do { result = .success(try await api.answerApproval(id: approval.id, choice: option.n, via: DroverIDs.actor)) }
        catch { result = .failure(error) }
        answeringApprovals[approval.id] = nil
        let o = ApprovalFormat.outcome(result, botName: botName)
        showApprovalNotice(ApprovalNotice(text: o.text, isError: o.isError, isWarning: o.isWarning))
        if case .success(let r) = result { settledApprovals[approval.id] = ApprovalFormat.settledText(r) }
        await refreshSummary()
    }

    func dismissApprovalNotice() { approvalNotice = nil }

    /// The full request behind a card whose words may be shortened (`GET /api/approvals?id=`, main token). nil: this
    /// daemon keeps no such request any more.
    func reviewApproval(id: String) async throws -> ApprovalRequest? { try await api.approval(id: id) }

    private func showApprovalNotice(_ notice: ApprovalNotice) {
        approvalNotice = notice
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(12))
            if self?.approvalNotice?.id == notice.id { self?.approvalNotice = nil }
        }
    }

    /// The board state of a session, from the summary when it is listed there.
    /// Keyed by host and id: two hosts can list the same session id, and one's state is not the other's.
    func boardState(for ref: SessionRef) -> BoardState {
        if summary?.waiting.contains(where: { $0.id == ref.id && $0.ref.displayHost == ref.displayHost }) == true { return .waiting }
        if summary?.working.contains(where: { $0.id == ref.id && $0.ref.displayHost == ref.displayHost }) == true { return .working }
        let s = session(for: ref)
        return BoardState(status: s?.status, engine: s?.engine ?? .unknown)
    }

    // MARK: navigation

    /// Opens a session from a deep link, a notification or a board card.
    func open(_ ref: SessionRef, in tab: Tab = .sessions) {
        if ref.id == SessionRef.manager.id { selectedTab = .manager; return }
        selectedTab = tab
        switch tab {
        case .board: boardSelection = ref
        default: sessionsSelection = ref
        }
    }

    /// Handles `drover://session/<id>?host=<h>`, `drover://board`, `drover://prompts`, `drover://manager`, `drover://settings`,
    /// `drover://pair?url=<base URL>`.
    @discardableResult
    func handle(url: URL) -> Bool {
        guard let route = DeepLink(url: url) else { return false }
        switch route {
        case .board: selectedTab = .board
        case .prompts: selectedTab = .prompts
        case .manager: selectedTab = .manager
        case .settings: selectedTab = .settings
        case .session(let ref): open(ref)
        case .pair(let base):
            pendingPairURL = base
            selectedTab = .settings
        }
        return true
    }

    // MARK: live updates (foreground only)

    /// Subscribes to `/api/stream` and refreshes on relevant events, reconnecting with backoff (`LiveBackoff`: the delay
    /// resets only after a stream stayed open a while, so a daemon that accepts and drops cannot be hammered).
    /// Throttled, not debounced (a stream of `turn` events must not starve the refresh): at most one
    /// summary refresh per 0.8 s, one session list refresh per 3 s, one alert poll per 1 s. A stream that opens again
    /// after a drop refreshes everything at once, since events in the gap were missed.
    func startLive() {
        liveWanted = true
        guard liveTask == nil, isConfigured, hasMainToken, !isMock else { return }
        liveGeneration &+= 1
        let generation = liveGeneration
        liveTask = Task { [weak self] in
            // However it ends (rejected token, model gone, cancelled), a later startLive() must be able to run again:
            // but never clear a task that replaced this one.
            defer { if let self, self.liveGeneration == generation { self.liveTask = nil } }
            var backoff = LiveBackoff()
            var throttle = LiveThrottle()
            var hadStream = false
            let clock = ContinuousClock()
            while !Task.isCancelled {
                guard let api = self?.api else { return }
                var openedAt: ContinuousClock.Instant?
                do {
                    for try await ev in api.events() {
                        if openedAt == nil {
                            // The first event of a stream says it is open (the daemon sends `hello` at once).
                            openedAt = clock.now
                            if hadStream {
                                Task { [weak self] in
                                    await self?.refreshAll()
                                    self?.onAlertEvent?()
                                }
                            }
                            hadStream = true
                        }
                        let kind = LiveEventKind(name: ev.name)
                        if kind == .ignore { continue }
                        let now = ContinuousClock.now
                        if throttle.claim(.summary, at: now, window: .milliseconds(800)) {
                            Task { [weak self] in
                                try? await Task.sleep(for: .milliseconds(800))
                                await self?.refreshSummary()
                            }
                        }
                        if kind == .board, throttle.claim(.sessions, at: now, window: .seconds(3)) {
                            Task { [weak self] in
                                try? await Task.sleep(for: .seconds(3))
                                await self?.refreshSessions()
                            }
                        }
                        if kind == .alerts, throttle.claim(.alerts, at: now, window: .seconds(1)) {
                            Task { [weak self] in
                                try? await Task.sleep(for: .seconds(1))
                                self?.onAlertEvent?()
                            }
                        }
                    }
                } catch {
                    if case DroverError.unauthorized = error { return }
                    if case DroverError.forbidden = error { return }
                }
                if Task.isCancelled { return }
                let open = openedAt.map { clock.now - $0 } ?? .zero
                try? await Task.sleep(for: .seconds(backoff.delayAfterStream(openFor: open)))
            }
        }
    }

    /// Stops the subscription (scene left the foreground).
    func stopLive() {
        liveWanted = false
        cancelLive()
    }

    /// Cancels the subscription without changing the foreground intent (used by reconnect).
    private func cancelLive() {
        liveTask?.cancel()
        liveTask = nil
    }
}

/// The wait before the live stream reconnects: 1 s, doubling to 60 s, and back to 1 s only after a stream stayed open
/// for `healthyAfter`. Resetting on the first event (as the app did) let a daemon that sends `hello` and drops be
/// retried every second forever.
struct LiveBackoff: Sendable, Equatable {
    static let healthyAfter: Duration = .seconds(10)
    static let first: Double = 1
    static let ceiling: Double = 60

    private(set) var next: Double = LiveBackoff.first

    /// The seconds to wait before the next connection, given how long the stream that just ended stayed open.
    mutating func delayAfterStream(openFor open: Duration) -> Double {
        if open >= Self.healthyAfter { next = Self.first }
        let wait = next
        next = min(next * 2, Self.ceiling)
        return wait
    }
}

/// One pending refresh per channel per window.
struct LiveThrottle {
    enum Channel: Hashable { case summary, sessions, alerts }
    private var due: [Channel: ContinuousClock.Instant] = [:]

    /// True when nothing is scheduled for `channel` (the caller schedules it to run after `window`).
    mutating func claim(_ channel: Channel, at now: ContinuousClock.Instant, window: Duration) -> Bool {
        if let d = due[channel], now < d { return false }
        due[channel] = now + window
        return true
    }
}

/// How the app reacts to an SSE event name (unknown names are ignored).
enum LiveEventKind: Equatable {
    /// Sessions changed: refresh the summary and the session list.
    case board
    /// The board's summary was recomputed (`summary` events carry `native.summary`'s result): refresh the summary. It is
    /// read again, not applied from the event, so the answer fields it needs are exactly what the op sends this client.
    case summary
    case alerts, ignore
    init(name: String) {
        switch name {
        case "mutation", "snapshot", "fleet", "turn", "headless", "codex", "board": self = .board
        case "summary": self = .summary
        case "notify", "alerts": self = .alerts
        default: self = .ignore
        }
    }
}

/// Parsed `drover://` deep links (CONTRACT.md "Apple identifiers").
enum DeepLink: Equatable {
    case board, prompts, manager, settings
    case session(SessionRef)
    /// `drover://pair?url=<percent-encoded base URL>`: Settings with the address filled in, pairing.
    case pair(URL)

    init?(url: URL) {
        guard url.scheme?.lowercased() == DroverIDs.urlScheme else { return nil }
        let host = url.host()?.lowercased() ?? ""
        // Split the still-encoded path, then decode each part: `pathComponents` decodes first, so an id with an encoded
        // slash (`a%2Fb`, as widget links encode any id) would be cut at it.
        let encodedPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? ""
        let parts = encodedPath.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        switch host {
        case "board", "": self = .board
        case "prompts": self = .prompts
        case "manager": self = .manager
        case "settings": self = .settings
        case "session":
            guard let id = parts.first?.removingPercentEncoding, !id.isEmpty else { return nil }
            let h = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "host" }?.value
            self = .session(SessionRef(id: id, host: h))
        case "pair":
            guard let base = Self.pairAddress(url) else { return nil }
            self = .pair(base)
        default: return nil
        }
    }

    /// The daemon address of a pair link. Exactly one parameter, `url`, holding an http or https URL with no
    /// credentials, query or fragment: a link can never bring a token along, not even one the app would ignore.
    static func pairAddress(_ link: URL) -> URL? {
        guard let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems, items.count == 1,
              items[0].name == "url", let raw = items[0].value?.trimmingCharacters(in: .whitespacesAndNewlines),
              let c = URLComponents(string: raw), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https",
              c.host?.isEmpty == false, c.user == nil, c.password == nil, c.query == nil, c.fragment == nil
        else { return nil }
        return SharedSettings.normalizedURL(raw)
    }
}
