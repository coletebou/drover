import DroverKit
import Foundation
import Observation

/// What a waiting row shows about a key it pressed: in flight, then the outcome for a few seconds.
struct RowAnswerState: Sendable, Equatable {
    /// The key being sent.
    var pressing: String?
    var message: String?
    var isError = false
    /// The screen hash a key went to: the row keeps its buttons hidden until the dialog changes, so a summary
    /// that has not caught up yet cannot invite a second press on the same dialog.
    var answeredHash: String?
    var at: Date
}

/// The daemon's `warning` on a message just sent (a slash command typed into the inbox does not run), kept for the row
/// it was sent from and, once that row has left the list, shown above it.
/// A reply the agent refused because a dialog is on its screen: shown under the row it was sent from, with what it
/// asks, until a send from that row goes through or it is dismissed.
struct RowRefusal: Sendable, Equatable {
    /// The session's `answerKey` (host and id).
    var key: String
    var result: AgentSendResult
    var at: Date
}

struct MessageWarning: Sendable, Equatable {
    /// The session's `answerKey` (host and id).
    var key: String
    var text: String
    var at: Date
}

/// The menu bar's single source of truth: polls `native.summary` with the widget token and, when the main
/// token is present, holds SSE (`/api/stream?topics=summary,alerts,manager,turn`). A `summary` event is the
/// board itself, applied as is (no re-fetch); the poll stays as the fallback while the stream is down or
/// quiet. `manager` and `turn` events stream the manager's reply into `manager`.
@MainActor
@Observable
final class MenuBarStore {
    private(set) var summary: Summary?
    private(set) var connection: ConnectionState = .unconfigured
    private(set) var lastUpdated: Date?
    private(set) var lastError: DroverError?
    /// Set by a successful `muteAlerts`; local notifications are suppressed until then.
    private(set) var mutedUntil: Date?

    var badge: BadgeState { BadgeState(summary: summary, connection: connection) }

    /// Which session the owner opened on another surface (`focus`, CONTRACT "focus"): the popover is a companion, so it
    /// highlights and scrolls to it. nil until one arrives; an event from this app itself never lands here.
    private(set) var followedFocus: Focus?
    /// Bumped by every focus from elsewhere, so the same session opened again scrolls again.
    private(set) var focusTick = 0
    /// The manager's own word on the last sweep ("Sweep requested", "Sweep accepted by the manager", "Sweep failed: ...").
    private(set) var sweepNote: String?
    /// The notifications loop is being refused (401 on every token it has): "token rejected: pair again". nil while it works.
    private(set) var notificationsIssue: DroverError?
    /// When the message still waiting for its reply was sent (the popover's elapsed timer).
    private(set) var managerSentAt: Date?

    /// True when the main token is present, so replies and quick actions are allowed. Cached (read
    /// at init, `start()` and `reconfigure()`) so SwiftUI renders do not hit the Keychain.
    private(set) var canAct = false

    /// The last exchange with the manager, its reply streaming in.
    private(set) var manager = ManagerChat()
    /// False once the daemon answered "unknown op sessions.answer": rows then offer Open and Reply only.
    private(set) var answersSupported = true
    /// Per waiting item (`answerKey`): a key in flight or the outcome of the last press.
    private(set) var answerStates: [String: RowAnswerState] = [:]
    /// Approval requests being answered (request id -> the option pressed), so their buttons wait.
    private(set) var approvalPressing: [String: Int] = [:]
    /// What the last approval answer came to, above the waiting list for a few seconds: a decided or closed request
    /// leaves the list, so its row cannot say it.
    private(set) var approvalNotice: ApprovalNotice?
    /// Reviews of requests whose words may be shortened (request id -> the whole request, or how loading it went).
    private(set) var approvalReviews: [String: ApprovalReview] = [:]
    /// Requests answered here or closed elsewhere (id -> what the row says instead of its buttons), until the summary
    /// drops them: the daemon's board can lag an answer by seconds, and must not invite a second one meanwhile.
    private(set) var settledApprovals: [String: String] = [:]
    /// The warning the daemon gave on the last message sent from a row (see `messageWarning(for:)`).
    private(set) var lastMessageWarning: MessageWarning?
    /// The last reply an agent refused because a dialog is on its screen (see `refusal(for:)`).
    private(set) var lastRefusal: RowRefusal?
    /// False once the daemon answered "unknown op agents.send": replies then go through `sessions.message`, as before.
    private(set) var agentsSendSupported = true

    /// Waiting items that were not in the previous summary. Never fires for the first summary after
    /// `start()` or `reconfigure()` (that is a baseline, not news).
    @ObservationIgnored var onNewWaiting: (@MainActor ([WaitingItem]) -> Void)?

    /// New `native.notifications` items (oldest first). The first page after `start()` or
    /// `reconfigure()` only sets the cursor and does not fire. Long-polls with `wait`, widget token
    /// or main token, whichever is present (main preferred).
    @ObservationIgnored var onNotifications: (@MainActor ([NotificationItem]) -> Void)?

    /// Every summary whose content changed (ignoring `generatedAt`). Used to reload widgets.
    @ObservationIgnored var onSummaryChanged: (@MainActor (Summary) -> Void)?

    /// Every summary the app received, fetched or streamed, changed or not. Used to rewrite the widget
    /// cache, whose modification date is the fetch time (CONTRACT.md widget handoff).
    @ObservationIgnored var onSummaryFetched: (@MainActor (Summary) -> Void)?

