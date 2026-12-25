import DroverKit
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// An image ready to upload: already scaled and JPEG encoded.
struct ComposerAttachment: Identifiable {
    let id = UUID()
    let name: String
    let jpeg: Data
    let thumbnail: UIImage?
}

/// One composer for the agent: `agents.send` picks its inbox or its terminal. A send refused because the agent waits on a
/// dialog keeps the text and shows what it asks, with its answer buttons and "Queue it anyway" / "Type it anyway".
struct ComposerView: View {
    let ref: SessionRef
    let tmux: String?
    let chat: ChatStore
    let screen: ScreenStore

    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var thumb: CGFloat = 52

    @State private var text = ""
    /// Bumped synchronously on every edit (typing and dictation), so a send clears only a draft nobody
    /// touched while it was in flight.
    @State private var textRevision = 0

    private var editableText: Binding<String> {
        Binding(get: { text }, set: { text = $0; textRevision &+= 1 })
    }
    @State private var attachments: [ComposerAttachment] = []
    @State private var error: String?
    /// The last message was delivered with a warning (a slash command that did not run): what it says, and, with a pane,
    /// a way to type the same text there.
    @State private var warning: SendWarning?
    /// The last send was refused: the agent waits on what this says.
    @State private var refusal: AgentSendResult?
    /// The last delivered send's receipt ("Sent", "Queued: read at its next step"), cleared after a moment.
    @State private var receipt: String?
    @State private var dictation = DictationController()
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showPhotos = false
    @State private var showFiles = false

    private static let maxAttachments = 4

