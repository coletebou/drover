import DroverKit
import SwiftUI

/// One session waiting on you: the question, then what answers it. A dialog gets one button per key the
/// daemon listed (each option with its label, then Enter and Esc), pressed with `sessions.answer` on the
/// screen the row shows; a question asked in text gets Reply. A daemon from before dialog keys gets Open and
/// Reply only: there are no fixed chips, since a key the dialog does not take presses nothing.
struct WaitingRow: View {
    let item: WaitingItem
    let store: MenuBarStore
    let actions: PopoverActions

    @State private var replying = false
    @State private var text = ""
    @State private var sending = false
    @State private var errorText: String?
    @FocusState private var fieldFocused: Bool

    private var icon: String {
        switch item.kind {
        case .decision: "checklist"
        case .question: "questionmark.bubble"
        default: "bell"
        }
    }

    private var age: String? {
        guard let d = item.sinceDate else { return nil }
        return RelativeTime.ago(d)
    }

    var body: some View {
        if let approval = item.approval {
            // One view per request: the bot's next request starts afresh, and a press on the last one's buttons ends with it.
            ApprovalRow(item: item, approval: approval, store: store, actions: actions).id(approval.id)
        } else {
            sessionRow
        }
    }

    @ViewBuilder
    private var sessionRow: some View {
        let plan = store.answerPlan(for: item)
        let state = store.answerState(for: item)
        let awaiting = store.isAwaitingScreen(item)
        VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: icon)
                        .foregroundStyle(Theme.waiting)
                        .accessibilityHidden(true)
                    Text(item.label.primary).foregroundStyle(Theme.text)
                    Spacer(minLength: 4)
                    if let age {
                        Text(age).font(.caption).foregroundStyle(Theme.secondaryText)
                    }
                }
                Text("\(item.label.secondary) \u{00B7} \(item.engineLabel)")
                    .font(Theme.mono)
                    .foregroundStyle(Theme.secondaryText)
                // In full: the dialog's own question, never clipped to a line or two (a reply is typed to it).
                Text(question(plan))
                    .font(.callout)
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)

            if case .keys(_, let buttons) = plan, !awaiting {
                FlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(buttons) { b in keyButton(b, pressing: state?.pressing) }
                }
                .help(store.canAct ? "" : "Add the main token in Settings to answer.")
            }

            HStack(spacing: 6) {
                Button("Open") { actions.openWaiting(item) }
                    .help("Open \(item.name)")
                if offersReply(plan) {
                    Button(replying ? "Cancel" : "Reply") { toggleReply() }
                        .disabled(!store.canAct)
                        .help(store.canAct ? "Reply to \(item.name)" : "Add the main token in Settings to reply.")
                }
                Spacer(minLength: 4)
                if let pressing = state?.pressing {
                    ProgressView().controlSize(.small)
                    Text("Sending \(AnswerOutcome.keyName(pressing))")
                        .font(.caption)
                        .foregroundStyle(Theme.secondaryText)
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)

            if replying {
                HStack(spacing: 6) {
                    TextField("Reply to \(item.name)", text: $text)
                        .textFieldStyle(.roundedBorder)
                        .focused($fieldFocused)
                        .disabled(sending || !store.canAct)
                        .onSubmit { send(text) }
                        .onExitCommand { collapse() }
                    if sending {
                        ProgressView().controlSize(.small)
                            .accessibilityLabel("Sending")
                    } else {
                        Button("Send") { send(text) }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(!store.canAct || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }

            if let message = state?.message {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(state?.isError == true ? Theme.error : Theme.idle)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.updatesFrequently)
            } else if let errorText {
                Text(errorText).font(.caption).foregroundStyle(Theme.error)
            }

            // The reply just sent was refused: a dialog is on its screen. What it asks, and the two ways past it; the
            // typed text stays in the field, and the key buttons above answer the dialog once the board shows it.
            if let refusal = store.refusal(for: item) {
                refusalRow(refusal)
            }

            // The daemon's warning about the reply just sent (a slash command typed into the inbox does not run).
            if let warning = store.messageWarning(for: item) {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Theme.waiting)
                        .accessibilityHidden(true)
                    Text(warning)
                        .font(.caption)
                        .foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Warning: \(warning)")
                .accessibilityAddTraits(.updatesFrequently)
            }
        }
        .padding(.vertical, 6)
    }

    private func refusalRow(_ r: AgentSendResult) -> some View {
        let words = ReplyRefusalText.text(r)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: AgentState.blocked.symbol)
                    .foregroundStyle(Theme.waiting)
                    .accessibilityHidden(true)
                Text(words)
                    .font(.caption)
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(words)
            HStack(spacing: 6) {
                if r.isBlockedRefusal {
                    if r.canQueue {
                        Button("Queue it anyway") { send(text, queue: true) }
                            .help("Delivered through its inbox: read once the dialog is answered")
                    }
                    Button("Type it anyway") { send(text, force: true, via: "pane") }
                        .help("Typed into its terminal now: Enter may answer the dialog")
                }
                Button("Dismiss") { store.dismissRefusal() }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(sending || !store.canAct || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func question(_ plan: AnswerPlan) -> String {
        if case .keys(let q?, _) = plan, !q.isEmpty { return q }
        return item.displayQuestion
    }

    /// A dialog answers to keys; a question in text, or a row without keys (older daemon), takes a reply.
    private func offersReply(_ plan: AnswerPlan) -> Bool {
        if case .keys = plan { return false }
        return true
    }

    private func keyButton(_ b: AnswerButton, pressing: String?) -> some View {
        Button { press(b.key) } label: {
            HStack(spacing: 3) {
                if b.selected {
                    // Claude Code's highlight marker: the option Enter picks.
                    Text("\u{203A}").fontWeight(.bold).accessibilityHidden(true)
                }
                Text(b.title).fontWeight(b.selected ? .semibold : .regular).lineLimit(1)
            }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(!store.canAct || pressing != nil)
        .help(b.help)
        .accessibilityLabel(b.accessibilityLabel)
        .accessibilityValue(b.selected ? "highlighted" : "")
    }

    @MainActor
    private func press(_ key: String) {
        Task { await store.answer(item, key: key) }
    }

    @MainActor
    private func toggleReply() {
        if replying { collapse() } else {
            replying = true
            fieldFocused = true
        }
    }

    @MainActor
    private func collapse() {
        replying = false
        errorText = nil
    }

    /// One send; `queue` and `force` (with `via: "pane"`) are the two ways past a refusal. A refused reply keeps the
    /// field open with its text (the row shows why); a delivered one closes it.
    @MainActor
    private func send(_ raw: String, queue: Bool = false, force: Bool = false, via: String? = nil) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !sending, store.canAct else { return }
        sending = true
        errorText = nil
        Task {
            do {
                let r = try await store.reply(to: item, text: trimmed, queue: queue, force: force, via: via)
                if r?.ok != false {
                    text = ""
                    replying = false
                }
            } catch {
                errorText = (error as? DroverError)?.userMessage ?? "Could not send."
            }
            sending = false
        }
    }
}
