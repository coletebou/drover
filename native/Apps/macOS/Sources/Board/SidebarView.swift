import DroverKit
import SwiftUI

/// Sidebar, grouped by the workspaces every client shares (docs/specs/2026-11-21-cohesion-overhaul.md): the Manager
/// first; Agents (List: every agent, then the Lanes: Waiting on you, Working, Idle); Prompts; Fleet (each host with its
/// counts). Settings is the app's Settings window. Binds `model.sidebarSelection`.
struct SidebarView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        let counts = BoardFormat.laneCounts(model.board.sessions)
        let selection = Binding<SidebarItem?>(
            get: { model.sidebarSelection },
            set: { if let v = $0 { model.sidebarSelection = v } })
        List(selection: selection) {
            Section {
                managerRow.tag(SidebarItem.manager)
            }
            Section("Agents") {
                attentionRow
                row("All agents", count: model.board.sessions.count, color: Theme.ink3)
                    .tag(SidebarItem.all)
                    .help("Agents › List: every agent on every host")
                ForEach(Lane.allCases) { lane in
                    row(lane.title, count: counts[lane] ?? 0, color: Theme.color(for: lane))
                        .tag(SidebarItem.lane(lane))
                        .help("Agents › Lanes")
                }
            }
            Section {
                promptsRow.tag(SidebarItem.prompts)
            }
            Section("Fleet") {
                ForEach(model.board.hosts) { host in
                    HStack(alignment: .top, spacing: 8) {
                        StateDot(color: host.up ? Theme.moss : Theme.brick).padding(.top, 5)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(host.name).font(.system(.body, design: .monospaced)).foregroundStyle(Theme.ink).lineLimit(1)
                            Text(BoardFormat.hostCaption(host))
                                .font(.caption)
                                .foregroundStyle(host.up ? Theme.ink3 : (host.stale ? Theme.amber : Theme.brick))
                                .lineLimit(2)
                        }
                    }
                    // A host that did not answer keeps its row and its counts, dimmed: the numbers are its last known.
                    .opacity(host.stale ? 0.65 : 1)
                    .tag(SidebarItem.host(host.name))
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(host.name), \(host.up ? "up" : "down"), \(BoardFormat.hostCaption(host))")
                }
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .background(Theme.bg2)
        .safeAreaInset(edge: .bottom, spacing: 0) { footer }
    }

    /// "7 need you: 2 waiting · 5 stalled" (the daemon's count); hidden when nothing needs the owner.
    @ViewBuilder private var attentionRow: some View {
        let n = model.attentionCount
        if n > 0 {
            let text = AttentionBadge.tooltip(model.board.attention, fallbackWaiting: n)
            HStack(spacing: 8) {
                Image(systemName: "bell.badge").foregroundStyle(Theme.amber).accessibilityHidden(true)
                Text(text).font(.callout).foregroundStyle(Theme.ink).lineLimit(2)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(text)
        }
    }

    private var managerRow: some View {
        let m = model.manager
        let color = m.isBusy ? Theme.steel : m.presence == .unreachable ? Theme.amber : m.isUp ? Theme.lilac : Theme.ink4
        return HStack(spacing: 8) {
            Image(systemName: "person.crop.circle.badge.checkmark")
                .foregroundStyle(Theme.lilac)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text("Manager").font(Theme.titleFont(15)).foregroundStyle(Theme.ink)
                HStack(spacing: 5) {
                    StateDot(color: color)
                    Text(m.statusText).font(.caption).foregroundStyle(Theme.ink3)
                    if m.thread != "main" { Text(m.thread).font(Theme.mono).foregroundStyle(Theme.ink4).lineLimit(1) }
                }
            }
            Spacer(minLength: 4)
            Button { WindowRouter.shared.toggleManagerPanel() } label: { Image(systemName: "macwindow.on.rectangle") }
                .buttonStyle(.borderless)
                .foregroundStyle(Theme.ink3)
                .help("Floating manager panel (Shift Command M)")
                .accessibilityLabel("Floating manager panel")
        }
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Manager, \(m.statusText)")
    }

    private var promptsRow: some View {
        HStack(spacing: 8) {
            Image(systemName: "text.bubble").foregroundStyle(Theme.ink3).accessibilityHidden(true)
            Text("Prompts").font(Theme.titleFont(15)).foregroundStyle(Theme.ink)
            Spacer()
            if let n = model.prompts.status?.records, n > 0 {
                Text(PromptsStatus.grouped(n)).font(Theme.mono).foregroundStyle(Theme.ink4)
            }
        }
        .help("Every prompt you typed into Claude Code or Codex, on every machine")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Prompts")
    }

    private func row(_ title: String, count: Int, color: Color) -> some View {
        HStack(spacing: 8) {
            Text(title).foregroundStyle(Theme.ink)
            Spacer()
            if count > 0 {
                Text("\(count)")
                    .font(Theme.mono)
                    .foregroundStyle(color)
                    .padding(.horizontal, 6).padding(.vertical, 1)
                    .background(Capsule().fill(Theme.wash(color)))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title), \(count)")
    }

    /// The connection line, by the one rule every client shares (DroverKit `DataFreshness`): "Live" only while the stream is
    /// open, the last request worked and the data is under a minute old; else "Reconnecting…", "Updated 2 min ago", or the
    /// error. It ticks, so the age keeps moving without the data changing.
    private var footer: some View {
        TimelineView(.periodic(from: .now, by: 5)) { timeline in
            let f = model.freshness(now: timeline.date)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    StateDot(color: color(for: f))
                    Text(f.label).font(.caption).foregroundStyle(Theme.ink3).lineLimit(1)
                    if model.board.source == .fleet {
                        Text("· older daemon").font(.caption).foregroundStyle(Theme.ink4).lineLimit(1)
                            .help("This daemon has no native.board: the board comes from fleet.summary")
                    }
                }
                if let d = f.detail {
                    Text(d).font(.caption).foregroundStyle(Theme.ink4).lineLimit(1)
                }
                if let err = model.lastError, f.kind != .unauthorized {
                    Text(err).font(.caption).foregroundStyle(Theme.brick).lineLimit(3)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(Theme.bg2)
            .accessibilityElement(children: .combine)
        }
    }

    private func color(for f: DataFreshness) -> Color {
        switch f.kind {
        case .live: Theme.moss
        case .loading, .reconnecting, .old: Theme.amber
        case .notConfigured: Theme.ink4
        case .failed, .unauthorized: Theme.brick
        }
    }
}
