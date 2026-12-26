import CoreGraphics
import Foundation
import IOKit.ps

/// Whether macOS would turn a display on for a viewer.
///
/// With the lid closed and on battery it will not, whatever an app asks for; only Apple's own
/// software may (`canSustainFullWake` in powerd). The Mac itself can well be awake then. A virtual
/// display made in that state can be neither placed nor removed until the lid opens, and the lock
/// screen ignores what is typed.
struct DisplayPower: Equatable {
    /// Shown on the phone. A close reason holds at most 123 bytes.
    static let explanation = "The Mac's lid is closed and it's on battery, so macOS keeps the screen off. Open the lid or plug it in."

    var isLidClosed: Bool
    var isOnBattery: Bool
    /// One that is on stays on, such as a monitor that was in use when the lid closed.
    var isAnyDisplayOn: Bool

    var isHeldOff: Bool { isLidClosed && isOnBattery && !isAnyDisplayOn }

    /// - Parameter own: The virtual display in use. One that an earlier session could not remove
    ///   calls itself on, but shows nothing.
    @MainActor
    static func current(own: CGDirectDisplayID?) -> DisplayPower {
        DisplayPower(isLidClosed: isLidClosed, isOnBattery: isOnBattery, isAnyDisplayOn: VirtualDisplay.others(than: kCGNullDirectDisplay).contains {
            ($0 == own || CGDisplayVendorNumber($0) != VirtualDisplay.vendor) && CGDisplayIsActive($0) != 0 && CGDisplayIsAsleep($0) == 0
        })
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
