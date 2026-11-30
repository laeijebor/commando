/**
 * A ```pr-diagram fence in an agent reply holds a pr-diagram JSON document.
 * The daemon renders it and attaches the result under the source's hash; the
 * renderer finds it again by hashing the fence it is drawing. Both sides hash
 * synchronously, so this is a small SHA-256 rather than WebCrypto (which is
 * async and missing outside secure contexts).
 */

/** The longest fence the daemon renders; a longer one is shown as code with a note. */
export const MAX_PR_DIAGRAM_SOURCE_BYTES = 64 * 1024

/** The hash a fence's diagram is attached under: SHA-256 of its trimmed source, in hex. */
export function prDiagramHash(source: string): string {
  return sha256Hex(source.trim())
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** SHA-256 of a string's UTF-8 bytes, in lowercase hex. */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const length = bytes.length
  // The message, a 1 bit, zero padding and the 64-bit bit length, in 64-byte blocks.
  const padded = new Uint8Array(((length + 72) >> 6) << 6)
  padded.set(bytes)
  padded[length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000))
  view.setUint32(padded.length - 4, (length << 3) >>> 0)
  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!
      const w2 = w[i - 2]!
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    // Typed-array reads are always numbers; the tuple says so to strict index checks (the companion app's tsconfig).
    let [a, b, c, d, e, f, g, h] = hash as unknown as [number, number, number, number, number, number, number, number]
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      h = g; g = f; f = e; e = (d + t1) >>> 0
      d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }
    hash[0]! += a; hash[1]! += b; hash[2]! += c; hash[3]! += d
    hash[4]! += e; hash[5]! += f; hash[6]! += g; hash[7]! += h
  }
  return Array.from(hash, (word) => word.toString(16).padStart(8, '0')).join('')
}

/** The title and type of a pr-diagram document, for its caption; nothing when it doesn't parse. */
export function prDiagramCaption(source: string): { title?: string; type?: string } {
  try {
    const document = JSON.parse(source) as unknown
    if (!document || typeof document !== 'object' || Array.isArray(document)) return {}
    const { title, type } = document as Record<string, unknown>
    return {
      ...(typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, 200) } : {}),
      ...(typeof type === 'string' && type.trim() ? { type: type.trim().slice(0, 40) } : {}),
    }
  } catch {
    return {}
  }
}
