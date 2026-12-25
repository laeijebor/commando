import Foundation

/// One binary WebSocket message: a 20-byte big-endian header, then the payload.
///
///     0  kind       1 video, 2 audio
///     1  flags      bit 0 keyframe, bit 1 payload starts with a config block
///     2  epoch      UInt16, bumped whenever the stream's format changes
///     4  sequence   UInt32, per kind
///     8  timestamp  UInt64 microseconds on the Mac's clock
///     16 configSize UInt32, bytes of the config block (0 without one)
///
/// Video payloads are length-prefixed (4-byte) NAL units, as VideoToolbox produces them. The video
/// config block is the parameter sets, each a UInt32 length and its bytes (VPS, SPS, PPS for HEVC;
/// SPS, PPS for H.264). Audio payloads are single AAC-LC packets, 48 kHz stereo, 1024 frames; the
/// audio config block is the AudioSpecificConfig.
public struct MediaPacket: Equatable, Sendable {
    public enum Kind: UInt8, Sendable { case video = 1, audio = 2 }
    public static let headerSize = 20

    public var kind: Kind
    public var keyframe: Bool
    public var epoch: UInt16
    public var sequence: UInt32
    public var timestamp: UInt64
    public var config: Data?
    public var payload: Data

    public init(kind: Kind, keyframe: Bool, epoch: UInt16, sequence: UInt32, timestamp: UInt64, config: Data? = nil, payload: Data) {
        self.kind = kind; self.keyframe = keyframe; self.epoch = epoch; self.sequence = sequence
        self.timestamp = timestamp; self.config = config; self.payload = payload
    }

    public func encoded() -> Data {
        var data = Data(capacity: Self.headerSize + (config?.count ?? 0) + payload.count)
        data.append(kind.rawValue)
        data.append((keyframe ? 1 : 0) | (config != nil ? 2 : 0))
        data.appendBigEndian(epoch)
        data.appendBigEndian(sequence)
        data.appendBigEndian(timestamp)
        data.appendBigEndian(UInt32(config?.count ?? 0))
        if let config { data.append(config) }
        data.append(payload)
        return data
    }

    public init?(_ data: Data) {
        guard data.count >= Self.headerSize, let kind = Kind(rawValue: data[data.startIndex]) else { return nil }
        let start = data.startIndex
        let flags = data[start + 1]
        let configSize = Int(data.bigEndian(UInt32.self, at: 16))
        guard Self.headerSize + configSize <= data.count else { return nil }
        self.kind = kind
        keyframe = flags & 1 != 0
        epoch = data.bigEndian(UInt16.self, at: 2)
        sequence = data.bigEndian(UInt32.self, at: 4)
        timestamp = data.bigEndian(UInt64.self, at: 8)
        let body = start + Self.headerSize
        config = flags & 2 != 0 ? data.subdata(in: body..<(body + configSize)) : nil
        payload = data.subdata(in: (body + configSize)..<data.endIndex)
    }

    public static func packParameterSets(_ sets: [Data]) -> Data {
        var data = Data()
        for set in sets { data.appendBigEndian(UInt32(set.count)); data.append(set) }
        return data
    }

    public static func unpackParameterSets(_ data: Data) -> [Data]? {
        var sets: [Data] = [], offset = 0
        while offset < data.count {
            guard offset + 4 <= data.count else { return nil }
            let size = Int(data.bigEndian(UInt32.self, at: offset))
            offset += 4
            guard size > 0, offset + size <= data.count else { return nil }
            let from = data.startIndex + offset
            sets.append(data.subdata(in: from..<(from + size)))
            offset += size
        }
        return sets
    }
}

private extension Data {
    mutating func appendBigEndian<Value: FixedWidthInteger>(_ value: Value) {
        Swift.withUnsafeBytes(of: value.bigEndian) { append(contentsOf: $0) }
    }
    func bigEndian<Value: FixedWidthInteger>(_ type: Value.Type, at offset: Int) -> Value {
        var value: Value = 0
        for index in 0..<MemoryLayout<Value>.size { value = value << 8 | Value(self[startIndex + offset + index]) }
        return value
    }
}
