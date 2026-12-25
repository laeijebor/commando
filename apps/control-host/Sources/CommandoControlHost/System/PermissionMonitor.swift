import AppKit
import CommandoControlProtocol

/// The two macOS permissions the helper needs, and how to ask for them.
@MainActor
final class PermissionMonitor {
    enum Kind: String { case screenRecording, accessibility }

    /// Passed to a copy of this program, which answers with its exit status.
    nonisolated static let checkFlag = "--check-screen-recording"

    private(set) var current: Permissions
    var onChange: (() -> Void)?
    /// Screen Recording was granted, but macOS only applies it to a process started afterwards.
    var onNeedsRelaunch: (() -> Void)?
    /// Someone is waiting for Screen Recording, so look for it often.
    var isWanted = false
    private var requestedAt: Date?
    private var probe: Process?

    init() { current = Self.read() }

    private static func read() -> Permissions {
        Permissions(screenRecording: CGPreflightScreenCaptureAccess(), accessibility: AXIsProcessTrusted())
    }

    func poll() {
        let latest = Self.read()
        if latest != current { current = latest; onChange?() }
        let isWaiting = isWanted || requestedAt.map { $0.timeIntervalSinceNow > -600 } ?? false
        if !current.screenRecording, isWaiting { probeFreshProcess() }
    }

    func request(_ kind: Kind) {
        // macOS shows its own question only the first time. After that the switch in System
        // Settings is the only way, so take the user there.
        let asked = "asked.\(kind.rawValue)"
        let wasAsked = UserDefaults.standard.bool(forKey: asked)
        UserDefaults.standard.set(true, forKey: asked)
        let pane: String
        switch kind {
        case .screenRecording:
            requestedAt = Date()
            guard !CGRequestScreenCaptureAccess() else { return }
            pane = "Privacy_ScreenCapture"
        case .accessibility:
            guard !AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): !wasAsked] as CFDictionary) else { return }
            pane = "Privacy_Accessibility"
        }
        guard wasAsked, let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") else { return }
        NSWorkspace.shared.open(url)
    }

    /// This process keeps the answer it got at launch, so a fresh one has to look.
    private func probeFreshProcess() {
        guard probe == nil, let executable = Bundle.main.executableURL else { return }
        let process = Process()
        process.executableURL = executable
        process.arguments = [Self.checkFlag]
        process.terminationHandler = { [weak self] finished in
            let isGranted = finished.terminationStatus == 0
            DispatchQueue.main.async {
                self?.probe = nil
                if isGranted { self?.onNeedsRelaunch?() }
            }
        }
        do { try process.run(); probe = process } catch { probe = nil }
    }
}
