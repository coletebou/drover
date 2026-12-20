import DroverKit
import SwiftUI
import UIKit

/// One session (CONTRACT "One session"): its chat and the one composer, or Terminal (the live pane, the only place for
/// raw keys). While the session waits on a request the daemon holds, the request card takes the composer's place; Stop
/// shows while it works. Shown as the detail column of the Board and Sessions split views, so it never creates its own
/// navigation stack.
struct SessionDetailView: View {
    let ref: SessionRef
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var chat = ChatStore()
    @State private var screen = ScreenStore()
    @State private var mode: Mode = .chat
    /// The request card set aside ("Write instead"), for that request only.
    @State private var writingPast: String?
    @State private var showInfo = false
    @State private var dialogCollapsed = false
    @State private var wrapScreen = true
    @State private var showKeys = true

    enum Mode: String, CaseIterable, Identifiable {
        case chat = "Chat", terminal = "Terminal"
        var id: String { rawValue }
    }

    private var info: SessionInfo? { model.session(for: ref) }
    private var tmux: String? { info?.tmux }
    private var engine: Engine? { info?.engine }
    private var title: String { info?.title ?? String(ref.id.prefix(8)) }
    private var state: BoardState { model.boardState(for: ref) }
    /// The request the daemon holds for this session, answered by id.
    private var card: RequestCard? { model.requestCard(for: ref) }
    /// A screen dialog answered with keys (an older daemon, a session with no hook): only when there is no request card.
    private var hasDialogCard: Bool { card == nil && model.dialogItem(for: ref) != nil }

