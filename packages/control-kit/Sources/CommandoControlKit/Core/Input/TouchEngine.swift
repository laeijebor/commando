import CoreGraphics
import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Turns raw touches into trackpad or direct-touch actions. A plain value fed with positions and
/// times, so every gesture can be tested without UIKit, and competing gestures cannot disagree the
/// way a dozen recognizers do. Points are in the view's coordinates.
struct TouchEngine {
    enum Style: Equatable {
        /// Fingers move the pointer relatively.
        case trackpad
        /// Fingers touch what is under them.
        case direct
    }

    enum Swipe: Equatable { case up, down, left, right }
    enum Stage: Equatable { case began, changed, ended }

    enum Action: Equatable {
        case move(by: CGPoint, velocity: CGPoint)
        case click(PointerEvent.Button, at: CGPoint)
        /// The left button goes down for a drag. `clicks` is 2 when it follows a double tap.
        case press(at: CGPoint, clicks: Int)
        /// Direct style only: the drag follows the finger.
        case drag(to: CGPoint)
        case release
        case scroll(by: CGPoint, at: CGPoint, fingers: Int, stage: Stage)
        /// Follows a scroll's `ended` when the fingers were still moving.
        case fling(velocity: CGPoint, at: CGPoint, fingers: Int)
        /// `scale` is relative to the gesture's start, `translation` to the previous action.
        case pinch(scale: CGFloat, center: CGPoint, translation: CGPoint, stage: Stage)
        case swipe(Swipe)
        /// Direct style: the finger rested long enough for a right click or a drag.
        case hold(at: CGPoint)
        case holdEnded
    }

    private enum State {
        case idle
        /// Fingers are down and it is not clear yet what they do.
        case undecided
        case moving, dragging, holding, scrolling, pinching
        /// Nothing more happens until every finger is up.
        case done

        var takesMoreFingers: Bool { self == .idle || self == .undecided || self == .moving }
    }

    // Distances in points, times in seconds.
    static let moveSlop: CGFloat = 3
    static let tapSlop: CGFloat = 10
    static let directSlop: CGFloat = 9
    static let scrollSlop: CGFloat = 5
    static let pinchSlop: CGFloat = 16
    static let swipeDistance: CGFloat = 45
    static let tapDuration: TimeInterval = 0.25
    static let multiTapDuration: TimeInterval = 0.35
    static let doubleTapGap: TimeInterval = 0.3
    static let doubleTapDistance: CGFloat = 60
    static let directDoubleTapDistance: CGFloat = 28
    static let holdDuration: TimeInterval = 0.45
    /// A finger resting this long after a tap picks things up.
    static let tapDragDelay: TimeInterval = 0.22
    /// Fingers of one gesture land within this time of each other.
    static let landingWindow: TimeInterval = 0.15

    var style: Style
    /// When to call `tick` if nothing else happens first.
    private(set) var deadline: TimeInterval?

    private var state = State.idle
    private var touches: [Int: CGPoint] = [:]
    private var order: [Int] = []
    private var origins: [Int: CGPoint] = [:]
    /// The most fingers this gesture had.
    private var fingers = 0
    private var beganAt: TimeInterval = 0
    private var actingSince: TimeInterval = 0
    private var firstPoint = CGPoint.zero
    private var travel: CGFloat = 0
    private var tapAllowed = true
    private var center = CGPoint.zero
    private var startSpread: CGFloat = 1
    private var pinchScale: CGFloat = 1
    private var tracker = VelocityTracker()
    private var lastTap: (count: Int, time: TimeInterval, point: CGPoint)?
    private var followsTap = false

    init(style: Style) { self.style = style }

    // MARK: Input

    /// `caught` says the touch stopped a scroll that was still gliding, so it is not a tap.
    mutating func began(_ new: [(id: Int, point: CGPoint)], at time: TimeInterval, caught: Bool = false) -> [Action] {
        // Fingers that land too late to belong to the gesture are never tracked.
        guard !new.isEmpty, state.takesMoreFingers || (state == .scrolling && time - actingSince < Self.landingWindow) else { return [] }
        for touch in new {
            touches[touch.id] = touch.point
            order.append(touch.id)
        }
        var actions: [Action] = []
        switch state {
        case .idle:
            beganAt = time
            firstPoint = new[0].point
            travel = 0
            tapAllowed = !caught
        case .scrolling:
            actions = [.scroll(by: .zero, at: center, fingers: fingers, stage: .ended)]
        default:
            // A second finger starts over, and is only part of a tap when it landed with the first.
            if time - beganAt >= Self.landingWindow { tapAllowed = false }
        }
        state = .undecided
        fingers = max(fingers, touches.count)
        origins = touches
        center = centroid
        startSpread = max(spread, 1)
        tracker.reset()
        tracker.add(center, at: time)
        followsTap = fingers == 1 && !caught && isNearLastTap(firstPoint, time)
        deadline = nil
        if fingers == 1 {
            if style == .direct { deadline = time + Self.holdDuration } else if followsTap { deadline = time + Self.tapDragDelay }
        }
        return actions
    }