    @ObservationIgnored private let preferences: @MainActor () -> MenuBarPreferences
    @ObservationIgnored private let tokens: any TokenProviding
    @ObservationIgnored private let transport: any HTTPTransport

    init(
        preferences: @escaping @MainActor () -> MenuBarPreferences,
        tokens: any TokenProviding,
        transport: any HTTPTransport
    ) {
        self.preferences = preferences
        self.tokens = tokens
        self.transport = transport
        self.canAct = tokens.token(.main) != nil
    }

    /// Sleep seam for the poll interval, debounce and backoff; tests replace it.
    @ObservationIgnored var sleep: @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    /// How long a row keeps the outcome of a press on show.
    @ObservationIgnored var answerMessageSeconds: Double = 8
    /// How long the outcome of an approval answer stays above the waiting list.
    @ObservationIgnored var approvalNoticeSeconds: Double = 10
    /// How long the daemon's warning about a message stays on show: it says what to do instead, so it outlasts a toast.
    @ObservationIgnored var messageWarningSeconds: Double = 30
    /// How long a refused reply stays under its row: long enough to answer the dialog and send it again.
    @ObservationIgnored var refusalSeconds: Double = 300
    /// How often a reply in flight is read from the transcript once the stream has gone quiet (`ManagerReplyPolicy`).
    @ObservationIgnored var managerCatchUpInterval: Duration = .seconds(ManagerReplyPolicy.pollInterval)
    /// How long a reply may go without a stream event before the transcript is read (`ManagerReplyPolicy.streamGrace`).
    @ObservationIgnored var managerStreamGrace: TimeInterval = ManagerReplyPolicy.streamGrace
    /// Sticky: the manager's host once a summary or the board named it. One read that leaves it out never clears it.
    @ObservationIgnored private var hostMemory = ManagerHostMemory()
    /// Wake, network and activation signals: coalescing and what to do (DroverKit).
    @ObservationIgnored private var lifecycleGate = LifecycleGate()
    @ObservationIgnored private var focusAnnounce: Task<Void, Never>?


    @ObservationIgnored private var tasks: [Task<Void, Never>] = []
    /// The stream and the notifications loop are replaceable (a wake from sleep restarts them), so they live apart.
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var notificationsTask: Task<Void, Never>?
    @ObservationIgnored private var debounceTask: Task<Void, Never>?
    @ObservationIgnored private var catchUpTask: Task<Void, Never>?
    @ObservationIgnored private var hasBaseline = false
    @ObservationIgnored private var sseLive = false
    /// The daemon ignored `topics` (it sent an event the menu bar did not ask for): it predates the light
    /// events, so the old refresh-on-event rules apply.
    @ObservationIgnored private var legacyStream = false
    /// When the stream last delivered a summary or a manager event (nil: not on this connection).
    @ObservationIgnored private var lastStreamSummaryAt: Date?
    @ObservationIgnored private var lastManagerEventAt: Date?
    /// The daemon's own host name (SSE `hello`), so its manager events match a `local` manager.
    @ObservationIgnored private var frontHost: String?
    @ObservationIgnored private var managerHistoryLoaded = false
    /// The manager's host as `native.board` names it, looked up once per connection when the summary names none
    /// (`.some(nil)`: the daemon's own machine).
    @ObservationIgnored private var boardManagerHost: String??
    /// Bumped by every manager send, so a late answer only touches the send it belongs to.
    @ObservationIgnored private var managerSendSeq = 0
    @ObservationIgnored private var notificationCursor: String?
    @ObservationIgnored private var notificationsBaselined = false
    /// Bumped by `stop()`; results of requests started under an older generation are dropped, so a
    /// response from the previous server or token can never overwrite the current state.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var configuredBaseURL: URL?

    /// Events that mean "the board may have changed" on a daemon from before the light events.
    private static let refreshEvents: Set<String> = ["mutation", "notify", "alerts", "fleet", "snapshot"]
    private static let topicSet = Set(AppIdentifiers.streamTopics + ["hello"])

    /// True while the stream is up (not merely polling).
    var isLive: Bool { connection == .live }

    /// Begin polling (and SSE when the main token is present). Idempotent.
    func start() {
        guard tasks.isEmpty else { return }
        let hasMain = tokens.token(.main) != nil
        canAct = hasMain
        let base = preferences().baseURL
        if base != configuredBaseURL {
            // Another server: its sessions are not this one's, so do not show or act on them.
            summary = nil
            lastUpdated = nil
            lastError = nil
            mutedUntil = nil
            manager = ManagerChat()
            answerStates = [:]
            approvalPressing = [:]
            approvalNotice = nil
            approvalReviews = [:]
            settledApprovals = [:]
            lastMessageWarning = nil
            answersSupported = true
            managerHistoryLoaded = false
            boardManagerHost = nil
            hostMemory.reset()
            followedFocus = nil
            sweepNote = nil
            notificationsIssue = nil
            managerSentAt = nil
            configuredBaseURL = base
        }
        guard base != nil, hasMain || tokens.token(.widget) != nil else {
            connection = .unconfigured
            return
        }
        connection = .connecting
        tasks.append(Task { [weak self] in await self?.pollLoop() })
        if hasMain { startStream() }
        startNotifications()
    }

    private func startStream() {
        streamTask?.cancel()
        streamTask = Task { [weak self] in await self?.streamLoop() }
    }

