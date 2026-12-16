import AppKit
import DroverKit
import Network

/// Tells the store when the Mac wakes from sleep, the network route changes or the app becomes active, so it reconnects
/// the stream and refreshes at once instead of waiting out a backoff or a poll interval. The store applies DroverKit's
/// `LifecycleGate` (one reconnect for a burst of signals).
@MainActor
final class LifecycleObservers {
    // nonisolated(unsafe) so deinit (nonisolated) can remove the observers; only touched on the main actor otherwise
    // (the same pattern as HotkeyManager's refs).
    nonisolated(unsafe) private var tokens: [NSObjectProtocol] = []
    private let monitor = NWPathMonitor()

    init(store: MenuBarStore) {
        let workspace = NSWorkspace.shared.notificationCenter
        tokens.append(workspace.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { store.lifecycle(.wokeFromSleep) }
        })
        tokens.append(NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { store.lifecycle(.becameActive) }
        })
        monitor.pathUpdateHandler = { path in
            // Status plus the interfaces it runs over: a change of either is a new route.
            let signature = "\(path.status)|" + path.availableInterfaces.map { "\($0.type)" }.joined(separator: ",")
            Task { @MainActor in store.networkPath(signature) }
        }
        monitor.start(queue: DispatchQueue(label: "dev.drover.menubar.path"))
    }

    deinit {
        monitor.cancel()
        let workspace = NSWorkspace.shared.notificationCenter
        for t in tokens { workspace.removeObserver(t); NotificationCenter.default.removeObserver(t) }
    }
}
