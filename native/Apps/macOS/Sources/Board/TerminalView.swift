import AppKit
import SwiftUI

/// Terminal: the session's live tmux pane, one view of the session (CONTRACT "One session"), and the only place raw keys
/// (`tmux.keys`: Enter, Esc, Ctrl-C, the arrows) and pasting (`tmux.send`) are offered. It never changes what the
/// composer does. Captured about every 1.5 s while visible (and the window is on screen), drawn by an NSTextView (no
/// wrapping by default, horizontal scroll) that keeps your scroll position unless you are at the bottom. Each capture is
/// also the session's newest screen reading (AppModel.note), so a screen dialog's bar here, its card in Chat and the
/// board row all show the dialog that is really up.
struct TerminalView: View {
    let session: SessionItem
    @Environment(AppModel.self) private var model
    @State private var capture: ScreenCapture?
    @State private var errorText: String?
    @AppStorage("drover.screenWrap") private var wrap = false
    /// The paste field: typed into the pane as it is (with Enter after, unless that is off).
    @State private var paste = ""
    @AppStorage("drover.terminalPasteEnter") private var pasteEnter = true
    @State private var pasting = false
    @State private var pasteNotice: (text: String, offersForce: Bool)?

    static let pollSeconds = 1.5

    var body: some View {
        if let target = session.tmuxTarget {
            VStack(spacing: 0) {
                topBar(target)
                Divider().overlay(Theme.line)
                if let errorText {
                    Text(errorText).font(.caption).foregroundStyle(Theme.brick)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16).padding(.vertical, 6)
                        .background(Theme.wash(Theme.brick))
                }
                if model.showsAnswerCard(session) {
                    DialogAnswerView(session: session, style: .bar)
                    Divider().overlay(Theme.line)
                }
                PaneTextView(text: capture?.text ?? "", wrap: wrap)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Theme.bg2)
                    .accessibilityLabel("Pane \(target)")
                Divider().overlay(Theme.line)
                keyBar(target)
            }
            .onAppear { if let draft = model.terminalDraft.removeValue(forKey: session.key) { paste = draft } }
            // Restarts on another session or after a key press (a capture right away), never per server event.
            .task(id: "\(session.key)#\(model.screenPoke)") { await poll(target: target) }
        } else {
            ContentUnavailableView("No terminal", systemImage: "terminal",
                                   description: Text("This session has no tmux pane to show. Chat and its composer still reach it."))
        }
    }

    private func poll(target: String) async {
        let service = model.service
        while !Task.isCancelled {
            if model.isMainWindowVisible {
                let t0 = PerfLog.now()
                do {
                    let c = try await service.capture(target: target, host: session.host, lines: 200)
                    if c != capture { capture = c }
                    // The daemon's classification, the dialog read the way it reads it (same hash for a press). Not for a
                    // dialog the session reports itself: the pane shows none, and a reading of it would wipe the card.
                    // (The board's current strip: this task started with the session as it was then.)
                    let current = model.session(forKey: session.key) ?? session
                    if !current.reported { model.note(reading: ScreenDialog.read(capture: c), for: current) }
                    errorText = nil
                    PerfLog.log("screen capture", since: t0, "\(c.text.utf8.count / 1024) KB")
                } catch is CancellationError {
                    return
                } catch {
                    if Task.isCancelled { return }
                    errorText = error.localizedDescription
                }
            }
            do { try await Task.sleep(for: .seconds(Self.pollSeconds)) } catch { return }
        }
    }

    private func topBar(_ target: String) -> some View {
        let badge = Self.badge(for: capture?.state ?? session.screen)
        return HStack(spacing: 8) {
            Text(badge.text)
                .font(.caption.weight(.medium)).foregroundStyle(badge.color)
                .padding(.horizontal, 8).padding(.vertical, 2)
                .background(Capsule().fill(Theme.wash(badge.color)))
            if let r = capture?.reason {
                Text(r).font(.caption).foregroundStyle(Theme.ink3).lineLimit(1)
            }
            Spacer()
            Toggle("Wrap", isOn: $wrap)
                .toggleStyle(.checkbox).controlSize(.small)
                .help("Wrap long lines")
            Text(target).font(Theme.mono).foregroundStyle(Theme.ink3).textSelection(.enabled)
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
        .accessibilityElement(children: .combine)
    }

    /// Raw keys and the paste field: what used to sit beside the composer, here only.
    private func keyBar(_ target: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                ForEach(PaneKey.basic) { key in
                    Button(key.label) { model.press(key, in: session) }
                        .buttonStyle(.bordered).controlSize(.small)
                        .help("Press \(key.spokenName) in the pane")
                        .accessibilityLabel("Press \(key.spokenName)")
                }
                Spacer(minLength: 8)
                Toggle("Enter after", isOn: $pasteEnter).toggleStyle(.checkbox).controlSize(.small)
                    .help("Press Enter after the pasted text")
            }
            HStack(spacing: 6) {
                TextField("Paste into the pane", text: $paste, axis: .vertical)
                    .textFieldStyle(.roundedBorder).font(Theme.monoSmall).lineLimit(1...4)
                    .onSubmit { pasteNow(target, force: false) }
                Button("Paste") { pasteNow(target, force: false) }
                    .controlSize(.small)
                    .disabled(paste.isEmpty || pasting)
                    .help("Type this into the pane as it is (tmux.send): for what the composer does not cover")
            }
            if let n = pasteNotice {
                HStack(spacing: 8) {
                    Text(n.text).font(.caption).foregroundStyle(n.offersForce ? Theme.amber : Theme.ink3).textSelection(.enabled)
                    if n.offersForce { Button("Paste anyway") { pasteNow(target, force: true) }.controlSize(.small) }
                    Spacer(minLength: 0)
                    Button { pasteNotice = nil } label: { Image(systemName: "xmark") }.buttonStyle(.plain).foregroundStyle(Theme.ink3)
                }
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Theme.bg)
    }

    private func pasteNow(_ target: String, force: Bool) {
        guard !paste.isEmpty, !pasting else { return }
        let text = paste, service = model.service, host = session.host, enter = pasteEnter
        pasting = true
        pasteNotice = nil
        Task {
            defer { pasting = false; model.scheduleRefresh(after: 1) }
            do {
                let r = try await service.sendToPane(target: target, host: host, text: text, enter: enter, force: force)
                if r.refused {
                    pasteNotice = ("A dialog is on screen: answer it first, or paste anyway.", true)
                } else {
                    if paste == text { paste = "" }
                    pasteNotice = ("Pasted into \(target)", false)
                    model.pokeScreen()
                }
            } catch {
                pasteNotice = (error.localizedDescription, false)
            }
        }
    }

    static func badge(for state: ScreenState) -> (text: String, color: Color) {
        switch state {
        case .dialog: ("Dialog on screen", Theme.amber)
        case .busy: ("Working", Theme.steel)
        case .idle: ("Idle", Theme.moss)
        case .unknown: ("Unknown", Theme.ink3)
        }
    }
}

