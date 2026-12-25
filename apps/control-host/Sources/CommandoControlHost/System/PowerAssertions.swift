import Foundation
import IOKit.pwr_mgt

/// Keeps the display on during a session: a sleeping display is neither drawn nor captured.
@MainActor
final class PowerAssertions {
    private var stayAwake = IOPMAssertionID(kIOPMNullAssertionID)
    private var activity = IOPMAssertionID(kIOPMNullAssertionID)

    /// Turns the display on if it is off. Counts as someone using the Mac.
    func wakeDisplay() {
        IOPMAssertionDeclareUserActivity("Commando Control connected" as CFString, kIOPMUserActiveLocal, &activity)
    }

    func hold() {
        guard stayAwake == kIOPMNullAssertionID else { return }
        IOPMAssertionCreateWithName(
            kIOPMAssertPreventUserIdleDisplaySleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
            "Commando Control session" as CFString, &stayAwake
        )
    }

    func release() {
        guard stayAwake != kIOPMNullAssertionID else { return }
        IOPMAssertionRelease(stayAwake)
        stayAwake = IOPMAssertionID(kIOPMNullAssertionID)
    }
}
