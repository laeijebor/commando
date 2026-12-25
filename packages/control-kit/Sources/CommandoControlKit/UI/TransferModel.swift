#if canImport(UIKit)
import Combine
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// Files and the clipboard between this device and the Mac.
@MainActor
final class TransferModel: ObservableObject {
    struct Upload: Identifiable, Equatable {
        enum State: Equatable {
            case sending(Double)
            case done
            case failed(String)
        }
        let id = UUID()
        var name: String
        var state: State = .sending(0)
    }

    @Published private(set) var uploads: [Upload] = []
    @Published private(set) var recent: [ControlSession.RemoteFile] = []
    @Published private(set) var isLoading = false
    @Published private(set) var fetching: String?
    @Published var problem: String?

    private let session: ControlSession
    /// Tells the user something in passing.
    var announce: (String) -> Void = { _ in }
    private var wantsMacClipboard = false
    private var subscription: AnyCancellable?

    init(session: ControlSession) {
        self.session = session
        subscription = session.$macClipboard.dropFirst().compactMap { $0 }.sink { [weak self] in self?.macClipboardChanged($0) }
    }

    // MARK: - Clipboard

    func sendClipboard(_ providers: [NSItemProvider]) {
        if let provider = providers.first(where: { $0.canLoadObject(ofClass: UIImage.self) && !$0.canLoadObject(ofClass: String.self) }) {
            _ = provider.loadObject(ofClass: UIImage.self) { image, _ in
                guard let data = (image as? UIImage)?.pngData() else { return }
                Task { @MainActor in self.sendToMac(ClipboardContent(image: data)) }
            }
        } else if let provider = providers.first(where: { $0.canLoadObject(ofClass: String.self) }) {
            _ = provider.loadObject(ofClass: String.self) { text, _ in
                guard let text else { return }
                Task { @MainActor in self.sendToMac(ClipboardContent(text: text)) }
            }
        }
    }

    private func sendToMac(_ content: ClipboardContent) {
        session.send(.setClipboard(content))
        announce("Copied to the Mac")
    }

    func copyMacClipboard() {
        wantsMacClipboard = true
        session.send(.getClipboard)
    }

    /// Writing to the clipboard never asks for permission, so syncing can happen by itself.
    private func macClipboardChanged(_ content: ClipboardContent) {
        guard wantsMacClipboard || session.settings.syncClipboard else { return }
        if let image = content.image {
            UIPasteboard.general.setData(image, forPasteboardType: UTType.png.identifier)
        } else if let text = content.text, !text.isEmpty {
            UIPasteboard.general.string = text
        } else {
            if wantsMacClipboard { announce("The Mac's clipboard is empty") }
            wantsMacClipboard = false
            return
        }
        if wantsMacClipboard { announce("Copied from the Mac") }
        wantsMacClipboard = false
    }

    // MARK: - Files

    func loadRecent() async {
        isLoading = true
        defer { isLoading = false }
        do {
            recent = try await session.recentFiles()
            problem = nil
        } catch {
            problem = Self.describe(error)
        }
    }

    func send(_ files: [URL]) {
        for file in files { send(file, name: file.lastPathComponent) }
    }

    func send(_ results: [PHPickerResult]) {
        for result in results {
            let provider = result.itemProvider
            guard let type = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .movie) == true })
                ?? provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true }) else { continue }
            provider.loadFileRepresentation(forTypeIdentifier: type) { url, error in
                // iOS deletes the file when this returns.
                let copy = url.flatMap { Self.keep($0, named: $0.lastPathComponent) }
                let message = error?.localizedDescription
                Task { @MainActor in
                    if let copy { self.send(copy, name: copy.lastPathComponent, removing: true) } else { self.problem = message ?? "That photo could not be read." }
                }
            }
        }
    }

    private nonisolated static func keep(_ url: URL, named name: String) -> URL? {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let copy = folder.appendingPathComponent(name)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: url, to: copy)
            return copy
        } catch {
            return nil
        }
    }

    private func send(_ file: URL, name: String, removing: Bool = false) {
        let upload = Upload(name: name)
        uploads.insert(upload, at: 0)
        Task {
            do {
                let saved = try await session.upload(file, name: name) { self.set(upload.id, .sending($0)) }
                set(upload.id, .done, name: saved)
                announce("\(saved) is in Downloads")
                await loadRecent()
            } catch {
                set(upload.id, .failed(Self.describe(error)))
            }
            if removing { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        }
    }

    private func set(_ id: UUID, _ state: Upload.State, name: String? = nil) {
        guard let index = uploads.firstIndex(where: { $0.id == id }) else { return }
        uploads[index].state = state
        if let name { uploads[index].name = name }
    }

    /// URLSession's own wording is about protocols and policies, not about the Mac.
    private static func describe(_ error: Error) -> String {
        error is URLError ? "The Mac did not answer. Try again." : error.localizedDescription
    }

    /// Fetches a file from the Mac; the caller shares it and then removes it.
    func fetch(_ file: ControlSession.RemoteFile) async -> URL? {
        fetching = file.id
        defer { fetching = nil }
        do {
            return try await session.download(file.name)
        } catch {
            problem = Self.describe(error)
            return nil
        }
    }
}
#endif
