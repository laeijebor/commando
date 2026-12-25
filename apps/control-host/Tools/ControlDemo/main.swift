// A small app to point a sandboxed helper at: something that moves, something to scroll, click
// and type in. `kill -USR1 <pid>` starts and stops the movement. Development only.
import AppKit
import AVFoundation

final class Strip: NSView {
    var isMoving = CommandLine.arguments.contains("--move")
    private var frameNumber = 0
    /// Also scrolled when started with `--scroll`: text in motion is the hardest thing to send.
    weak var scroller: NSScrollView?

    override func viewDidMoveToWindow() {
        guard window != nil else { return }
        let link = displayLink(target: self, selector: #selector(step))
        link.add(to: .main, forMode: .common)
    }

    @objc private func step() {
        guard isMoving else { return }
        frameNumber += 1
        needsDisplay = true
        guard let scroller, let text = scroller.documentView else { return }
        let range = max(text.bounds.height - scroller.contentSize.height, 1)
        text.scroll(NSPoint(x: 0, y: CGFloat(frameNumber * 8).truncatingRemainder(dividingBy: range)))
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor(calibratedHue: 0.6, saturation: 0.5, brightness: 0.3, alpha: 1).setFill()
        bounds.fill()
        for index in 0..<12 {
            NSColor(calibratedHue: CGFloat(index) / 12, saturation: 0.8, brightness: 0.95, alpha: 1).setFill()
            let x = (CGFloat(frameNumber * 6 + index * 97)).truncatingRemainder(dividingBy: bounds.width + 60) - 60
            NSBezierPath(roundedRect: NSRect(x: x, y: CGFloat(index % 4) * bounds.height / 4 + 6, width: 60, height: bounds.height / 4 - 12), xRadius: 8, yRadius: 8).fill()
        }
        let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 28, weight: .bold), .foregroundColor: NSColor.white]
        ("Frame \(frameNumber)" as NSString).draw(at: NSPoint(x: 16, y: 16), withAttributes: attributes)
    }
}

@MainActor
final class Demo: NSObject, NSApplicationDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 620, height: 440), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    private let strip = Strip()
    private let counter = NSButton(title: "Clicked 0 times", target: nil, action: nil)
    private var clicks = 0
    private var toggle: DispatchSourceSignal?
    private let engine = AVAudioEngine()

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "Control Demo"
        window.isReleasedWhenClosed = false
        counter.target = self
        counter.action = #selector(clicked)
        let field = NSTextField(string: "")
        field.placeholderString = "Type here"

        let text = NSTextView.scrollableTextView()
        let paragraph = "The quick brown fox jumps over the lazy dog. Sharp text at rest is what a remote screen is judged by. "
        (text.documentView as? NSTextView)?.string = (1...200).map { "\($0). " + String(repeating: paragraph, count: 2) }.joined(separator: "\n")

        if CommandLine.arguments.contains("--scroll") { strip.scroller = text }
        let stack = NSStackView(views: [strip, field, counter, text])
        stack.orientation = .vertical
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
        strip.heightAnchor.constraint(equalTo: stack.heightAnchor, multiplier: 0.35).isActive = true
        window.contentView = stack
        // Behind everything: it appears on the screen of someone who is working.
        window.orderBack(nil)

        signal(SIGUSR1, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
        source.setEventHandler { [strip] in strip.isMoving.toggle() }
        source.resume()
        toggle = source
        if CommandLine.arguments.contains("--tone") { playTone() }
    }

    /// Far below what anyone can hear, but enough to test the audio path.
    private func playTone() {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2) else { return }
        var phase = 0.0
        let source = AVAudioSourceNode(format: format) { _, _, count, buffers in
            for frame in 0..<Int(count) {
                phase += 2 * .pi * 440 / 48_000
                for buffer in UnsafeMutableAudioBufferListPointer(buffers) {
                    buffer.mData?.assumingMemoryBound(to: Float.self)[frame] = Float(sin(phase)) * 0.001
                }
            }
            return noErr
        }
        engine.attach(source)
        engine.connect(source, to: engine.mainMixerNode, format: format)
        try? engine.start()
    }

    @objc private func clicked() {
        clicks += 1
        counter.title = "Clicked \(clicks) times"
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let demo = Demo()
    app.delegate = demo
    withExtendedLifetime(demo) { app.run() }
}