    var body: some View {
        VStack(spacing: 0) {
            if showInfo { infoDrawer }
            if tmux != nil { modeStrip }
            approval
            dialog
            content
        }
        .background(Theme.background)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            // Raw keys are Terminal's (its key row); Chat has the one composer, or the request card in its place.
            if mode == .chat {
                if let card, writingPast != card.id {
                    RequestCardView(ref: ref, card: card, onWriteInstead: { writingPast = card.id }).id(card.id)
                } else {
                    ComposerView(ref: ref, tmux: tmux, chat: chat, forceSend: card != nil,
                                 onOpenTerminal: tmux == nil ? nil : { mode = .terminal })
                }
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(sizeClass == .compact ? .hidden : .visible, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button {
                    withAnimation(.snappy(duration: 0.2)) { showInfo.toggle() }
                } label: {
                    VStack(spacing: 1) {
                        HStack(spacing: 4) {
                            Text(title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.textPrimary)
                                .lineLimit(1)
                            Image(systemName: showInfo ? "chevron.up" : "chevron.down")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(Theme.textSecondary)
                        }
                        HStack(spacing: 5) {
                            StateGlyph(state: model.shownState(ref), size: 10)
                            Text(subtitleText)
                                .font(.caption2)
                                .foregroundStyle(Theme.textSecondary)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: 220)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(title), \(subtitleText)")
                .accessibilityHint("Shows or hides session details")
            }
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    Task { await refresh() }
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .accessibilityLabel("Refresh")
                .accessibilityHint("Reloads the transcript and screen")
                Menu {
                    Button {
                        withAnimation(.snappy(duration: 0.2)) { showInfo.toggle() }
                    } label: {
                        Label(showInfo ? "Hide details" : "Session details", systemImage: "info.circle")
                    }
                    if !chat.turns.isEmpty {
                        ShareLink(item: ChatMerge.plainText(chat.turns)) {
                            Label("Share transcript", systemImage: "square.and.arrow.up")
                        }
                    }
                    if let text = screen.capture?.text, !text.isEmpty {
                        Button {
                            UIPasteboard.general.string = text
                            Haptics.success()
                            A11y.announce("Terminal text copied")
                        } label: {
                            Label("Copy terminal text", systemImage: "doc.on.doc")
                        }
                    }
                    Button {
                        UIPasteboard.general.string = ref.id
                        Haptics.success()
                        A11y.announce("Session id copied")
                    } label: {
                        Label("Copy session id", systemImage: "number")
                    }
                } label: {
                    Label("More", systemImage: "ellipsis.circle")
                }
            }
        }
        .task(id: ref) { model.markSeen(ref); await chatLoop() }
        .task(id: tmux) {
            if let tmux, mode == .chat {
                await screen.refresh(host: ref.hostArg, target: tmux, api: model.api)
            }
        }
        .onChange(of: tmux) { _, new in
            if new == nil { mode = .chat }
        }
    }

    private var subtitleText: String {
        let shown = model.shownState(ref)
        let label = info?.activity != nil ? RequestText.chip(shown, card: card) : state.label
        var parts = [label, engine?.label ?? "Agent", ref.displayHost]
        if let note = info?.statusNote { parts[0] += " (\(note))" }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var content: some View {
        switch mode {
        case .chat:
            ChatView(store: chat)
        case .terminal:
            ScreenPeekView(
                ref: ref,
                target: tmux,
                screen: screen,
                wrapLines: wrapScreen,
                showKeys: showKeys && !(hasDialogCard && !dialogCollapsed)
            )
        }
    }

    /// Slim single control strip: Chat | Terminal switcher + Wrap/Keys icons when viewing the terminal.
    private var modeStrip: some View {
        HStack(spacing: 8) {
            Picker("View", selection: $mode) {
                ForEach(Mode.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .controlSize(.small)
            if mode == .terminal {
                HStack(spacing: 4) {
                    screenToggleButton(
                        systemImage: wrapScreen ? "text.alignleft" : "arrow.left.and.right",
                        active: wrapScreen,
                        label: wrapScreen ? "Line wrap on" : "Horizontal scroll"
                    ) {
                        Haptics.tap()
                        wrapScreen.toggle()
                    }
                    screenToggleButton(
                        systemImage: "keyboard",
                        active: showKeys,
                        label: showKeys ? "Hide key bar" : "Show key bar"
                    ) {
                        Haptics.tap()
                        withAnimation(.snappy(duration: 0.18)) { showKeys.toggle() }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Theme.background)
        .overlay(alignment: .bottom) { Divider() }
    }

    private func screenToggleButton(systemImage: String, active: Bool, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(active ? Theme.textPrimary : Theme.textSecondary)
                .frame(width: 30, height: 28)
                .background(
                    active ? Theme.surfaceRaised : Theme.surface.opacity(0.6),
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .stroke(active ? Theme.separator : Color.clear, lineWidth: 0.75)
                )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    /// Expandable session metadata drawer (full title, cwd, tmux target, status note). Hidden by default so
    /// chat/terminal get the full screen.
    private var infoDrawer: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                StateBadge(state: state)
                Text(engine?.label ?? "Agent").font(.caption).foregroundStyle(Theme.textSecondary)
                MonoText(text: ref.displayHost)
                if let tmux { MonoText(text: tmux) }
            }
            if let why = info?.statusExplanation {
                Text(why).font(.caption).foregroundStyle(Theme.textSecondary).fixedSize(horizontal: false, vertical: true)
            }
            if let cwd = info?.cwd, !cwd.isEmpty {
                MonoText(text: cwd)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Theme.surface)
        .overlay(alignment: .bottom) { Divider() }
        .transition(.opacity.combined(with: .move(edge: .top)))
    }

    /// A Grok bot's pending approval request, answered here as on the board; the last answer's outcome stays after.
    @ViewBuilder
    private var approval: some View {
        if let item = model.approvalItem(for: ref), let request = item.approval {
            ApprovalCard(approval: request, botName: item.botName, host: item.host, more: item.moreApprovals ?? 0,
                         reviewsOnOpen: true)
                .id(request.id)
                .padding(10)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.separator, lineWidth: 0.5))
                .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 4)
        }
        if ref.id.hasPrefix("grok:"), let notice = model.approvalNotice {
            ApprovalNoticeView(notice: notice) { model.dismissApprovalNotice() }
                .padding(.horizontal, 12).padding(.vertical, 6)
        }
    }

    /// Compact, collapsible dialog banner so it never crushes the chat or terminal view.
    @ViewBuilder
    private var dialog: some View {
        if let notice = model.dialogNotices[ref.key] {
            ApprovalNoticeView(notice: notice) { model.dismissDialogNotice(for: ref) }
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(Theme.surface)
                .overlay(alignment: .bottom) { Divider() }
        }
        if card == nil, let item = model.dialogItem(for: ref) {
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    withAnimation(.snappy(duration: 0.18)) { dialogCollapsed.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: BoardState.waiting.symbol)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.waiting)
                        Text(dialogCollapsed ? (DialogAnswer.question(item) ?? "Action needed") : BoardFormat.waitingLabel(item))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(dialogCollapsed ? Theme.textPrimary : Theme.waiting)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Image(systemName: dialogCollapsed ? "chevron.down" : "chevron.up")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(Theme.textSecondary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if !dialogCollapsed {
                    DialogAnswerCard(item: item)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Theme.surface)
            .overlay(alignment: .bottom) { Divider() }
        } else if card == nil, let item = model.waitingItem(for: ref), item.answer == "reply", let question = DialogAnswer.question(item) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Asks you a question").font(.caption.weight(.semibold)).foregroundStyle(Theme.waiting)
                Text(question).font(.subheadline).foregroundStyle(Theme.textPrimary).fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Theme.surface)
            .overlay(alignment: .bottom) { Divider() }
            .accessibilityElement(children: .combine)
        }
    }

    private func refresh() async {
        await chat.load(ref: ref, api: model.api, engineHint: engine)
        if let tmux { await screen.refresh(host: ref.hostArg, target: tmux, api: model.api) }
    }

    /// Initial load, then poll every 4 s until the view goes away (the task is cancelled).
    private func chatLoop() async {
        await chat.load(ref: ref, api: model.api, engineHint: engine)
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(4))
            if Task.isCancelled { break }
            await chat.poll(ref: ref, api: model.api, engineHint: engine)
        }
    }
}

#Preview {
    NavigationStack { SessionDetailView(ref: MockDroverAPI.sessionsFixture[0].ref) }
        .environment(AppModel.preview())
}
