#if canImport(UIKit)
import AVFoundation
import UIKit

/// Where decoded pictures go. An `AVSampleBufferDisplayLayer` fed with *decoded* frames marked
/// "display immediately": it takes frames from any thread, so a busy main thread never delays the
/// picture, hands the decoder's surface to the compositor without a copy or a render pass, and
/// converts colour itself. Decoding is done outside it (`VideoDecoder`) because the layer hides
/// decode errors, timing and queue length when it is given compressed frames, and shows them later:
/// 38 ms against 22 ms from packet to screen at the 95th percentile (iOS 27 simulator, 2008 x 2852).
/// Drawing with Metal instead measured the same as this once the wait for the next refresh is added.
final class VideoSurface: @unchecked Sendable {
    let layer: AVSampleBufferDisplayLayer
    private let renderer: AVQueuedSampleBufferRendering
    private let lock = NSLock()
    private var format: CMVideoFormatDescription?

    @MainActor init() {
        layer = AVSampleBufferDisplayLayer()
        layer.videoGravity = .resize
        layer.backgroundColor = UIColor.black.cgColor
        // An idle Mac desktop is not video playback; the screen's owner decides about sleep.
        layer.preventsDisplaySleepDuringVideoPlayback = false
        if #available(iOS 17.0, *) { renderer = layer.sampleBufferRenderer } else { renderer = layer }
    }

    /// Any thread. Returns false when the picture could not be queued.
    @discardableResult
    func show(_ image: CVImageBuffer) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if format.map({ !CMVideoFormatDescriptionMatchesImageBuffer($0, imageBuffer: image) }) ?? true {
            format = nil
            CMVideoFormatDescriptionCreateForImageBuffer(allocator: nil, imageBuffer: image, formatDescriptionOut: &format)
        }
        guard let format else { return false }
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()), decodeTimeStamp: .invalid)
        var sample: CMSampleBuffer?
        CMSampleBufferCreateReadyWithImageBuffer(allocator: nil, imageBuffer: image, formatDescription: format, sampleTiming: &timing, sampleBufferOut: &sample)
        guard let sample else { return false }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true), CFArrayGetCount(attachments) > 0 {
            let first = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(first, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        // Coming back from the background leaves the layer failed until it is flushed.
        if needsFlush { renderer.flush() }
        renderer.enqueue(sample)
        return true
    }

    private var needsFlush: Bool {
        if #available(iOS 17.0, *) {
            let renderer = layer.sampleBufferRenderer
            return renderer.status == .failed || renderer.requiresFlushToResumeDecoding || !renderer.isReadyForMoreMediaData
        }
        return layer.status == .failed || layer.requiresFlushToResumeDecoding || !layer.isReadyForMoreMediaData
    }
}
#endif
