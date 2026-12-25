#if canImport(UIKit) && DEBUG
import CoreVideo
import UIKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

extension ControlSession {
    /// Previews and tests: shows `picture` the way the first decoded frame of an epoch is shown.
    func showPreview(_ picture: CGImage, display: DisplayState) {
        let old = self.display
        self.display = display
        pointer.displayChanged(from: old, to: display)
        var created: CVPixelBuffer?
        let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary
        CVPixelBufferCreate(nil, picture.width, picture.height, kCVPixelFormatType_32BGRA, attributes, &created)
        guard let buffer = created else { return }
        CVPixelBufferLockBaseAddress(buffer, [])
        CGContext(
            data: CVPixelBufferGetBaseAddress(buffer), width: picture.width, height: picture.height, bitsPerComponent: 8,
            bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        )?.draw(picture, in: CGRect(x: 0, y: 0, width: picture.width, height: picture.height))
        CVPixelBufferUnlockBaseAddress(buffer, [])
        video.surface.show(buffer)
        shownDisplay = display
        hasPicture = true
    }
}
#endif
