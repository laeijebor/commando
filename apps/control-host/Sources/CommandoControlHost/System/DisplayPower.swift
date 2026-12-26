import CoreGraphics
import Foundation
import IOKit.ps
import IOKit.pwr_mgt

/// Whether macOS has its displays on, and whether it would turn them on for a viewer.
///
/// While they are off, a virtual display can be made but neither placed nor removed, and the lock
/// screen ignores what is typed. The Mac itself can well be awake then.
@MainActor
enum DisplayPower {
    /// Shown on the phone. A close reason holds at most 123 bytes.
    nonisolated static let explanation = "The Mac's lid is closed and it's on battery, so macOS keeps the screen off. Open the lid or plug it in."

    /// With the lid closed and on battery, macOS does not turn displays on that are off, whatever
    /// an app asks for; only Apple's own software may (`canSustainFullWake` in powerd).
    static var isHeldOff: Bool { isLidClosed && isOnBattery && !areOn }

    /// Whether the Mac's displays are on. With the lid closed that can be none but a virtual one,
    /// which calls itself on even when it shows nothing, so powerd is asked as well.
    static var areOn: Bool {
        let isMonitorOn = VirtualDisplay.others(than: kCGNullDirectDisplay).contains {
            CGDisplayVendorNumber($0) != VirtualDisplay.vendor && CGDisplayIsActive($0) != 0 && CGDisplayIsAsleep($0) == 0
        }
        if isMonitorOn { return true }
        var assertions: Unmanaged<CFDictionary>?
        guard IOPMCopyAssertionsByProcess(&assertions) == kIOReturnSuccess else { return false }
        let byProcess = assertions?.takeRetainedValue() as? [NSNumber: [[String: Any]]] ?? [:]
        return holdsDisplayAssertion(byProcess.values.joined())
    }

    /// powerd keeps the Mac awake for as long as its displays are on, and says so.
    nonisolated static func holdsDisplayAssertion(_ assertions: some Sequence<[String: Any]>) -> Bool {
        assertions.contains { $0[kIOPMAssertionNameKey] as? String == "Powerd - Prevent sleep while display is on" }
    }

    /// Displays that were just asked to wake take a moment. Goes on without them after a while.
    static func waitUntilOn() async {
        for _ in 0..<60 where !areOn { try? await Task.sleep(for: .milliseconds(50)) }
    }

    /// False for a Mac without a lid.
    private static var isLidClosed: Bool {
        let domain = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        guard domain != IO_OBJECT_NULL else { return false }
        defer { IOObjectRelease(domain) }
        return IORegistryEntryCreateCFProperty(domain, "AppleClamshellState" as CFString, nil, 0)?.takeRetainedValue() as? Bool ?? false
    }

    private static var isOnBattery: Bool {
        guard let sources = IOPSCopyPowerSourcesInfo()?.takeRetainedValue() else { return false }
        return IOPSGetProvidingPowerSourceType(sources)?.takeUnretainedValue() as String? == kIOPMBatteryPowerKey
    }
}
