#if canImport(UIKit)
import AVFoundation
import CoreText
import Foundation
import Network
import VideoToolbox
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// A stand-in for the daemon and the Mac helper: a WebSocket server that speaks the real protocol
/// and streams a moving, really encoded test pattern. Runs inside the test process.
final class SyntheticHost: @unchecked Sendable {
    struct Options {
        var codec = VideoCodec.h264
        var width = 960
        var height = 640
        var framesPerSecond = 60
        var streams = true
        var audio = false
        var requiredHeaders: [String: String] = [:]
        /// Frames sent but not acknowledged; the real host has a limit too.
        var maximumInFlight = 6
    }

    var options: Options
    /// Called on the host's queue.
    var onMessage: ((ClientMessage) -> Void)?

    private let queue = DispatchQueue(label: "synthetic-host", qos: .userInteractive)
    private var listener: NWListener?
    private var connection: NWConnection?
    private var encoder: PatternEncoder?
    private var timer: DispatchSourceTimer?
    private var epoch: UInt16 = 1
    private var sequence: UInt32 = 0
    private var audioSequence: UInt32 = 0
    private var acknowledged: UInt32 = 0
    private var tone: ToneEncoder?
    private var corruptNext = false
    private var _received: [ClientMessage] = []
    private var _connections = 0
    private var _sent: UInt32 = 0

    init(_ options: Options = Options()) { self.options = options }
    deinit { timer?.cancel(); listener?.cancel(); connection?.cancel() }

    var received: [ClientMessage] { queue.sync { _received } }
    var connections: Int { queue.sync { _connections } }
    /// Closes every new connection after greeting it, like a helper that fails while starting.
    var closesAfterHello: (code: UInt16, reason: String)? { get { queue.sync { _closesAfterHello } } set { queue.sync { _closesAfterHello = newValue } } }
    /// Closes every new connection without a greeting, like a daemon that refuses it.
    var refusal: (code: UInt16, reason: String)? { get { queue.sync { _refusal } } set { queue.sync { _refusal = newValue } } }
    private var _closesAfterHello: (code: UInt16, reason: String)?
    private var _refusal: (code: UInt16, reason: String)?
    /// The sequence of the last video packet handed to the socket.
    var lastSequence: UInt32 { queue.sync { _sent } }

    // MARK: Server

