import AppKit
import WebKit

/// A web view whose unhandled Escape never leaves fullscreen.
///
/// When a page ignores Escape, WebKit runs the key's `cancelOperation:` command
/// up the responder chain from the web view. In fullscreen, AppKit's fullscreen
/// space answers that command before the window does, and leaves fullscreen.
/// Answering it here stops it. Fullscreen changes stay explicit: the View menu,
/// Control-Command-F or the window's green button.
@MainActor
final class DesktopWebView: WKWebView {
    override func cancelOperation(_ sender: Any?) {}
}