    private func startNotifications() {
        notificationsTask?.cancel()
        notificationsTask = Task { [weak self] in await self?.notificationsLoop() }
    }

    /// Cancel polling and SSE.
    func stop() {
        generation += 1
        tasks.forEach { $0.cancel() }
        tasks = []
        streamTask?.cancel(); streamTask = nil
        notificationsTask?.cancel(); notificationsTask = nil
        focusAnnounce?.cancel(); focusAnnounce = nil
        debounceTask?.cancel()
        debounceTask = nil
        catchUpTask?.cancel()
        catchUpTask = nil
        sseLive = false
        legacyStream = false
        lastStreamSummaryAt = nil
        lastManagerEventAt = nil
    }

    /// Preferences or tokens changed: tear down and start again with a fresh baseline.
    func reconfigure() {
        stop()
        hasBaseline = false
        notificationCursor = nil
        notificationsBaselined = false
        start()
    }

    // MARK: Freshness and lifecycle

    /// The connection label and its detail, by the one rule every client shares (DroverKit `DataFreshness`): "Live" only
    /// while the stream is open, the last request worked and the data is under a minute old; else "Reconnecting…",
    /// "Updated 2 min ago", or the error.
    func freshness(now: Date = Date()) -> DataFreshness {
        var unauthorized = connection == .unauthorized
        var requestError: String?
        if let e = lastError {
            if e == .unauthorized { unauthorized = true } else { requestError = e.userMessage }
        }
        // A stream is expected only with the main token; a widget-token menu bar polls and is live on a recent poll.
        return DataFreshness.evaluate(
            .init(configured: connection != .unconfigured, hasData: summary != nil, streamExpected: canAct, streamOpen: sseLive,
                  requestError: requestError, unauthorized: unauthorized, dataAsOf: lastUpdated),
            now: now)
    }

    /// Dim, say how old: the hosts that did not answer the last read (their rows and counts are the last known).
    func lastKnown(_ host: SummaryHost, now: Date = Date()) -> String? {
        guard host.isStale else { return nil }
        return HostFreshness.lastKnown(host: host.name, asOf: host.asOfDate, now: now)
    }

    /// The Mac went to sleep and woke, the network route changed, or the popover's app became active: reconnect the stream
    /// and refresh now instead of waiting out a backoff or a 60 s poll. `LifecycleGate` coalesces a burst into one.
    func lifecycle(_ signal: LifecycleSignal, now: Date = Date()) {
        guard !tasks.isEmpty else { return }
        let age = lastUpdated.map { now.timeIntervalSince($0) }
        perform(lifecycleGate.signal(signal, now: now, streamLive: sseLive, dataAge: age))
    }

    /// A network path update; `signature` changes when the route does (status and interfaces).
    func networkPath(_ signature: String, now: Date = Date()) {
        guard !tasks.isEmpty else { return }
        perform(lifecycleGate.networkPath(signature, now: now))
    }

    private func perform(_ action: LifecycleGate.Action?) {
        switch action {
        case .reconnectAndRefresh?:
            // A stream that looks open after a sleep may be dead, and a long poll may be hanging on a dead socket.
            if canAct { sseLive = false; startStream() }
            startNotifications()
            Task { [weak self] in await self?.refresh() }
        case .refreshOnly?:
            Task { [weak self] in await self?.refresh() }
        case nil:
            break
        }
    }

    // MARK: Focus (CONTRACT "focus": the popover is a companion surface)

    /// The owner opened `item` from here: tell the other surfaces (`focus.set`, source `menubar`). Best effort and held back
    /// a moment so a double click is one announcement.
    func announceFocus(id: String, host: String, name: String?) {
        guard canAct else { return }
        followedFocus = nil
        focusAnnounce?.cancel()
        focusAnnounce = Task { [weak self] in
            guard let self else { return }
            do { try await self.sleep(.milliseconds(300)) } catch { return }
            guard let client = try? self.mainClient() else { return }
            // An older daemon has no focus.set: not worth a word.
            try? await client.setFocus(id: id, host: host, name: name)
        }
    }

    /// The session the popover should highlight and scroll to now, by host and id (nil: none).
    func isFollowed(id: String, host: String) -> Bool {
        guard let f = followedFocus else { return false }
        return f.names(id: id, host: host.isEmpty ? nil : host)
    }

    /// Fetch `native.summary` now (popover opened, user pressed refresh).
    func refresh() async {
        guard isConfigured else {
            connection = .unconfigured
            return
        }
        let gen = generation
        do {
            let client = try makeClient()
            let kind: TokenKind = client.tokens.token(.widget) != nil ? .widget : .main
            let s = try await client.summary(token: kind)
            guard !Task.isCancelled, gen == generation else { return }
            apply(s)
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, gen == generation else { return }
            fail(DroverError.from(error))
        }
    }

