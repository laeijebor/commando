import CoreMedia
import Foundation
@preconcurrency import ScreenCaptureKit

/// One display as a stream of pictures, without the pointer. Pictures only arrive when something
/// on the display changed, so an idle screen costs nothing.
final class ScreenCapture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    enum Failure: Error { case displayMissing }

    private let displayID: CGDirectDisplayID
    private let configuration: SCStreamConfiguration
    private let queue: DispatchQueue
    private let onPicture: (CVPixelBuffer, CMTime) -> Void
    private let onStop: (Error) -> Void
    private var stream: SCStream?
    /// Only touched on `queue`.
    private var hasPicture = false

    /// `onPicture` runs on `queue`; `onStop` on any thread, when macOS or the user ends the capture.
    init(display: CGDirectDisplayID, width: Int, height: Int, fps: Int, queue: DispatchQueue, onPicture: @escaping (CVPixelBuffer, CMTime) -> Void, onStop: @escaping (Error) -> Void) {
        displayID = display
        self.queue = queue
        self.onPicture = onPicture
        self.onStop = onStop
        configuration = SCStreamConfiguration()
        configuration.width = width
        configuration.height = height
        // A little less than one frame: at exactly one, a picture that comes a hair early is skipped.
        configuration.minimumFrameInterval = CMTime(value: 9, timescale: CMTimeScale(fps * 10))
        configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        configuration.colorSpaceName = CGColorSpace.sRGB
        configuration.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        configuration.captureResolution = .best
        configuration.showsCursor = false
        // The pipeline keeps the newest picture for refinement while others are being encoded.
        configuration.queueDepth = 6
    }

    func start() async throws {
        let filter = SCContentFilter(display: try await Self.shareable(displayID), excludingWindows: [])
        let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try await stream.startCapture()
        self.stream = stream
        // A display nobody draws on may not produce a first picture by itself.
        queue.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self, !hasPicture else { return }
            SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: configuration) { sample, _ in
                guard let sample, let picture = sample.imageBuffer else { return }
                self.queue.async {
                    guard !self.hasPicture else { return }
                    self.hasPicture = true
                    self.onPicture(picture, sample.presentationTimeStamp)
                }
            }
        }
    }

    func stop() async {
        guard let stream else { return }
        self.stream = nil
        try? await stream.stopCapture()
    }

    /// A display that has just appeared takes a moment to show up here.
    static func shareable(_ id: CGDirectDisplayID) async throws -> SCDisplay {
        for _ in 0..<40 {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            if let display = content.displays.first(where: { $0.displayID == id }) { return display }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw Failure.displayMissing
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let picture = sample.imageBuffer,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = attachments.first?[.status] as? Int, status == SCFrameStatus.complete.rawValue else { return }
        hasPicture = true
        onPicture(picture, sample.presentationTimeStamp)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        self.stream = nil
        onStop(error)
    }
}
