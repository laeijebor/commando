#if canImport(UIKit)
import Combine
import UIKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// How touches on the Mac's picture behave.
public enum ControlTouchMode: String, CaseIterable, Sendable {
    /// Fingers move the pointer from wherever it is, as on a trackpad.
    case trackpad
    /// Fingers touch what is under them.
    case direct
}

/// Shows the stream and the pointer, zooms and pans, and turns touches on the picture into input.
@MainActor
public final class ControlDisplayView: UIView {
    public let session: ControlSession
    public var touchMode: ControlTouchMode = .trackpad { didSet { surface.style = touchMode == .direct ? .direct : .trackpad } }
    /// 1 shows the whole display; up to 5.
    public private(set) var zoom: CGFloat = 1 { didSet { if zoom != oldValue { zoomChanged() } } }
    public var onZoomChange: ((CGFloat) -> Void)?
    public var hapticsEnabled: Bool {
        get { surface.hapticsEnabled }
        set { surface.hapticsEnabled = newValue }
    }

    private var transformState = DisplayTransform(display: .zero, view: .zero)
    /// Holds the video at its size for zoom 1 and is scaled as a whole, so zooming animates and
    /// never lays the video out again.
    private let canvas = UIView()
    private let cursor = CursorView()
    private let holdRing = HoldRing()
    private lazy var surface = TouchSurface(view: self, style: .trackpad) { [weak self] in self?.perform($0) }
    private var subscriptions: Set<AnyCancellable> = []
    /// Zoom and anchor at the start of `pinch(scale:state:)`.
    private var pinchStart: CGFloat = 1
    private var mouseButton: PointerEvent.Button?

    /// How close to the edge the pointer gets before a zoomed picture moves along.
    private static let revealMargin: CGFloat = 56

