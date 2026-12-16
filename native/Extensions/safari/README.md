# Drover Safari extension

A Safari Web Extension for Drover, embedded in the main Drover apps for macOS and iOS: there is no separate "Drover for Safari" app (Apple needs a containing app, and Drover is it). It is not a fork: the Chrome extension in `Extensions/chrome` is the single source of the UI and logic.

## How it is built

`build/build-resources.sh` (a zero-dependency node script) copies `Extensions/chrome` into `Extensions/safari/Resources/` (generated, gitignored), adds `shim/safari-shim.js` to every page and to the background worker, and rewrites `manifest.json` with a small transform. Xcode runs `build/xcode-copy-resources.sh` as a build phase on both extension targets; it runs the build script and rsyncs `Resources/` into the extension bundle. Set `DROVER_SAFARI_STRICT=1` to fail instead of falling back to the placeholder when `Extensions/chrome` has no manifest.

The full design is in [DESIGN.md](DESIGN.md).

## SafariServices callbacks on macOS

The Mac app's Settings, Safari tab (`Apps/macOS/Sources/Settings/SafariSettingsView.swift`) shows whether Safari has the extension on and opens Safari's settings. It is a main-actor SwiftUI view, and a completion handler it passes to SafariServices inherits that actor. SafariServices runs the handler on an XPC queue, and the Swift 6 runtime then traps (`EXC_BREAKPOINT` in `_swift_task_checkIsolatedSwift`). That trap crashed the old separate container app on every launch. Marking the closure `@Sendable` does not remove the check.

So extension state and Safari preferences go through the `nonisolated` async helpers on that view (`SFSafariExtensionManager.stateOfSafariExtension` and `SFSafariApplication.showPreferencesForExtension`). Only a `Bool`, or nothing, comes back to the view. Do not hand a closure from a main-actor view to an XPC callback.

## Differences from Chrome

- Namespace: `chrome` is aliased to `browser` when only `browser` exists.
- No side panel: the Chrome code detects the missing API and opens the chat in a popup window or tab instead.
- No omnibox and no offscreen document: both are stubbed so the Chrome code degrades gracefully.
- The containing Drover app delivers notifications for its shared connection. With a manually configured connection, Safari posts through UserNotifications using the daemon item ID and reports permission failures in Options.
- The native handler proxies `/api/op/*` and the two approval routes. Those calls need no host permission or `DROVER_ALLOW_ORIGINS` entry. Per-request native timeouts are capped at 60 seconds.
- The Chrome code's status, loading, cache, focus and manager changes (see the Chrome README, "Truthful status, loading and cohesion") ship to Safari unchanged, because the build copies the Chrome folder. Without the stream (see below) the header says "Polling", not "Live". `focus.get` is a read the shim may retry over the network; `focus.set` is a write and never replayed. Ops asking for more than 60 s (`launch.*`, `prompts.sync`) are clamped to 60 s by the shim and the Swift handler.
- The extension can retry reads directly after an ambiguous native failure. A write is sent at most once.
- Native networking allows plain HTTP only to local addresses (loopback, `.local`, bare IP addresses such as Tailscale's `100.x`) and `*.ts.net` (App Transport Security exceptions in every Info.plist). Any other host needs HTTPS.
- The `/api/stream` SSE connection is not proxied. If the Chrome code uses it from the extension, the daemon's `DROVER_ALLOW_ORIGINS` needs `safari-web-extension://<uuid>` (the uuid is shown in Safari's extension settings and changes per install). Without it the pages poll: a manager reply then appears from transcript reads (a reply in flight carries its text so far) instead of streaming.
- Dialog keys in the popup and the side panel's answer card go through the op proxy (`sessions.answer` is a mutation: an ambiguous failure is never replayed). Notifications keep Reply and Open: their actions belong to the containing app's `drover.session` category, so Approve and Deny are Chrome only.

## Configuration

Nothing to set in the extension: pair the Drover app, and the extension reads the same server and token through the native handler.

- Keychain: access group `$(AppIdentifierPrefix)dev.drover.shared`, service `dev.drover.token`, account `main`.
- App Group `group.dev.drover`, `UserDefaults` key `drover.baseURL`.

