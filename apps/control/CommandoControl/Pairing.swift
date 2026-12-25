import Foundation

/// What the "Pair a phone" QR code on the Mac holds:
/// `commando://pair?v=1&c=<code>&n=<name>&u=<origin>&u=<origin>…`. The rules match
/// `parsePairingLink` in apps/mobile/src/pairing/client.ts.
struct PairingLink: Equatable {
    var code: String
    var origins: [URL]
    var name: String

    init?(_ raw: String) {
        guard raw.utf8.count <= 8192,
              let link = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              link.scheme?.lowercased() == "commando", link.host == "pair", ["", "/"].contains(link.path),
              link.user == nil, link.password == nil, link.port == nil, link.fragment == nil
        else { return nil }
        func values(_ name: String) -> [String] {
            // The Mac encodes spaces in names as "+", as URLSearchParams does.
            (link.percentEncodedQueryItems ?? []).filter { $0.name == name }
                .compactMap { $0.value?.replacingOccurrences(of: "+", with: "%20").removingPercentEncoding }
        }
        let codes = values("c")
        let origins = values("u").map(Self.origin)
        guard values("v") == ["1"], codes.count == 1, let code = codes.first,
              code.range(of: "^[A-Za-z0-9_-]{22,128}$", options: .regularExpression) != nil,
              (1...5).contains(origins.count), !origins.contains(nil)
        else { return nil }
        self.code = code
        self.origins = origins.compactMap { $0 }
        name = values("n").first.map { String($0.prefix(160)) }?.nilIfBlank ?? "Mac"
    }

    /// Only a bare http(s) origin is accepted, so a code cannot point the claim at another path.
    private static func origin(_ raw: String) -> URL? {
        guard let parts = URLComponents(string: raw), ["http", "https"].contains(parts.scheme?.lowercased()),
              parts.host?.isEmpty == false, parts.user == nil, parts.password == nil,
              ["", "/"].contains(parts.path), parts.query == nil, parts.fragment == nil
        else { return nil }
        var origin = parts
        origin.path = ""
        return origin.url
    }
}

/// Turns what someone types ("studio.tail-1a2b.ts.net", "100.64.0.7:4310") into the daemon's origin.
func daemonOrigin(_ input: String) -> URL? {
    let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard var parts = URLComponents(string: trimmed.contains("://") ? trimmed : "http://\(trimmed)"),
          let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
          let host = parts.host, !host.isEmpty
    else { return nil }
    if parts.port == nil, scheme == "http" { parts.port = 4310 }
    parts.scheme = scheme
    parts.path = ""
    parts.query = nil
    parts.fragment = nil
    parts.user = nil
    parts.password = nil
    return parts.url
}

struct PairingError: LocalizedError {
    var errorDescription: String?
    init(_ message: String) { errorDescription = message }

    static let expired = PairingError("The Mac did not accept this code or token. Codes last two minutes and work once, so ask the Mac for a new one.")
    static let unreachable = PairingError("Cannot reach the Mac. Check that Tailscale is on here and on the Mac, and that the daemon runs with COMMANDO_TAILSCALE=true.")
}

/// The two daemon calls this app makes itself; everything else goes through the kit.
struct PairingClient {
    private let session: URLSession

    init(configuration: URLSessionConfiguration = .ephemeral) {
        configuration.timeoutIntervalForRequest = 3
        configuration.waitsForConnectivity = false
        session = URLSession(configuration: configuration, delegate: RefuseRedirects(), delegateQueue: nil)
    }

    func pair(_ link: PairingLink, deviceName: String) async throws -> Mac {
        guard let origin = await firstReachable(link.origins) else { throw PairingError.unreachable }
        return try await claim(link.code, at: origin, name: link.name, deviceName: deviceName)
    }

    /// `secret` is an access token (`COMMANDO_TOKEN`) or the code from "Pair a phone"; the
    /// daemon tells us which by accepting it.
    func add(address: URL, secret: String, deviceName: String) async throws -> Mac {
        let status: Int
        do { status = try await health(address, token: secret) } catch { throw PairingError.unreachable }
        if status == 200 { return Mac(name: address.host ?? "Mac", baseURL: address, token: secret) }
        guard status == 401 else { throw PairingError("The daemon answered with an error (\(status)).") }
        return try await claim(secret, at: address, name: nil, deviceName: deviceName)
    }

    private struct ClaimRequest: Encodable { let code: String; let deviceName: String; let platform = "ios" }
    private struct ClaimResponse: Decodable { let token: String; let name: String }

    private func claim(_ code: String, at origin: URL, name: String?, deviceName: String) async throws -> Mac {
        var request = URLRequest(url: origin.appendingPathComponent("api/pairing/claim"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(ClaimRequest(code: code, deviceName: String(deviceName.prefix(80))))
        let data: Data, response: URLResponse
        do { (data, response) = try await session.data(for: request) } catch { throw PairingError.unreachable }
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: break
        case 401: throw PairingError.expired
        case 429: throw PairingError("Too many attempts. Wait a minute, then ask the Mac for a new code.")
        default: throw PairingError("Pairing failed. Ask the Mac for a new code and try again.")
        }
        guard let claimed = try? JSONDecoder().decode(ClaimResponse.self, from: data) else {
            throw PairingError("The daemon returned an answer this app does not understand.")
        }
        return Mac(name: name ?? claimed.name, baseURL: origin, token: claimed.token)
    }

    /// The health route is private, but its 401 still proves that a daemon is there.
    private func health(_ origin: URL, token: String?) async throws -> Int {
        var request = URLRequest(url: origin.appendingPathComponent("api/health"))
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let (_, response) = try await session.data(for: request)
        return (response as? HTTPURLResponse)?.statusCode ?? 0
    }

    /// Tries every address at once. The Mac lists the best one first, so an earlier address
    /// gets 400 ms to catch up with a later one that answered sooner.
    private func firstReachable(_ origins: [URL]) async -> URL? {
        await withTaskGroup(of: Int?.self) { group in
            for (index, origin) in origins.enumerated() {
                group.addTask { [200, 401].contains(try? await health(origin, token: nil)) ? index : nil }
            }
            let graceOver = -1
            var best: Int?
            for await result in group {
                guard let result else { continue }
                if result == graceOver { break }
                if best == nil {
                    group.addTask { try? await Task.sleep(nanoseconds: 400_000_000); return graceOver }
                }
                best = min(best ?? result, result)
                if best == 0 { break }
            }
            group.cancelAll()
            return best.map { origins[$0] }
        }
    }
}

/// A redirect would send the code or the token somewhere the user did not choose.
private final class RefuseRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? {
        nil
    }
}

private extension String {
    var nilIfBlank: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
