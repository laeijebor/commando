// A viewer without a phone: connects to a session socket, acks and decodes the stream, and prints
// what it saw. Development only.
//
//   ControlProbe ws://127.0.0.1:4501/ [--seconds 8] [--viewport 669x455@3] [--resize 951x669@3]
//                [--drop 4] [--fps 60] [--bitrate 20000000] [--audio] [--h264] [--mirror]
//                [--do 2:pause,3:resume,4:mirror,6:fit,8:larger,9:keyframe,10:30fps]
//                [--save frame.png] [--header "Authorization: Bearer …"] [--leave]
import AVFoundation
import CommandoControlProtocol
import CoreImage
import VideoToolbox

let arguments = CommandLine.arguments
func option(_ name: String) -> String? {
    guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}
func viewport(_ text: String) -> Viewport {
    let numbers = text.split(whereSeparator: { "x@".contains($0) }).compactMap { Double($0) }
    guard numbers.count == 3 else { fatalError("Expected WIDTHxHEIGHT@SCALE, got \(text)") }
    return Viewport(width: numbers[0], height: numbers[1], scale: numbers[2])
}
func log(_ text: String) { print(String(format: "%6.2f  ", ProcessInfo.processInfo.systemUptime - started) + text) }

let started = ProcessInfo.processInfo.systemUptime
setvbuf(stdout, nil, _IOLBF, 0)

final class Probe: @unchecked Sendable {
    let url: URL
    var socket: URLSessionWebSocketTask!
    var settings = StreamSettings()
    var epoch: UInt16 = 0
    var format: CMVideoFormatDescription?
    var decoder: VTDecompressionSession?
    var picture: CVPixelBuffer?
    var frames = 0, keyframes = 0, bytes = 0, audioPackets = 0, failures = 0, late = 0
    var decodedAudio = 0, audioPeak: Float = 0
    var transit: [Double] = []
    var lastSequence: UInt32?
    var audioConverter: AVAudioConverter?
    var connectedAt = 0.0
    var waitsForPicture = true
    let decoding = DispatchQueue(label: "decoding")

    init(url: URL) { self.url = url }