When the app has a server URL and token, Safari mirrors them in local extension storage and Options marks the connection as managed. Change the server in the app. After app sign-out, the next native configuration check clears the mirrored token. A manually configured connection can be paired or tested in Safari Options.


## Building

```
script/generate.sh                         # at the repo root (core's wrapper around xcodegen)
xcodebuild -scheme DroverMac build         # embeds DroverSafariExtension-macOS
xcodebuild -scheme DroveriOS -destination 'generic/platform=iOS' build   # embeds DroverSafariExtension-iOS
```

The root `project.yml` includes `Extensions/safari/project.part.yml`. Targets: `DroverSafariExtension-macOS` (`dev.drover.macos.safari`, embedded in `DroverMac`), `DroverSafariExtension-iOS` (`dev.drover.app.safari`, embedded in `DroveriOS`), `DroverSafariNativeTests-macOS` (the `DroverMac` scheme's test action runs it). A build with `CODE_SIGNING_ALLOWED=NO`, as used by Apple CI, runs the native suite when building the macOS extension.

## Enabling the extension

- macOS: Safari, Settings, Extensions, tick "Drover" (Drover's own Settings, Safari tab, shows the state and opens that pane). For unsigned local builds, enable the Develop menu (Settings, Advanced) and choose Develop, Allow Unsigned Extensions (resets when Safari quits).
- iOS: Settings, Safari (under Apps on iOS 18 and later), Extensions, Drover, turn it on and allow the site access you want.

## What you need to do

- Export `DROVER_TEAM_ID=<your team id>` before `script/generate.sh` for signed builds (the root `project.yml` maps it to `DEVELOPMENT_TEAM`; this part sets no team).
- Accept the Xcode license (`sudo xcodebuild -license`).
- Register the App Group `group.dev.drover` and the keychain group `dev.drover.shared` with your team, and give both extension bundle IDs (`dev.drover.macos.safari`, `dev.drover.app.safari`) the App Groups capability with `group.dev.drover` in the developer portal (`script/asc-signing.py` registers the IDs but cannot assign the group).
- Allow notifications in the Drover app.

## Verification status

2026-10-16, embedded in the main apps:
- Unsigned `xcodebuild` of `DroverMac` and `DroveriOS` (Xcode at `xcode-select -p`) put `DroverSafariExtension.appex` in `Drover.app/Contents/PlugIns` (`dev.drover.macos.safari`) and `Drover.app/PlugIns` (`dev.drover.app.safari`), extension point `com.apple.Safari.web-extension`, with the copied web resources inside.
- `build/compile-native.sh` (macOS 14 and iOS 17), `build/run-native-tests.sh` (42 XCTest cases) and `node --test 'test/*.test.mjs'` (50 tests) pass.
- Not yet run: a signed build, the extension inside Safari from the merged app, and its notifications answered by the Drover app.

### 2026-10-11, no Xcode license on the build Mac (separate host apps)

- Executed: `node --test 'test/*.test.mjs'` (50 tests: manifest transform, copy and html injection, the build end to end, the shim in `node:vm` with a fake `browser`). The native logic tests in `Native/Tests` (42 XCTest cases) ran through `build/run-native-tests.sh`, which links them with `swiftc` against Xcode's XCTest and runs Xcode's `xctest` (no `xcodebuild`). The resource build ran against the real Chrome extension (branch `feat/06-chrome`) through `build/xcode-copy-resources.sh` with an Xcode-like minimal `PATH`.
- Compiled, not linked (`build/compile-native.sh`: `swiftc -c`, Swift 6, against the real SDKs, which also catches definite-initialization errors that `-typecheck` misses): both extension targets and both host apps, for macOS 14 and iOS 17, with no errors or warnings.
- Generated only: `xcodegen generate` with a scratch root spec including `project.part.yml` (5 targets, extension embedding, run-script phase, SafariServices linkage; plists untouched).
- Never executed: any Xcode build, signing, the extension inside Safari, native messaging from a real Safari, Keychain and App Group access, notifications, the host app UI, and anything on iOS hardware or simulator. App Transport Security behaviour for plain HTTP to bare IP addresses (for example a Tailscale `100.x` address) is unverified; loopback and `*.ts.net` are covered by explicit keys.
