import AppKit
import DroverKit
import Foundation
import Network
import Observation
import SwiftUI

/// What the sidebar shows, grouped by the workspaces every client shares (docs/specs/2026-11-21-cohesion-overhaul.md):
/// Manager; Agents (`.all` is its List, `.lane` its Lanes); Prompts; Fleet (`.host`). `.manager` keeps the whole board
/// and puts the manager in the detail column; `.prompts` puts the prompt list and a prompt in those columns instead.
enum SidebarItem: Hashable, Sendable {
    case all
    case lane(Lane)
    case host(String)
    case manager
    case prompts
}

/// The session's views (one session, one conversation): Chat (the composer), Terminal (the live pane: the only place for
/// raw keys and pasting), Info.
enum DetailTab: String, CaseIterable, Identifiable, Sendable {
    case chat, terminal, info
    var id: String { rawValue }
    var title: String {
        switch self {
        case .chat: "Chat"
        case .terminal: "Terminal"
        case .info: "Info"
        }
    }
    /// `screen` was this tab's name until 2026-12 (dev hooks and saved state may still say it).
    init?(name: String) {
        if name == "screen" { self = .terminal } else if let t = DetailTab(rawValue: name) { self = t } else { return nil }
    }
}

/// A short message at the bottom of the window ("demo-build: picked 1").
struct Toast: Equatable, Identifiable {
    enum Kind { case info, error }
    let id = UUID()
    var text: String
    var kind: Kind
}

/// Single source of UI state. Main actor; views read it via `@Environment(AppModel.self)`.
@Observable @MainActor
final class AppModel {
    private(set) var service: any DroverService
    let settings: AppSettings
    let tokens: TokenStore
    /// Keychain account `widget`, the read-only token of the widgets and the menu bar. Pairing writes it.
    let widgetTokens: TokenStore
    /// Pairing with the daemon: Settings > Connection, the board's empty state, and launch without a token.
    let pairing: PairingController
    /// Bumped when pairing stored new tokens, so Settings' token rows read the Keychain again.
    private(set) var tokenRevision = 0
    /// A `drover://pair?url=` link's daemon, shown in the main window's pairing sheet until done or cancelled.
    var pairLink: URL?

    // Board
    private(set) var board: BoardSnapshot = .empty
    private(set) var connection: ConnectionState = .notConfigured
    private(set) var isRefreshing = false
    var lastError: String?
    /// Bumped when the stream (re)connects: open chats catch up, the manager re-reads its thread.
    private(set) var resyncTick = 0
    /// The daemon's own short host name (`hello`), for matching events that name it instead of "local".
    private(set) var daemonHost: String?
    /// The daemon said it honours `?topics=` (so `board` events come).
    @ObservationIgnored private var daemonSendsBoard = false
    /// When the board on screen was last read or pushed by the daemon (the age the connection label shows).
    private(set) var dataAsOf: Date?
    /// The last request's failure, nil once a request succeeds again (`lastError` is the same text for the banner).
    private(set) var requestError: String?
    /// The stream is open right now (not merely expected).
    private(set) var streamOpen = false
    /// Which session the owner last opened on another surface, until dismissed (the "Opened in <source>" strip).
    private(set) var remoteFocus: Focus?
    /// Wake, network and activation signals: coalescing and what to do (DroverKit).
    @ObservationIgnored private var lifecycleGate = LifecycleGate()
    @ObservationIgnored private var lifecycleObservers: [NSObjectProtocol] = []
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    /// Sticky across failed reads: the manager's host once known (`ManagerHostMemory`).
    @ObservationIgnored private var managerHostMemory = ManagerHostMemory()

    // Selection and navigation
    var sidebarSelection: SidebarItem = .all
    var selectedSessionKey: String?
    var detailTab: DetailTab = .chat
    var isPaletteOpen = false
    /// Bump to ask the composer to take keyboard focus (the `r` shortcut, notification Reply).
    private(set) var composerFocusRequest = 0
    /// Text to prefill into the composer on the next focus request (e.g. from a notification).
    var composerDraft: [String: String] = [:]

    // Dialog answers
    /// Session key -> the key being pressed.
    private(set) var answering: [String: String] = [:]
    /// Session key -> what the last press left to say (a refusal, or that the dialog moved on).
    var answerNotice: [String: AnswerNote] = [:]
    /// Session key -> a direct reading of its screen, newer than the board (LiveDialogs.swift).
    var liveDialogs: [String: LiveDialog] = [:]
    /// Session key -> its card's open "Type something" field, and the question it answers (FreeTextField).
    var typingAnswer: [String: FreeTextField] = [:]
    /// Approval request id -> its review: the whole request behind a card whose words may be shortened.
    private(set) var approvalReviews: [String: ApprovalReview] = [:]
    /// Requests answered here or closed elsewhere (id -> what the card says instead of its buttons), until the board
    /// drops them: the daemon's board can lag an answer by seconds, and must not invite a second one meanwhile.
    private(set) var settledApprovals: [String: String] = [:]
    private(set) var toast: Toast?
    /// Bumped after a key press so Terminal captures again at once.
    private(set) var screenPoke = 0

    // One session (CONTRACT "One session")
    /// Requests answered here or gone (request id -> what the card says instead of its buttons), until the board and the
    /// activity stream stop showing them: a second answer must not be invited meanwhile.
    private(set) var settledRequests: [String: String] = [:]
    /// Session key -> the request a send ran into (`refused: "request"`), shown before the board or an `activity` event
    /// carries it.
    private(set) var refusedRequests: [String: SessionRequest] = [:]
    /// Session key -> how its last send went (the receipt under the sent turn).
    private(set) var receipts: [String: SentReceipt] = [:]
    /// Session keys being stopped.
    private(set) var stopping: Set<String> = []
    /// Sessions whose turn finished since the owner last opened them ("done", per client), as the tracker says.
    private(set) var doneKeys: Set<String> = []
    @ObservationIgnored private var doneTracker = DoneTracker()
    @ObservationIgnored private let doneDefaults: UserDefaults?
    /// Text the composer handed to Terminal's paste field ("Open in Terminal" after a warning).
    var terminalDraft: [String: String] = [:]
    /// The main window is on screen (Screen polls only then).
    var isMainWindowVisible = true

