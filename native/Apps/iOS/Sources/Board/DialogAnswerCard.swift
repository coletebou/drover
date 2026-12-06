import SwiftUI

/// The dialog a session shows or reports, with one button per key the daemon says answers it (`sessions.answer`, with
/// the dialog's `hash` as `expect`, on the session's host). It works for a dialog the session reports itself
/// (`reported`, a Hermes approval) and for a session that has no tmux pane. A press answers at once, then the board
/// refreshes: a refusal (the screen changed) shows its reason, and the buttons that follow carry the new hash.
/// Never a message: that would type into the session's inbox instead of answering.
struct DialogAnswerCard: View {
    let item: NativeSummary.WaitingItem
    /// The row already shows the question (the board row's headline); the detail screen does not.
    var showsQuestion = true
    @Environment(AppModel.self) private var model
    @ScaledMetric(relativeTo: .body) private var minHeight: CGFloat = 44

    private var buttons: [DialogAnswer.Button] { DialogAnswer.buttons(dialog: item.dialog, keys: item.keys) }
    private var pressing: String? { model.answeringDialogs[item.ref.key] }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if showsQuestion, let question = DialogAnswer.question(item) {
                // A String value, never a literal: Text does not read it as Markdown.
                Text(question).font(.body).foregroundStyle(Theme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if model.hasMainToken {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(buttons) { button in answerButton(button) }
                }
            } else {
                Text("Read-only token: add the main token in Settings to answer.")
                    .font(.footnote).foregroundStyle(Theme.textSecondary)
            }
        }
    }

    private func answerButton(_ b: DialogAnswer.Button) -> some View {
        Button {
            Haptics.tap()
            Task {
                await model.answerDialog(item, key: b.key)
                if let notice = model.dialogNotices[item.ref.key] {
                    if notice.isError { Haptics.failure() } else { Haptics.success() }
                    A11y.announce(notice.text)
                }
            }
        } label: {
            HStack(spacing: 8) {
                Text(b.title).font(.body.weight(b.selected ? .bold : .semibold)).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                if pressing == b.key { ProgressView().accessibilityLabel("Sending") }
            }
            .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .leading)
        }
        // Bordered, so a press is this button's, not a tap that opens the row.
        .buttonStyle(.bordered)
        .tint(Theme.waiting)
        .disabled(pressing != nil)
        .accessibilityLabel("Answer \(b.title)")
        .accessibilityHint("Sends this answer to \(item.title)")
    }
}