    public init(session: ControlSession) {
        self.session = session
        super.init(frame: .zero)
        backgroundColor = .black
        clipsToBounds = true
        isMultipleTouchEnabled = true
        isAccessibilityElement = true
        accessibilityLabel = "Mac screen"
        accessibilityTraits = [.allowsDirectInteraction, .updatesFrequently]
        canvas.isUserInteractionEnabled = false
        addSubview(canvas)
        addSubview(holdRing)
        addSubview(cursor)
        cursor.isHidden = true
        canvas.layer.addSublayer(session.video.surface.layer)
        addMouseSupport()
        observe()
    }

    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }

    // MARK: Zoom

    /// Keeps a point (Mac points) visible, e.g. the caret or the pointer while zoomed in.
    public func reveal(_ point: CGPoint, animated: Bool) {
        guard transformState.reveal(point, margin: Self.revealMargin) else { return }
        applyTransform(animated: animated)
    }

    public func resetZoom(animated: Bool) {
        transformState.reset()
        applyTransform(animated: animated)
    }

    /// Zooms around the pointer. `scale` is relative to the gesture's start.
    public func pinch(scale: CGFloat, state: UIGestureRecognizer.State) {
        if state == .began { pinchStart = zoom }
        guard state == .began || state == .changed || state == .ended else { return }
        transformState.setZoom(pinchStart * scale, around: transformState.viewPoint(session.pointer.position))
        transformState.reveal(session.pointer.position, margin: Self.revealMargin)
        applyTransform(animated: false)
    }

    /// Where a point of this view is on the Mac's display, in Mac points.
    public func macPoint(for point: CGPoint) -> CGPoint { transformState.macPoint(point) }
    /// Where a point of the Mac's display is in this view.
    public func viewPoint(for macPoint: CGPoint) -> CGPoint { transformState.viewPoint(macPoint) }

    private func zoomChanged() {
        session.pointer.magnification = zoom
        onZoomChange?(zoom)
    }

    // MARK: Layout

    public override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.size != transformState.view || window?.screen.scale ?? 1 != transformState.screenScale else { return }
        transformState.screenScale = window?.screen.scale ?? traitCollection.displayScale
        transformState.view = bounds.size
        layoutCanvas()
    }

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        setNeedsLayout()
    }

    public override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        if newWindow == nil { surface.cancel() }
    }

    private func observe() {
        session.$shownDisplay.compactMap { $0 }.sink { [weak self] display in
            guard let self else { return }
            self.transformState.displayPixelWidth = CGFloat(display.pixelWidth)
            self.transformState.display = CGSize(width: display.width, height: display.height)
            self.layoutCanvas()
        }.store(in: &subscriptions)
        let pointer = session.pointer
        pointer.$position.sink { [weak self] in self?.placeCursor(at: $0) }.store(in: &subscriptions)
        pointer.$cursor.sink { [weak self] in self?.cursor.show($0) }.store(in: &subscriptions)
        pointer.$isVisible.combineLatest(session.$hasPicture).sink { [weak self] visible, picture in
            self?.cursor.isHidden = !visible || !picture
        }.store(in: &subscriptions)
        pointer.movedLocally.sink { [weak self] point in
            guard let self, self.zoom > 1 else { return }
            // Small steps follow the finger; coming back from far away is easier to follow slowly.
            let distance = self.distanceOutside(point)
            self.reveal(point, animated: distance > Self.revealMargin * 2)
        }.store(in: &subscriptions)
    }

    private func distanceOutside(_ mac: CGPoint) -> CGFloat {
        let point = transformState.viewPoint(mac)
        return max(max(-point.x, point.x - bounds.width), max(-point.y, point.y - bounds.height))
    }

    /// The canvas has the picture's size at zoom 1; `applyTransform` does the rest.
    private func layoutCanvas() {
        guard transformState.isValid else { return }
        let scale = transformState.fittedScale
        let size = CGSize(width: transformState.display.width * scale, height: transformState.display.height * scale)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        canvas.bounds = CGRect(origin: .zero, size: size)
        session.video.surface.layer.frame = canvas.bounds
        CATransaction.commit()
        applyTransform(animated: false)
    }

    private func applyTransform(animated: Bool) {
        guard transformState.isValid else { return }
        let apply = { [self] in
            let frame = transformState.frame
            canvas.transform = CGAffineTransform(scaleX: transformState.zoom, y: transformState.zoom)
            canvas.center = CGPoint(x: frame.midX, y: frame.midY)
            cursor.setScale(transformState.scale)
            cursor.center = transformState.viewPoint(session.pointer.position)
        }
        if animated {
            UIView.animate(withDuration: 0.25, delay: 0, options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction], animations: apply)
        } else {
            UIView.performWithoutAnimation(apply)
        }
        zoom = transformState.zoom
    }

    private func placeCursor(at mac: CGPoint) {
        guard transformState.isValid else { return }
        cursor.center = transformState.viewPoint(mac)
    }

    // MARK: Fingers

    private func perform(_ output: TouchSurface.Output) {
        let pointer = session.pointer
        switch output {
        case .glide(let delta, let phase, let fingers):
            scroll(by: delta, fingers: fingers, phase: phase)
        case .action(let action):
            switch action {
            case .move(let delta, let velocity): pointer.move(by: delta, velocity: velocity)
            case .click(let button, let point):
                aim(at: point)
                pointer.click(button)
            case .press(let point, let clicks):
                aim(at: point)
                pointer.press(.left, clicks: clicks)
            case .drag(let point): pointer.move(to: transformState.macPoint(point))
            case .release: pointer.release()
            case .scroll(let delta, let point, let fingers, let stage):
                if stage == .began, !pans(fingers) { aim(at: point) }
                scroll(by: delta, fingers: fingers, phase: stage.scrollPhase)
            case .pinch(let scale, let center, let translation, let stage):
                if stage == .began { pinchStart = zoom }
                transformState.pan(by: translation)
                transformState.setZoom(pinchStart * scale, around: center)
                applyTransform(animated: false)
            case .swipe(let swipe): session.send(.action(swipe.systemAction))
            case .hold(let point): holdRing.show(at: point)
            case .holdEnded: holdRing.hide()
            case .fling: break
            }
        }
    }

    /// Direct touches act where they land; trackpad touches where the pointer is.
    private func aim(at point: CGPoint) {
        if touchMode == .direct { session.pointer.move(to: transformState.macPoint(point)) }
    }

    /// Two fingers move the zoomed picture; everything else scrolls the Mac.
    private func pans(_ fingers: Int) -> Bool { fingers == 2 && zoom > 1 }

    private func scroll(by delta: CGPoint, fingers: Int, phase: ScrollEvent.Phase) {
        if pans(fingers) {
            guard delta != .zero else { return }
            transformState.pan(by: delta)
            applyTransform(animated: false)
        } else {
            let scale = max(transformState.scale, 0.01)
            session.pointer.scroll(by: CGPoint(x: delta.x / scale, y: delta.y / scale), phase: phase)
        }
    }

    public override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        let (mouse, fingers) = split(touches)
        if let touch = mouse.first { mouseDown(touch, event) }
        if !fingers.isEmpty { surface.began(fingers) }
    }

    public override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        let (mouse, fingers) = split(touches)
        if let touch = mouse.first { mouseMoved(touch) }
        if !fingers.isEmpty { surface.moved(fingers) }
    }

    public override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        let (mouse, fingers) = split(touches)
        if let touch = mouse.first { mouseMoved(touch); mouseUp() }
        if !fingers.isEmpty { surface.ended(fingers) }
    }

    public override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        mouseUp()
        surface.cancel()
    }

    /// Three fingers mean Mission Control here, not iOS undo and paste.
    public override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    // MARK: iPad trackpad and mouse

    private func split(_ touches: Set<UITouch>) -> (mouse: Set<UITouch>, fingers: Set<UITouch>) {
        let mouse = touches.filter { $0.type == .indirectPointer }
        return (mouse, touches.subtracting(mouse))
    }

    private func addMouseSupport() {
        addInteraction(UIPointerInteraction(delegate: self))
        let hover = UIHoverGestureRecognizer(target: self, action: #selector(hovered))
        hover.cancelsTouchesInView = false
        addGestureRecognizer(hover)
        let wheel = UIPanGestureRecognizer(target: self, action: #selector(wheeled))
        wheel.allowedScrollTypesMask = .all
        wheel.allowedTouchTypes = [] // Only wheels and trackpads; fingers go through the engine.
        wheel.cancelsTouchesInView = false
        addGestureRecognizer(wheel)
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinched))
        pinch.allowedTouchTypes = [UITouch.TouchType.indirectPointer.rawValue as NSNumber]
        pinch.cancelsTouchesInView = false
        addGestureRecognizer(pinch)
    }

    private func mouseDown(_ touch: UITouch, _ event: UIEvent?) {
        mouseMoved(touch)
        let mask = event?.buttonMask ?? .primary
        let button: PointerEvent.Button = mask.contains(.secondary) ? .right : mask.contains(.button(3)) ? .middle : .left
        mouseButton = button
        session.pointer.press(button)
    }

    private func mouseMoved(_ touch: UITouch) {
        session.pointer.move(to: transformState.macPoint(touch.location(in: self)))
    }

    private func mouseUp() {
        guard let button = mouseButton else { return }
        mouseButton = nil
        session.pointer.release(button)
    }

    @objc private func hovered(_ recognizer: UIHoverGestureRecognizer) {
        guard recognizer.state == .began || recognizer.state == .changed, mouseButton == nil else { return }
        session.pointer.move(to: transformState.macPoint(recognizer.location(in: self)))
    }

    @objc private func wheeled(_ recognizer: UIPanGestureRecognizer) {
        let delta = recognizer.translation(in: self)
        recognizer.setTranslation(.zero, in: self)
        // iOS already adds the trackpad's momentum to these, so none is added here.
        switch recognizer.state {
        case .began: scroll(by: delta, fingers: 1, phase: .began)
        case .changed: scroll(by: delta, fingers: 1, phase: .changed)
        case .ended, .cancelled, .failed: scroll(by: delta, fingers: 1, phase: .ended)
        default: break
        }
    }

    @objc private func pinched(_ recognizer: UIPinchGestureRecognizer) {
        if recognizer.state == .began { pinchStart = zoom }
        guard recognizer.state == .began || recognizer.state == .changed else { return }
        transformState.setZoom(pinchStart * recognizer.scale, around: recognizer.location(in: self))
        applyTransform(animated: false)
    }
}

