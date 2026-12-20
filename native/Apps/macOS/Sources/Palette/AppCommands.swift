import SwiftUI

/// Menu bar commands (Cmd+K palette, refresh, tabs, Stop, request and dialog answers, Terminal's keys, the manager).
struct AppCommands: Commands {
    let model: AppModel

    private var selected: SessionItem? { model.selectedSession }
    private var hasSelection: Bool { selected != nil }
    private var hasPane: Bool { selected?.tmuxTarget != nil }

    var body: some Commands {
        CommandMenu("Session") {
            Button("Command palette") { model.isPaletteOpen.toggle() }
                .keyboardShortcut("k", modifiers: .command)
            Button("Refresh") { Task { await model.refresh() } }
                .keyboardShortcut("r", modifiers: .command)
            Divider()
            Button("Next session") { model.selectNext() }
                .keyboardShortcut(.downArrow, modifiers: [.command, .option])
            Button("Previous session") { model.selectPrevious() }
                .keyboardShortcut(.upArrow, modifiers: [.command, .option])
            Button("Reply") { model.focusComposer() }
                .keyboardShortcut("r", modifiers: [.command, .shift])
                .disabled(!hasSelection && !model.showsManager)
            Divider()
            Button("Chat") { model.detailTab = .chat }
                .keyboardShortcut("1", modifiers: .command).disabled(!hasSelection)
            Button("Terminal") { model.detailTab = .terminal }
                .keyboardShortcut("2", modifiers: .command).disabled(!hasSelection)
            Button("Info") { model.detailTab = .info }
                .keyboardShortcut("3", modifiers: .command).disabled(!hasSelection)
            Divider()
            Button("Stop") { if let s = selected { Task { await model.interrupt(s) } } }
                .keyboardShortcut(".", modifiers: .command)
                .disabled(!(selected.map { $0.isWorking && !$0.isManager } ?? false))
            Menu("Answer the request") {
                if let s = selected, let card = model.requestCard(for: s) {
                    if card.isApproval {
                        ForEach(card.choices, id: \.id) { c in
                            Button(c.label ?? c.id) { Task { await model.answerRequest(s, card, .decision(c.id)) } }
                        }
                    } else if card.questions.count == 1, !card.questions[0].multiSelect {
                        ForEach(card.questions[0].options) { o in
                            Button(o.label) { Task { await model.answerRequest(s, card, .option(o.n)) } }
                        }
                    } else {
                        Button("Open the questions") { model.detailTab = .chat }
                    }
                }
            }
            .disabled(!(selected.map { model.requestCard(for: $0) != nil } ?? false))
            Menu("Answer the dialog") {
                if let s = selected, let state = model.dialogState(s) {
                    ForEach(DialogKeys.buttons(dialog: state.dialog, keys: state.keys, held: state.held)) { b in
                        Button(b.label) { Task { await model.answer(s, key: b.key) } }
                    }
                }
            }
            .disabled(!(selected.map(model.showsAnswerCard) ?? false))
            // Raw keys are Terminal's (CONTRACT "One session"): on while Terminal is open.
            Menu("Press in terminal") {
                if let s = selected {
                    ForEach(PaneKey.basic) { key in
                        Button(key.spokenName) { model.press(key, in: s) }
                    }
                }
            }
            .disabled(!hasPane || model.detailTab != .terminal)
        }
        // Command F on the Prompts screen: its search field. Elsewhere the item is off and the key goes on as usual.
        CommandGroup(after: .textEditing) {
            Button("Search prompts") { model.prompts.focusSearch() }
                .keyboardShortcut("f", modifiers: .command)
                .disabled(model.sidebarSelection != .prompts)
            Button("Copy prompt") { if let p = model.prompts.selected { model.prompts.copy(p) } }
                .keyboardShortcut("c", modifiers: [.command, .shift])
                .disabled(model.sidebarSelection != .prompts || model.prompts.selected == nil)
        }
        CommandGroup(after: .sidebar) {
            Divider()
            Button("Manager") { model.showManagerInWindow() }
                .keyboardShortcut("0", modifiers: [.command, .control])
            Button("All agents") { model.sidebarSelection = .all }
                .keyboardShortcut("1", modifiers: [.command, .control])
            Button("Waiting on you") { model.sidebarSelection = .lane(.waiting) }
                .keyboardShortcut("2", modifiers: [.command, .control])
            Button("Working") { model.sidebarSelection = .lane(.working) }
                .keyboardShortcut("3", modifiers: [.command, .control])
            Button("Idle") { model.sidebarSelection = .lane(.idle) }
                .keyboardShortcut("4", modifiers: [.command, .control])
            Button("Prompts") { model.sidebarSelection = .prompts }
                .keyboardShortcut("5", modifiers: [.command, .control])
            Divider()
            Button("Manager panel") { WindowRouter.shared.toggleManagerPanel() }
                .keyboardShortcut("m", modifiers: [.command, .shift])
        }
    }
}
