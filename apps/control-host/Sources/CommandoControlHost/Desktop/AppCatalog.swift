import AppKit
import CommandoControlProtocol

/// The app and window list for the viewer's own Dock. Rebuilt when something happens, sent only
/// when it really changed.
@MainActor
final class AppCatalog {
    var onChange: (([AppInfo]) -> Void)?
    /// The first look at an app's windows since the session began.
    var onFirstLook: (([WindowSnapshot]) -> Void)?
    var isOversized: (CGWindowID) -> Bool = { _ in false }

    private struct Entry { var app: DockApp; var pids: [pid_t]; var isActive: Bool }

    private let options: HostOptions
    private var accesses: [pid_t: AppAccess] = [:]
    private var windows: [pid_t: [WindowSnapshot]] = [:]
    private var focusedWindow: CGWindowID?
    private var dirty: Set<pid_t> = []
    private var refresh: Task<Void, Never>?
    private var sent: [AppInfo]?
    private var icons: [String: Data] = [:]
    private var sentIcons: Set<String> = []
    private var isRunning = false

    init(options: HostOptions) { self.options = options }

    func start(accesses: [pid_t: AppAccess]) {
        isRunning = true
        update(accesses: accesses)
    }

    func update(accesses: [pid_t: AppAccess]) {
        for pid in accesses.keys where self.accesses[pid] == nil { dirty.insert(pid) }
        self.accesses = accesses
        windows = windows.filter { accesses[$0.key] != nil }
        schedule()
    }

    /// Looks at one app's windows again, or with nil only at what is running.
    func changed(_ pid: pid_t? = nil) {
        if let pid, accesses[pid] != nil { dirty.insert(pid) }
        schedule()
    }

    func resend() {
        sent = nil
        sentIcons = []
        dirty.formUnion(accesses.keys)
        schedule()
    }

    func stop() {
        isRunning = false
        refresh?.cancel()
        refresh = nil
        accesses = [:]
        windows = [:]
        sent = nil
        sentIcons = []
    }

    /// Apps renaming their window ten times a second must not turn into ten lists a second.
    private func schedule() {
        guard isRunning, refresh == nil else { return }
        refresh = Task {
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled else { return }
            refresh = nil
            look()
            publishSoon()
        }
    }

    private func look() {
        let pids = dirty
        dirty = []
        // A slow app holds up nothing; its windows are added when it answers.
        for pid in pids {
            guard let access = accesses[pid] else { continue }
            Task {
                let found = await access.run { ($0.windows(), $0.frontWindow()?.window.id, $0.isWorthAnotherLook) }
                guard isRunning, accesses[pid] === access else { return }
                if let found {
                    if windows[pid] == nil { onFirstLook?(found.0) }
                    windows[pid] = found.0
                    if frontPID == pid { focusedWindow = found.1 }
                    publishSoon()
                    guard found.2 else { return }
                }
                // Busy or hanging. Nothing would announce that it recovered.
                try? await Task.sleep(for: .seconds(found == nil ? 5 : 2))
                changed(pid)
            }
        }
    }

    private var publishing: Task<Void, Never>?

    /// Apps answer one by one; the viewer gets what arrived within a moment as one list.
    private func publishSoon() {
        guard publishing == nil else { return }
        publishing = Task {
            try? await Task.sleep(for: .milliseconds(100))
            publishing = nil
            publish()
        }
    }

    private var frontPID: pid_t? {
        guard let sandbox = options.sandboxPIDs else { return NSWorkspace.shared.frontmostApplication?.processIdentifier }
        return sandbox.sorted().first
    }

    // MARK: Building the list

    private func entries() -> [Entry] {
        let running = NSWorkspace.shared.runningApplications
            .filter { app in options.sandboxPIDs?.contains(app.processIdentifier) ?? (app.activationPolicy == .regular) }
            .filter { !$0.isTerminated && $0.processIdentifier != getpid() }
            .sorted { ($0.launchDate ?? .distantPast) < ($1.launchDate ?? .distantPast) }
        let apps = running.map { DockApp(bundleId: Self.identifier(of: $0), name: $0.localizedName ?? Self.identifier(of: $0), path: ($0.bundleURL ?? $0.executableURL)?.path) }
        let pinned = options.sandboxPIDs == nil ? DockApps.pinned() : []
        let front = frontPID
        return DockApps.ordered(pinned: pinned, running: apps).map { app in
            let pids = running.filter { Self.identifier(of: $0) == app.bundleId }.map(\.processIdentifier)
            return Entry(app: app, pids: pids, isActive: front.map(pids.contains) ?? false)
        }
    }

    /// A program without a bundle still needs a name to be addressed by.
    static func identifier(of app: NSRunningApplication) -> String { app.bundleIdentifier ?? "pid.\(app.processIdentifier)" }

    private func publish() {
        guard isRunning else { return }
        let entries = entries()
        var list = entries.map { entry in
            AppInfo(
                bundleId: entry.app.bundleId, name: entry.app.name, running: !entry.pids.isEmpty, active: entry.isActive,
                windows: entry.pids.flatMap { windows[$0] ?? [] }.map {
                    WindowInfo(id: $0.id, title: $0.title, focused: entry.isActive && $0.id == focusedWindow, minimized: $0.minimized, oversized: isOversized($0.id))
                }
            )
        }
        let isNews = list != sent
        let plain = list
        // Icons go along in portions, so the first list is not held up behind a megabyte of them.
        var room = 300_000
        for index in list.indices {
            let id = list[index].bundleId
            guard !sentIcons.contains(id), let icon = icons[id], room > 0 else { continue }
            sentIcons.insert(id)
            if icon.isEmpty { continue }
            list[index].icon = icon
            room -= icon.count
        }
        if isNews || list != plain {
            sent = plain
            onChange?(list)
        }
        if plain.contains(where: { !sentIcons.contains($0.bundleId) && icons[$0.bundleId] != nil }) { schedule() }
        drawIcons(entries.map(\.app).filter { icons[$0.bundleId] == nil })
    }

    private var isDrawing = false

    private func drawIcons(_ apps: [DockApp]) {
        guard !apps.isEmpty, !isDrawing else { return }
        isDrawing = true
        Task {
            let drawn = await Task.detached(priority: .utility) {
                Dictionary(apps.map { ($0.bundleId, AppIcon.png(path: $0.path)) }, uniquingKeysWith: { first, _ in first })
            }.value
            isDrawing = false
            icons.merge(drawn) { _, new in new }
            schedule()
        }
    }
}

enum AppIcon {
    static let pixels = 128

    /// The Finder's icon for a path, or the generic one, as PNG. Empty if it cannot be drawn, so
    /// it is not tried again and again.
    static func png(path: String?) -> Data {
        let icon = NSWorkspace.shared.icon(forFile: path ?? "")
        guard let bitmap = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ), let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return Data() }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        icon.draw(in: NSRect(x: 0, y: 0, width: pixels, height: pixels))
        NSGraphicsContext.restoreGraphicsState()
        return bitmap.representation(using: .png, properties: [:]) ?? Data()
    }
}
