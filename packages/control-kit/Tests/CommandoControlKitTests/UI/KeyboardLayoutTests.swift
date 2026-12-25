import XCTest
@testable import CommandoControlKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

final class KeyboardLayoutTests: XCTestCase {
    private let duo = CGRect(x: 0, y: 0, width: 669, height: 349)
    private let phone = CGRect(x: 0, y: 0, width: 393, height: 266)

    private func codes(_ keys: [PlacedKey]) -> Set<MacKey> {
        Set(keys.compactMap { key in
            switch key.spec.action {
            case let .key(code), let .modifier(code), let .media(_, code), let .systemKeyboard(code): code
            case .layer: nil
            }
        })
    }

    func testFullKeyboardHasEveryUSKeyOnce() {
        let keys = KeyboardLayout.keys(style: .full(functionRow: true), layer: .letters, in: duo)
        XCTAssertEqual(Set(keys.map(\.id)).count, keys.count)
        XCTAssertEqual(keys.count, 78)
        let expected: Set<MacKey> = [.escape, .f1, .f12, .grave, .one, .zero, .minus, .equal, .delete, .tab, .backslash, .capsLock, .return, .shift, .rightShift, .function, .control, .option, .command, .space, .rightCommand, .rightOption, .left, .right, .up, .down, .z, .m, .forwardDelete]
        XCTAssertTrue(expected.isSubset(of: codes(keys)))
    }

    func testDuoKeysAreComfortable() {
        for key in KeyboardLayout.keys(style: .full(functionRow: true), layer: .letters, in: duo) where key.spec.style == .character {
            XCTAssertGreaterThanOrEqual(key.frame.width, 38, key.id)
            XCTAssertGreaterThanOrEqual(key.frame.height, 44, key.id)
        }
    }

    func testEveryLayoutFillsItsSpaceWithoutOverlaps() {
        let cases: [(ControlLayout.KeyboardStyle, KeyboardLayer, CGRect)] = [
            (.full(functionRow: true), .letters, duo), (.full(functionRow: false), .letters, CGRect(x: 0, y: 0, width: 734, height: 210)),
            (.full(functionRow: true), .letters, CGRect(x: 0, y: 0, width: 1376, height: 380)),
            (.compact, .letters, phone), (.compact, .symbols, phone), (.compact, .functions, phone), (.compact, .letters, CGRect(x: 0, y: 0, width: 320, height: 250)),
        ]
        for (style, layer, bounds) in cases {
            let keys = KeyboardLayout.keys(style: style, layer: layer, in: bounds)
            for (index, key) in keys.enumerated() {
                XCTAssertTrue(bounds.insetBy(dx: -0.01, dy: -0.01).contains(key.frame), "\(key.id) leaves \(bounds)")
                XCTAssertGreaterThan(key.frame.height, 14)
                for other in keys[(index + 1)...] {
                    XCTAssertFalse(key.frame.insetBy(dx: 0.01, dy: 0.01).intersects(other.frame), "\(key.id) overlaps \(other.id)")
                }
            }
        }
    }

    func testTouchesInTheGapsHitTheNearestKey() throws {
        let keys = KeyboardLayout.keys(style: .full(functionRow: true), layer: .letters, in: duo)
        let f = try XCTUnwrap(keys.first { $0.id == "f" })
        XCTAssertEqual(KeyboardLayout.key(at: CGPoint(x: f.frame.maxX + 1, y: f.frame.midY), in: keys)?.id, "f")
        XCTAssertEqual(KeyboardLayout.key(at: CGPoint(x: f.frame.midX, y: duo.maxY + 8), in: keys)?.id, "space")
        XCTAssertNil(KeyboardLayout.key(at: CGPoint(x: f.frame.midX, y: duo.maxY + 40), in: keys))
    }

    func testPhoneReachesEveryKeyThroughItsLayers() {
        let all = [KeyboardLayer.letters, .symbols, .functions].reduce(into: Set<MacKey>()) { $0.formUnion(codes(KeyboardLayout.keys(style: .compact, layer: $1, in: phone))) }
        let missing = codes(KeyboardLayout.keys(style: .full(functionRow: true), layer: .letters, in: duo)).subtracting(all)
        XCTAssertEqual(missing, [.capsLock, .rightShift, .rightCommand, .rightOption])
    }

    func testPhoneLettersMatchTheIPhoneKeyboardSize() {
        for key in KeyboardLayout.keys(style: .compact, layer: .letters, in: phone) where key.spec.style == .character {
            XCTAssertGreaterThanOrEqual(key.frame.width, 32)
            XCTAssertGreaterThanOrEqual(key.frame.height, 40)
        }
    }

    func testSlimRowKeepsWhatATrackpadCannotDo() {
        for width in [393.0, 669, 1024] {
            let row = KeyboardLayout.row(withEditing: true, in: CGRect(x: 0, y: 0, width: width, height: 42))
            XCTAssertTrue(codes(row).isSuperset(of: [.escape, .tab, .shift, .control, .option, .command, .left, .right, .up, .down, .delete, .return]))
            XCTAssertGreaterThanOrEqual(row.first!.frame.minX, 0)
            XCTAssertLessThanOrEqual(row.last!.frame.maxX, width)
            for (left, right) in zip(row, row.dropFirst()) { XCTAssertGreaterThan(right.frame.minX, left.frame.maxX) }
        }
        XCTAssertFalse(codes(KeyboardLayout.row(withEditing: false, in: CGRect(x: 0, y: 0, width: 393, height: 42))).contains(.delete))
    }

    func testCharactersMapToKeys() throws {
        XCTAssertEqual(MacKeyMap.key(for: "c")?.key, .c)
        XCTAssertEqual(MacKeyMap.key(for: "C")?.modifiers, .shift)
        XCTAssertEqual(MacKeyMap.key(for: "?")?.key, .slash)
        XCTAssertNil(MacKeyMap.key(for: "é"))
        XCTAssertEqual(MacKeyMap.legend(.four, [.command, .shift]), "⇧⌘4")
        XCTAssertEqual(MacKeyMap.legend(.space, .command), "⌘Space")
    }
}
