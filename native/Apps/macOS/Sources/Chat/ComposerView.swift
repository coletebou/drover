import DroverKit
import SwiftUI
import UniformTypeIdentifiers

/// Composer: one send for the agent (`agents.send`: its inbox, else its terminal; the daemon picks), key buttons, file
/// drop -> uploads.put. The keys are the dialog's own when one is up (pressed through `sessions.answer`, so only on the
/// screen they were drawn from), else Enter, Esc, Ctrl-C and the arrows for the pane (`tmux.keys`). A send refused
/// because the agent waits on a dialog shows what it asks (its buttons come up above) and keeps the text, with
/// "Queue it anyway" and "Type it anyway".
struct ComposerView: View {
    let session: SessionItem
    @Environment(AppModel.self) private var model

    struct Notice: Equatable {
        enum Kind { case info, warning, error }
        var kind: Kind
        var text: String
        /// A send the agent's dialog refused: offer to queue it (inbox) or type it anyway (terminal).
        var refusal: AgentSendResult? = nil
        /// Offer "Type it in its terminal": the same text into the pane (a daemon warning said the inbox cannot run it).
        var paneText: String? = nil

        /// After a refused send: what the agent asks, with the "anyway" buttons when its screen refused it.
        static func refused(_ r: AgentSendResult) -> Notice {
            Notice(kind: r.isBlockedRefusal ? .warning : .error, text: ComposerLogic.refusalText(r),
                   refusal: r.isBlockedRefusal ? r : nil)
        }

        /// After a delivered send: its receipt ("Queued: read at its next step", "Ran /compact in its terminal").
        static func receipt(_ r: AgentSendResult) -> Notice { Notice(kind: .info, text: ComposerLogic.receiptText(r)) }
    }

    /// `notice` is one to show from the start (the snapshot harness: a refusal or a receipt).
    init(session: SessionItem, notice: Notice? = nil) {
        self.session = session
        _notice = State(initialValue: notice)
    }

    @State private var text = ""
    /// Bumped on every edit, so a finished send clears the editor only if nothing was typed meanwhile.
    @State private var editRevision = 0
    @FocusState private var focused: Bool
    @State private var attachments: [Attachment] = []
    @State private var notice: Notice?
    @State private var sending = false
    @State private var uploadsSupported = false
    @State private var importing = false

