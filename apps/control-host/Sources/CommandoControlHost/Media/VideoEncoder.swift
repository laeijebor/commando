import CommandoControlProtocol
import CoreMedia
import Foundation
import VideoToolbox

/// Hardware HEVC or H.264 tuned for latency: no reordering, no periodic keyframes, one frame in
/// means one frame out.
final class VideoEncoder {
    struct Output {
        var keyframe: Bool
        /// The packed parameter sets; present on keyframes.
        var config: Data?
        var payload: Data
    }
    enum Failure: Error { case unavailable(OSStatus) }

    let codec: VideoCodec
    private let session: VTCompressionSession
    private var bitrate = 0

    /// The first of `codecs` this Mac can encode at that size.
    static func make(codecs: [VideoCodec], width: Int, height: Int, fps: Int, bitrate: Int) throws -> VideoEncoder {
        var failure: Error = Failure.unavailable(kVTCouldNotFindVideoEncoderErr)
        for codec in codecs + (codecs.contains(.h264) ? [] : [.h264]) {
            // Low-latency rate control needs a hardware encoder; without one, real time has to do.
            for lowLatency in [true, false] {
                do { return try VideoEncoder(codec: codec, width: width, height: height, fps: fps, bitrate: bitrate, lowLatency: lowLatency) }
                catch let error { failure = error }
            }
        }
        throw failure
    }

    private init(codec: VideoCodec, width: Int, height: Int, fps: Int, bitrate: Int, lowLatency: Bool) throws {
        self.codec = codec
        var created: VTCompressionSession?
        let specification = lowLatency ? [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary : nil
        let status = VTCompressionSessionCreate(
            allocator: nil, width: Int32(width), height: Int32(height),
            codecType: codec == .hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
            encoderSpecification: specification, imageBufferAttributes: nil, compressedDataAllocator: nil,
            outputCallback: nil, refcon: nil, compressionSessionOut: &created
        )
        guard status == noErr, let created else { throw Failure.unavailable(status) }
        session = created
        set(kVTCompressionPropertyKey_RealTime, true)
        set(kVTCompressionPropertyKey_AllowFrameReordering, false)
        set(kVTCompressionPropertyKey_ProfileLevel, codec == .hevc ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel)
        set(kVTCompressionPropertyKey_ExpectedFrameRate, fps)
        // TCP loses nothing, so a keyframe is only ever needed on request.
        set(kVTCompressionPropertyKey_MaxKeyFrameInterval, Int(Int32.max))
        set(kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2)
        set(kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_sRGB)
        set(kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2)
        setBitrate(bitrate)
        let prepared = VTCompressionSessionPrepareToEncodeFrames(session)
        guard prepared == noErr else { VTCompressionSessionInvalidate(session); throw Failure.unavailable(prepared) }
    }

    deinit { VTCompressionSessionInvalidate(session) }

    func setBitrate(_ value: Int) {
        guard value != bitrate else { return }
        bitrate = value
        set(kVTCompressionPropertyKey_AverageBitRate, value)
    }

    /// `quality` is the coarsest quantizer allowed for this one picture (lower is sharper), whatever
    /// the bitrate says. Nothing else may be encoding at the time: the limit belongs to the session.
    /// `completion` runs on a VideoToolbox thread, in order, with nil when the picture was dropped.
    func encode(_ picture: CVPixelBuffer, at time: CMTime, keyframe: Bool, quality: Int? = nil, completion: @escaping (Output?) -> Void) {
        if let quality {
            set(kVTCompressionPropertyKey_MaxAllowedFrameQP, quality)
            set(kVTCompressionPropertyKey_AverageBitRate, 400_000_000)
        }
        let options = keyframe ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        let status = VTCompressionSessionEncodeFrame(
            session, imageBuffer: picture, presentationTimeStamp: time, duration: .invalid,
            frameProperties: options, infoFlagsOut: nil
        ) { [self] status, _, sample in
            if quality != nil {
                set(kVTCompressionPropertyKey_MaxAllowedFrameQP, 51)
                set(kVTCompressionPropertyKey_AverageBitRate, bitrate)
            }
            completion(status == noErr ? sample.flatMap(Self.output) : nil)
        }
        if status != noErr { completion(nil) }
    }

    /// Best effort: an encoder without one of these still produces a usable stream.
    private func set(_ key: CFString, _ value: Any) {
        VTSessionSetProperty(session, key: key, value: value as CFTypeRef)
    }

    private static func output(_ sample: CMSampleBuffer) -> Output? {
        guard let block = sample.dataBuffer, let payload = try? block.dataBytes(), !payload.isEmpty else { return nil }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
        let keyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        guard keyframe else { return Output(keyframe: false, config: nil, payload: payload) }
        guard let format = sample.formatDescription else { return nil }
        let sets = parameterSets(of: format)
        return sets.isEmpty ? nil : Output(keyframe: true, config: MediaPacket.packParameterSets(sets), payload: payload)
    }

    private static func parameterSets(of format: CMFormatDescription) -> [Data] {
        let read = format.mediaSubType == .hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex : CMVideoFormatDescriptionGetH264ParameterSetAtIndex
        var count = 0
        guard read(format, 0, nil, nil, &count, nil) == noErr else { return [] }
        return (0..<count).compactMap { index in
            var pointer: UnsafePointer<UInt8>?, size = 0
            guard read(format, index, &pointer, &size, nil, nil) == noErr, let pointer else { return nil }
            return Data(bytes: pointer, count: size)
        }
    }
}
