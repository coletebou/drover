import SwiftUI

struct ScreenPeekView: View {
    let ref: SessionRef
    let target: String?
    let screen: ScreenStore
    var wrapLines = true
    var showKeys = true
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .caption) private var fontSize: CGFloat = 11.5
    @State private var nearBottom = true
    @State private var didInitialScroll = false

    private static let bottomID = "screen-bottom"

    private var displayText: String {
        guard let raw = screen.capture?.text else {
            return screen.error == nil ? "Loading screen..." : ""
        }
        let cleaned = ComposerText.cleanedTerminalText(raw)
        return cleaned.isEmpty ? "(empty screen)" : cleaned
    }

    var body: some View {
        if let target {
            VStack(spacing: 0) {
                if let error = screen.error {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.caption2).foregroundStyle(Theme.error)
                        Text(error).font(.caption).foregroundStyle(Theme.error).lineLimit(2)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Theme.surface)
                    .overlay(alignment: .bottom) { Divider() }
                }
                ScrollViewReader { proxy in
                    ZStack(alignment: .bottomTrailing) {
                        terminalScroll
                        if !nearBottom && screen.capture != nil {
                            Button {
                                scrollToBottom(proxy, animated: !reduceMotion)
                            } label: {
                                Image(systemName: "arrow.down")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(Theme.textPrimary)
                                    .frame(width: 32, height: 32)
                                    .background(Theme.surfaceRaised.opacity(0.95), in: Circle())
                                    .overlay(Circle().stroke(Theme.separator, lineWidth: 0.75))
                                    .shadow(color: .black.opacity(0.25), radius: 4, y: 2)
                            }
                            .buttonStyle(.plain)
                            .padding(10)
                            .accessibilityLabel("Jump to bottom")
                        }
                    }
                    .onChange(of: screen.capture?.text) { _, newText in
                        guard newText != nil else { return }
                        if !didInitialScroll {
                            didInitialScroll = true
                            scrollToBottom(proxy, animated: false)
                        } else if nearBottom {
                            scrollToBottom(proxy, animated: false)
                        }
                    }
                }
                .background(Theme.terminalBackground)
                if showKeys {
                    KeyButtonsRow(ref: ref, target: target, screen: screen)
                }
            }
            .background(Theme.terminalBackground)
            .task(id: target) {
                while !Task.isCancelled {
                    await screen.refresh(host: ref.hostArg, target: target, api: model.api)
                    try? await Task.sleep(for: .seconds(3))
                }
            }
        } else {
            ContentUnavailableView("Not in tmux", systemImage: "rectangle.dashed",
                                   description: Text("This session has no tmux pane to show."))
        }
    }

    @ViewBuilder
    private var terminalScroll: some View {
        let content = VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: displayText)
                .font(.system(size: fontSize, design: .monospaced))
                .foregroundStyle(Theme.textPrimary)
                .textSelection(.enabled)
                .fixedSize(horizontal: !wrapLines, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
            Color.clear.frame(height: 1).id(Self.bottomID)
                .onAppear { nearBottom = true }
                .onDisappear { nearBottom = false }
        }
        if wrapLines {
            ScrollView(.vertical) { content }
                .scrollDismissesKeyboard(.interactively)
        } else {
            ScrollView([.horizontal, .vertical]) { content }
                .scrollDismissesKeyboard(.interactively)
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy, animated: Bool) {
        DispatchQueue.main.async {
            if animated {
                withAnimation { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
            } else {
                proxy.scrollTo(Self.bottomID, anchor: .bottom)
            }
        }
    }
}