    /// One send (`agents.send`, as every client sends) with the main token, then refresh; a daemon without it gets
    /// `sessions.message {id, text, actor, host}`, as before, and is not asked again. Returns what it came to (nil:
    /// nothing to send). A delivered reply's `warning` (a slash command typed into an inbox does not run) shows under
    /// its row (`messageWarning(for:)`); a refusal because a dialog is on its screen shows there too (`refusal(for:)`),
    /// and the typed text stays. `queue` and `force` (with `via: "pane"`) are the two ways past such a refusal.
    @discardableResult
    func reply(to item: WaitingItem, text: String, queue: Bool = false, force: Bool = false,
               via: String? = nil) async throws -> AgentSendResult? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let client = try mainClient()
        let gen = generation
        var sent: AgentSendResult?
        if agentsSendSupported {
            do {
                sent = try await client.sendToAgent(id: item.id, host: item.host, text: trimmed, queue: queue, force: force, via: via)
            } catch DroverError.server(let message) where AgentSend.isUnknownOp(message) {
                agentsSendSupported = false
            }
        }
        let result: AgentSendResult
        if let sent {
            result = sent
        } else {
            let warning = try await client.sendMessage(id: item.id, host: item.host, text: trimmed)
            result = AgentSend.fromMessage(queuedBehindTurn: false, warning: warning)
        }
        if gen == generation {
            if result.ok {
                setMessageWarning(result.warning, for: item)
                if lastRefusal?.key == item.answerKey { lastRefusal = nil }
            } else {
                lastRefusal = RowRefusal(key: item.answerKey, result: result, at: Date())
            }
        }
        await refresh()
        return result
    }

    /// The refusal to show under `item`'s row: the last reply sent from it that its agent refused, for a few minutes.
    func refusal(for item: WaitingItem, now: Date = Date()) -> AgentSendResult? {
        guard let r = lastRefusal, r.key == item.answerKey, now.timeIntervalSince(r.at) < refusalSeconds else { return nil }
        return r.result
    }

    func dismissRefusal() { lastRefusal = nil }

    private func setMessageWarning(_ text: String?, for item: WaitingItem) {
        guard let text else {
            if lastMessageWarning?.key == item.answerKey { lastMessageWarning = nil }
            return
        }
        let at = Date()
        lastMessageWarning = MessageWarning(key: item.answerKey, text: text, at: at)
        let seconds = messageWarningSeconds
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard let self, self.lastMessageWarning?.at == at else { return }
            self.lastMessageWarning = nil
        }
    }

    /// The warning to show under `item`'s row: what the daemon said about the last message sent from it.
    func messageWarning(for item: WaitingItem, now: Date = Date()) -> String? {
        guard let w = lastMessageWarning, w.key == item.answerKey, now.timeIntervalSince(w.at) < messageWarningSeconds else { return nil }
        return w.text
    }

    /// The warning of a message whose row has left the list (a reply moves the session on), shown above the list instead.
    func detachedMessageWarning(now: Date = Date()) -> String? {
        guard let w = lastMessageWarning, now.timeIntervalSince(w.at) < messageWarningSeconds else { return nil }
        let listed = Set((summary?.waiting ?? []).map(\.answerKey))
        return listed.contains(w.key) ? nil : w.text
    }

    func dismissMessageWarning() { lastMessageWarning = nil }

    /// `openclaw.sweep {}` with the main token, on the manager's host. Says "Sweep requested": only the request is done.
    /// The manager's own `sweep` events say when it accepted it or failed (`sweepNote`); "sweeping" is never claimed.
    func sweepManager() async throws {
        let client = try mainClient()
        let gen = generation
        let host = await managerHost(client)
        // The server or token changed while the host was looked up: the sweep was meant for the old one.
        guard gen == generation else { throw DroverError.transport("The server changed. Try again.") }
        try await client.sweep(host: host)
        if gen == generation { showSweepNote(SweepPhase.requested.wording(error: nil)) }
    }

    private func showSweepNote(_ text: String) {
        sweepNote = text
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(12))
            if self?.sweepNote == text { self?.sweepNote = nil }
        }
    }

    /// Who asked the manager question `q`; nil when it was the owner (the popover's "You"), by the generic actor or the
    /// name the latest summary gives.
    func asker(_ q: ManagerQuestion) -> String? {
        guard let who = q.askedBy, !AppIdentifiers.isOwner(who, owner: summary?.owner) else { return nil }
        return who
    }

    /// The `host` for manager ops, nil for the daemon's own machine. Sticky: the host a summary named once stays until the
    /// server changes, so one read that leaves it out never turns the manager into this machine's. A host never learned
    /// is asked of the board once per connection; if that fails nothing is cached and nil goes out (the daemon routes it).
    private func managerHost(_ client: DroverClient) async -> String? {
        if let sticky = hostMemory.host { return Self.opHost(sticky) }
        if let host = summary?.manager?.opHost { return host }
        if let known = boardManagerHost { return known }
        let gen = generation
        do {
            let found = try await client.managerHost()   // nil: the board says the manager is on this machine
            if gen == generation { boardManagerHost = .some(found) }
            return found
        } catch {
            return nil
        }
    }

    /// `local` and empty are the daemon's own machine, which ops name by leaving `host` out.
    private static func opHost(_ host: String) -> String? { host.isEmpty || host == "local" ? nil : host }

    /// `notify.mute {scope: "category", target, minutes, actor}` for each of `alertCategories`
    /// with the main token; on success sets `mutedUntil`.
    func muteAlerts(minutes: Int) async throws {
        let client = try mainClient()
        let gen = generation
        for category in Self.alertCategories {
            // The server or token changed mid-way: stop rather than finish against the old one.
            guard gen == generation else { throw CancellationError() }
            try await client.mute(category: category, minutes: minutes)
        }
        guard gen == generation else { return }
        mutedUntil = Date().addingTimeInterval(TimeInterval(minutes) * 60)
    }

    // MARK: Answers

    /// What the row for `item` offers: its keys, a reply box, or nothing (an older daemon).
    func answerPlan(for item: WaitingItem) -> AnswerPlan {
        guard answersSupported else { return item.answer == .reply ? .reply : .none }
        return AnswerModel.plan(for: item)
    }

    /// The press state to show on `item`'s row, if it is still current.
    func answerState(for item: WaitingItem, now: Date = Date()) -> RowAnswerState? {
        guard let st = answerStates[item.answerKey] else { return nil }
        if st.pressing != nil { return st }
        return now.timeIntervalSince(st.at) < answerMessageSeconds ? st : nil
    }

    /// True while the row should hold its buttons back: a key went to this very screen and the summary has not
    /// caught up with the answer yet.
    func isAwaitingScreen(_ item: WaitingItem, now: Date = Date()) -> Bool {
        guard let st = answerState(for: item, now: now), st.pressing == nil, !st.isError,
              let sent = st.answeredHash else { return false }
        return sent == item.hash
    }

    /// Press `key` on `item`'s dialog (a waiting row's button). Only keys the daemon listed are sent, with
    /// the screen hash the row showed; the outcome lands in `answerStates`.
    func answer(_ item: WaitingItem, key: String) async {
        let k = item.answerKey
        guard answerStates[k]?.pressing == nil else { return }
        guard answerPlan(for: item).buttons.contains(where: { $0.key == key }) else { return }
        answerStates[k] = RowAnswerState(pressing: key, at: Date())
        do {
            // A request its hook holds goes by its id; a screen dialog by its key and hash.
            let outcome: AnswerOutcome
            if let request = item.request?.id {
                outcome = try await answerRequest(id: item.id, host: item.host, request: request, choice: key)
            } else {
                outcome = try await answer(id: item.id, host: item.host, key: key, expect: item.hash)
            }
            finishAnswer(k, message: outcome.message, isError: !outcome.isSent, answeredHash: outcome.isSent ? item.hash : nil)
        } catch is CancellationError {
            answerStates[k] = nil
        } catch {
            finishAnswer(k, message: DroverError.from(error).userMessage, isError: true, answeredHash: nil)
        }
    }

    /// `sessions.answer` (rows and notification actions). Sent: the summary refreshes shortly (the stream
    /// usually brings it first). Refused: shown as is, and the summary refreshes now so the row shows the
    /// screen as it is. "unknown op": the daemon predates the op.
    func answer(id: String, host: String, key: String, expect: String?) async throws -> AnswerOutcome {
        // Never a key without the screen hash it was offered for: it could land on another dialog.
        guard let expect, !expect.isEmpty else { return .refused(reason: "there is no screen hash to check the dialog against; open the session") }
        let client = try mainClient()
        let gen = generation
        do {
            let result = try await client.answer(id: id, host: host, key: key, expect: expect)
            let outcome = AnswerOutcome(result, key: key)
            guard gen == generation else { return outcome }
            if outcome.isSent { scheduleDebouncedRefresh(after: .milliseconds(1500)) } else { await refresh() }
            return outcome
        } catch let e as DroverError where e.isUnknownOp("sessions.answer") {
            if gen == generation { answersSupported = false }
            return .unsupported
        }
    }

    /// A request by its id (a row's Allow, Deny or option). Sent: the summary refreshes shortly; refused (answered
    /// already, in the pane, gone, held by the delegate): shown as is, and the summary refreshes now.
    func answerRequest(id: String, host: String, request: String, choice: String) async throws -> AnswerOutcome {
        let client = try mainClient()
        let gen = generation
        let outcome = AnswerOutcome(try await client.answerRequest(id: id, host: host, request: request, choice: choice), key: choice)
        guard gen == generation else { return outcome }
        if outcome.isSent { scheduleDebouncedRefresh(after: .milliseconds(1500)) } else { await refresh() }
        return outcome
    }

    // MARK: Approvals

    /// What `item`'s row offers for its approval request: one click on words shown whole, else a review first.
    func approvalMode(for item: WaitingItem, now: Date = Date()) -> ApprovalRowMode? {
        guard let approval = item.approval else { return nil }
        if let settled = settledApprovals[approval.id] { return .closed(settled) }
        return ApprovalFormat.rowMode(summary: approval, review: approvalReviews[approval.id], host: item.host, canAct: canAct, now: now)
    }

    /// Load the whole request behind `item`'s row (`GET /api/approvals?id=`, main token) into `approvalReviews`.
    func reviewApproval(_ item: WaitingItem) async {
        guard let approval = item.approval, approvalReviews[approval.id] != .loading else { return }
        approvalReviews[approval.id] = .loading
        let gen = generation
        do {
            let client = try mainClient()
            let full = try await client.approval(id: approval.id)
            guard gen == generation else { return }
            approvalReviews[approval.id] = full.map(ApprovalReview.loaded) ?? .gone
        } catch is CancellationError {
            if gen == generation { approvalReviews[approval.id] = nil }
        } catch {
            guard gen == generation else { return }
            approvalReviews[approval.id] = .failed("Could not load the request: \(DroverError.from(error).userMessage)")
        }
    }

    /// Answer `item`'s approval request with option `choice` (a row's button): from the reviewed whole request when
    /// there is one, else from the row's own complete payload. The outcome lands in `approvalNotice`.
    func answerApproval(_ item: WaitingItem, choice: Int) async {
        guard case .answer(let approval)? = approvalMode(for: item), approvalPressing[approval.id] == nil,
              approval.options.contains(where: { $0.n == choice }) else { return }
        approvalPressing[approval.id] = choice
        let result: Result<ApprovalAnswerResult, Error>
        do {
            result = .success(try await answerApproval(id: approval.id, choice: choice))
        } catch is CancellationError {
            approvalPressing[approval.id] = nil
            return
        } catch {
            result = .failure(error)
        }
        approvalPressing[approval.id] = nil
        let o = ApprovalFormat.outcome(result, botName: item.botName)
        showApprovalNotice(o.text, isError: o.isError)
    }

    /// `POST /api/approvals/answer` with the main token (rows and notification actions), then a refresh: a decided or
    /// closed request leaves the list, or the bot's next request takes its place.
    func answerApproval(id: String, choice: Int) async throws -> ApprovalAnswerResult {
        let client = try mainClient()
        let gen = generation
        do {
            let result = try await client.answerApproval(id: id, choice: choice)
            if gen == generation {
                settledApprovals[id] = ApprovalFormat.settledText(result)
                await refresh()
            }
            return result
        } catch let e as DroverError {
            if gen == generation { await refresh() }
            throw e
        }
    }

    private func showApprovalNotice(_ text: String, isError: Bool) {
        let at = Date()
        approvalNotice = ApprovalNotice(text: text, isError: isError, at: at)
        let seconds = approvalNoticeSeconds
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard let self, self.approvalNotice?.at == at else { return }
            self.approvalNotice = nil
        }
    }

    func dismissApprovalNotice() { approvalNotice = nil }

    private func finishAnswer(_ key: String, message: String, isError: Bool, answeredHash: String?) {
        let at = Date()
        answerStates[key] = RowAnswerState(pressing: nil, message: message, isError: isError, answeredHash: answeredHash, at: at)
        let seconds = answerMessageSeconds
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            // Only this outcome: a newer press on the row keeps its own.
            guard let self, self.answerStates[key]?.at == at else { return }
            self.answerStates[key] = nil
        }
    }

    // MARK: Manager

    /// `sessions.message {id: "manager", text, wait: false}` on the manager's host. The reply streams in
    /// through `manager` events; without a stream the transcript is read until it lands.
    func askManager(_ text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !manager.sending else { return }
        let client: DroverClient
        do { client = try mainClient() } catch {
            manager.beginSend(trimmed)
            manager.sendFailed(DroverError.from(error).userMessage)
            return
        }
        let gen = generation
        managerSendSeq += 1
        let seq = managerSendSeq
        manager.beginSend(trimmed)
        managerSentAt = Date()
        let host = await managerHost(client)
        // The server or token changed while the host was looked up: this message was typed for the old one and
        // its client still points there. It is not sent.
        guard gen == generation else {
            if isCurrentSend(seq) { manager.sendFailed("The server changed before the message went out. Ask again.") }
            return
        }
        do {
            let r = try await client.messageManager(trimmed, host: host)
            guard gen == generation else {
                // It went out, then the configuration changed. With the same server the reply still arrives (the
                // new connection's stream or a transcript read finds it); never leave the box stuck sending.
                if isCurrentSend(seq) { manager.sending = false }
                return
            }
            manager.sent(r)
            if manager.reply?.inFlight == true { startManagerCatchUp() }
        } catch is CancellationError {
            if isCurrentSend(seq) { manager.sendFailed("Cancelled.") }
        } catch {
            if isCurrentSend(seq) { manager.sendFailed(DroverError.from(error).userMessage) }
        }
    }

    /// When the reply being waited for was asked; nil once it settled (the elapsed timer reads it).
    var managerWaitingSince: Date? { manager.busy ? managerSentAt : nil }

    /// The send `seq` is still the one on show (no reset by a server change, no newer send).
    private func isCurrentSend(_ seq: Int) -> Bool { seq == managerSendSeq && manager.sending }

    /// The last exchange from the manager's transcript, once per connection (the popover opened).
    func loadManagerHistory() async {
        guard canAct, !managerHistoryLoaded, manager.isEmpty, summary?.manager?.up == true else { return }
        managerHistoryLoaded = true
        let gen = generation
        guard let client = try? mainClient() else { return }
        let host = await managerHost(client)
        guard let page = try? await client.managerTranscript(host: host, limit: 12), gen == generation else { return }
        manager.seed(page.turns)
        if manager.reply?.inFlight == true { startManagerCatchUp() }
    }

    /// While a reply is due and the stream is not delivering it, read the transcript every 3 s once the stream has been quiet
    /// for 20 s (a pending reply carries the text so far). Stops when the reply settles, after 15 minutes, or on stop().
    private func startManagerCatchUp() {
        guard catchUpTask == nil else { return }
        let gen = generation
        catchUpTask = Task { [weak self] in
            let started = Date()
            while let self, !Task.isCancelled, gen == self.generation, self.manager.reply?.inFlight == true,
                  Date().timeIntervalSince(started) < 900 {
                do { try await self.sleep(self.managerCatchUpInterval) } catch { break }
                guard !Task.isCancelled, gen == self.generation, self.manager.reply?.inFlight == true else { break }
                // Streamed words arriving: leave it. Only a stream quiet for the grace (20 s) falls back to reading the transcript.
                if !ManagerReplyPolicy.shouldPoll(sentAt: self.managerSentAt ?? started, lastEventAt: self.lastManagerEventAt,
                                                  grace: self.managerStreamGrace) { continue }
                guard let client = try? self.mainClient() else { continue }
                let host = await self.managerHost(client)
                guard let page = try? await client.managerTranscript(host: host, limit: 12), gen == self.generation else { continue }
                self.manager.catchUp(page.turns)
            }
            if let self, gen == self.generation { self.catchUpTask = nil }
        }
    }

    // MARK: Internals

    private var isConfigured: Bool {
        preferences().baseURL != nil && (tokens.token(.main) != nil || tokens.token(.widget) != nil)
    }

    /// A client bound to the current base URL and a snapshot of the current tokens, so a request
    /// sequence can never pair one server with another server's token.
    private func makeClient() throws -> DroverClient {
        guard let base = preferences().baseURL else { throw DroverError.notConfigured }
        var snapshot: [TokenKind: String] = [:]
        for kind in TokenKind.allCases { snapshot[kind] = tokens.token(kind) }
        return DroverClient(baseURL: base, tokens: StaticTokens(snapshot), transport: transport)
    }

    private func mainClient() throws -> DroverClient {
        guard tokens.token(.main) != nil else { throw DroverError.missingToken(.main) }
        return try makeClient()
    }

    private func apply(_ s: Summary) {
        let previous = summary
        var changed = true
        if var p = previous {
            p.generatedAt = s.generatedAt
            changed = p != s
        }
        var fresh: [WaitingItem] = []
        if hasBaseline {
            // By host and id: the same session id on two machines is two sessions.
            let known = Set(previous?.waiting.map(\.answerKey) ?? [])
            fresh = s.waiting.filter { !known.contains($0.answerKey) }
        }
        hasBaseline = true
        summary = s
        lastUpdated = Date()
        lastError = nil
        // Sticky: a summary whose manager has no host (its host did not answer) keeps the last one.
        hostMemory.observe(s.manager?.host)
        connection = sseLive ? .live : .polling
        pruneAnswerStates(s)
        onSummaryFetched?(s)
        if changed { onSummaryChanged?(s) }
        if !fresh.isEmpty { onNewWaiting?(fresh) }
    }

    /// Outcomes for rows that are gone, and stale ones, are dropped; so are reviews of requests no longer listed.
    private func pruneAnswerStates(_ s: Summary) {
        if !approvalReviews.isEmpty || !settledApprovals.isEmpty {
            let listed = Set(s.waiting.compactMap { $0.approval?.id })
            approvalReviews = approvalReviews.filter { listed.contains($0.key) || $0.value == .loading }
            settledApprovals = settledApprovals.filter { listed.contains($0.key) }
        }
        guard !answerStates.isEmpty else { return }
        let live = Set(s.waiting.map(\.answerKey))
        let now = Date()
        answerStates = answerStates.filter { key, st in
            st.pressing != nil || (live.contains(key) && now.timeIntervalSince(st.at) < answerMessageSeconds)
        }
    }

    private func fail(_ error: DroverError) {
        lastError = error
        if case .unauthorized = error {
            connection = .unauthorized
        } else {
            connection = .offline(error.userMessage)
        }
    }

    private func pollLoop() async {
        while !Task.isCancelled {
            // While the stream is open the poll is a safety net that also confirms the data is current (a board that does
            // not change sends no event), so the age stays under the minute "Live" allows.
            let interval = sseLive && !legacyStream ? min(preferences().clampedPollSeconds, Self.liveSafetyPollSeconds) : preferences().clampedPollSeconds
            // While the stream delivers summaries, a tick right after one would only fetch the same board.
            let streamed = sseLive && !legacyStream && lastStreamSummaryAt.map { Date().timeIntervalSince($0) < Double(interval) } == true
            if !streamed { await refresh() }
            do { try await sleep(.seconds(interval)) } catch { return }
        }
    }

    private func streamLoop() async {
        let transport = self.transport
        let sleep = self.sleep
        guard let client = try? makeClient() else { return }
        let stream = EventStream(makeRequest: { try client.streamRequest(topics: AppIdentifiers.streamTopics) },
                                 transport: transport, sleep: sleep)
        for await update in stream.updates() {
            if Task.isCancelled { return }
            switch update {
            case .connected:
                sseLive = true
                legacyStream = false
                lastStreamSummaryAt = nil
                connection = .live
                await refresh()
                // Whatever streamed while the connection was down is in the transcript.
                if manager.reply?.inFlight == true { startManagerCatchUp() }
            case .event(let event):
                handle(event)
            case .disconnected:
                sseLive = false
                lastStreamSummaryAt = nil
                // Only downgrade live to polling; keep offline or unauthorized until a fetch succeeds.
                if connection == .live { connection = .polling }
                if manager.reply?.inFlight == true { startManagerCatchUp() }
            }
        }
    }

    /// One SSE event. Exposed for tests (the stream calls it on the main actor).
    func handle(_ event: SSEEvent) {
        let data = Data(event.data.utf8)
        switch event.event {
        case "hello":
            struct Hello: Decodable { var host: String?; var topics: [String]? }
            let hello = try? JSONDecoder().decode(Hello.self, from: data)
            frontHost = hello?.host
            // A daemon that honours topics echoes them; one from before sends everything.
            if hello?.topics == nil { legacyStream = true }
        case "summary":
            guard let s = try? JSONDecoder().decode(Summary.self, from: data) else { return }
            lastStreamSummaryAt = Date()
            apply(s)
        case "focus":
            // The session the owner opened on another surface. Our own announcement coming back is not news.
            guard let f = try? JSONDecoder().decode(Focus.self, from: data), !f.isFrom(.menubar) else { return }
            followedFocus = f
            focusTick &+= 1
        case "manager":
            // A sweep's progress shares the topic but not the shape (`type: "sweep"`, no reply phase).
            if let sweep = try? JSONDecoder().decode(SweepEvent.self, from: data) {
                if isManagerHost(sweep.host) { showSweepNote(sweep.wording) }
                return
            }
            guard let e = try? JSONDecoder().decode(ManagerStreamEvent.self, from: data), isManagerHost(e.host) else { return }
            lastManagerEventAt = Date()
            manager.apply(e)
        case "turn":
            guard let e = try? JSONDecoder().decode(TurnEvent.self, from: data), e.id == AppIdentifiers.managerID,
                  isManagerHost(e.host) else { return }
            lastManagerEventAt = Date()
            var turn = e.turn
            if turn.thread == nil { turn.thread = e.thread }
            manager.apply(turn: turn)
        default:
            if !Self.topicSet.contains(event.event) { legacyStream = true }
            if legacyStream, Self.refreshEvents.contains(event.event) { scheduleDebouncedRefresh() }
        }
    }

    /// Manager events name their host; they count when it is the manager's (the daemon's own machine when the
    /// summary names none).
    private func isManagerHost(_ host: String?) -> Bool {
        guard let host, !host.isEmpty else { return true }
        let isFront = host == "local" || host == frontHost
        guard let want = hostMemory.host.flatMap(Self.opHost) ?? summary?.manager?.opHost ?? boardManagerHost.flatMap({ $0 }) else { return isFront }
        return host == want || (isFront && want == frontHost)
    }

    private func scheduleDebouncedRefresh(after delay: Duration = .seconds(2)) {
        guard debounceTask == nil else { return }
        debounceTask = Task { [weak self] in
            guard let self else { return }
            do { try await self.sleep(delay) } catch { return }
            self.debounceTask = nil
            await self.refresh()
        }
    }

    /// `native.notifications` long poll. It survives a 401 (the tokens are read again every round, so a pairing that stores a
    /// new one is picked up, and the widget token is tried when the main one is refused), any transient error, and says
    /// "token rejected: pair again" (`notificationsIssue`) while every token it has is refused. It only stops with the
    /// connection (`stop()`).
    private func notificationsLoop() async {
        let gen = generation
        var backoff = 5
        while !Task.isCancelled, gen == generation {
            var refused = false
            var failed = false
            var served = false
            // Prefer the main token; the read-only widget token serves too. Read from the store every round.
            for kind in [TokenKind.main, .widget] where tokens.token(kind) != nil {
                do {
                    let client = try makeClient()
                    if !notificationsBaselined {
                        // Baseline: no long-poll wait, just learn the current cursor.
                        let page = try await client.notifications(since: notificationCursor, wait: nil, limit: 50, token: kind)
                        guard !Task.isCancelled, gen == generation else { return }
                        notificationCursor = page.cursor
                        notificationsBaselined = true
                    } else {
                        let page = try await client.notifications(since: notificationCursor, wait: 25, limit: 50, token: kind)
                        guard !Task.isCancelled, gen == generation else { return }
                        if let c = page.cursor { notificationCursor = c }
                        if !page.items.isEmpty { onNotifications?(page.items) }
                    }
                    served = true
                    break
                } catch {
                    if Task.isCancelled || error is CancellationError || gen != generation { return }
                    if DroverError.from(error) == .unauthorized { refused = true } else { failed = true; break }
                }
            }
            if served {
                backoff = 5
                if notificationsIssue != nil { notificationsIssue = nil }
                continue
            }
            // Every token refused: say so and keep trying, slowly (the daemon may have been given the token since).
            if refused && !failed { notificationsIssue = .unauthorized }
            do { try await sleep(.seconds(backoff)) } catch { return }
            backoff = min(backoff * 2, 60)
        }
    }

    /// How often the board is read while the stream is open: it keeps "data under a minute old" true when nothing changes.
    static let liveSafetyPollSeconds = 30

    /// The daemon's alert categories (ops-meta.js `notify.mute`).
    static let alertCategories = ["needs-you", "error", "resource", "held", "manager", "mr", "finished", "launch"]

    /// A store that never touches the network, for SwiftUI previews and tests.
    static func preview(
        _ summary: Summary? = .preview,
        connection: ConnectionState = .live,
        canAct: Bool = true,
        manager: ManagerChat = ManagerChat()
    ) -> MenuBarStore {
        let store = MenuBarStore(
            preferences: { .default },
            tokens: StaticTokens(canAct ? [.main: "preview"] : [.widget: "preview"]),
            transport: OfflineTransport())
        store.summary = summary
        store.connection = connection
        store.lastUpdated = summary == nil ? nil : Date()
        store.manager = manager
        return store
    }

    /// Previews and snapshots: a row's press outcome on show.
    func previewAnswerState(_ item: WaitingItem, _ state: RowAnswerState) {
        answerStates[item.answerKey] = state
    }
}

extension WaitingItem {
    /// Stable across summaries: one row per session per host.
    var answerKey: String { "\(host)\u{0}\(id)" }
}

/// A transport that always fails; previews never reach the network.
struct OfflineTransport: HTTPTransport {
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        throw DroverError.transport("Offline preview.")
    }
    func lines(for request: URLRequest) async throws -> (AsyncThrowingStream<String, Error>, HTTPURLResponse) {
        throw DroverError.transport("Offline preview.")
    }
}
