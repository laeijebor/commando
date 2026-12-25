import Accelerate
import AVFoundation
import CommandoControlProtocol
@preconcurrency import ScreenCaptureKit

/// Everything the Mac plays, as AAC packets. Its own capture, so video can be restarted for a new
/// size without a gap in the sound. Sends nothing while the Mac is silent.
final class AudioStream: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private static let sampleRate = 48_000.0
    private static let bitrate = 160_000
    /// AudioSpecificConfig: AAC-LC, 48 kHz, two channels.
    private static let config = Data([0x11, 0x90])

    private let queue = DispatchQueue(label: "dev.commando.control-host.audio", qos: .userInteractive)
    private let pipeline: VideoPipeline
    private let onStop: (Error) -> Void
    private var stream: SCStream?

    // Everything below is only touched on `queue`.
    private let converter: AVAudioConverter
    private let pcm: AVAudioFormat
    private let aac: AVAudioFormat
    private var waiting: [AVAudioPCMBuffer] = []
    /// Capture time of the first sample in the next packet.
    private var packetTime: CMTime?
    private var silentSince: CMTime?

    // Only touched on the pipeline's queue, where the epoch is known.
    private var sequence: UInt32 = 0
    private var configEpoch: UInt16?

    init?(pipeline: VideoPipeline, onStop: @escaping (Error) -> Void) {
        self.pipeline = pipeline
        self.onStop = onStop
        var description = AudioStreamBasicDescription(
            mSampleRate: Self.sampleRate, mFormatID: kAudioFormatMPEG4AAC, mFormatFlags: AudioFormatFlags(MPEG4ObjectID.AAC_LC.rawValue),
            mBytesPerPacket: 0, mFramesPerPacket: 1024, mBytesPerFrame: 0, mChannelsPerFrame: 2, mBitsPerChannel: 0, mReserved: 0
        )
        guard let pcm = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.sampleRate, channels: 2, interleaved: false),
              let aac = AVAudioFormat(streamDescription: &description),
              let converter = AVAudioConverter(from: pcm, to: aac) else { return nil }
        converter.bitRate = Self.bitrate
        self.pcm = pcm
        self.aac = aac
        self.converter = converter
    }

    func start(display: CGDirectDisplayID) async throws {
        let configuration = SCStreamConfiguration()
        configuration.capturesAudio = true
        configuration.sampleRate = Int(Self.sampleRate)
        configuration.channelCount = 2
        // Pictures cannot be turned off; nobody asked for them, so make them tiny and rare.
        configuration.width = 2
        configuration.height = 2
        configuration.minimumFrameInterval = CMTime(value: 10, timescale: 1)
        let filter = SCContentFilter(display: try await ScreenCapture.shareable(display), excludingWindows: [])
        let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        try await stream.startCapture()
        self.stream = stream
    }

    func stop() async {
        guard let stream else { return }
        self.stream = nil
        try? await stream.stopCapture()
    }

    /// A new viewer has not seen the config yet.
    func restart() {
        pipeline.queue.async { [self] in configEpoch = nil }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        self.stream = nil
        onStop(error)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sample.isValid, sample.numSamples > 0, let buffer = copy(sample) else { return }
        let time = sample.presentationTimeStamp
        if isSilent(buffer) {
            if silentSince == nil { silentSince = time }
            // Half a second lets a fade-out finish before the packets stop.
            if let silentSince, (time - silentSince).seconds > 0.5 { packetTime = nil; return }
        } else {
            silentSince = nil
        }
        let lead = CMTime(value: CMTimeValue(converter.primeInfo.leadingFrames), timescale: CMTimeScale(Self.sampleRate))
        if packetTime == nil { converter.reset(); waiting = []; packetTime = time - lead }
        waiting.append(buffer)
        encode()
    }

    private func encode() {
        while true {
            let output = AVAudioCompressedBuffer(format: aac, packetCapacity: 8, maximumPacketSize: converter.maximumOutputPacketSize)
            var failure: NSError?
            let status = converter.convert(to: output, error: &failure) { [self] _, outStatus in
                guard !waiting.isEmpty else { outStatus.pointee = .noDataNow; return nil }
                outStatus.pointee = .haveData
                return waiting.removeFirst()
            }
            guard status != .error, let descriptions = output.packetDescriptions else { return }
            for index in 0..<Int(output.packetCount) {
                let description = descriptions[index]
                send(Data(bytes: output.data + Int(description.mStartOffset), count: Int(description.mDataByteSize)))
            }
            if status != .haveData { return }
        }
    }

    private func send(_ payload: Data) {
        guard let time = packetTime else { return }
        packetTime = time + CMTime(value: 1024, timescale: CMTimeScale(Self.sampleRate))
        pipeline.sendAudio { [self] epoch in
            sequence &+= 1
            let isFirst = configEpoch != epoch
            configEpoch = epoch
            return MediaPacket(
                kind: .audio, keyframe: isFirst, epoch: epoch, sequence: sequence, timestamp: time.microseconds,
                config: isFirst ? Self.config : nil, payload: payload
            ).encoded()
        }
    }

    private func copy(_ sample: CMSampleBuffer) -> AVAudioPCMBuffer? {
        guard let description = sample.formatDescription?.audioStreamBasicDescription, description.mSampleRate == Self.sampleRate,
              description.mChannelsPerFrame == 2,
              let buffer = AVAudioPCMBuffer(pcmFormat: pcm, frameCapacity: AVAudioFrameCount(sample.numSamples)) else { return nil }
        buffer.frameLength = buffer.frameCapacity
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(sample.numSamples), into: buffer.mutableAudioBufferList)
        return status == noErr ? buffer : nil
    }

    private func isSilent(_ buffer: AVAudioPCMBuffer) -> Bool {
        guard let channels = buffer.floatChannelData else { return true }
        return (0..<2).allSatisfy { channel in
            var peak: Float = 0
            vDSP_maxmgv(channels[channel], 1, &peak, vDSP_Length(buffer.frameLength))
            return peak < 1e-5
        }
    }
}
