import DroverKit
import SwiftUI

struct PopoverView: View {
    let store: MenuBarStore
    let actions: PopoverActions

    @State private var contentHeight: CGFloat = 0
    @State private var showWorking = false
    @State private var refreshing = false

    private static let maxScrollHeight: CGFloat = 380

    var body: some View {
        VStack(spacing: 0) {
            header
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            Divider().overlay(Theme.separator)

            // The manager stays in view above the list, whatever scrolls.
            if store.connection != .unconfigured, store.summary?.manager != nil {
                ManagerBox(store: store, actions: actions)
                    .padding(.horizontal, 12)
                    .padding(.top, 10)
                    .padding(.bottom, 2)
            }

            ScrollViewReader { scroller in
                ScrollView {
                    content
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            GeometryReader { proxy in
                                Color.clear.preference(key: HeightKey.self, value: proxy.size.height)
                            })
                }
                // A companion surface: the session the owner opened elsewhere is highlighted and scrolled into view.
                .onChange(of: store.focusTick) { _, _ in followFocus(scroller) }
            }
            .onPreferenceChange(HeightKey.self) { contentHeight = $0 }
            .frame(height: contentHeight > 0 ? min(contentHeight, Self.maxScrollHeight) : Self.maxScrollHeight)

            Divider().overlay(Theme.separator)
            footer
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
        }
        .frame(width: 380)
        .frame(maxHeight: 720)
        .background(Theme.background)
        .foregroundStyle(Theme.text)
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 8) {
            Text("Drover").font(Theme.title)
            // One rule for the connection (DroverKit `DataFreshness`), ticking so the age moves without the data changing.
            TimelineView(.periodic(from: .now, by: 5)) { timeline in
                let f = store.freshness(now: timeline.date)
                connectionPill(f)
                Spacer(minLength: 4)
                if let detail = f.detail {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                        .lineLimit(1)
                }
            }
            Button {
                refreshing = true
                Task {
                    await store.refresh()
                    refreshing = false
                }
            } label: {
                if refreshing {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(refreshing || store.connection == .unconfigured)
            .accessibilityLabel("Refresh")
            .help("Refresh now")
        }
    }

    private func connectionPill(_ f: DataFreshness) -> some View {
        let color = pillColor(f)
        return HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
            Text(f.label).font(.caption).foregroundStyle(Theme.text).lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(Theme.surface))
        .overlay(Capsule().stroke(Theme.separator))
        .help(f.label)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Connection: \(f.label)")
    }

    private func pillColor(_ f: DataFreshness) -> Color {
        switch f.kind {
        case .live: Theme.idle
        case .old, .reconnecting: Theme.working
        case .loading, .notConfigured: Theme.secondaryText
        case .failed, .unauthorized: Theme.error
        }
    }

    // MARK: Content

    @ViewBuilder
    private var content: some View {
        if store.connection == .unconfigured {
            unconfiguredState
        } else {
            VStack(alignment: .leading, spacing: 14) {
                if let error = store.lastError, showsErrorBanner {
                    errorBanner(error)
                } else if store.notificationsIssue != nil {
                    // The alerts loop keeps trying; until a pairing replaces the token it cannot bring any.
                    errorBanner(.unauthorized, text: "Alerts are off: token rejected. Pair again in Settings.")
                }
                attentionLine
                waitingSection
                stalledSection
                workingSection
                healthSection
                Divider().overlay(Theme.separator)
                QuickActions(store: store, actions: actions)
            }
        }
    }

    private var showsErrorBanner: Bool {
        switch store.connection {
        case .offline, .unauthorized: true
        default: false
        }
    }

    private var unconfiguredState: some View {
        VStack(spacing: 8) {
            Image(systemName: "gearshape")
                .font(.largeTitle)
                .foregroundStyle(Theme.secondaryText)
                .accessibilityHidden(true)
            Text("Connect to Drover").font(Theme.title)
            Text("Add the server address and a token in Settings.")
                .font(.callout)
                .foregroundStyle(Theme.secondaryText)
                .multilineTextAlignment(.center)
            Button("Open settings") { actions.openSettings() }
                .buttonStyle(.borderedProminent)
                .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 20)
    }

    private func errorBanner(_ error: DroverError, text: String? = nil) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(Theme.error)
                .accessibilityHidden(true)
            Text(text ?? error.userMessage)
                .font(.callout)
                .foregroundStyle(Theme.error)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.error.opacity(0.12)))
        .accessibilityElement(children: .combine)
    }

    // MARK: Attention

    /// "7 need you: 2 waiting · 5 stalled" (the daemon's count, the number on the icon), only when something is stalled:
    /// with nothing stalled the waiting section already says it.
    @ViewBuilder
    private var attentionLine: some View {
        if let a = store.summary?.attention, a.stalled > 0 {
            Text(AttentionBadge.tooltip(a, fallbackWaiting: store.summary?.totals.waiting ?? 0))
                .font(.caption)
                .foregroundStyle(Theme.secondaryText)
                .accessibilityAddTraits(.isHeader)
        }
    }

    /// Items counted in `attention` that are not waiting on a dialog: an owner ask, input typed and not sent, unfinished work.
    @ViewBuilder
    private var stalledSection: some View {
        let items = store.summary?.attention?.stalledItems ?? []
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("Stalled").font(.subheadline.weight(.semibold))
                    Text("\(items.count)").font(.caption.monospacedDigit()).foregroundStyle(Theme.secondaryText)
                    Spacer()
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                ForEach(Array(items.prefix(8)), id: \.hostKey) { item in
                    Button { actions.openItem(item.id, item.host ?? "local", item.engine?.rawValue ?? "", item.name ?? item.id) } label: {
                        let label = SessionLabel.session(name: item.name ?? item.id, identity: item.identity, host: item.host)
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 6) {
                                Text(label.primary).foregroundStyle(Theme.text)
                                Text(label.secondary).font(Theme.mono).foregroundStyle(Theme.secondaryText)
                            }
                            Text([item.kind?.phrase, item.since.map { RelativeTime.ago($0.date) }].compactMap { $0 }.joined(separator: " \u{00B7} "))
                                .font(.caption)
                                .foregroundStyle(Theme.secondaryText)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .id("stalled|\(item.hostKey)")
                    .accessibilityLabel("Open \(item.name ?? item.id), \(item.kind?.phrase ?? "stalled")")
                }
                if items.count > 8 {
                    Text("And \(items.count - 8) more.").font(.caption).foregroundStyle(Theme.secondaryText)
                }
            }
        }
    }

    /// Scroll to the session another surface opened (and open the working list when it is in there).
    private func followFocus(_ scroller: ScrollViewProxy) {
        guard let f = store.followedFocus else { return }
        if let w = waitingItems.first(where: { f.names(id: $0.id, host: $0.host) }) {
            withAnimation { scroller.scrollTo(w.answerKey, anchor: .center) }
        } else if let w = (store.summary?.working ?? []).first(where: { f.names(id: $0.id, host: $0.host) }) {
            showWorking = true
            withAnimation { scroller.scrollTo(w.key, anchor: .center) }
        }
    }

    // MARK: Waiting

    private var waitingItems: [WaitingItem] { store.summary?.waiting ?? [] }

    private var waitingSection: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("Waiting on you").font(.subheadline.weight(.semibold))
                Text("\(store.summary?.totals.waiting ?? waitingItems.count)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Theme.secondaryText)
                Spacer()
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)

            if let notice = store.approvalNotice {
                ApprovalNoticeLine(notice: notice) { store.dismissApprovalNotice() }
            }
            // The daemon's warning on a message whose row has left the list (a reply moves the session on).
            if let warning = store.detachedMessageWarning() {
                ApprovalNoticeLine(notice: ApprovalNotice(text: warning, isError: true, at: Date())) { store.dismissMessageWarning() }
            }

            if waitingItems.isEmpty {
                Text("Nothing is waiting on you.")
                    .font(.callout)
                    .foregroundStyle(Theme.secondaryText)
            } else {
                // By host and id: two machines can run a session with the same id.
                ForEach(Array(waitingItems.enumerated()), id: \.element.answerKey) { index, item in
                    if index > 0 { Divider().overlay(Theme.separator) }
                    WaitingRow(item: item, store: store, actions: actions)
                        .padding(.vertical, 2)
                        .background(RoundedRectangle(cornerRadius: 6)
                            .fill(store.isFollowed(id: item.id, host: item.host) ? Theme.waiting.opacity(0.12) : .clear))
                        .id(item.answerKey)
                }
            }
        }
    }

    // MARK: Working

    private var workingSection: some View {
        // The manager has its own box above.
        let all = store.summary?.working ?? []
        let items = all.filter { $0.id != AppIdentifiers.managerID }
        let count = max(0, (store.summary?.totals.working ?? all.count) - (all.count - items.count))
        return DisclosureGroup(isExpanded: $showWorking) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(items.prefix(8)), id: \.key) { item in
                    Button { actions.openWorking(item) } label: {
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 6) {
                                Text(item.label.primary).foregroundStyle(Theme.text)
                                Text("\(item.label.secondary) \u{00B7} \(item.engineLabel)").font(Theme.mono).foregroundStyle(Theme.secondaryText)
                            }
                            Text(item.headline)
                                .font(.caption)
                                .foregroundStyle(Theme.secondaryText)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 3)
                        .background(RoundedRectangle(cornerRadius: 6)
                            .fill(store.isFollowed(id: item.id, host: item.host) ? Theme.working.opacity(0.12) : .clear))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .id(item.key)
                    .accessibilityLabel("Open \(item.name) on \(item.host)")
                }
                if items.count > 8 {
                    Text("And \(items.count - 8) more.")
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                }
            }
            .padding(.top, 4)
        } label: {
            HStack(spacing: 6) {
                Circle().fill(Theme.working).frame(width: 7, height: 7).accessibilityHidden(true)
                Text("\(count) working").font(.subheadline.weight(.semibold))
            }
        }
        .disabled(items.isEmpty)
    }

    // MARK: Health

    /// Host health dots (the manager has its own box above).
    @ViewBuilder
    private var healthSection: some View {
        let hosts = store.summary?.hosts ?? []
        if !hosts.isEmpty {
            FlowLayout(spacing: 12, lineSpacing: 6) {
                ForEach(hosts) { host in
                    TimelineView(.periodic(from: .now, by: 30)) { timeline in
                        HStack(spacing: 5) {
                            Circle().fill(color(for: host)).frame(width: 7, height: 7).accessibilityHidden(true)
                            Text(host.name).font(Theme.mono).foregroundStyle(Theme.secondaryText)
                            // A host that did not answer keeps its place, dimmed, with the age of what is shown.
                            if let known = store.lastKnown(host, now: timeline.date) {
                                Text(known.replacingOccurrences(of: "\(host.name): ", with: ""))
                                    .font(.caption2).foregroundStyle(Theme.secondaryText)
                            }
                        }
                        .opacity(host.isStale ? 0.6 : 1)
                        .help(host.isStale ? (store.lastKnown(host, now: timeline.date) ?? tooltip(for: host)) : tooltip(for: host))
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(tooltip(for: host))
                }
            }
        }
    }

    private func color(for host: SummaryHost) -> Color {
        if host.isStale { return Theme.working }
        if !host.up { return Theme.error }
        if host.waiting > 0 { return Theme.waiting }
        if host.working > 0 { return Theme.working }
        return Theme.idle
    }

    private func tooltip(for host: SummaryHost) -> String {
        host.up
            ? "\(host.name): \(host.waiting) waiting, \(host.working) working, \(host.idle) idle"
            : "\(host.name): down"
    }

    // MARK: Footer

    private var footer: some View {
        HStack {
            Button("Settings\u{2026}") { actions.openSettings() }
                .keyboardShortcut(",", modifiers: .command)
            Spacer()
            Button("Quit") { actions.quit() }
                .keyboardShortcut("q", modifiers: .command)
        }
        .buttonStyle(.borderless)
        .controlSize(.small)
    }
}

