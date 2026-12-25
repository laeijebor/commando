import AppKit

/// Blacks out the Mac's own displays while the viewer works. It changes what the panels show, not
/// what is drawn, so captures are unaffected, and macOS undoes it when the process ends.
@MainActor
final class Curtain {
    private(set) var isClosed = false

    /// Returns whether every display went dark. Also call it again now and then, and when displays
    /// change: macOS resets the panels when they wake or are plugged in.
    @discardableResult
    func close(except streamed: CGDirectDisplayID?) -> Bool {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32), count: UInt32 = 0
        CGGetOnlineDisplayList(UInt32(ids.count), &ids, &count)
        let results = ids.prefix(Int(count)).filter { $0 != streamed }.map {
            CGSetDisplayTransferByFormula($0, 0, 0, 1, 0, 0, 1, 0, 0, 1)
        }
        isClosed = results.allSatisfy { $0 == .success }
        if !isClosed { open() }
        return isClosed
    }

    func open() {
        isClosed = false
        CGDisplayRestoreColorSyncSettings()
    }
}
