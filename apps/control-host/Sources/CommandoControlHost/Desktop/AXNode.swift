import ApplicationServices
import Foundation

/// An Accessibility element. Every call is a round trip to the app that owns it and blocks until
/// that app answers, so these run on its `AppAccess` queue and never on the main thread.
struct AXNode: Hashable, @unchecked Sendable {
    let element: AXUIElement

    static func == (a: AXNode, b: AXNode) -> Bool { CFEqual(a.element, b.element) }
    func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }

    // MARK: Reading

    func value(_ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
    }

    /// Several attributes in one round trip; nil when the element is gone or its app hangs.
    func values(_ attributes: [String]) -> [String: CFTypeRef]? {
        var array: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &array) == .success, let found = array as? [CFTypeRef] else { return nil }
        // Missing ones come back as error placeholders.
        return Dictionary(uniqueKeysWithValues: zip(attributes, found).filter { !Self.isError($0.1) })
    }

    private static func isError(_ value: CFTypeRef) -> Bool {
        CFGetTypeID(value) == AXValueGetTypeID() && AXValueGetType(value as! AXValue) == .axError
    }

    func string(_ attribute: String) -> String? { value(attribute) as? String }
    func bool(_ attribute: String) -> Bool { value(attribute) as? Bool ?? false }
    func node(_ attribute: String) -> AXNode? { Self.node(value(attribute)) }
    func nodes(_ attribute: String) -> [AXNode] { (value(attribute) as? [AXUIElement])?.map(AXNode.init) ?? [] }

    static func node(_ value: CFTypeRef?) -> AXNode? {
        guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return AXNode(element: value as! AXUIElement)
    }

    static func point(_ value: CFTypeRef?) -> CGPoint? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        return AXValueGetValue(value as! AXValue, .cgPoint, &point) ? point : nil
    }

    static func size(_ value: CFTypeRef?) -> CGSize? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var size = CGSize.zero
        return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
    }

    var frame: CGRect? {
        guard let values = values([kAXPositionAttribute, kAXSizeAttribute]),
              let point = Self.point(values[kAXPositionAttribute]), let size = Self.size(values[kAXSizeAttribute]) else { return nil }
        return CGRect(origin: point, size: size)
    }

    func canSet(_ attribute: String) -> Bool {
        var settable: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
    }

    private static let windowIDFunction = PrivateSymbols.find("_AXUIElementGetWindow", as: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)

    /// The WindowServer's number for a window. Accessibility has no public way to it.
    var windowID: CGWindowID? {
        var id: CGWindowID = 0
        guard Self.windowIDFunction?(element, &id) == .success, id != 0 else { return nil }
        return id
    }

    /// True once the window or app behind this element is gone for good.
    var isGone: Bool {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &value) == .invalidUIElement
    }

    // MARK: Changing

    @discardableResult
    func set(_ attribute: String, _ value: Bool) -> Bool {
        AXUIElementSetAttributeValue(element, attribute as CFString, value as CFBoolean) == .success
    }

    @discardableResult
    func set(position: CGPoint) -> Bool {
        var position = position
        guard let value = AXValueCreate(.cgPoint, &position) else { return false }
        return AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, value) == .success
    }

    @discardableResult
    func set(size: CGSize) -> Bool {
        var size = size
        guard let value = AXValueCreate(.cgSize, &size) else { return false }
        return AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, value) == .success
    }

    @discardableResult
    func perform(_ action: String) -> Bool { AXUIElementPerformAction(element, action as CFString) == .success }

    // MARK: Windows on other Spaces

    private static let fromToken = PrivateSymbols.find("_AXUIElementCreateWithRemoteToken", as: (@convention(c) (CFData) -> Unmanaged<AXUIElement>?).self)

    /// An element by its number inside its app. Apps only list the windows on the Spaces that are
    /// showing right now; the others can be reached by trying the numbers.
    static func numbered(_ number: UInt64, pid: pid_t) -> AXNode? {
        var token = Data(count: 20)
        token.withUnsafeMutableBytes {
            $0.storeBytes(of: pid, toByteOffset: 0, as: pid_t.self)
            $0.storeBytes(of: 0x636f_636f, toByteOffset: 8, as: Int32.self)
            $0.storeBytes(of: number, toByteOffset: 12, as: UInt64.self)
        }
        return fromToken?(token as CFData)?.takeRetainedValue().map(AXNode.init)
    }
}

private extension AXUIElement {
    func map<Result>(_ transform: (AXUIElement) -> Result) -> Result { transform(self) }
}
