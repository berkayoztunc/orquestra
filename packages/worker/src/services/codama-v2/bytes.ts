/**
 * Byte helpers for the four Codama `bytesEncoding` values.
 */
import bs58 from 'bs58'

export type BytesEncoding = 'base16' | 'base58' | 'base64' | 'utf8'

export function bytesToBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) throw new Error(`Invalid base16 string "${hex}"`)
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function encodeBytes(data: string, encoding: BytesEncoding | string | undefined): Uint8Array {
  switch (encoding ?? 'utf8') {
    case 'utf8': return new TextEncoder().encode(data)
    case 'base16': return hexToBytes(data)
    case 'base58': return bs58.decode(data)
    case 'base64': return base64ToBytes(data)
    default: throw new Error(`Unsupported bytes encoding "${encoding}"`)
  }
}

export function decodeBytes(bytes: Uint8Array, encoding: BytesEncoding | string | undefined): string {
  switch (encoding ?? 'utf8') {
    case 'utf8': return new TextDecoder().decode(bytes)
    case 'base16': return bytesToHex(bytes)
    case 'base58': return bs58.encode(bytes)
    case 'base64': return bytesToBase64(bytes)
    default: throw new Error(`Unsupported bytes encoding "${encoding}"`)
  }
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** Index of `needle` in `hay` at or after `from`, or -1. */
export function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  if (needle.length === 0) return from
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer
    return i
  }
  return -1
}

export function isBase58Address(s: unknown): s is string {
  if (typeof s !== 'string' || s.length < 32 || s.length > 44) return false
  try {
    return bs58.decode(s).length === 32
  } catch {
    return false
  }
}