    let manager: ManagerModel
    /// The Prompts screen (`SidebarItem.prompts`).
    let prompts: PromptsModel

    @ObservationIgnored let notifications: NotificationCoordinator
    /// The server URL the current `service` was built for (Settings text may already say something else).
    @ObservationIgnored private(set) var activeServerURL: String
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    /// Ignores state callbacks of a stream that was replaced (a wake or network change restarts it).
    @ObservationIgnored private var streamEpoch = 0
    @ObservationIgnored private var focusTask: Task<Void, Never>?
    @ObservationIgnored private var pendingRefresh: Task<Void, Never>?
    @ObservationIgnored private var toastTask: Task<Void, Never>?
    @ObservationIgnored private var lastRefreshAt = Date.distantPast
    @ObservationIgnored private var lastWidgetWrite = Date.distantPast
    /// Bumped by reconfigure(). Results and callbacks from an older service are dropped.
    @ObservationIgnored private(set) var generation = 0
    @ObservationIgnored private var refreshingGeneration: Int?
    @ObservationIgnored private var launchPairingChecked = false
    @ObservationIgnored private var chatCache: [String: ChatModel] = [:]
    @ObservationIgnored private var chatOrder: [String] = []
    /// Session keys whose transcript this app asked the daemon to follow.
    @ObservationIgnored private var followed: [String: (id: String, host: String)] = [:]

    init(settings: AppSettings, tokens: TokenStore, widgetTokens: TokenStore = KeychainTokenStore(account: "widget"),
         service: (any DroverService)? = nil, pairing: PairingController = PairingController(),
         managerDefaults: UserDefaults? = nil, doneDefaults: UserDefaults?? = nil) {
        // "Done" is kept in the App Group defaults (this app's own key); a harness (no bundle) keeps it in memory only.
        self.doneDefaults = doneDefaults ?? (Bundle.main.bundleIdentifier == nil ? nil : UserDefaults(suiteName: DroverIdentifiers.appGroup))
        self.settings = settings
        self.tokens = tokens
        self.widgetTokens = widgetTokens
        self.pairing = pairing
        self.service = service ?? LiveDroverService(baseURL: settings.serverURL, tokens: tokens)
        self.activeServerURL = settings.serverURL?.absoluteString ?? ""
        self.notifications = NotificationCoordinator()
        self.manager = ManagerModel(defaults: managerDefaults ?? .standard)
        self.prompts = PromptsModel()
        notifications.model = self
        manager.app = self
        prompts.app = self
        doneTracker = DoneTracker.load(self.doneDefaults, key: Self.doneKey)
        doneKeys = Set(doneTracker.done)
    }

    /// This app's App Group defaults key for "done" (each client keeps its own).
    static let doneKey = "drover.done.mac"

    // MARK: derived

    var selectedSession: SessionItem? {
        guard let key = selectedSessionKey else { return nil }
        return board.sessions.first { $0.key == key }
    }

    /// The manager is in the detail column (its sidebar entry, or its strip on the board).
    var showsManager: Bool { sidebarSelection == .manager || selectedSession?.isManager == true }

    var managerSession: SessionItem? {
        let host = board.manager.host
        return board.sessions.first { $0.isManager && (host == nil || $0.host == host) } ?? board.sessions.first(where: \.isManager)
    }

    /// The host to send manager ops to. Sticky: one read that fails or leaves the host out never clears it, and the app
    /// never falls back to the daemon's own machine for a manager that lives elsewhere. nil: not known yet (the daemon
    /// routes it, or says so); `local` means the daemon's own.
    var managerHost: String? { managerHostMemory.host ?? board.manager.host ?? managerSession?.host }

    /// Up, host unreachable (retrying) or down, from the last board read.
    var managerPresence: ManagerPresence { board.manager.presence }

    /// The connection label and its detail, by the one shared rule (DroverKit `DataFreshness`).
    func freshness(now: Date = Date()) -> DataFreshness {
        DataFreshness.evaluate(
            .init(configured: connection != .notConfigured, hasData: boardLoaded, streamExpected: true, streamOpen: streamOpen,
                  requestError: requestError, unauthorized: connection.isAuthFailure || requestError == DroverError.unauthorized.errorDescription,
                  dataAsOf: dataAsOf),
            now: now)
    }

    /// What the Dock badge, the sidebar and any "waiting" header say.
    var attentionCount: Int { board.attentionCount }

    var boardLoaded: Bool { board.generatedAt != .distantPast }

    /// Sessions the current sidebar selection shows, in board order (lane, then recency).
    var visibleSessions: [SessionItem] {
        board.sessions.filter { s in
            switch sidebarSelection {
            case .all, .manager, .prompts: true
            case .lane(let l): s.lane == l
            case .host(let h): s.host == h
            }
        }
    }

    func sessions(in lane: Lane) -> [SessionItem] { visibleSessions.filter { $0.lane == lane } }

    func session(forKey key: String) -> SessionItem? { board.sessions.first { $0.key == key } }

    /// The state to show for `s`: its state, or done (its turn finished since the owner last opened it).
    func shownState(_ s: SessionItem) -> SessionState {
        let st = s.state
        return st == .idle && doneKeys.contains(s.key) ? .done : st
    }

    /// The request card for `s`: the one the daemon holds for it, or the one a send ran into; none once answered here.
    func requestCard(for s: SessionItem) -> RequestCard? {
        let card = s.requestCard ?? refusedRequests[s.key].flatMap {
            ActivityModel.requestModel(ActivityRow(host: s.host, id: s.transcriptId, request: $0))
        }
        guard let card, settledRequests[card.id] == nil else { return nil }
        return card
    }

    /// The answer card for `s` shows: the screen (as last read, or as the board says) has a dialog that takes keys, or
    /// its "Type something" field is open.
    func showsAnswerCard(_ s: SessionItem) -> Bool { dialogState(s) != nil || typingAnswer[s.key] != nil }

