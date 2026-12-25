import CoreMedia
import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Turns the stream's config block and payloads into what VideoToolbox takes.
enum VideoFormat {
    /// `sets` are VPS, SPS, PPS for HEVC and SPS, PPS for H.264, without start codes.
    static func description(codec: VideoCodec, parameterSets sets: [Data]) -> CMVideoFormatDescription? {
        guard sets.count >= (codec == .hevc ? 3 : 2) else { return nil }
        // The sets need stable addresses for the length of the call.
        let storage = sets.map { [UInt8]($0) }
        let buffers = storage.map { bytes -> UnsafeMutablePointer<UInt8> in
            let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bytes.count)
            buffer.initialize(from: bytes, count: bytes.count)
            return buffer
        }
        defer { buffers.forEach { $0.deallocate() } }
        let pointers = buffers.map { UnsafePointer($0) }
        let sizes = storage.map(\.count)
        var description: CMFormatDescription?
        let status: OSStatus
        switch codec {
        case .hevc:
            status = CMVideoFormatDescriptionCreateFromHEVCParameterSets(
                allocator: nil, parameterSetCount: pointers.count, parameterSetPointers: pointers, parameterSetSizes: sizes,
                nalUnitHeaderLength: 4, extensions: nil, formatDescriptionOut: &description)
        case .h264:
            status = CMVideoFormatDescriptionCreateFromH264ParameterSets(
                allocator: nil, parameterSetCount: pointers.count, parameterSetPointers: pointers, parameterSetSizes: sizes,
                nalUnitHeaderLength: 4, formatDescriptionOut: &description)
        }
        return status == noErr ? description : nil
    }

    /// The codec is not in the packet, but the parameter sets give it away: HEVC sends three and
    /// starts with a VPS (type 32), H.264 starts with an SPS (type 7).
    static func codec(ofParameterSets sets: [Data]) -> VideoCodec? {
        guard let first = sets.first?.first else { return nil }
        if (first >> 1) & 0x3F == 32 { return .hevc }
        if first & 0x1F == 7 { return .h264 }
        return nil
    }

    static func sampleBuffer(payload: Data, format: CMVideoFormatDescription, timestamp: UInt64) -> CMSampleBuffer? {
        guard !payload.isEmpty else { return nil }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(
            allocator: nil, memoryBlock: nil, blockLength: payload.count, blockAllocator: nil, customBlockSource: nil,
            offsetToData: 0, dataLength: payload.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr,
            let block else { return nil }
        let copied = payload.withUnsafeBytes {
            CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: payload.count)
        }
        guard copied == noErr else { return nil }
        var sample: CMSampleBuffer?
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMTime(value: CMTimeValue(timestamp), timescale: 1_000_000), decodeTimeStamp: .invalid)
        var size = payload.count
        guard CMSampleBufferCreateReady(
            allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1, sampleTimingEntryCount: 1,
            sampleTimingArray: &timing, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr
        else { return nil }
        return sample
    }
}
