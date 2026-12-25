import Foundation

/// An app as the Dock lists it.
struct DockApp: Equatable, Sendable {
    var bundleId: String
    var name: String
    var path: String?
}

enum DockApps {
    static let finder = "com.apple.finder"

    /// The Dock's order: Finder, the pinned apps, then running ones in the order they started.
    static func ordered(pinned: [DockApp], running: [DockApp]) -> [DockApp] {
        var seen: Set<String> = []
        let live = Dictionary(running.map { ($0.bundleId, $0) }, uniquingKeysWith: { first, _ in first })
        let candidates = running.filter { $0.bundleId == finder } + pinned + running
        // A running app knows its own name and place better than the Dock's bookmark does.
        return candidates.filter { seen.insert($0.bundleId).inserted }.map { live[$0.bundleId] ?? $0 }
    }

    /// Entries of `persistent-apps` in the Dock's preferences.
    static func pinned(_ entries: [Any]) -> [DockApp] {
        entries.compactMap { entry in
            guard let tile = (entry as? [String: Any])?["tile-data"] as? [String: Any], let bundleId = tile["bundle-identifier"] as? String, !bundleId.isEmpty else { return nil }
            let path = ((tile["file-data"] as? [String: Any])?["_CFURLString"] as? String).flatMap { url in
                url.hasPrefix("file:") ? URL(string: url)?.path : url
            }
            let name = tile["file-label"] as? String ?? path.map { URL(fileURLWithPath: $0).deletingPathExtension().lastPathComponent } ?? bundleId
            return DockApp(bundleId: bundleId, name: name, path: path)
        }
    }

    static func pinned() -> [DockApp] {
        let dock = "com.apple.dock" as CFString
        CFPreferencesAppSynchronize(dock)
        return pinned(CFPreferencesCopyAppValue("persistent-apps" as CFString, dock) as? [Any] ?? [])
    }
}
