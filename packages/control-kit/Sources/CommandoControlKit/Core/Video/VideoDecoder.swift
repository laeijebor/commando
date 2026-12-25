import CoreMedia
import Foundation
import VideoToolbox

/// A low-latency hardware decoder for one stream format. The host sends no reordered frames, so
/// pictures come out in the order they went in.
final class VideoDecoder {
    private let session: VTDecompressionSession
    let format: CMVideoFormatDescription

    init?(format: CMVideoFormatDescription) {
        // The pixel format is left to the decoder: its native one skips a conversion.
        let attributes: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
        var created: VTDecompressionSession?
        let status = VTDecompressionSessionCreate(
            allocator: nil, formatDescription: format, decoderSpecification: nil, imageBufferAttributes: attributes as CFDictionary,
            outputCallback: nil, decompressionSessionOut: &created)
        guard status == noErr, let created else { return nil }
        VTSessionSetProperty(created, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        session = created
        self.format = format
    }

    deinit { VTDecompressionSessionInvalidate(session) }

    /// `output` runs on VideoToolbox's thread, once per frame, with nil when the frame was lost.
    /// Returns false when the frame was refused, in which case `output` is not called.
    func decode(_ sample: CMSampleBuffer, output: @escaping @Sendable (CVImageBuffer?) -> Void) -> Bool {
        let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [._EnableAsynchronousDecompression], infoFlagsOut: nil) { status, flags, image, _, _ in
            output(status == noErr && !flags.contains(.frameDropped) ? image : nil)
        }
        return status == noErr
    }
}
