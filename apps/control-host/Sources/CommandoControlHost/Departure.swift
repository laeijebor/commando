import Foundation

/// The helper's way out: not before the Mac is back to how it was, and never stuck on the way.
@MainActor
struct Departure {
    /// End the session, if there is one, and finish what an earlier helper left behind.
    var putBack: () async -> Void
    /// Windows are waiting for something that will come, such as the unlock.
    var owesWindows: () -> Bool
    /// Returns once the daemon knows how things stand.
    var report: () async -> Void
    var exit: @Sendable (Int32) -> Void
    var patience: TimeInterval = 10
    var pause: TimeInterval = 1

    /// - Parameter waitsForWindows: The daemon asked, and nothing may start a helper again for a long
    ///   time. Everyone else gets a helper that leaves at once: at a logout there are no windows left
    ///   to put back, and after a relaunch or a signal the next helper finds them in the journal.
    func run(waitsForWindows: Bool) async {
        // An app that hangs must not keep the helper, and with it a logout, waiting for ever. By
        // then only windows can be left (see `Restoration`), and the next launch puts those back.
        let limit = DispatchWorkItem { [exit] in exit(1) }
        DispatchQueue.global().asyncAfter(deadline: .now() + patience, execute: limit)
        await putBack()
        if waitsForWindows, owesWindows() {
            limit.cancel()
            await report()
            // The daemon ends the wait with a signal when it takes too long for it.
            while owesWindows() { try? await Task.sleep(for: .seconds(pause)) }
        }
        await report()
        exit(0)
    }
}