    func start() async throws -> UInt16 {
        let webSocket = NWProtocolWebSocket.Options()
        webSocket.autoReplyPing = true
        webSocket.maximumMessageSize = 64 << 20
        let required = options.requiredHeaders
        webSocket.setClientRequestHandler(queue) { _, headers in
            let accepted = required.allSatisfy { name, value in headers.contains { $0.name.caseInsensitiveCompare(name) == .orderedSame && $0.value == value } }
            return NWProtocolWebSocket.Response(status: accepted ? .accept : .reject, subprotocol: nil)
        }
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let parameters = NWParameters(tls: nil, tcp: tcp)
        // Only loopback: a port that another local server holds there would be reached instead.
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        listener.newConnectionHandler = { [weak self] in self?.accept($0) }
        return try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    listener.stateUpdateHandler = nil
                    continuation.resume(returning: listener.port!.rawValue)
                case .failed(let error):
                    listener.stateUpdateHandler = nil
                    continuation.resume(throwing: error)
                default: break
                }
            }
            listener.start(queue: queue)
        }
    }

    func stop() {
        queue.sync {
            stopStreaming()
            listener?.cancel()
            connection?.cancel()
        }
    }

    private func accept(_ next: NWConnection) {
        connection?.cancel()
        stopStreaming()
        connection = next
        _connections += 1
        next.start(queue: queue)
        receive(from: next)
    }

    private func receive(from connection: NWConnection) {
        connection.receiveMessage { [weak self] data, context, _, error in
            guard let self, error == nil, connection === self.connection else { return }
            let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            if metadata?.opcode == .close { return self.stopStreaming() }
            if let data, let message = try? ControlCodec.decode(ClientMessage.self, from: String(decoding: data, as: UTF8.self)) { self.handle(message) }
            self.receive(from: connection)
        }
    }

    private func handle(_ message: ClientMessage) {
        _received.append(message)
        switch message {
        case .hello:
            if let _refusal { return close(code: _refusal.code, reason: _refusal.reason) }
            write(.hello(HostHello(hostName: "Synthetic Mac", systemVersion: "26.7", permissions: Permissions(screenRecording: true, accessibility: true), displays: [])))
            if let _closesAfterHello { return close(code: _closesAfterHello.code, reason: _closesAfterHello.reason) }
            announceDisplay()
            write(.cursor(CursorState(x: 100, y: 80, visible: true)))
            if options.streams { startStreaming() }
        case .ping(let value): write(.pong(value))
        case .ack(let ack): acknowledged = ack.sequence
        case .keyframe: encoder?.forceKeyframe = true
        case .settings(let settings):
            if settings.paused { stopStreaming() } else if options.streams, timer == nil { startStreaming() }
        default: break
        }
        onMessage?(message)
    }

    // MARK: Test controls

    func send(_ message: HostMessage) { queue.async { self.write(message) } }
    func sendRaw(_ text: String) { queue.async { self.write(text) } }
    func send(_ packet: MediaPacket) { queue.async { self.write(packet.encoded(), .binary) } }
    /// Damages the next frame on its way out.
    func corruptNextFrame() { queue.async { self.corruptNext = true } }

    func close(code: UInt16, reason: String) {
        queue.async { [self] in
            stopStreaming()
            let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
            metadata.closeCode = code >= 4000 ? .privateCode(code) : code == 1012 ? .applicationCode(code) : .protocolCode(.goingAway)
            let context = NWConnection.ContentContext(identifier: "close", metadata: [metadata])
            connection?.send(content: Data(reason.utf8), contentContext: context, isComplete: true, completion: .idempotent)
        }
    }

    /// Cuts the connection without a word, like a dead network.
    func drop() { queue.async { self.stopStreaming(); self.connection?.forceCancel(); self.connection = nil } }

    /// Changes the display's size, as turning the phone does.
    func resize(width: Int, height: Int) {
        queue.async { [self] in
            options.width = width
            options.height = height
            epoch &+= 1
            encoder = nil
            announceDisplay()
        }
    }

    // MARK: Streaming

    private func announceDisplay() {
        write(.display(DisplayState(
            mode: .fit, width: Double(options.width) / 2, height: Double(options.height) / 2, pixelWidth: options.width,
            pixelHeight: options.height, codec: options.codec, epoch: epoch)))
    }

    private func startStreaming() {
        encoder = nil
        sequence = 0
        acknowledged = 0
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
        timer.schedule(deadline: .now(), repeating: 1 / Double(options.framesPerSecond), leeway: .milliseconds(1))
        timer.setEventHandler { [weak self] in self?.streamFrame() }
        timer.resume()
        self.timer = timer
        tone = options.audio ? ToneEncoder() : nil
    }

    private func stopStreaming() {
        timer?.cancel()
        timer = nil
        encoder = nil
    }

    private func streamFrame() {
        for packet in tone?.packetsDue() ?? [] {
            audioSequence += 1
            write(MediaPacket(kind: .audio, keyframe: true, epoch: epoch, sequence: audioSequence, timestamp: Self.microseconds, payload: packet).encoded(), .binary)
        }
        guard Int(sequence) - Int(acknowledged) < options.maximumInFlight else { return }
        if encoder == nil { encoder = PatternEncoder(codec: options.codec, width: options.width, height: options.height) }
        let epoch = epoch
        encoder?.encode { [weak self] payload, config, keyframe in
            guard let self else { return }
            self.queue.async {
                guard epoch == self.epoch, self.timer != nil else { return }
                self.sequence += 1
                self._sent = self.sequence
                var payload = payload
                if self.corruptNext, !keyframe {
                    self.corruptNext = false
                    payload = Data([0, 0, 0, 12] + [UInt8](repeating: 0xFF, count: 12))
                }
                self.write(MediaPacket(kind: .video, keyframe: keyframe, epoch: epoch, sequence: self.sequence, timestamp: Self.microseconds, config: config, payload: payload).encoded(), .binary)
            }
        }
    }

    private static var microseconds: UInt64 { UInt64(ProcessInfo.processInfo.systemUptime * 1_000_000) }

    private func write(_ message: HostMessage) { if let text = try? ControlCodec.encode(message) { write(text) } }
    private func write(_ text: String) { write(Data(text.utf8), .text) }
    private func write(_ data: Data, _ opcode: NWProtocolWebSocket.Opcode) {
        let context = NWConnection.ContentContext(identifier: "message", metadata: [NWProtocolWebSocket.Metadata(opcode: opcode)])
        connection?.send(content: data, contentContext: context, isComplete: true, completion: .idempotent)
    }
}

/// Draws and encodes something that visibly moves: a sweeping bar, a frame counter and a clock.
final class PatternEncoder {
    var forceKeyframe = false
    private let session: VTCompressionSession
    private let width: Int, height: Int, codec: VideoCodec
    private var frame = 0

    init?(codec: VideoCodec, width: Int, height: Int) {
        self.codec = codec; self.width = width; self.height = height
        var created: VTCompressionSession?
        let attributes = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA, kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as [CFString: Any]
        guard VTCompressionSessionCreate(
            allocator: nil, width: Int32(width), height: Int32(height), codecType: codec == .hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
            encoderSpecification: nil, imageBufferAttributes: attributes as CFDictionary, compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
            compressionSessionOut: &created) == noErr, let created else { return nil }
        session = created
        let properties: [(CFString, CFTypeRef)] = [
            (kVTCompressionPropertyKey_RealTime, kCFBooleanTrue), (kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse),
            (kVTCompressionPropertyKey_MaxKeyFrameInterval, 100_000 as CFNumber), (kVTCompressionPropertyKey_AverageBitRate, 8_000_000 as CFNumber),
        ]
        for (key, value) in properties { VTSessionSetProperty(session, key: key, value: value) }
    }