    func connect() {
        var request = URLRequest(url: url)
        if let header = option("--header") {
            let parts = header.split(separator: ":", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
            request.setValue(parts[1], forHTTPHeaderField: parts[0])
        }
        socket = URLSession.shared.webSocketTask(with: request)
        socket.maximumMessageSize = 64 << 20
        connectedAt = ProcessInfo.processInfo.systemUptime
        waitsForPicture = true
        lastSequence = nil
        socket.resume()
        settings.maxFps = option("--fps").flatMap { Int($0) } ?? 60
        settings.maxBitrate = option("--bitrate").flatMap { Int($0) } ?? 20_000_000
        settings.audio = arguments.contains("--audio")
        settings.mode = arguments.contains("--mirror") ? .mirror : .fit
        send(.hello(ClientHello(
            deviceName: "Probe", deviceModel: "Probe", codecs: arguments.contains("--h264") ? [.h264] : [.hevc, .h264],
            viewport: viewport(option("--viewport") ?? "669x455@3"), settings: settings
        )))
        receive(socket)
    }

    func send(_ message: ClientMessage) {
        guard let text = try? ControlCodec.encode(message) else { return }
        socket.send(.string(text)) { _ in }
    }

    private func receive(_ socket: URLSessionWebSocketTask) {
        socket.receive { [self] result in
            switch result {
            case .success(.data(let data)): handle(data)
            case .success(.string(let text)): describe(text)
            case .failure(let error):
                log("closed with \(socket.closeCode.rawValue) (\(error.localizedDescription))")
                return
            default: break
            }
            receive(socket)
        }
    }

    private func describe(_ text: String) {
        guard let message = try? ControlCodec.decode(HostMessage.self, from: text) else { return log("unknown: \(text.prefix(120))") }
        switch message {
        case .display(let state): epoch = state.epoch; log("display \(state)")
        case .cursor(let state): log("cursor \(state.x),\(state.y) visible \(state.visible) image \(state.imageId ?? "-") \(state.image.map { "png \($0.png.count) B \($0.width)x\($0.height)" } ?? "")")
        case .apps(let apps): log("apps " + apps.map { "\($0.name) \($0.windows.map(\.title))" }.joined(separator: ", "))
        case .pong(let time): log(String(format: "pong after %.2f ms", (ProcessInfo.processInfo.systemUptime - time) * 1000))
        default: log("\(message)")
        }
    }

    private func handle(_ data: Data) {
        guard let packet = MediaPacket(data) else { return log("bad packet") }
        let now = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        if packet.kind == .audio { return handleAudio(packet) }
        send(.ack(FrameAck(sequence: packet.sequence)))
        if let lastSequence, packet.sequence != lastSequence &+ 1 { log("gap: \(lastSequence) then \(packet.sequence)") }
        lastSequence = packet.sequence
        guard packet.epoch == epoch else { late += 1; return }
        if waitsForPicture {
            waitsForPicture = false
            log(String(format: "first packet %.0f ms after connecting", (ProcessInfo.processInfo.systemUptime - connectedAt) * 1000))
        }
        frames += 1
        bytes += data.count
        transit.append((now - Double(packet.timestamp) / 1e6) * 1000)
        if packet.keyframe { keyframes += 1 }
        // Not here: starting a decoder takes long enough to look like a slow network.
        decoding.async { [self] in show(packet) }
    }

    private func show(_ packet: MediaPacket) {
        if let config = packet.config, let sets = MediaPacket.unpackParameterSets(config) { startDecoder(sets) }
        decode(packet)
    }

    private func startDecoder(_ sets: [Data]) {
        let pointers = sets.map { set in set.withUnsafeBytes { bytes in
            let copy = UnsafeMutablePointer<UInt8>.allocate(capacity: set.count)
            copy.update(from: bytes.bindMemory(to: UInt8.self).baseAddress!, count: set.count)
            return UnsafePointer(copy)
        } }
        defer { pointers.forEach { $0.deallocate() } }
        let sizes = sets.map(\.count)
        format = nil
        if sets.count == 3 {
            CMVideoFormatDescriptionCreateFromHEVCParameterSets(allocator: nil, parameterSetCount: 3, parameterSetPointers: pointers, parameterSetSizes: sizes, nalUnitHeaderLength: 4, extensions: nil, formatDescriptionOut: &format)
        } else {
            CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: nil, parameterSetCount: sets.count, parameterSetPointers: pointers, parameterSetSizes: sizes, nalUnitHeaderLength: 4, formatDescriptionOut: &format)
        }
        guard let format else { return log("bad parameter sets") }
        if let decoder { VTDecompressionSessionInvalidate(decoder) }
        VTDecompressionSessionCreate(allocator: nil, formatDescription: format, decoderSpecification: nil, imageBufferAttributes: nil, outputCallback: nil, decompressionSessionOut: &decoder)
        let size = CMVideoFormatDescriptionGetDimensions(format)
        log("keyframe \(size.width)x\(size.height) \(format.mediaSubType)")
    }

    private func decode(_ packet: MediaPacket) {
        guard let decoder, let format else { return }
        let block = try? CMBlockBuffer(length: packet.payload.count)
        try? packet.payload.withUnsafeBytes { try block?.replaceDataBytes(with: $0) }
        guard let block, let sample = try? CMSampleBuffer(dataBuffer: block, formatDescription: format, numSamples: 1, sampleTimings: [], sampleSizes: [packet.payload.count]) else { return }
        VTDecompressionSessionDecodeFrame(decoder, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { [self] status, _, image, _, _ in
            if status == noErr, let image { picture = image } else { failures += 1 }
        }
        VTDecompressionSessionWaitForAsynchronousFrames(decoder)
    }

    private func handleAudio(_ packet: MediaPacket) {
        audioPackets += 1
        if let config = packet.config {
            log("audio config \(config.map { String(format: "%02x", $0) }.joined())")
            var description = AudioStreamBasicDescription(mSampleRate: 48_000, mFormatID: kAudioFormatMPEG4AAC, mFormatFlags: 2, mBytesPerPacket: 0, mFramesPerPacket: 1024, mBytesPerFrame: 0, mChannelsPerFrame: 2, mBitsPerChannel: 0, mReserved: 0)
            audioConverter = AVAudioConverter(from: AVAudioFormat(streamDescription: &description)!, to: AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!)
        }
        guard let audioConverter else { return log("audio without config") }
        let input = AVAudioCompressedBuffer(format: audioConverter.inputFormat, packetCapacity: 1, maximumPacketSize: packet.payload.count)
        packet.payload.copyBytes(to: input.data.assumingMemoryBound(to: UInt8.self), count: packet.payload.count)
        input.byteLength = UInt32(packet.payload.count)
        input.packetCount = 1
        input.packetDescriptions?.pointee = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(packet.payload.count))
        guard let output = AVAudioPCMBuffer(pcmFormat: audioConverter.outputFormat, frameCapacity: 2048) else { return }
        var isGiven = false
        _ = audioConverter.convert(to: output, error: nil) { _, status in
            if isGiven { status.pointee = .noDataNow; return nil }
            isGiven = true
            status.pointee = .haveData
            return input
        }
        decodedAudio += Int(output.frameLength)
        for frame in 0..<Int(output.frameLength) { audioPeak = max(audioPeak, abs(output.floatChannelData![0][frame])) }
    }