    // MARK: lifecycle

    /// Start the event stream, the safety poll, and notifications. Idempotent.
    func start() {
        notifications.start()
        installLifecycleObservers()
        guard streamTask == nil else { return }
        startStream()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                // With `board` events the poll is only a safety net, and it also keeps the data age under the minute a
                // "Live" label allows when nothing changes; an older daemon's fleet.summary is polled.
                let every: Double = self?.usesBoardEvents == true ? 30 : 20
                try? await Task.sleep(for: .seconds(every))
            }
        }
    }

    private func startStream() {
        let gen = generation
        streamEpoch &+= 1
        let epoch = streamEpoch
        let stream = service.events { [weak self] state in
            Task { @MainActor in
                guard let self, self.generation == gen, self.streamEpoch == epoch else { return }
                self.connection = state
                self.streamOpen = state == .live
            }
        }
        streamTask = Task { [weak self] in
            for await event in stream {
                guard let self else { return }
                self.handle(event)
            }
        }
    }

    /// Drop the stream and any backoff wait, connect again, and read the board at once. What a wake from sleep, a network
    /// change and coming back to the app do (`LifecycleGate` decides which).
    func reconnectNow() {
        guard streamTask != nil else { return }
        streamTask?.cancel()
        streamOpen = false
        startStream()
        scheduleRefresh(after: 0)
    }

    /// A lifecycle signal: wake, network change or the app becoming active. Pure policy in DroverKit; this applies it.
    func lifecycle(_ signal: LifecycleSignal, now: Date = Date()) {
        guard streamTask != nil else { return }
        let action = lifecycleGate.signal(signal, now: now, streamLive: streamOpen, dataAge: dataAsOf.map { now.timeIntervalSince($0) })
        apply(lifecycle: action)
    }

    private func apply(lifecycle action: LifecycleGate.Action?) {
        switch action {
        case .reconnectAndRefresh?:
            reconnectNow()
            Task { await manager.refresh() }
        case .refreshOnly?: scheduleRefresh(after: 0)
        case nil: break
        }
    }

    private func installLifecycleObservers() {
        guard lifecycleObservers.isEmpty, pathMonitor == nil else { return }
        // A test harness has no run loop to deliver them to, and nothing to wake.
        guard Bundle.main.bundleIdentifier != nil else { return }
        let ws = NSWorkspace.shared.notificationCenter
        lifecycleObservers.append(ws.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.lifecycle(.wokeFromSleep) }
        })
        lifecycleObservers.append(NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.lifecycle(.becameActive) }
        })
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            // Status plus the interfaces it runs over: a change of either is a new route.
            let signature = "\(path.status)|" + path.availableInterfaces.map { "\($0.type)" }.joined(separator: ",")
            Task { @MainActor in
                self?.networkPath(signature)
            }
        }
        monitor.start(queue: DispatchQueue(label: "drover.path"))
        pathMonitor = monitor
    }

    /// A network path update (a route appeared, changed or left). Going offline reconnects too: the stream is dead.
    func networkPath(_ signature: String, now: Date = Date()) {
        guard streamTask != nil else { return }
        apply(lifecycle: lifecycleGate.networkPath(signature, now: now))
    }

    func stop() {
        streamTask?.cancel(); streamTask = nil
        streamOpen = false
        pollTask?.cancel(); pollTask = nil
        pendingRefresh?.cancel(); pendingRefresh = nil
    }

    /// Rebuild the service after the server URL or token changed, then restart streams.
    func reconfigure() {
        stop()
        generation &+= 1
        service = LiveDroverService(baseURL: settings.serverURL, tokens: tokens)
        activeServerURL = settings.serverURL?.absoluteString ?? ""
        board = .empty
        lastError = nil
        requestError = nil
        dataAsOf = nil
        remoteFocus = nil
        managerHostMemory.reset()
        followed = [:]
        chatCache = [:]; chatOrder = []
        approvalReviews = [:]
        settledApprovals = [:]
        settledRequests = [:]
        refusedRequests = [:]
        receipts = [:]
        manager.reset()
        prompts.reset()
        start()
        Task { await manager.refresh() }
    }

    func refresh() async {
        let gen = generation
        guard refreshingGeneration != gen else { return }
        refreshingGeneration = gen
        isRefreshing = true
        defer {
            if refreshingGeneration == gen { refreshingGeneration = nil; isRefreshing = false }
        }
        let service = self.service
        lastRefreshAt = Date()
        do {
            let snap = try await service.board()
            // A reconfigure happened while this was in flight: this is the old server's data.
            guard gen == generation else { return }
            apply(board: snap)
            lastError = nil
            requestError = nil
        } catch DroverError.notConfigured {
            guard gen == generation else { return }
            connection = .notConfigured
        } catch {
            guard gen == generation, !(error is CancellationError) else { return }
            // The board on screen stays (its host rows too): the label says it is old, not that it is gone.
            lastError = error.localizedDescription
            requestError = error.localizedDescription
        }
    }

    /// A new board (a read or a `board` event). Assigned only when something changed, so views do not redraw
    /// for a new `generatedAt` alone.
    func apply(board snap: BoardSnapshot) {
        let t0 = PerfLog.now()
        dataAsOf = Date()
        // Sticky: a read that leaves the manager's host out (its host did not answer) keeps the last one.
        managerHostMemory.observe(snap.manager.host ?? snap.sessions.first(where: \.isManager)?.host)
        if !snap.sameContent(as: board) {
            board = snap
            updateDockBadge()
            pruneLiveDialogs(snap)
            pruneRequests()
            if !approvalReviews.isEmpty || !settledApprovals.isEmpty {
                // Reviews and settled answers of requests the board no longer shows (decided, withdrawn, expired) go.
                let shown = Set(snap.sessions.compactMap { $0.approval?.id })
                approvalReviews = approvalReviews.filter { shown.contains($0.key) || $0.value == .loading }
                settledApprovals = settledApprovals.filter { shown.contains($0.key) }
            }
            #if !DROVER_DEV
            handOffToWidgets(snap)
            #endif
        }
        observeDone(snap.sessions)
        PerfLog.log("apply board", since: t0, "\(snap.sessions.count) sessions, source \(snap.source.rawValue)")
    }

    // MARK: one session: live activity, done, requests, Stop

    /// An `activity` event: the session's new state, moved to its lane at once, before the next board. A session the board
    /// does not show yet is left for the board.
    func apply(activity e: ActivityEvent) {
        let id = e.id
        guard let i = board.sessions.firstIndex(where: { ($0.id == id || $0.sessionId == id) && hostMatches(e.host, $0.host) }) else { return }
        var s = board.sessions[i]
        s.activity = e.activity
        let state = s.state
        if e.activity?.state.flatMap({ SessionState(rawValue: $0.rawValue) }) != nil {
            s.lane = Lane(state: state)
            if state == .needsYou {
                s.waitKind = s.activity?.request?.kind == .question ? .question : (s.waitKind ?? .decision)
                if s.requestCard != nil { s.answerMode = .request }
            } else {
                // The dialog the board last read is gone: nothing to press any more.
                s.waitKind = nil
                if s.answerMode == .request || s.answerMode == .keys { s.answerMode = nil }
                s.dialog = nil; s.keys = []; s.hash = nil; s.held = false
                if s.screen == .dialog { s.screen = state == .working ? .busy : .idle }
                refusedRequests[s.key] = nil
            }
        }
        guard s != board.sessions[i] else { return }
        board.sessions[i] = s
        if state != .needsYou { liveDialogs[s.key] = nil; typingAnswer[s.key] = nil }
        dataAsOf = Date()
        observeDone([s])
        updateDockBadge()
    }

    /// Feed the "done" tracker what arrived; publish only a real change (every board would redraw otherwise).
    private func observeDone(_ sessions: [SessionItem]) {
        let open = isMainWindowVisible ? selectedSessionKey : nil
        for s in sessions where !s.isManager { doneTracker.observe(s.key, s.state, focused: s.key == open) }
        let now = Set(doneTracker.done)
        if now != doneKeys {
            doneKeys = now
            doneTracker.save(doneDefaults, key: Self.doneKey)
        }
    }

    /// The owner opened `key`: it is no longer done.
    private func markSeen(_ key: String) {
        guard doneKeys.contains(key) else { return }
        doneTracker.seen(key)
        doneKeys.remove(key)
        doneTracker.save(doneDefaults, key: Self.doneKey)
    }

    /// Settled and refused requests the board no longer shows go.
    private func pruneRequests() {
        guard !settledRequests.isEmpty || !refusedRequests.isEmpty else { return }
        let shown = Set(board.sessions.compactMap { $0.activity?.request?.id })
        settledRequests = settledRequests.filter { shown.contains($0.key) }
        let waiting = Set(board.sessions.filter { $0.state == .needsYou }.map(\.key))
        refusedRequests = refusedRequests.filter { waiting.contains($0.key) }
    }

    /// A send ran into a request (`refused: "request"`): show its card until it is answered or gone.
    func noteRefusal(_ request: SessionRequest?, for s: SessionItem) {
        guard let request, request.isCard else { return }
        refusedRequests[s.key] = request
    }

    /// The receipt under `s`'s sent turn.
    func noteReceipt(_ r: Receipt, text: String, for s: SessionItem) {
        receipts[s.key] = SentReceipt(receipt: r, text: text, at: Date())
    }

    func clearReceipt(for s: SessionItem) { receipts[s.key] = nil }

    /// Answer `card` with `choice` (Allow, Deny, an option, the typed text, every question's answers): `sessions.answer` by
    /// its id, delivered through the hook (or keys after a screen check). The card goes at once; a refusal (answered
    /// already, elsewhere or in the pane) says so and drops it too.
    func answerRequest(_ s: SessionItem, _ card: RequestCard, _ choice: RequestChoice, message: String? = nil) async {
        guard answering[s.key] == nil, settledRequests[card.id] == nil else { return }
        let args: RequestAnswer
        do { args = try ActivityModel.requestAnswer(card, choice, message: message) }
        catch { answerNotice[s.key] = AnswerNote(text: error.localizedDescription, isError: true); return }
        answering[s.key] = "request:\(card.id)"
        answerNotice[s.key] = nil
        let service = self.service, gen = generation
        do {
            let r = try await service.answerRequest(args)
            answering[s.key] = nil
            guard gen == generation else { return }
            if r.ok {
                settledRequests[card.id] = Self.answeredText(card, args)
                refusedRequests[s.key] = nil
                show(Toast(text: "\(s.name): \(Self.answeredText(card, args))", kind: .info))
            } else {
                settledRequests[card.id] = "Not answered here: \(r.reason ?? "the request is gone")"
                refusedRequests[s.key] = nil
                show(Toast(text: "\(s.name): \(r.reason ?? "that request is gone")", kind: .info))
            }
        } catch {
            answering[s.key] = nil
            guard gen == generation else { return }
            answerNotice[s.key] = AnswerNote(text: error.localizedDescription, isError: true)
        }
        scheduleRefresh(after: 0.5)
    }

    /// "allowed", "denied", "answered Amber": what a request's answer did, in a few words.
    static func answeredText(_ card: RequestCard, _ a: RequestAnswer) -> String {
        if let d = a.decision { return d == "allow" ? "allowed" : d == "deny" ? "denied" : d }
        let labels = (a.answers ?? [:]).values.map { v -> String in
            switch v {
            case .label(let l): l
            case .labels(let ls): ls.joined(separator: ", ")
            }
        }
        return labels.isEmpty ? "answered" : "answered \(labels.sorted().joined(separator: "; "))"
    }

    /// Stop: end `s`'s running turn (`sessions.interrupt`, or Escape in its pane on an older daemon).
    func interrupt(_ s: SessionItem) async {
        guard !stopping.contains(s.key) else { return }
        stopping.insert(s.key)
        defer { stopping.remove(s.key) }
        do {
            _ = try await service.interrupt(s)
            show(Toast(text: "\(s.name): stopped", kind: .info))
        } catch {
            show(Toast(text: "\(s.name): not stopped. \(error.localizedDescription)", kind: .error))
        }
        screenPoke &+= 1
        scheduleRefresh(after: 0.7)
    }

    /// The Dock icon counts what needs you (`attention.count`, else the sessions waiting).
    private func updateDockBadge() {
        guard Bundle.main.bundleIdentifier != nil else { return }
        // The daemon's attention count when it sends one (waiting plus stalled); else the waiting lane, as before.
        let label = AttentionBadge.badgeLabel(board.attentionCount)
        if NSApp.dockTile.badgeLabel != label { NSApp.dockTile.badgeLabel = label }
    }

    #if !DROVER_DEV
    private func handOffToWidgets(_ snap: BoardSnapshot) {
        WidgetHandoff.hostsChanged(snap.hosts.map(\.name))
        if let json = snap.nativeSummaryJSON { WidgetHandoff.write(summaryJSON: json); return }
        // native.board boards carry no native.summary: fetch it for the widgets now and then.
        guard Date().timeIntervalSince(lastWidgetWrite) > 120, let live = service as? LiveDroverService else { return }
        lastWidgetWrite = Date()
        Task.detached { if let data = await live.nativeSummaryJSON() { WidgetHandoff.write(summaryJSON: data) } }
    }
    #endif

    /// Coalesce bursts into one refresh `after` seconds later, at most one every `minGap` seconds.
    func scheduleRefresh(after delay: Double = 1, minGap: Double = 0) {
        guard pendingRefresh == nil else { return }
        let wait = max(delay, minGap - Date().timeIntervalSince(lastRefreshAt))
        pendingRefresh = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            if Task.isCancelled { return }
            self?.pendingRefresh = nil
            await self?.refresh()
        }
    }

    /// `board` events keep the board current: refresh only when one does not come.
    private var usesBoardEvents: Bool { board.source == .board || daemonSendsBoard }

    private func handle(_ event: ServerEvent) {
        switch event {
        case .hello(let host, let topics):
            daemonHost = host
            daemonSendsBoard = topics
            scheduleRefresh(after: 0)
            resyncTick &+= 1
            for (_, f) in followed { let service = self.service; Task { await service.follow(id: f.id, host: f.host, on: true) } }
            Task { await manager.refresh() }
        case .board(let snap):
            // A board event is the fresh board: a fallback refresh waiting for it is not needed.
            pendingRefresh?.cancel(); pendingRefresh = nil
            apply(board: snap)
        case .mutation:
            prompts.noteActivity()
            // The daemon warms and sends the board soon after a mutation; refresh only if it does not.
            scheduleRefresh(after: usesBoardEvents ? 3 : 1, minGap: usesBoardEvents ? 0 : 5)
        case .alerts(let items):
            notifications.handle(items)
            if !usesBoardEvents { scheduleRefresh(after: 1, minGap: 5) }
        case .turn(let e):
            // A new user turn is a new prompt somewhere: the Prompts screen reads its top again (throttled).
            if e.turn?.role == .user { prompts.noteActivity() }
            route(e)
        case .manager(let m):
            manager.apply(m)
        case .sweep(let e):
            manager.apply(sweep: e)
        case .focus(let f):
            apply(focus: f)
        case .activity(let e):
            apply(activity: e)
        case .changed:
            if !usesBoardEvents { scheduleRefresh(after: 1, minGap: 5) }
        case .settings, .unknown:
            break
        }
    }

    private func route(_ e: TurnEvent) {
        guard let turn = e.turn else { return }
        if e.sessionId == "manager" || e.thread != nil {
            manager.apply(turn: turn, host: e.host)
            return
        }
        guard let id = e.sessionId else { return }
        for chat in chatCache.values where chat.transcriptId == id && hostMatches(e.host, chat.host) {
            chat.apply(turn)
        }
    }

    /// The `host` arg for an op about a session an alert names. Alerts carry the machine's own name (`hello`'s host)
    /// where the board says "local", and the daemon does not take its own name as a host; a host the board does not
    /// know goes by the session's board entry when the id is unique and names one session fleet-wide. The manager's id
    /// is "manager" on every host that runs one, and a window's own target repeats across machines: the only one of
    /// those on the board says nothing about where the alert came from, so its unknown host stays (the daemon refuses
    /// it) and a reply never lands on another machine's manager or window.
    func opHost(_ host: String?, sessionId: String?) -> String {
        guard let host, !host.isEmpty, host != "local" else { return "local" }
        if board.hosts.contains(where: { $0.name == host }) { return host }
        if host == daemonHost { return "local" }
        if let id = sessionId {
            let matches = board.sessions.filter { $0.id == id || $0.sessionId == id }
            if matches.count == 1, !matches[0].isManager, !matches[0].windowOnly { return matches[0].host }
        }
        return host
    }

    /// An event's host against a session's: no host, the same name, or the daemon's own name for "local".
    func hostMatches(_ eventHost: String?, _ sessionHost: String) -> Bool {
        guard let eventHost, !eventHost.isEmpty else { return true }
        if eventHost == sessionHost { return true }
        let local: Set<String> = ["local", daemonHost ?? "local"]
        return local.contains(eventHost) && local.contains(sessionHost)
    }

    // MARK: chats

    /// The chat model for a session, kept for the last few sessions so switching back is instant.
    func chatModel(for s: SessionItem) -> ChatModel {
        if let c = chatCache[s.key] {
            if chatOrder.last != s.key { chatOrder.removeAll { $0 == s.key }; chatOrder.append(s.key) }
            // Called from a view's body: write only a real change (ChatView's onChange handles the setting too).
            if c.showHidden != settings.showToolTurns { c.showHidden = settings.showToolTurns }
            return c
        }
        let c = ChatModel(key: s.key, transcriptId: s.transcriptId, host: s.host)
        c.showHidden = settings.showToolTurns
        chatCache[s.key] = c
        chatOrder.append(s.key)
        while chatOrder.count > 6 {
            let old = chatOrder.removeFirst()
            if followed[old] == nil { chatCache[old] = nil } else { chatOrder.append(old); break }
        }
        return c
    }

    /// Ask the daemon to follow a Claude transcript while its chat is open (`turn` events), and stop after.
    func follow(_ s: SessionItem, on: Bool) {
        guard s.engine == "claude", !s.windowOnly, !s.isManager else { return }
        let service = self.service, id = s.transcriptId, host = s.host
        if on {
            guard followed[s.key] == nil else { return }
            followed[s.key] = (id, host)
            Task { await service.follow(id: id, host: host, on: true) }
        } else {
            guard followed.removeValue(forKey: s.key) != nil else { return }
            // Not a child task: the view's task is being cancelled, and a cancelled request never leaves.
            Task.detached { await service.follow(id: id, host: host, on: false) }
        }
    }

    // MARK: dialog answers

    /// Press `key` on the dialog `s` shows, only if its screen still hashes to `expect` (the hash the card shows).
    /// One press, no other step. The card then follows the screen: the answered screen hides at once, the pane is
    /// read again until it moved on (the next question, a review screen, nothing), and a refusal shows the dialog now
    /// on screen rather than an error.
    func answer(_ s: SessionItem, key: String, expect: String? = nil) async {
        guard answering[s.key] == nil else { return }
        let state = dialogState(s)
        let hash = expect ?? state?.hash ?? s.hash
        // A press closes the card's "Type something" field; picking that option opens it, once the press took.
        let field = FreeTextField(picking: key, on: state)
        typingAnswer[s.key] = nil
        answering[s.key] = key
        answerNotice[s.key] = nil
        let service = self.service
        // By session for Claude, Hermes and Antigravity, a reported dialog and a session with no pane (AnswerRoute); anything
        // else is answered on its window.
        let route = AnswerRoute.choose(id: s.id, engine: s.engine, tmuxTarget: s.tmuxTarget, reported: s.reported)
        do {
            let r = try await service.answer(id: route.id, host: s.host, target: s.tmuxTarget, key: key, expect: hash,
                                             allowTmuxFallback: route.allowTmuxFallback)
            answering[s.key] = nil
            if r.ok {
                if let field { typingAnswer[s.key] = field }
                if s.reported {
                    // No pane to read: the dialog just answered stays hidden until the board shows what came next.
                    liveDialogs[s.key] = LiveDialog(reading: nil, at: Date(), pressed: hash, boardDecides: true)
                } else {
                    // The screen just answered stays hidden until a reading shows what came next.
                    let pressed = state.flatMap { st in st.hash.map { ScreenDialog.Reading(dialog: st.dialog ?? DialogInfo(question: nil, options: []), hash: $0, keys: st.keys, held: st.held) } }
                    liveDialogs[s.key] = LiveDialog(reading: pressed, at: Date(), pressed: hash)
                }
                show(Toast(text: "\(s.name): \(DialogKeys.pastTense(key, held: state?.held ?? s.held))", kind: .info))
                screenPoke &+= 1
                await followScreen(s, pressed: hash)
            } else if let now = DialogResolver.reading(fromRefusal: r) {
                // "The screen changed since you read it": the dialog that is up now, ready to answer.
                liveDialogs[s.key] = LiveDialog(reading: now, at: Date())
                answerNotice[s.key] = AnswerNote(text: "The dialog moved on. This is the one on screen now.", isError: false)
            } else if (r.reason ?? "").localizedCaseInsensitiveContains("no dialog") {
                liveDialogs[s.key] = LiveDialog(reading: nil, at: Date())
                show(Toast(text: "\(s.name): the dialog is gone", kind: .info))
            } else {
                answerNotice[s.key] = AnswerNote(text: "Not sent: \(r.reason ?? "the daemon refused")", isError: true)
                await readScreen(s)
            }
        } catch {
            answering[s.key] = nil
            answerNotice[s.key] = AnswerNote(text: error.localizedDescription, isError: true)
        }
        scheduleRefresh(after: 0.7)
    }

    /// The text for a "Type something" option, typed into the dialog's own field (the option was pressed first, and the
    /// field closes with this). The pane is read once more right before: the text goes only while the question is up
    /// with its field (FreeTextField.isUp), since the paste is forced and ends with Enter.
    func sendFreeText(_ s: SessionItem, text: String) async {
        guard let target = s.tmuxTarget, !text.isEmpty, let field = typingAnswer.removeValue(forKey: s.key) else { return }
        let service = self.service
        let now: ScreenDialog.Reading?
        do {
            now = ScreenDialog.read(capture: try await service.capture(target: target, host: s.host, lines: 60))
        } catch {
            show(Toast(text: "\(s.name): not sent, the screen could not be read (\(error.localizedDescription))", kind: .error))
            return
        }
        note(reading: now, for: s)
        guard let now, field.isUp(on: now) else {
            show(Toast(text: "\(s.name): not sent, that question is no longer on screen", kind: .error))
            return
        }
        do {
            // The dialog is still on screen (its text field): the guard would refuse a plain paste.
            _ = try await service.sendToPane(target: target, host: s.host, text: text, enter: true, force: true)
            show(Toast(text: "\(s.name): answer sent", kind: .info))
        } catch {
            answerNotice[s.key] = AnswerNote(text: error.localizedDescription, isError: true)
        }
        await followScreen(s, pressed: now.hash)
        scheduleRefresh(after: 0.7)
    }

    // MARK: approval requests

    /// Whether the daemon this app talks to keeps `s`'s bot (only it can answer the request): `local`, or its own name.
    func answersApprovals(of s: SessionItem) -> Bool {
        ApprovalFormat.isAnswerable(host: s.host, isLocal: { [daemonHost] in $0 == "local" || $0 == daemonHost })
    }

    /// A request answered (here, from a card or a notification) or closed elsewhere: its card holds no buttons until
    /// the board drops it.
    func settle(_ id: String, _ result: ApprovalAnswerResult) {
        settledApprovals[id] = ApprovalFormat.settledText(result)
    }

    /// The marker `answering` holds while option `choice` of an approval request is on its way.
    static func approvalPress(_ choice: Int) -> String { "approval:\(choice)" }

    /// What `s`'s card offers for its approval request. `detailsShown`: the surface shows the details in full (the chat
    /// card does; a board row does not, so there one click needs a request without details).
    func approvalMode(for s: SessionItem, detailsShown: Bool = true, now: Date = Date()) -> ApprovalCardMode? {
        guard let approval = s.approval else { return nil }
        if let settled = settledApprovals[approval.id] { return .closed(settled) }
        return ApprovalFormat.cardMode(summary: approval, review: approvalReviews[approval.id], answerable: answersApprovals(of: s),
                                       host: s.host, detailsShown: detailsShown, now: now)
    }

    /// Load the whole request behind `s`'s card (`GET /api/approvals?id=`) into `approvalReviews`.
    func reviewApproval(_ s: SessionItem) async {
        guard let approval = s.approval, approvalReviews[approval.id] != .loading else { return }
        approvalReviews[approval.id] = .loading
        let service = self.service, gen = generation
        do {
            let full = try await service.approval(id: approval.id)
            guard gen == generation else { return }
            approvalReviews[approval.id] = full.map(ApprovalReview.loaded) ?? .gone
        } catch {
            guard gen == generation else { return }
            approvalReviews[approval.id] = .failed("Could not load the request: \(error.localizedDescription)")
        }
    }

    /// Answer `s`'s approval request with option `choice` (via mac): the board row's and the chat card's buttons, from
    /// the reviewed whole request when there is one, else from the board's complete payload. What came of it is a toast
    /// (a decided or closed request leaves the board); a refusal also stays on the card.
    func answerApproval(_ s: SessionItem, choice: Int, detailsShown: Bool = true) async {
        guard case .answer(let approval)? = approvalMode(for: s, detailsShown: detailsShown), answering[s.key] == nil,
              approval.options.contains(where: { $0.n == choice }) else { return }
        answering[s.key] = Self.approvalPress(choice)
        answerNotice[s.key] = nil
        let service = self.service, gen = generation
        let result: Result<ApprovalAnswerResult, Error>
        do { result = .success(try await service.answerApproval(id: approval.id, choice: choice)) }
        catch { result = .failure(error) }
        answering[s.key] = nil
        guard gen == generation else { return }
        if case .success(let r) = result { settle(approval.id, r) }
        let o = ApprovalFormat.outcome(result, botName: ApprovalFormat.botName(bot: approval.bot, fallback: s.name))
        show(Toast(text: o.text, kind: o.isError ? .error : .info))
        if case .failure = result { answerNotice[s.key] = AnswerNote(text: o.text, isError: true) }
        scheduleRefresh(after: 0.3)
    }

    /// Capture Terminal again at once (after a paste).
    func pokeScreen() { screenPoke &+= 1 }

    /// Press a key in a pane that shows no dialog (Enter, Esc, Ctrl-C, arrows): `tmux.keys`. Terminal's key row only.
    func press(_ key: PaneKey, in s: SessionItem) {
        guard let target = s.tmuxTarget else { return }
        let service = self.service
        Task {
            do { try await service.sendKeys(target: target, host: s.host, keys: [key]) }
            catch { show(Toast(text: error.localizedDescription, kind: .error)) }
            screenPoke &+= 1
            scheduleRefresh(after: 1)
        }
    }

    func show(_ t: Toast) {
        toast = t
        toastTask?.cancel()
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(t.kind == .error ? 6 : 3))
            if !Task.isCancelled, self?.toast?.id == t.id { self?.toast = nil }
        }
    }

    // MARK: pairing

    /// Asks the daemon at `url` (default: the configured one) for its tokens (DroverKit `PairingController`; its
    /// requests carry no token). Once the code is approved on the Mac, both tokens go where Settings' Save token puts
    /// them, the URL becomes the server and the connection is applied: nothing changes before that.
    func startPairing(at url: URL? = nil) {
        guard let url = url ?? settings.serverURL else { return }
        pairing.start(baseURL: url, client: "Drover for Mac", device: Host.current().localizedName ?? "Mac") { [weak self] tokens in
            try self?.storePaired(tokens, from: url)
        }
    }

    /// The pairing sheet's Pair: ask the link's daemon for a code. The same link again keeps the code on screen.
    func confirmPairLink() {
        guard let url = pairLink else { return }
        if pairing.phase.isActive && pairing.serverURL == url { return }
        startPairing(at: url)
    }

    /// The pairing sheet's Cancel or Done: a pairing it started and not yet approved stops.
    func dismissPairLink() {
        if let url = pairLink, pairing.phase.isActive, pairing.serverURL == url { pairing.cancel() }
        pairLink = nil
    }

    /// At launch: with no main token and the daemon on this Mac (the default http://127.0.0.1:7337), pair right
    /// away so the board's empty state shows the code. Once per launch.
    func pairIfUnconfigured() {
        guard !launchPairingChecked else { return }
        launchPairingChecked = true
        guard tokens.read() == nil, let url = settings.serverURL, PairingClient.isLoopback(url), !pairing.phase.isActive else { return }
        startPairing()
    }

    /// Settings' Apply and Save token: what the user configures by hand wins, so a pairing still in flight is cancelled
    /// first and its approval, should one arrive, is dropped.
    func applyConnectionSettings() {
        pairing.cancel()
        reconfigure()
    }

    private func storePaired(_ paired: PairingTokens, from url: URL) throws {
        let previousMain = tokens.read()
        try tokens.write(paired.main)
        do {
            if let widget = paired.widget { try widgetTokens.write(widget) } else { try widgetTokens.delete() }
        } catch {
            // All or nothing: the previous main token comes back (or none), so a failed pairing leaves no new token
            // behind for the next launch to pick up.
            if let previousMain { try? tokens.write(previousMain) } else { try? tokens.delete() }
            throw error
        }
        tokenRevision &+= 1
        // The tokens belong to the daemon that approved, even if the URL field was edited meanwhile. The App Group
        // copy (menu bar, Safari extension, widgets) is written here too: the default URL never was.
        if settings.serverURL != url { settings.serverURLString = url.absoluteString }
        settings.persistServerURL()
        reconfigure()
    }

    // MARK: actions

    func select(_ session: SessionItem?) {
        selectedSessionKey = session?.key
        if let key = session?.key { markSeen(key) }
        if session != nil && (sidebarSelection == .manager || sidebarSelection == .prompts) { sidebarSelection = .all }
        if let session { announceFocus(session) }
    }

    // MARK: focus (CONTRACT "focus": this window is a primary surface)

    /// The owner opened `session` here: tell the other surfaces (`focus.set`, source `mac`). Best effort, and only for a
    /// real choice (not a pick the app made on its own).
    private func announceFocus(_ session: SessionItem) {
        guard !session.isManager else { return }
        remoteFocus = nil
        let service = self.service
        let id = session.transcriptId, host = session.host, name = session.name
        // Held back a moment: j and k walk the board, and only where the owner stops is where they are looking.
        focusTask?.cancel()
        focusTask = Task {
            try? await Task.sleep(for: .milliseconds(600))
            if !Task.isCancelled { await service.setFocus(id: id, host: host, name: name) }
        }
    }

    /// Another surface's focus event: shown as a non-modal strip; this window is primary, so it never moves on its own.
    func apply(focus f: Focus) {
        guard !f.isFrom(.mac) else { return }
        if let key = selectedSessionKey, session(forKey: key).map({ f.names(id: $0.transcriptId, host: $0.host) }) == true { remoteFocus = nil; return }
        remoteFocus = f
    }

    /// The "Opened in <source>: <name>" strip's button: open that session here.
    func followRemoteFocus() {
        guard let f = remoteFocus else { return }
        remoteFocus = nil
        if let match = board.sessions.first(where: { f.names(id: $0.transcriptId, host: $0.host) || f.names(id: $0.id, host: $0.host) }) {
            selectedSessionKey = match.key
            markSeen(match.key)
            if sidebarSelection == .manager || sidebarSelection == .prompts { sidebarSelection = .all }
            // Following is the owner's choice here too, but it is not an announcement from this window of something new.
        }
    }

    func dismissRemoteFocus() { remoteFocus = nil }

    /// j / k: move the selection through `visibleSessions`, wrapping is off.
    func selectNext() { moveSelection(by: 1) }
    func selectPrevious() { moveSelection(by: -1) }

    private func moveSelection(by delta: Int) {
        if sidebarSelection == .prompts { delta > 0 ? prompts.selectNext() : prompts.selectPrevious(); return }
        let list = visibleSessions
        guard !list.isEmpty else { return }
        if sidebarSelection == .manager { sidebarSelection = .all }
        guard let key = selectedSessionKey, let i = list.firstIndex(where: { $0.key == key }) else {
            select(delta > 0 ? list.first : list.last)
            return
        }
        select(list[max(0, min(list.count - 1, i + delta))])
    }

    /// Focus the composer of the selected session (switches to Chat), optionally with a draft.
    func focusComposer(draft: String? = nil) {
        if showsManager { manager.focusComposer(draft: draft); return }
        detailTab = .chat
        if let draft, let key = selectedSessionKey { composerDraft[key] = draft }
        composerFocusRequest &+= 1
    }

    /// The manager in the main window's detail column.
    func showManagerInWindow() {
        sidebarSelection = .manager
        manager.focusComposer()
    }

    /// Select a session by id and host, e.g. from a notification or URL. A missing host means `local`
    /// (CONTRACT.md URL scheme). A host the board knows is honoured strictly (two hosts can both have `manager`);
    /// a host it does not know (hook alerts carry the machine's hostname) falls back to a unique id match.
    /// When nothing matches yet the key is selected anyway and resolves once the board loads.
    @discardableResult
    func reveal(sessionId: String, host: String?) -> Bool {
        let host = (host?.isEmpty == false ? host : nil) ?? "local"
        let knownHost = board.hosts.contains { $0.name == host }
        var match = board.sessions.first { ($0.id == sessionId || $0.sessionId == sessionId) && $0.host == host }
        if match == nil && !knownHost {
            let byId = board.sessions.filter { $0.id == sessionId || $0.sessionId == sessionId }
            if byId.count == 1 { match = byId[0] }
        }
        if sidebarSelection == .manager || sidebarSelection == .prompts { sidebarSelection = .all }
        guard let match else {
            sidebarSelection = .all
            selectedSessionKey = "\(host)|\(sessionId)"
            return false
        }
        if !visibleSessions.contains(match) { sidebarSelection = .all }
        selectedSessionKey = match.key
        markSeen(match.key)
        return true
    }

    /// Apply a `drover://` URL to the model (selection, pairing). Window side effects are WindowRouter's.
    @discardableResult
    func open(url: URL) -> AppRoute? {
        guard let route = AppRoute.parse(url) else { return nil }
        open(route)
        return route
    }

    func open(_ route: AppRoute) {
        switch route {
        case .session(let id, let host):
            reveal(sessionId: id, host: host)
        case .board:
            if sidebarSelection == .manager || sidebarSelection == .prompts { sidebarSelection = .all }
        case .prompts(let q):
            sidebarSelection = .prompts
            if let q { prompts.search = q }
        case .manager(let inWindow):
            if inWindow { showManagerInWindow() } else { manager.focusComposer() }
        case .pair(let url):
            // From any app or page: the sheet names the address, and only pairing again with this daemon starts at once
            // (PairLinkPolicy). The server, the token in use and the App Group copy stay as they are until an approval.
            pairLink = url
            if PairLinkPolicy.startsAutomatically(link: url, configured: settings.serverURL) { confirmPairLink() }
        case .debug:
            break
        }
    }
}