    mutating func moved(_ changed: [(id: Int, point: CGPoint)], at time: TimeInterval) -> [Action] {
        let primaryBefore = order.first.flatMap { touches[$0] }
        for touch in changed where touches[touch.id] != nil { touches[touch.id] = touch.point }
        guard let primary = order.first.flatMap({ touches[$0] }), let primaryBefore else { return [] }
        // Fingers already leaving must not move anything.
        guard touches.count == fingers || state == .dragging else { return [] }

        let middle = centroid
        travel = max(travel, distance(middle, originCenter))
        switch state {
        case .idle, .done: return []
        case .undecided:
            return fingers == 1 ? decideSingle(primary, time) : decideMultiple(middle, time)
        case .moving:
            tracker.add(primary, at: time)
            let delta = primary - primaryBefore
            return delta == .zero ? [] : [.move(by: delta, velocity: tracker.velocity(at: time))]
        case .dragging:
            if style == .direct { return primary == primaryBefore ? [] : [.drag(to: primary)] }
            tracker.add(primary, at: time)
            let delta = primary - primaryBefore
            return delta == .zero ? [] : [.move(by: delta, velocity: tracker.velocity(at: time))]
        case .holding:
            guard distance(primary, firstPoint) > Self.directSlop else { return [] }
            state = .dragging
            return [.holdEnded, .press(at: firstPoint, clicks: 1), .drag(to: primary)]
        case .scrolling:
            let delta = middle - center
            guard delta != .zero else { return [] }
            center = middle
            tracker.add(middle, at: time)
            return [.scroll(by: delta, at: middle, fingers: fingers, stage: .changed)]
        case .pinching:
            let delta = middle - center
            center = middle
            pinchScale = spread / startSpread
            return [.pinch(scale: pinchScale, center: middle, translation: delta, stage: .changed)]
        }
    }

    mutating func ended(_ ids: [Int], at time: TimeInterval) -> [Action] {
        let primary = order.first
        let point = primary.flatMap { touches[$0] } ?? firstPoint
        for id in ids { touches[id] = nil }
        order.removeAll { ids.contains($0) }
        var actions: [Action] = []
        switch state {
        case .dragging:
            if let primary, ids.contains(primary) { actions = [.release]; state = .done }
        case .scrolling:
            actions = [.scroll(by: .zero, at: center, fingers: fingers, stage: .ended)]
            let velocity = tracker.velocity(at: time)
            if ScrollMomentum(velocity: velocity) != nil { actions.append(.fling(velocity: velocity, at: center, fingers: fingers)) }
            state = .done
        case .pinching:
            actions = [.pinch(scale: pinchScale, center: center, translation: .zero, stage: .ended)]
            state = .done
        case .holding:
            actions = [.holdEnded, .click(.right, at: firstPoint)]
            state = .done
        case .undecided, .moving:
            if touches.isEmpty { actions = tap(at: point, time: time) }
        case .idle, .done: break
        }
        if touches.isEmpty { finish() }
        return actions
    }

    /// The system took the touches, or the view went away: let go of everything, click nothing.
    mutating func cancelled() -> [Action] {
        defer { touches = [:]; order = []; lastTap = nil; finish() }
        switch state {
        case .dragging: return [.release]
        case .scrolling: return [.scroll(by: .zero, at: center, fingers: fingers, stage: .ended)]
        case .pinching: return [.pinch(scale: pinchScale, center: center, translation: .zero, stage: .ended)]
        case .holding: return [.holdEnded]
        default: return []
        }
    }

    mutating func tick(at time: TimeInterval) -> [Action] {
        guard let due = deadline, time >= due else { return [] }
        deadline = nil
        guard state == .undecided, fingers == 1, touches.count == 1 else { return [] }
        if style == .direct {
            guard tapAllowed else { return [] }
            state = .holding
            return [.hold(at: firstPoint)]
        }
        return beginDrag()
    }

