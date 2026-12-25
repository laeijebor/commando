import Foundation

/// Puts the Mac back after a session, in the order that matters to someone sitting in front of it.
///
/// First what is quick and would hurt most if it never happened: letting go of keys, locking,
/// light, sound. Then what depends on other apps and on macOS answering. None of it may keep the
/// rest from happening, so every wait has a limit.
@MainActor
struct Restoration {
    /// Release all input, bring back the Dock, stop sending.
    var letGo: () -> Void
    /// Returns once the Mac is locked; nil when nobody asked for that.
    var lock: (() async -> Void)?
    var openCurtain: () -> Void
    var unmute: () -> Void
    /// Returns once no change to the displays is under way. Undone halfway, it would end up anywhere.
    var settle: () async -> Void
    var stopStreams: () async -> Void
    var putWindowsBack: () async -> Void
    var removeDisplay: () -> Void
    /// The windows macOS moved by itself, which it may do once more when the display goes.
    var putStraysBack: () async -> Void

    func run() async {
        letGo()
        // Before the displays light up and the sound comes back.
        if let lock { await Self.limited(to: 3, "locking", lock) }
        openCurtain()
        unmute()
        let streams = Task { await stopStreams() }
        await Self.limited(to: 3, "display change", settle)
        await Self.limited(to: 20, "putting the desktop back", putWindowsBack)
        removeDisplay()
        await Self.limited(to: 6, "putting strays back", putStraysBack)
        await Self.limited(to: 2, "stopping the streams") { await streams.value }
    }

    /// Waits for `work`, but not longer than `seconds`. After that it goes on unwatched, and may
    /// still finish or never do. Returns whether it finished in time.
    @discardableResult
    static func limited(to seconds: Double, _ name: String, _ work: @escaping @MainActor () async -> Void) async -> Bool {
        let isDone = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            var waiting: CheckedContinuation<Bool, Never>? = continuation
            @MainActor func finish(_ isDone: Bool) {
                waiting?.resume(returning: isDone)
                waiting = nil
            }
            Task { @MainActor in
                await work()
                finish(true)
            }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(seconds))
                finish(false)
            }
        }
        if !isDone { Log.note("\(name): gave up after \(seconds) s") }
        return isDone
    }
}
