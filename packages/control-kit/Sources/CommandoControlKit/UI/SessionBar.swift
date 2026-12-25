#if canImport(UIKit)
import Combine
import UIKit

/// The strip beside the camera, lying or upright: which Mac and window this is, how well it is
/// going, and the way out. Only there on screens with a strip to spare; elsewhere the menu says the same.
@MainActor
final class SessionBar: UIView {
    var onClose: () -> Void = {}
    var onMenu: () -> Void = {}
    var onTransfer: () -> Void = {}
    /// The Mac's name until it introduces itself.
    var fallbackName = "" { didSet { update() } }

    private let session: ControlSession
    private let theme: ControlTheme
    private let name = UILabel()
    private let detail = UILabel()
    private let readout = LatencyView()
    private var subscriptions: Set<AnyCancellable> = []
    private lazy var close = ControlButton(symbol: "xmark", label: "End session", identifier: "control.close", theme: theme, size: 15) { [weak self] in self?.onClose() }
    private lazy var transfer = ControlButton(symbol: "arrow.up.arrow.down", label: "Clipboard and files", identifier: "control.transfer", theme: theme, size: 16) { [weak self] in self?.onTransfer() }
    private lazy var menu = ControlButton(symbol: "ellipsis.circle", label: "Menu", identifier: "control.menu", theme: theme, size: 19) { [weak self] in self?.onMenu() }

