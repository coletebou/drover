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

/// The one composer (CONTRACT "One session"): Send always calls `sessions.message`, and the daemon picks the transport
/// (the inbox, typed into the pane for a slash command or an agent with no inbox, a queue, a gateway, a mailbox) and says
/// which: the receipt shows under the sent message. There is no Session/Pane choice: raw keys are Terminal's. A send that
/// runs into a request is never typed into it: the request card takes the composer's place. Stop shows while it works.
struct ComposerView: View {
    let ref: SessionRef
    let tmux: String?
    let chat: ChatStore
    /// The owner chose to write while a request waits ("Write instead"): the send goes past it (`force`).
    var forceSend = false
    /// "Open Terminal" on an older daemon's warning (Terminal's key row is where the pane is driven).
    var onOpenTerminal: (() -> Void)? = nil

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
    /// A send the daemon refused for another reason (a dialog on screen, unsent input): why, with Send anyway.
    @State private var refusal: String?
    /// The message waits behind a request (`waitingOn`): say so.
    @State private var waitingNote: String?
    @State private var dictation = DictationController()
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showPhotos = false
    @State private var showFiles = false

    private static let maxAttachments = 4

    private var canWrite: Bool { model.hasMainToken }
    private var canSend: Bool { canWrite && !chat.sendInFlight && ComposerText.canSend(text: text, attachmentCount: attachments.count) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ActivityStatusRow(ref: ref)
            if forceSend {
                Text("This session waits on a request: a message sent now goes anyway.")
                    .font(.caption).foregroundStyle(Theme.waiting)
            }
            if !attachments.isEmpty { chips }
            if let warning { warningRow(warning) }
            if let refusal { refusalRow(refusal) }
            if let waitingNote {
                Text(waitingNote).font(.caption).foregroundStyle(Theme.textSecondary).fixedSize(horizontal: false, vertical: true)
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
                    TextField("Message \(model.session(for: ref)?.title ?? "session")", text: editableText, axis: .vertical)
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

    /// The daemon delivered the message with a warning: say it in full, and offer to type the same text into the pane.
    private func warningRow(_ w: SendWarning) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(Theme.waiting).accessibilityHidden(true)
                Text(w.text).font(.caption).foregroundStyle(Theme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                if w.canSendToPane, let onOpenTerminal {
                    Button("Open Terminal") { warning = nil; onOpenTerminal() }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(DroverActionButtonStyle(tint: Theme.waiting, centered: true))
                        .fixedSize(horizontal: true, vertical: false)
                        .accessibilityHint("Shows the live pane and its keys")
                }
                Button("Dismiss") { warning = nil }
                    .font(.caption).foregroundStyle(Theme.textSecondary).buttonStyle(.plain)
            }
        }
        .accessibilityElement(children: .contain)
    }

    /// Not sent, and why (a dialog on screen, text already in the input box): Send anyway types it regardless.
    private func refusalRow(_ why: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "hand.raised.fill").font(.caption).foregroundStyle(Theme.waiting).accessibilityHidden(true)
                Text("Not sent: \(why)").font(.caption).foregroundStyle(Theme.textPrimary).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Button("Send anyway") { Task { await send(force: true) } }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(DroverActionButtonStyle(tint: Theme.waiting, centered: true))
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(!canWrite || chat.sendInFlight)
                Button("Dismiss") { refusal = nil }.font(.caption).foregroundStyle(Theme.textSecondary).buttonStyle(.plain)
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
        .accessibilityHint("Sends the message; Drover picks how it gets there and says so under it")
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

    private func send(force: Bool = false) async {
        guard canSend else { return }
        dictation.stop()
        error = nil
        warning = nil
        refusal = nil
        waitingNote = nil
        chat.sendInFlight = true
        defer { chat.sendInFlight = false }

        // Snapshot every input before the first suspension: edits made while this send runs belong to the
        // next message and are kept.
        let api = model.api
        let sentAttachments = attachments
        let sentText = text
        let sentRevision = textRevision
        let sentPane = tmux
        let force = force || forceSend
        var outcome = "Message sent"
        do {
            var paths: [String] = []
            for a in sentAttachments {
                let r = try await api.upload(ref, name: a.name, mime: "image/jpeg", data: a.jpeg)
                paths.append(r.path)
            }
            let message = ComposerText.build(text: sentText, paths: paths)
            let id = chat.addPending(message, status: .sending)
            let r: MessageResult
            do { r = try await api.message(ref, text: message, force: force) }
            catch { chat.removePending(id); throw error }
            switch RequestText.outcome(r) {
            case .request(let request):
                // Never typed into the request: its card takes the composer's place; the draft stays for later.
                chat.removePending(id)
                model.noteRefusal(request, for: ref)
                Haptics.warning()
                A11y.announce("Not sent. The session waits on a request: answer it first.")
                return
            case .refused(let why):
                chat.removePending(id)
                refusal = why
                Haptics.warning()
                A11y.announce("Not sent. \(why)")
                return
            case .sent(let waitingOn):
                if r.ok == false && r.outcome?.isRefused != true {
                    chat.removePending(id)
                    throw DroverError.server(r.error ?? "The session did not accept the message.")
                }
                chat.setPending(id, status: r.queuedBehindTurn == true ? .queued : .sent, receipt: r.receipt)
                outcome = "Message sent: " + r.receipt.text
                if let waitingOn {
                    waitingNote = RequestText.waiting(waitingOn)
                    outcome += ". " + RequestText.waiting(waitingOn)
                }
                // Delivered, but maybe not as meant: an older daemon's slash command through the inbox is plain text.
                if let w = ComposerText.warning(for: r, message: message, pane: sentPane) {
                    warning = w
                    outcome += ". " + w.text
                }
            }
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
}
