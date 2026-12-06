import SwiftUI

/// How a waiting session is answered on the watch. A dialog (`answer == "keys"`) is answered with the keys the daemon
/// read from it, through `sessions.answer` for the screen it showed (`hash` as `expect`): a canned "Yes" typed into the
/// inbox would not reach it. A question (`reply`, or no `answer`) keeps the reply bar. Without the main token it is
/// read-only.
struct AnswerBar: View {
    let item: WaitingItem
    @Environment(AppModel.self) private var model
    @State private var flow = AnswerFlow()

    /// The latest summary's copy: a refused answer refreshes it, and the next press must carry the new screen's hash.
    private var current: WaitingItem { model.item(id: item.id, host: item.host) ?? item }

    var body: some View {
        switch AnswerFormat.mode(for: current, canAnswer: model.canReply) {
        case .reply:
            ReplyBar(item: item)
        case .blocked(let why):
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "iphone")
                Text(why)
            }
            .font(.footnote)
            .foregroundStyle(Palette.ink3)
        case .keys(let choices, _):
            VStack(spacing: 6) {
                if flow.showsButtons {
                    ForEach(choices) { choice in button(choice) }
                }
                phaseView
            }
        }
    }

    private func button(_ choice: AnswerChoice) -> some View {
        Button {
            Haptics.click()
            press(choice)
        } label: {
            HStack(spacing: 6) {
                // The whole label, wrapped: never cut.
                Text(choice.label).font(.footnote.weight(.semibold)).multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if flow.sending == choice.key { ProgressView().frame(width: 18, height: 18) }
            }
        }
        .buttonStyle(.bordered)
        .tint(choice.selected ? Palette.amber : nil)
        .disabled(flow.isBusy)
        .accessibilityLabel("Answer \(choice.label)")
    }

    @ViewBuilder private var phaseView: some View {
        switch flow.phase {
        case .idle, .sending:
            EmptyView()
        case .answered(let text):
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Palette.moss)
                Text(text).font(.footnote).foregroundStyle(Palette.ink)
            }
        case .failed(let text):
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Palette.brick)
                Text(text).font(.footnote).foregroundStyle(Palette.ink)
            }
        }
    }

    private func press(_ choice: AnswerChoice) {
        guard let key = flow.press(choice.key) else { return }
        let target = current
        Task {
            let result: Result<SessionAnswerResult, Error>
            do { result = .success(try await model.answer(target, key: key)) }
            catch { result = .failure(error) }
            flow.finished(result, choice: choice)
            if case .answered = flow.phase { Haptics.success() } else { Haptics.failure() }
        }
    }
}

#Preview("Dialog") {
    ScrollView { AnswerBar(item: PreviewData.dialogItem) }
        .environment(AppModel.preview())
}

#Preview("Dialog, not paired") {
    ScrollView { AnswerBar(item: PreviewData.dialogItem) }
        .environment(AppModel.preview(canReply: false))
}