    init(session: ControlSession, theme: ControlTheme) {
        self.session = session
        self.theme = theme
        super.init(frame: .zero)
        backgroundColor = theme.background
        name.font = ControlFont.text(17, .semibold)
        name.textColor = theme.text
        name.accessibilityIdentifier = "control.host"
        detail.font = ControlFont.text(13)
        detail.textColor = theme.muted
        detail.lineBreakMode = .byTruncatingMiddle
        detail.accessibilityIdentifier = "control.focus"
        readout.theme = theme
        for view in [close, name, detail, readout, transfer, menu] { addSubview(view) }
        // `@Published` fires before the value is stored; the hop reads it afterwards.
        session.objectWillChange.receive(on: DispatchQueue.main).sink { [weak self] _ in self?.update() }.store(in: &subscriptions)
        session.$latency.compactMap { $0 }.sink { [weak self] in self?.readout.add($0) }.store(in: &subscriptions)
        update()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func setSheet(_ page: ControlMenuPage?) {
        transfer.isOn = page == .transfer
        menu.isOn = page != nil && page != .transfer
    }

    private func update() {
        let title = session.host?.hostName ?? fallbackName
        name.text = title.isEmpty ? "Mac" : title
        let (text, colour) = status
        if detail.text != text { detail.text = text }
        detail.textColor = colour
        readout.isHidden = session.phase != .live
        readout.frameRate = session.statistics.framesPerSecond
    }

    private var status: (String, UIColor) {
        switch session.phase {
        case .idle, .connecting: return ("Connecting", theme.muted)
        case .reconnecting: return ("Reconnecting", theme.warning)
        case .failed, .ended: return ("Not connected", theme.bad)
        case .live:
            if session.hostState?.locked == true { return ("Locked", theme.warning) }
            if session.hostState?.secureInput == true { return ("Password field", theme.warning) }
            let app = session.apps.first(where: \.active)?.name
            let window = session.focus?.windowTitle.flatMap { $0.isEmpty ? nil : $0 }
            guard let app else { return (window ?? "Connected", theme.muted) }
            guard let window, window != app else { return (app, theme.muted) }
            return ("\(window), \(app)", theme.muted)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let isUpright = bounds.height > bounds.width
        detail.isHidden = isUpright
        name.textAlignment = isUpright ? .center : .natural
        name.font = ControlFont.text(isUpright ? 13 : 17, .semibold)
        readout.isUpright = isUpright
        if isUpright {
            // The menu stays by the camera and the way out furthest from it, as when lying.
            let x = bounds.midX - 24
            menu.frame = CGRect(x: x, y: 8, width: 48, height: 48)
            transfer.frame = CGRect(x: x, y: 60, width: 48, height: 48)
            close.frame = CGRect(x: x, y: bounds.height - 64, width: 48, height: 48)
            name.frame = CGRect(x: 6, y: bounds.midY - 28, width: bounds.width - 12, height: 18)
            readout.frame = CGRect(x: 6, y: bounds.midY - 8, width: bounds.width - 12, height: 64)
            return
        }
        let height: CGFloat = 48
        let y = (bounds.height - height) / 2 + 2
        // Clear of the display's round corner.
        close.frame = CGRect(x: 14, y: y, width: 44, height: height)
        menu.frame = CGRect(x: bounds.width - 50, y: y, width: 46, height: height)
        transfer.frame = CGRect(x: menu.frame.minX - 44, y: y, width: 44, height: height)
        let readoutWidth: CGFloat = 104
        readout.frame = CGRect(x: transfer.frame.minX - readoutWidth - 8, y: y, width: readoutWidth, height: height)
        let x = close.frame.maxX + 6
        let width = max(0, readout.frame.minX - 12 - x)
        name.frame = CGRect(x: x, y: bounds.midY - 18, width: width, height: 21)
        detail.frame = CGRect(x: x, y: bounds.midY + 4, width: width, height: 17)
    }
}

/// Round-trip time as a number and its last half minute as a trace, one bar per measurement, so
/// a hiccup can be told from a slow connection.
@MainActor
final class LatencyView: UIView {
    var theme = ControlTheme.commando { didSet { update() } }
    var frameRate: Double = 0 { didSet { if frameRate != oldValue { update() } } }
    /// Trace under the numbers instead of before them.
    var isUpright = false {
        didSet {
            guard isUpright != oldValue else { return }
            for label in [value, rate] { label.textAlignment = isUpright ? .center : .right }
            setNeedsLayout()
        }
    }

    private static let count = 20
    private var samples: [TimeInterval] = []
    private let bars = (0..<count).map { _ in CALayer() }
    private let value = UILabel()
    private let rate = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        for bar in bars {
            bar.cornerRadius = 1
            layer.addSublayer(bar)
        }
        value.font = ControlFont.digits(13, .semibold)
        rate.font = ControlFont.digits(11, .regular)
        for label in [value, rate] {
            label.textAlignment = .right
            addSubview(label)
        }
        isAccessibilityElement = true
        accessibilityIdentifier = "control.latency"
        accessibilityLabel = "Connection"
        accessibilityTraits = .updatesFrequently
        update()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func add(_ latency: TimeInterval) {
        samples.append(latency)
        if samples.count > Self.count { samples.removeFirst(samples.count - Self.count) }
        update()
    }

    private func colour(_ latency: TimeInterval) -> UIColor {
        latency < 0.05 ? theme.good : latency < 0.13 ? theme.warning : theme.bad
    }

    private func update() {
        value.text = samples.last.map { "\(Int(($0 * 1000).rounded())) ms" } ?? ""
        value.textColor = samples.last.map(colour) ?? theme.muted
        rate.text = frameRate > 0 ? "\(Int(frameRate.rounded())) fps" : ""
        rate.textColor = theme.muted
        accessibilityValue = [value.text, rate.text].compactMap { $0 }.joined(separator: ", ")
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let textWidth: CGFloat = isUpright ? bounds.width : 50
        let top = isUpright ? 0 : bounds.midY - 17
        value.frame = CGRect(x: bounds.width - textWidth, y: top, width: textWidth, height: 17)
        rate.frame = CGRect(x: bounds.width - textWidth, y: top + 18, width: textWidth, height: 14)
        let area = isUpright
            ? CGRect(x: 6, y: 40, width: bounds.width - 12, height: 22)
            : CGRect(x: 0, y: bounds.midY - 13, width: bounds.width - textWidth - 6, height: 26)
        let pitch = area.width / CGFloat(Self.count)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (index, bar) in bars.enumerated() {
            let sample = index - (Self.count - samples.count)
            guard sample >= 0 else { bar.isHidden = true; continue }
            bar.isHidden = false
            // Square root: 5 ms and 20 ms differ visibly, and 300 ms still fits.
            let height = max(2, min(1, sqrt(samples[sample] / 0.3)) * area.height)
            bar.frame = CGRect(x: area.minX + CGFloat(index) * pitch, y: area.maxY - height, width: max(1, pitch - 1), height: height)
            bar.backgroundColor = colour(samples[sample]).withAlphaComponent(sample == samples.count - 1 ? 1 : 0.4).cgColor
        }
        CATransaction.commit()
    }
}
#endif