    /// TextEditor is greedy, so size it from the line count: 44 to 160 pt.
    private var editorHeight: CGFloat {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).count
        return min(160, max(44, CGFloat(lines) * 20 + 14))
    }
    private var hasPane: Bool { session.tmuxTarget != nil }
    private var readyPaths: [String] { attachments.compactMap(\.readyPath) }
    private var canSend: Bool {
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        // Wait for uploads: sending now would silently leave the pending files out of the message.
        let uploading = attachments.contains { $0.status == .uploading }
        return (hasText || !readyPaths.isEmpty) && !sending && !uploading
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            topRow
            if let notice { noticeView(notice) }
            if !attachments.isEmpty { chips }
            HStack(alignment: .bottom, spacing: 8) {
                editor
                VStack(spacing: 6) {
                    Button { importing = true } label: { Image(systemName: "paperclip") }
                        .disabled(!uploadsSupported)
                        .help(uploadsSupported ? "Attach files" : "This daemon has no upload op")
                    Button { send() } label: { Image(systemName: "paperplane.fill") }
                        .keyboardShortcut(.return, modifiers: .command)
                        .disabled(!canSend)
                        .help("Send (Return)")
                }
                .buttonStyle(.bordered).controlSize(.regular)
            }
        }
        .padding(12)
        .background(Theme.bg)
        .onAppear {
            // No focus grab here: a focused editor swallows the board's j/k/r keys. Focus comes from
            // `model.focusComposer()` (r, Reply, notification reply) or a click.
            text = model.composerDraft[session.key] ?? ""
        }
        .task(id: session.key) {
            uploadsSupported = await model.service.supportsUploads()
        }
        .onChange(of: text) { _, new in
            editRevision &+= 1
            if new.isEmpty { model.composerDraft.removeValue(forKey: session.key) }
            else { model.composerDraft[session.key] = new }
        }
        .onChange(of: model.composerFocusRequest) { _, _ in
            if let draft = model.composerDraft[session.key] { text = draft }
            focused = true
        }
        .onChange(of: session.key) { _, _ in
            text = model.composerDraft[session.key] ?? ""
            attachments = []; notice = nil
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.image, .pdf, .plainText, .data],
                      allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): addFiles(urls)
            case .failure(let err): notice = Notice(kind: .error, text: err.localizedDescription)
            }
        }
    }

    // MARK: pieces

    private var topRow: some View {
        HStack(spacing: 8) {
            StateBadge(state: session.state).help(session.stateWhy ?? "")
            Spacer(minLength: 8)
            if let state = model.dialogState(session) {
                ForEach(DialogKeys.buttons(dialog: state.dialog, keys: state.keys, held: state.held)) { b in
                    Button(b.kind == .option ? b.key : b.label) { answer(b.key) }
                        .buttonStyle(.bordered).controlSize(.small)
                        .disabled(model.answering[session.key] != nil)
                        .help(b.kind == .option ? "Pick \(b.label)" : "Press \(b.label) on the dialog")
                }
            } else {
                ForEach(PaneKey.basic) { key in
                    Button(key.label) { press(key) }
                        .buttonStyle(.bordered).controlSize(.small)
                        .disabled(!hasPane)
                        .help(hasPane ? "Press \(key.spokenName) in the pane" : "This session has no tmux pane")
                        .accessibilityLabel("Press \(key.spokenName)")
                }
            }
        }
    }

    private var editor: some View {
        let base = ZStack(alignment: .topLeading) {
            TextEditor(text: $text)
                .font(.body)
                .scrollContentBackground(.hidden)
                .focused($focused)
                .padding(.horizontal, 4).padding(.vertical, 4)
                .onKeyPress(.escape) {
                    focused = false
                    NSApp.keyWindow?.makeFirstResponder(nil)
                    return .handled
                }
                .onKeyPress(.return, phases: .down) { press in
                    if press.modifiers.contains(.shift) { return .ignored }
                    send()
                    return .handled
                }
            if text.isEmpty {
                Text("Message \(session.name)")
                    .foregroundStyle(Theme.ink4)
                    .padding(.horizontal, 9).padding(.vertical, 4)
                    .allowsHitTesting(false)
            }
        }
        .frame(height: editorHeight)
        .background(Theme.bg2, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
        return Group {
            if uploadsSupported {
                base.dropDestination(for: URL.self) { urls, _ in
                    let files = urls.filter(\.isFileURL)
                    guard !files.isEmpty else { return false }
                    addFiles(files)
                    return true
                }
            } else {
                base
            }
        }
    }

    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(attachments) { a in
                    HStack(spacing: 5) {
                        switch a.status {
                        case .uploading: ProgressView().controlSize(.mini)
                        case .ready: Image(systemName: "checkmark").foregroundStyle(Theme.moss)
                        case .failed: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.brick)
                        }
                        Text(a.name).font(Theme.mono).foregroundStyle(Theme.ink2).lineLimit(1)
                        Button { attachments.removeAll { $0.id == a.id } } label: { Image(systemName: "xmark") }
                            .buttonStyle(.plain).foregroundStyle(Theme.ink3)
                            .help("Remove")
                    }
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Theme.bg2, in: Capsule())
                    .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
                    .help(chipHelp(a))
                }
            }
        }
    }

    private func chipHelp(_ a: Attachment) -> String {
        switch a.status {
        case .uploading: "Uploading"
        case .ready(let p): p
        case .failed(let m): m
        }
    }

    private func noticeView(_ n: Notice) -> some View {
        let (fg, bg): (Color, Color) = switch n.kind {
        case .info: (Theme.ink2, Theme.bg2)
        case .warning: (Theme.amber, Theme.wash(Theme.amber))
        case .error: (Theme.brick, Theme.wash(Theme.brick))
        }
        return HStack(spacing: 8) {
            Text(n.text).font(.callout).foregroundStyle(fg)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            if let r = n.refusal {
                if r.canQueue {
                    Button("Queue it anyway") { send(queue: true) }.controlSize(.small)
                        .help("Deliver it through its inbox: it is read once the dialog is answered")
                }
                if hasPane || r.via == "pane" {
                    Button("Type it anyway") { send(force: true, via: "pane") }.controlSize(.small)
                        .help("Type it into its terminal now: Enter would answer the dialog")
                }
            }
            if let paneText = n.paneText {
                Button("Type it in its terminal") { sendToPane(paneText) }.controlSize(.small)
                    .help("Type the same text into its terminal, where a command runs")
            }
            Button { notice = nil } label: { Image(systemName: "xmark") }
                .buttonStyle(.plain).foregroundStyle(fg).help("Dismiss")
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(bg, in: RoundedRectangle(cornerRadius: 6))
    }

    // MARK: actions

    private func press(_ key: PaneKey) {
        model.press(key, in: session)
    }

    private func answer(_ key: String) {
        let s = session
        Task { await model.answer(s, key: key) }
    }

    /// One send (`agents.send`, or the old ops on an older daemon). `queue` and `force` are the "anyway" resends of a
    /// refused one; `via: "pane"` makes "Type it anyway" type even where the agent has an inbox.
    private func send(queue: Bool = false, force: Bool = false, via: String? = nil) {
        guard canSend else { return }
        let submittedRevision = editRevision
        let submittedIDs = Set(attachments.filter { $0.readyPath != nil }.map(\.id))
        let body = ComposerLogic.compose(
            text: text.trimmingCharacters(in: .whitespacesAndNewlines),
            attachmentPaths: readyPaths, host: session.host)
        let service = model.service
        let session = session
        sending = true
        notice = nil
        Task {
            defer { sending = false; model.scheduleRefresh() }
            do {
                let r = try await service.sendToAgent(session, text: body, queue: queue, force: force, via: via)
                guard r.ok else {
                    // Refused: the text stays. A dialog's buttons come up above; the notice says what it asks.
                    model.noteRefusal(r, for: session)
                    notice = .refused(r)
                    return
                }
                sent(submittedRevision, submittedIDs)
                // Delivered, but the daemon says it may not do what was meant (a slash command is plain text in the inbox).
                if let w = ComposerLogic.warningNotice(r.warning, body: body, hasPane: session.tmuxTarget != nil) {
                    notice = Notice(kind: .warning, text: w.text, paneText: w.paneText)
                } else {
                    flash(.receipt(r))
                }
            } catch {
                notice = Notice(kind: .error, text: error.localizedDescription)
            }
        }
    }

    /// A receipt ("Sent", "Queued: read at its next step") that clears itself unless something replaced it.
    private func flash(_ n: Notice) {
        notice = n
        Task {
            try? await Task.sleep(for: .seconds(5))
            if notice == n { notice = nil }
        }
    }

    /// "Send to pane" on a warning: the same text, typed into the pane (the dialog guard still applies).
    private func sendToPane(_ paneText: String) {
        guard let pane = session.tmuxTarget, !sending else { return }
        let service = model.service, session = session
        sending = true
        notice = nil
        Task {
            defer { sending = false; model.scheduleRefresh() }
            do {
                let r = try await service.sendToPane(target: pane, host: session.host, text: paneText, enter: true, force: false)
                if r.refused {
                    notice = Notice(kind: .warning, text: "A dialog is on screen. Answer it with its buttons, then send again.")
                } else {
                    flash(Notice(kind: .info, text: "Typed into its terminal"))
                }
            } catch {
                notice = Notice(kind: .error, text: error.localizedDescription)
            }
        }
    }

    /// Clear only what was sent: the user may have typed the next message or added files meanwhile.
    private func sent(_ submittedRevision: Int, _ submittedIDs: Set<UUID>) {
        if editRevision == submittedRevision {
            text = ""
            model.composerDraft.removeValue(forKey: session.key)
        }
        attachments.removeAll { submittedIDs.contains($0.id) }
    }

    private func addFiles(_ urls: [URL]) {
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let name = url.lastPathComponent
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            if size > ComposerLogic.maxUploadBytes {
                notice = Notice(kind: .error, text: "\(name) is larger than 20 MB")
                continue
            }
            let data: Data
            do { data = try Data(contentsOf: url) } catch {
                notice = Notice(kind: .error, text: "Could not read \(name): \(error.localizedDescription)")
                continue
            }
            if data.count > ComposerLogic.maxUploadBytes {
                notice = Notice(kind: .error, text: "\(name) is larger than 20 MB")
                continue
            }
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            let item = Attachment(name: name, status: .uploading)
            attachments.append(item)
            let service = model.service, session = session
            Task {
                let status: Attachment.Status
                do { status = .ready(try await service.upload(for: session, fileName: name, mime: mime, data: data)) }
                catch { status = .failed(error.localizedDescription) }
                if let i = attachments.firstIndex(where: { $0.id == item.id }) { attachments[i].status = status }
            }
        }
    }
}