    func report() {
        let sorted = transit.sorted()
        if !sorted.isEmpty {
            log(String(format: "%d frames (%d key, %d from an old epoch, %d failed), %.1f kB, capture to viewer %.1f/%.1f/%.1f ms (p50/p95/max)",
                       frames, keyframes, late, failures, Double(bytes) / 1000, sorted[sorted.count / 2], sorted[sorted.count * 95 / 100], sorted.last!))
        }
        if audioPackets > 0 { log("\(audioPackets) audio packets, \(decodedAudio) samples, peak \(audioPeak)") }
        frames = 0; keyframes = 0; late = 0; failures = 0; bytes = 0; transit = []; audioPackets = 0; decodedAudio = 0; audioPeak = 0
    }

    func save(_ path: String) {
        guard let picture else { return log("no picture to save") }
        let image = CIImage(cvPixelBuffer: picture)
        try? CIContext().writePNGRepresentation(of: image, to: URL(fileURLWithPath: path), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
        log("saved \(path)")
    }
}

guard arguments.count > 1, let url = URL(string: arguments[1]) else { fatalError("Usage: ControlProbe <url> [options]") }
let probe = Probe(url: url)
let seconds = option("--seconds").flatMap { Double($0) } ?? 8
probe.connect()
let pings = DispatchSource.makeTimerSource(queue: .main)
pings.schedule(deadline: .now() + 1, repeating: 2)
pings.setEventHandler { probe.send(.ping(ProcessInfo.processInfo.systemUptime)) }
pings.resume()
if let resize = option("--resize") {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds / 2) {
        probe.report()
        log("viewport \(resize)")
        probe.send(.viewport(viewport(resize)))
    }
}
if let after = option("--drop").flatMap({ Double($0) }) {
    DispatchQueue.main.asyncAfter(deadline: .now() + after) {
        probe.report()
        log("dropping the connection")
        probe.socket.cancel()
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { log("connecting again"); probe.connect() }
    }
}
for step in option("--do")?.split(separator: ",") ?? [] {
    let parts = step.split(separator: ":")
    guard parts.count == 2, let at = Double(parts[0]) else { fatalError("Expected SECONDS:ACTION, got \(step)") }
    DispatchQueue.main.asyncAfter(deadline: .now() + at) {
        probe.report()
        log("-> \(parts[1])")
        switch parts[1] {
        case "keyframe": return probe.send(.keyframe)
        case "pause": probe.settings.paused = true
        case "resume": probe.settings.paused = false
        case "mirror": probe.settings.mode = .mirror
        case "fit": probe.settings.mode = .fit
        case "audio": probe.settings.audio.toggle()
        case let fps where fps.hasSuffix("fps"): probe.settings.maxFps = Int(fps.dropLast(3)) ?? 60
        case let size: probe.settings.textSize = TextSize(rawValue: String(size)) ?? .standard
        }
        probe.send(.settings(probe.settings))
    }
}
DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
    probe.report()
    if let path = option("--save") { probe.save(path) }
    // `--leave` tests the grace period: hang up without a goodbye.
    if !arguments.contains("--leave") { probe.send(.bye) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { exit(0) }
}
dispatchMain()