extension ControlDisplayView: UIPointerInteractionDelegate {
    /// The Mac's own pointer is drawn instead.
    public func pointerInteraction(_ interaction: UIPointerInteraction, styleFor region: UIPointerRegion) -> UIPointerStyle? { .hidden() }
}

/// Shows that a finger has rested long enough: lifting it right-clicks, moving it drags. Larger than
/// a fingertip, so that it can be seen around one.
private final class HoldRing: UIView {
    private static let size: CGFloat = 92

    init() {
        super.init(frame: CGRect(x: 0, y: 0, width: Self.size, height: Self.size))
        isUserInteractionEnabled = false
        alpha = 0
        layer.cornerRadius = Self.size / 2
        layer.borderWidth = 2.5
        layer.borderColor = UIColor.white.withAlphaComponent(0.9).cgColor
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = 0.6
        layer.shadowRadius = 3
        layer.shadowOffset = .zero
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func show(at point: CGPoint) {
        center = point
        transform = CGAffineTransform(scaleX: 0.6, y: 0.6)
        UIView.animate(withDuration: 0.18, delay: 0, options: [.curveEaseOut]) {
            self.alpha = 1
            self.transform = .identity
        }
    }

    func hide() {
        UIView.animate(withDuration: 0.15) { self.alpha = 0 }
    }
}
#endif