    // MARK: Decisions

    private mutating func decideSingle(_ point: CGPoint, _ time: TimeInterval) -> [Action] {
        tracker.add(point, at: time)
        if style == .direct {
            guard distance(point, firstPoint) > Self.directSlop else { return [] }
            return beginScroll(at: point, time)
        }
        guard distance(point, firstPoint) > Self.moveSlop else { return [] }
        if followsTap { return beginDrag() }
        deadline = nil
        state = .moving
        actingSince = time
        return []
    }

    private mutating func decideMultiple(_ middle: CGPoint, _ time: TimeInterval) -> [Action] {
        tracker.add(middle, at: time)
        let shift = middle - originCenter
        let moved = hypot(shift.x, shift.y)
        if fingers >= 3 {
            guard moved > Self.swipeDistance else { return [] }
            state = .done
            if abs(shift.x) > abs(shift.y) { return [.swipe(shift.x > 0 ? .right : .left)] }
            return [.swipe(shift.y > 0 ? .down : .up)]
        }
        let stretched = abs(spread - startSpread)
        if stretched > Self.pinchSlop, stretched > moved * 1.2 {
            state = .pinching
            startSpread = spread
            pinchScale = 1
            center = middle
            return [.pinch(scale: 1, center: middle, translation: .zero, stage: .began)]
        }
        return moved > Self.scrollSlop ? beginScroll(at: middle, time) : []
    }

    private mutating func beginScroll(at point: CGPoint, _ time: TimeInterval) -> [Action] {
        deadline = nil
        state = .scrolling
        actingSince = time
        center = point
        // Direct scrolling acts on what was under the finger when it landed.
        return [.scroll(by: .zero, at: fingers == 1 ? firstPoint : originCenter, fingers: fingers, stage: .began)]
    }

    private mutating func beginDrag() -> [Action] {
        deadline = nil
        state = .dragging
        let clicks = lastTap?.count ?? 1
        lastTap = nil
        return [.press(at: firstPoint, clicks: clicks)]
    }

    private mutating func tap(at point: CGPoint, time: TimeInterval) -> [Action] {
        guard tapAllowed, travel <= Self.tapSlop, fingers <= 2,
              time - beganAt <= (fingers == 1 ? (style == .direct ? Self.holdDuration : Self.tapDuration) : Self.multiTapDuration)
        else { lastTap = nil; return [] }
        guard fingers == 1 else { lastTap = nil; return [.click(.right, at: originCenter)] }
        let repeated = isNearLastTap(firstPoint, beganAt) ? lastTap : nil
        // A finger never lands twice on the same spot, but a double click has to.
        let target = repeated?.point ?? firstPoint
        lastTap = ((repeated?.count ?? 0) % 3 + 1, time, target)
        return [.click(.left, at: target)]
    }

    private func isNearLastTap(_ point: CGPoint, _ time: TimeInterval) -> Bool {
        guard let lastTap, time - lastTap.time <= Self.doubleTapGap else { return false }
        return distance(point, lastTap.point) <= (style == .direct ? Self.directDoubleTapDistance : Self.doubleTapDistance)
    }

    private mutating func finish() {
        state = .idle
        fingers = 0
        origins = [:]
        deadline = nil
        followsTap = false
        tracker.reset()
    }

    // MARK: Geometry

    private var centroid: CGPoint { Self.center(of: Array(touches.values)) }
    private var originCenter: CGPoint { Self.center(of: Array(origins.values)) }

    /// Mean distance of the fingers from their middle, doubled: the finger distance for two.
    private var spread: CGFloat {
        guard touches.count >= 2 else { return startSpread }
        let middle = centroid
        return touches.values.reduce(0) { $0 + distance($1, middle) } * 2 / CGFloat(touches.count)
    }

    private static func center(of points: [CGPoint]) -> CGPoint {
        guard !points.isEmpty else { return .zero }
        let sum = points.reduce(CGPoint.zero) { CGPoint(x: $0.x + $1.x, y: $0.y + $1.y) }
        return CGPoint(x: sum.x / CGFloat(points.count), y: sum.y / CGFloat(points.count))
    }

    private func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat { hypot(a.x - b.x, a.y - b.y) }
}

func - (a: CGPoint, b: CGPoint) -> CGPoint { CGPoint(x: a.x - b.x, y: a.y - b.y) }
