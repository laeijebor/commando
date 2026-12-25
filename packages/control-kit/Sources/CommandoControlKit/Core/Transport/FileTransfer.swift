#if canImport(UIKit)
import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Files go over HTTP to and from the Mac's Downloads folder (`CONTROL_ROUTES.files`).
extension ControlSession {
    public struct RemoteFile: Codable, Equatable, Identifiable, Sendable {
        public var id: String { name }
        public var name: String
        public var size: Int
        /// Milliseconds since 1970.
        public var modifiedAt: Double
    }

    /// A transfer the Mac refused; the text is written for the user.
    public struct FileError: LocalizedError, Equatable, Sendable {
        public var status: Int
        public var message: String
        public var errorDescription: String? { message }
    }

    private static let filesPath = "/api/control/files"

    /// Returns the name the file got in Downloads.
    public func upload(_ file: URL, name: String, progress: @escaping @MainActor (Double) -> Void) async throws -> String {
        // Files picked in another app are only readable inside this pair of calls.
        let scoped = file.startAccessingSecurityScopedResource()
        defer { if scoped { file.stopAccessingSecurityScopedResource() } }
        var request = endpoint.request(path: Self.filesPath, query: [URLQueryItem(name: "name", value: name)])
        request.httpMethod = "POST"
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let session = Self.transferSession()
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.upload(for: request, fromFile: file, delegate: UploadProgress(progress))
        try Self.check(response, data)
        struct Uploaded: Decodable { var name: String }
        progress(1)
        return try JSONDecoder().decode(Uploaded.self, from: data).name
    }

    /// The Mac's most recently changed downloads, newest first.
    public func recentFiles() async throws -> [RemoteFile] {
        let session = Self.transferSession()
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: endpoint.request(path: Self.filesPath))
        try Self.check(response, data)
        struct Listing: Decodable { var files: [RemoteFile] }
        return try JSONDecoder().decode(Listing.self, from: data).files
    }

    /// Returns a temporary copy under its own name, in a folder of its own. The caller removes it.
    public func download(_ name: String) async throws -> URL {
        // A name is one path component, so "/" has to be escaped as well.
        let allowed = CharacterSet.alphanumerics.intersection(.urlPathAllowed).union(CharacterSet(charactersIn: "-._~"))
        guard let escaped = name.addingPercentEncoding(withAllowedCharacters: allowed) else { throw URLError(.badURL) }
        let session = Self.transferSession()
        defer { session.finishTasksAndInvalidate() }
        let (file, response) = try await session.download(for: endpoint.request(path: "\(Self.filesPath)/\(escaped)"))
        if (response as? HTTPURLResponse)?.statusCode != 200 {
            defer { try? FileManager.default.removeItem(at: file) }
            try Self.check(response, (try? Data(contentsOf: file)) ?? Data())
        }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // The name comes from the Mac; never let it point outside the folder.
        let safe = (name as NSString).lastPathComponent
        let target = folder.appendingPathComponent(["", ".", "..", "/"].contains(safe) ? "download" : safe)
        try FileManager.default.moveItem(at: file, to: target)
        return target
    }

    private static func transferSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.waitsForConnectivity = false
        return URLSession(configuration: configuration)
    }

    private static func check(_ response: URLResponse, _ data: Data) throws {
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw URLError(.badServerResponse) }
        guard !(200..<300).contains(status) else { return }
        struct Refusal: Decodable { var error: String }
        let message = (try? JSONDecoder().decode(Refusal.self, from: data))?.error
        throw FileError(status: status, message: message ?? "The Mac answered with an error (\(status)).")
    }
}

private final class UploadProgress: NSObject, URLSessionTaskDelegate {
    private let report: @MainActor (Double) -> Void
    init(_ report: @escaping @MainActor (Double) -> Void) { self.report = report }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        let fraction = Double(totalBytesSent) / Double(totalBytesExpectedToSend)
        DispatchQueue.main.async { [report] in report(min(1, fraction)) }
    }
}
#endif