/// Monospaced, read-only, selectable pane text. Setting a new capture costs one text storage replace (no SwiftUI
/// relayout of hundreds of long lines); the scroll position stays unless you were at the bottom, where it follows.
struct PaneTextView: NSViewRepresentable {
    var text: String
    var wrap: Bool

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.hasHorizontalScroller = true
        scroll.autohidesScrollers = true
        scroll.drawsBackground = true
        scroll.backgroundColor = Theme.nsBg2
        guard let tv = scroll.documentView as? NSTextView else { return scroll }
        tv.isEditable = false
        tv.isSelectable = true
        tv.isRichText = false
        tv.usesFontPanel = false
        tv.drawsBackground = true
        tv.backgroundColor = Theme.nsBg2
        tv.textColor = Theme.nsInk
        tv.selectedTextAttributes = [.backgroundColor: Theme.nsSelection]
        tv.font = Self.font
        tv.textContainerInset = NSSize(width: 10, height: 10)
        tv.isAutomaticLinkDetectionEnabled = false
        tv.layoutManager?.allowsNonContiguousLayout = true
        apply(wrap: wrap, to: tv, in: scroll)
        context.coordinator.wrap = wrap
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let tv = scroll.documentView as? NSTextView else { return }
        if context.coordinator.wrap != wrap {
            context.coordinator.wrap = wrap
            apply(wrap: wrap, to: tv, in: scroll)
        }
        guard context.coordinator.text != text else { return }
        let first = context.coordinator.text == nil
        context.coordinator.text = text
        let clip = scroll.contentView
        let docHeight = tv.frame.height
        let wasAtBottom = first || clip.bounds.maxY >= docHeight - 24
        let origin = clip.bounds.origin
        tv.textStorage?.setAttributedString(NSAttributedString(string: text, attributes: [
            .font: Self.font, .foregroundColor: Theme.nsInk,
        ]))
        if wasAtBottom {
            tv.scrollToEndOfDocument(nil)
        } else {
            tv.layoutManager?.ensureLayout(for: tv.textContainer!)
            clip.scroll(to: origin)
            scroll.reflectScrolledClipView(clip)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        var text: String?
        var wrap = false
    }

    static let font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)

    private func apply(wrap: Bool, to tv: NSTextView, in scroll: NSScrollView) {
        guard let container = tv.textContainer else { return }
        if wrap {
            tv.isHorizontallyResizable = false
            container.widthTracksTextView = true
            container.containerSize = NSSize(width: scroll.contentSize.width, height: .greatestFiniteMagnitude)
            tv.frame.size.width = scroll.contentSize.width
        } else {
            tv.isHorizontallyResizable = true
            tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
            container.widthTracksTextView = false
            container.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        }
        scroll.hasHorizontalScroller = !wrap
    }
}