    deinit { VTCompressionSessionInvalidate(session) }

    func encode(_ output: @escaping (_ payload: Data, _ config: Data?, _ keyframe: Bool) -> Void) {
        guard let image = draw() else { return }
        frame += 1
        let options = forceKeyframe ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        forceKeyframe = false
        let codec = codec
        VTCompressionSessionEncodeFrame(session, imageBuffer: image, presentationTimeStamp: CMTime(value: CMTimeValue(frame), timescale: 60), duration: .invalid, frameProperties: options, infoFlagsOut: nil) { status, _, sample in
            guard status == noErr, let sample, let block = CMSampleBufferGetDataBuffer(sample) else { return }
            var payload = Data(count: CMBlockBufferGetDataLength(block))
            payload.withUnsafeMutableBytes { _ = CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: $0.count, destination: $0.baseAddress!) }
            let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
            let keyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
            let config = keyframe ? CMSampleBufferGetFormatDescription(sample).map { MediaPacket.packParameterSets(Self.parameterSets($0, codec)) } : nil
            output(payload, config, keyframe)
        }
    }

    static func parameterSets(_ format: CMFormatDescription, _ codec: VideoCodec) -> [Data] {
        (0..<(codec == .hevc ? 3 : 2)).compactMap { index in
            var pointer: UnsafePointer<UInt8>?, size = 0
            let status = codec == .hevc
                ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(format, parameterSetIndex: index, parameterSetPointerOut: &pointer, parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
                : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: index, parameterSetPointerOut: &pointer, parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
            return status == noErr ? pointer.map { Data(bytes: $0, count: size) } : nil
        }
    }

    private func draw() -> CVPixelBuffer? {
        guard let pool = VTCompressionSessionGetPixelBufferPool(session) else { return nil }
        var created: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, pool, &created)
        guard let buffer = created else { return nil }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let context = CGContext(
            data: CVPixelBufferGetBaseAddress(buffer), width: width, height: height, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else { return nil }
        context.setFillColor(CGColor(red: 0.1, green: 0.16, blue: 0.3, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.setFillColor(CGColor(red: 0.98, green: 0.72, blue: 0.2, alpha: 1))
        context.fill(CGRect(x: frame * 8 % width, y: 0, width: width / 12, height: height))
        let font = CTFontCreateWithName("Menlo-Bold" as CFString, CGFloat(height) / 7, nil)
        let text = NSAttributedString(string: "frame \(frame)", attributes: [
            NSAttributedString.Key(kCTFontAttributeName as String): font,
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1),
        ])
        context.textPosition = CGPoint(x: CGFloat(width) / 16, y: CGFloat(height) / 2)
        CTLineDraw(CTLineCreateWithAttributedString(text), context)
        return buffer
    }
}

/// A 440 Hz tone as the AAC packets the real host sends, too quiet to hear when a test plays it.
final class ToneEncoder {
    static let amplitude: Float = 0.001
    private let pcm = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
    private let aac: AVAudioFormat
    private let converter: AVAudioConverter
    private var phase = 0.0
    private var started = ProcessInfo.processInfo.systemUptime
    private var produced = 0

    init?() {
        var description = AudioStreamBasicDescription(mSampleRate: 48_000, mFormatID: kAudioFormatMPEG4AAC, mFormatFlags: 0, mBytesPerPacket: 0, mFramesPerPacket: 1024, mBytesPerFrame: 0, mChannelsPerFrame: 2, mBitsPerChannel: 0, mReserved: 0)
        guard let aac = AVAudioFormat(streamDescription: &description), let converter = AVAudioConverter(from: pcm, to: aac) else { return nil }
        self.aac = aac; self.converter = converter
    }

    /// As many packets as real time asks for.
    func packetsDue() -> [Data] {
        let due = Int((ProcessInfo.processInfo.systemUptime - started) * 48_000 / 1024)
        var packets: [Data] = []
        while produced < due { produced += 1; if let packet = next() { packets.append(packet) } }
        return packets
    }

    func next() -> Data? {
        let output = AVAudioCompressedBuffer(format: aac, packetCapacity: 1, maximumPacketSize: converter.maximumOutputPacketSize)
        var error: NSError?
        converter.convert(to: output, error: &error) { [self] _, status in
            let buffer = AVAudioPCMBuffer(pcmFormat: pcm, frameCapacity: 1024)!
            buffer.frameLength = 1024
            for index in 0..<1024 {
                phase += 2 * .pi * 440 / 48_000
                for channel in 0..<2 { buffer.floatChannelData![channel][index] = Float(sin(phase)) * Self.amplitude }
            }
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, output.byteLength > 0 else { return nil }
        return Data(bytes: output.data, count: Int(output.byteLength))
    }
}
#endif
