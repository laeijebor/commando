import AppKit
import CommandoControlProtocol

/// Things the Mac does as a whole. Never used in sandbox mode.
@MainActor
final class SystemActions {
    var onNotice: ((Notice) -> Void)?
    /// Presses and releases a key together with its modifiers.
    var tap: ((UInt16, Modifiers) -> Void)?
    var pressMedia: ((MediaKey) -> Void)?
    var offerScreenshot: ((Data) -> Void)?

    /// The part of the desktop a screenshot shows, in global coordinates.
    var display = CGRect.zero

    func perform(_ action: SystemAction) {
        switch action {
        case .missionControl: DockControl.show(.missionControl)
        case .appExpose: DockControl.show(.appExpose)
        case .showDesktop: DockControl.show(.showDesktop)
        case .launchpad: showLaunchpad()
        case .spotlight: press(.spotlight)
        case .spaceLeft: press(.spaceLeft)
        case .spaceRight: press(.spaceRight)
        case .nextWindow: press(.nextWindow)
        case .forceQuit: tap?(MacKey.escape.rawValue, [.command, .option])
        case .notificationCenter: pressMenuExtra("com.apple.menuextra.clock", otherwise: .n)
        case .controlCenter: pressMenuExtra("com.apple.menuextra.controlcenter", otherwise: .c)
        case .screenshot: takeScreenshot(selecting: false)
        case .screenshotRegion: takeScreenshot(selecting: true)
        case .volumeUp: pressMedia?(.volumeUp)
        case .volumeDown: pressMedia?(.volumeDown)
        case .mute: pressMedia?(.mute)
        case .playPause: pressMedia?(.playPause)
        case .nextTrack: pressMedia?(.next)
        case .previousTrack: pressMedia?(.previous)
        case .brightnessUp: pressMedia?(.brightnessUp)
        case .brightnessDown: pressMedia?(.brightnessDown)
        case .lock: if !ScreenLock.lock() { tap?(MacKey.q.rawValue, [.command, .control]) }
        case .sleepDisplay: run("/usr/bin/pmset", ["displaysleepnow"])
        }
    }

    private func press(_ shortcut: SystemShortcut) {
        let keys = shortcut.keys
        tap?(keys.code, KeyMapping.modifiers(CGEventFlags(rawValue: keys.flags)))
    }

    /// Launchpad became the Apps app in macOS 26.
    private func showLaunchpad() {
        let apps = URL(fileURLWithPath: "/System/Applications/Apps.app")
        guard FileManager.default.fileExists(atPath: apps.path) else { DockControl.show(.launchpad); return }
        NSWorkspace.shared.openApplication(at: apps, configuration: .init())
    }

    /// Clicks an icon in the menu bar, which works whatever its keyboard shortcut is set to.
    /// Without the icon, Fn with a letter is the factory shortcut.
    private func pressMenuExtra(_ identifier: String, otherwise key: MacKey) {
        guard let owner = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.controlcenter").first else { tap?(key.rawValue, .function); return }
        Task {
            let isPressed = await AppAccess(pid: owner.processIdentifier).run { access -> Bool? in
                let icons = access.app.node(kAXExtrasMenuBarAttribute)?.nodes(kAXChildrenAttribute) ?? []
                return icons.first { $0.string(kAXIdentifierAttribute) == identifier }?.perform(kAXPressAction)
            }
            if isPressed != true { tap?(key.rawValue, .function) }
        }
    }

    // MARK: Screenshots

    /// ⇧⌘3 would also save every display the viewer does not see. This takes the streamed one,
    /// saves it where the user keeps screenshots and copies it.
    private func takeScreenshot(selecting: Bool) {
        let file = Screenshots.newFile(in: Screenshots.folder())
        let area = "\(Int(display.minX)),\(Int(display.minY)),\(Int(display.width)),\(Int(display.height))"
        run("/usr/sbin/screencapture", (selecting ? ["-i"] : ["-x", "-R\(area)"]) + [file.path]) { [weak self] in
            // Nothing is saved when the user cancels the selection.
            guard let self, let png = try? Data(contentsOf: file) else {
                if !selecting { self?.onNotice?(Notice(level: .warning, code: "screenshot.failed", message: "The screenshot could not be taken.")) }
                return
            }
            offerScreenshot?(png)
            onNotice?(Notice(level: .info, code: "screenshot.saved", message: "Screenshot copied and saved to \(file.deletingLastPathComponent().lastPathComponent)."))
        }
    }

    private func run(_ path: String, _ arguments: [String], then finish: (@MainActor () -> Void)? = nil) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = arguments
        process.terminationHandler = { _ in DispatchQueue.main.async { finish?() } }
        do { try process.run() } catch {
            NSLog("Could not run %@: %@", path, error.localizedDescription)
            finish?()
        }
    }
}

enum Screenshots {
    /// The folder set in the Screenshot app, else the Desktop.
    static func folder() -> URL {
        let desktop = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Desktop", isDirectory: true)
        guard let chosen = CFPreferencesCopyAppValue("location" as CFString, "com.apple.screencapture" as CFString) as? String else { return desktop }
        let folder = URL(fileURLWithPath: (chosen as NSString).expandingTildeInPath, isDirectory: true)
        var isFolder: ObjCBool = false
        return FileManager.default.fileExists(atPath: folder.path, isDirectory: &isFolder) && isFolder.boolValue ? folder : desktop
    }

    static func newFile(in folder: URL, date: Date = Date(), exists: (URL) -> Bool = { FileManager.default.fileExists(atPath: $0.path) }) -> URL {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "yyyy-MM-dd 'at' HH.mm.ss"
        let name = "Screenshot \(format.string(from: date))"
        var file = folder.appendingPathComponent("\(name).png")
        var number = 2
        while exists(file) { file = folder.appendingPathComponent("\(name) (\(number)).png"); number += 1 }
        return file
    }
}