    private var canWrite: Bool { model.hasMainToken }
    private var canSend: Bool { canWrite && !chat.sendInFlight && ComposerText.canSend(text: text, attachmentCount: attachments.count) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !attachments.isEmpty { chips }
            if let refusal { refusalRow(refusal) }
            if let warning { warningRow(warning) }
            if let receipt, error == nil, refusal == nil {
                Label(receipt, systemImage: "checkmark").font(.caption).foregroundStyle(Theme.textSecondary)
                    .accessibilityElement(children: .combine)
            }
            if let message = error ?? dictation.errorMessage {
                Text(message).font(.caption).foregroundStyle(Theme.error)
            }
            let layout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
                : AnyLayout(HStackLayout(alignment: .bottom, spacing: 8))
            layout {
                HStack(spacing: 4) {
                    attachMenu
                }
                HStack(alignment: .bottom, spacing: 6) {
                    TextField("Message", text: editableText, axis: .vertical)
                        .font(.subheadline)
                        .lineLimit(1...5)
                        .textFieldStyle(.plain)
                        .padding(.vertical, 8)
                        .padding(.leading, 12)
                        .padding(.trailing, dictation.isAvailable ? 2 : 8)
                        .disabled(!canWrite)
                    if dictation.isAvailable {
                        micButton
                            .padding(.trailing, 4)
                            .padding(.bottom, 2)
                    }
                    sendButton
                        .padding(.trailing, 4)
                        .padding(.bottom, 4)
                }
                .background(Theme.surfaceRaised, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .stroke(Theme.separator, lineWidth: 0.75)
                )
            }
            if !canWrite {
                Text("Read-only token: add the main token in Settings to reply.")
                    .font(.caption).foregroundStyle(Theme.textSecondary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Theme.surface)
        .overlay(alignment: .top) { Divider() }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: Self.maxAttachments, matching: .images)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            Task { await addPhotos(items) }
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.image], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { Task { await addFiles(urls) } }
        }
        .onDisappear { dictation.stop() }
        .onChange(of: dictation.errorMessage) { _, message in
            if let message { A11y.announce(message) }
        }
    }

    // MARK: pieces

    /// The agent refused the message because it waits on a dialog: what it asks, the dialog's own answer buttons
    /// (the answer card, `sessions.answer`), and the two ways to send anyway. The text stays in the field.
    private func refusalRow(_ r: AgentSendResult) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: AgentState.blocked.symbol).font(.caption).foregroundStyle(Theme.waiting).accessibilityHidden(true)
                Text(ComposerText.refusalText(r)).font(.caption).foregroundStyle(Theme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let item = ComposerText.waitingItem(from: r, ref: ref) {
                DialogAnswerCard(item: item, showsQuestion: false)
            } else if !r.options.isEmpty {
                Text(r.options.map { "\($0.n). \($0.label)" }.joined(separator: "\n"))
                    .font(.caption).foregroundStyle(Theme.textSecondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                if r.canQueue {
                    Button("Queue it anyway") { Task { await send(queue: true) } }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(DroverActionButtonStyle(tint: Theme.waiting, centered: true))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(!canSend)
                        .accessibilityHint("Delivers it through its inbox: it is read once the dialog is answered")
                }
                if tmux != nil || r.via == "pane" {
                    Button("Type it anyway") { Task { await send(force: true, via: "pane") } }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(DroverActionButtonStyle(tint: Theme.waiting, centered: true))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(!canSend)
                        .accessibilityHint("Types it into its terminal now: Enter would answer the dialog")
                }
                Button("Dismiss") { refusal = nil }
                    .font(.caption).foregroundStyle(Theme.textSecondary).buttonStyle(.plain)
            }
        }
        .accessibilityElement(children: .contain)
    }

    /// The daemon delivered the message with a warning: say it in full, and offer to type the same text into the pane.
    private func warningRow(_ w: SendWarning) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(Theme.waiting).accessibilityHidden(true)
                Text(w.text).font(.caption).foregroundStyle(Theme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                if w.canSendToPane {
                    Button("Send to pane") { Task { await sendWarnedToPane(w) } }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(DroverActionButtonStyle(tint: Theme.waiting, centered: true))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(!canWrite || chat.sendInFlight)
                        .accessibilityHint("Types the same message into the terminal pane, where it runs")
                }
                Button("Dismiss") { warning = nil }
                    .font(.caption).foregroundStyle(Theme.textSecondary).buttonStyle(.plain)
            }
        }
        .accessibilityElement(children: .contain)
    }

    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { a in
                    ZStack(alignment: .topTrailing) {
                        Group {
                            if let img = a.thumbnail {
                                Image(uiImage: img).resizable().scaledToFill()
                            } else {
                                Image(systemName: "photo").foregroundStyle(Theme.textSecondary)
                            }
                        }
                        .frame(width: thumb, height: thumb)
                        .background(Theme.surfaceRaised)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .accessibilityLabel("Attached image \(a.name)")
                        Button {
                            attachments.removeAll { $0.id == a.id }
                            A11y.announce("Attachment removed")
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .symbolRenderingMode(.palette)
                                .foregroundStyle(Theme.textPrimary, Theme.surface)
                                .frame(minWidth: 28, minHeight: 28)
                        }
                        .buttonStyle(.plain)
                        .offset(x: 8, y: -8)
                        .accessibilityLabel("Remove \(a.name)")
                    }
                    .padding(.trailing, 4)
                }
            }
            .padding(.top, 6)
        }
    }

    private var attachMenu: some View {
        Menu {
            Button("Photo library", systemImage: "photo.on.rectangle") { showPhotos = true }
            Button("Paste image", systemImage: "doc.on.clipboard") { Task { await addPasteboard() } }
                .disabled(!UIPasteboard.general.hasImages)
            Button("Files", systemImage: "folder") { showFiles = true }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Theme.textSecondary)
                .frame(width: 34, height: 34)
                .background(Theme.surfaceRaised, in: Circle())
                .overlay(Circle().stroke(Theme.separator, lineWidth: 0.75))
        }
        .frame(minWidth: 36, minHeight: 36)
        .disabled(!canWrite || attachments.count >= Self.maxAttachments)
        .accessibilityLabel("Attach image")
        .accessibilityHint("Choose a photo, a clipboard image or a file")
    }

    private var micButton: some View {
        Button {
            Haptics.tap()
            dictation.toggle(base: text) { text = $0; textRevision &+= 1 }
        } label: {
            Image(systemName: dictation.isListening ? "mic.fill" : "mic")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(dictation.isListening ? Theme.error : Theme.textSecondary)
                .frame(width: 30, height: 30)
        }
        .buttonStyle(.plain)
        .disabled(!canWrite || !dictation.isAvailable)
        .accessibilityLabel("Dictate")
        .accessibilityValue(dictation.isListening ? "Listening" : "")
        .accessibilityHint(dictation.isAvailable
            ? (dictation.isListening ? "Stops dictation" : "Speak to fill in the message")
            : "On-device dictation is not available for this language")
    }

    private var sendButton: some View {
        Button {
            Task { await send() }
        } label: {
            Group {
                if chat.sendInFlight {
                    ProgressView().controlSize(.mini).tint(Theme.background)
                } else {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(canSend ? Theme.background : Theme.textSecondary)
                }
            }
            .frame(width: 30, height: 30)
            .background(canSend ? Theme.textPrimary : Theme.separator.opacity(0.6), in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .keyboardShortcut(.return, modifiers: .command)
        .accessibilityLabel("Send")
        .accessibilityValue(chat.sendInFlight ? "Sending" : "")
        .accessibilityHint("Sends the message to the agent")
    }

    // MARK: attachments

    private func addPhotos(_ items: [PhotosPickerItem]) async {
        defer { photoItems = [] }
        for item in items {
            guard attachments.count < Self.maxAttachments else { break }
            guard let data = try? await item.loadTransferable(type: Data.self) else {
                error = "That photo could not be loaded."
                continue
            }
            await add(data: data)
        }
    }

    private func addFiles(_ urls: [URL]) async {
        for url in urls {
            guard attachments.count < Self.maxAttachments else { break }
            let data = await Task.detached { () -> Data? in
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                return try? Data(contentsOf: url)
            }.value
            guard let data else { error = "That file could not be read."; continue }
            await add(data: data)
        }
    }

    private func addPasteboard() async {
        guard let image = UIPasteboard.general.image, let data = image.jpegData(compressionQuality: 1) else {
            error = "There is no image on the clipboard."
            return
        }
        await add(data: data)
    }

    private func add(data: Data) async {
        if ComposerText.isTooLarge(data.count) { error = "That image is larger than 20 MB."; return }
        let processed = await Task.detached { Self.prepare(data) }.value
        guard let processed else { error = "That file is not an image I can read."; return }
        if ComposerText.isTooLarge(processed.count) { error = "That image is larger than 20 MB."; return }
        let thumbnail = UIImage(data: processed)?.preparingThumbnail(of: CGSize(width: 160, height: 160))
        attachments.append(ComposerAttachment(name: "image-\(attachments.count + 1).jpg", jpeg: processed, thumbnail: thumbnail))
        error = nil
    }

    /// Scales so the longest side is at most 2048 px and encodes JPEG at quality 0.8.
    private nonisolated static func prepare(_ data: Data) -> Data? {
        guard let image = UIImage(data: data) else { return nil }
        let size = image.size
        let (w, h) = ComposerText.fitSize(Double(size.width), Double(size.height), maxSide: ComposerText.maxSide)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: w, height: h), format: format)
        return renderer.jpegData(withCompressionQuality: 0.8) { _ in
            image.draw(in: CGRect(x: 0, y: 0, width: w, height: h))
        }
    }

    // MARK: send

    /// Types the warned message into the pane (`tmux.send`), where a slash command runs as one.
    private func sendWarnedToPane(_ w: SendWarning) async {
        guard let pane = w.pane, canWrite, !chat.sendInFlight else { return }
        chat.sendInFlight = true
        defer { chat.sendInFlight = false }
        let api = model.api
        do {
            let r = try await api.sendToPane(host: ref.hostArg, target: pane, text: w.message, enter: true)
            if r.refused == true {
                error = "A dialog is on screen. Answer it with the keys first."
                Haptics.warning()
                A11y.announce("Not sent to the pane. A dialog is on screen.")
                return
            }
            if r.ok == false { throw DroverError.server(r.error ?? r.reason ?? "The pane did not accept the text.") }
            warning = nil
            error = nil
            Haptics.success()
            A11y.announce("Message sent to the pane")
            await screen.refresh(host: ref.hostArg, target: pane, api: api)
        } catch {
            self.error = error.localizedDescription
            Haptics.failure()
            A11y.announce("Not sent to the pane. \(error.localizedDescription)")
        }
    }

    /// One send (`agents.send`, or the old ops on an older daemon). `queue` and `force` are the "anyway" resends of a
    /// refused one; `via: "pane"` makes "Type it anyway" type even where the agent has an inbox.
    private func send(queue: Bool = false, force: Bool = false, via: String? = nil) async {
        guard canSend else { return }
        dictation.stop()
        error = nil
        warning = nil
        refusal = nil
        receipt = nil
        chat.sendInFlight = true
        defer { chat.sendInFlight = false }

        // Snapshot every input before the first suspension: edits made while this send runs belong to the
        // next message and are kept.
        let api = model.api
        let sentAttachments = attachments
        let sentText = text
        let sentRevision = textRevision
        let sentPane = tmux
        var outcome = "Message sent"
        do {
            var paths: [String] = []
            for a in sentAttachments {
                let r = try await api.upload(ref, name: a.name, mime: "image/jpeg", data: a.jpeg)
                paths.append(r.path)
            }
            let message = ComposerText.build(text: sentText, paths: paths)

            let id = chat.addPending(message, status: .sending)
            let r: AgentSendResult
            do {
                r = try await api.sendToAgent(ref, text: message, queue: queue, force: force, via: via, pane: sentPane)
            } catch {
                chat.removePending(id)
                throw error
            }
            guard r.ok else {
                // Refused: nothing went, the text stays. A dialog shows what it asks, with its answer buttons.
                chat.removePending(id)
                if r.isBlockedRefusal { refusal = r } else { self.error = ComposerText.refusalText(r) }
                Haptics.warning()
                A11y.announce(ComposerText.refusalText(r))
                return
            }
            chat.setPending(id, status: r.queued ? .queued : .sent)
            outcome = ComposerText.receipt(r)
            // Delivered, but maybe not as meant: a slash command through the inbox is plain text.
            if let w = ComposerText.warning(for: MessageResult(warning: r.warning), message: message, pane: sentPane) {
                warning = w
                outcome += ". " + w.text
            } else {
                showReceipt(outcome)
            }
            if r.via == "pane", let pane = sentPane { await screen.refresh(host: ref.hostArg, target: pane, api: api) }
            Haptics.success()
            A11y.announce(outcome)
            if textRevision == sentRevision { text = "" }
            let sentIDs = Set(sentAttachments.map(\.id))
            attachments.removeAll { sentIDs.contains($0.id) }
        } catch {
            self.error = error.localizedDescription
            Haptics.failure()
            A11y.announce("Message failed. \(error.localizedDescription)")
        }
    }

    /// Shows a receipt for a few seconds, unless another took its place.
    private func showReceipt(_ text: String) {
        receipt = text
        Task {
            try? await Task.sleep(for: .seconds(4))
            if receipt == text { receipt = nil }
        }
    }
}