private struct HeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

// MARK: - Previews

private extension Summary {
    static let previewEmpty = Summary(
        generatedAt: Summary.preview.generatedAt,
        hosts: Summary.preview.hosts.map { SummaryHost(name: $0.name, up: $0.up, waiting: 0, working: 0, idle: $0.idle) },
        waiting: [], working: [],
        totals: SummaryTotals(waiting: 0, working: 0, idle: 4, hosts: 3),
        manager: Summary.preview.manager)
}

#Preview("Live") {
    PopoverView(store: .preview(.preview), actions: .noop)
}

#Preview("Manager streaming") {
    var chat = ManagerChat()
    chat.beginSend("Who is waiting on me?")
    chat.sent(ManagerSendResult(pending: true, event: "ev-1", turnId: "t-1"))
    chat.apply(ManagerStreamEvent(turnId: "t-1", inReplyTo: "ev-1", phase: "delta",
                                  text: "Two sessions wait on you: **demo-build** needs a decision"))
    return PopoverView(store: .preview(.preview, manager: chat), actions: .noop)
}

#Preview("Cannot act") {
    PopoverView(store: .preview(.preview, canAct: false), actions: .noop)
}

#Preview("Unconfigured") {
    PopoverView(store: .preview(nil, connection: .unconfigured), actions: .noop)
}

#Preview("Offline, stale data") {
    PopoverView(store: .preview(.preview, connection: .offline("Cannot reach the server.")), actions: .noop)
}

#Preview("Empty") {
    PopoverView(store: .preview(.previewEmpty), actions: .noop)
}

#Preview("Menu bar label tones") {
    HStack(spacing: 16) {
        MenuBarLabel(badge: BadgeState(count: 3, tone: .waiting, label: "waiting"))
        MenuBarLabel(badge: BadgeState(count: 0, tone: .working, label: "working"))
        MenuBarLabel(badge: BadgeState(count: 0, tone: .idle, label: "idle"))
        MenuBarLabel(badge: BadgeState(count: 2, tone: .error, label: "error"))
        MenuBarLabel(badge: BadgeState(count: 0, tone: .unconfigured, label: "not set up"))
    }
    .padding()
}
