import dns from "node:dns/promises"
import net from "node:net"

export class ImageInputError extends Error {}

const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }

function fail(message) {
  throw new ImageInputError(message)
}

function latestUser(messages) {
  if (!Array.isArray(messages)) return null
  return messages.findLast((message) => message && typeof message === "object" && String(message.role || "").trim().toLowerCase() === "user")
}

export function latestUserContent(messages) {
  const message = latestUser(messages)
  if (!message) fail("no user message to send")
  const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content
  if (!Array.isArray(content)) fail("unsupported message content")
  const texts = []
  const images = []
  for (const item of content) {
    if (typeof item === "string") {
      texts.push(item)
      continue
    }
    if (!item || typeof item !== "object") fail("unsupported message content")
    const type = item.type || "text"
    if (["text", "input_text", "output_text"].includes(type)) texts.push(item.text || "")
    else if (["image_url", "input_image", "image"].includes(type)) images.push(item)
    else fail(`unsupported message content: ${type}`)
  }
  const text = texts.join("").trim()
  if (!text && !images.length) fail("no user message to send")
  if (images.length > MAX_IMAGES) fail(`too many images (maximum ${MAX_IMAGES})`)
  return { text, content: images }
}

function sourceOf(part) {
  if (part.type === "input_image") return typeof part.image_url === "string" ? part.image_url : part.image_url?.url || ""
  if (part.type === "image") return part.source?.data ? `data:${part.source.media_type || part.source.mediaType || "image/png"};base64,${part.source.data}` : part.url || part.image_url?.url || ""
  return typeof part.image_url === "string" ? part.image_url : part.image_url?.url || ""
}

function mimeOf(bytes, declared = "") {
  let mime = ""
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mime = "image/png"
  else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) mime = "image/jpeg"
  else if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") mime = "image/webp"
  else if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) mime = "image/gif"
  if (!mime) fail("unsupported or invalid image format; use PNG, JPEG, WebP, or GIF")
  const normalized = declared.toLowerCase().split(";")[0].trim()
  if (normalized && normalized !== mime) fail("image MIME type does not match its bytes")
  return mime
}

function checked(bytes, declared, index, maxBytes) {
  if (!bytes.length) fail("image is empty")
  if (bytes.length > maxBytes) fail(`image is too large (maximum ${maxBytes} bytes)`)
  const mime = mimeOf(bytes, declared)
  return { bytes, mime, filename: `image-${index}.${EXTENSIONS[mime]}` }
}

function privateAddress(address) {
  const ip = address.toLowerCase().split("%")[0]
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number)
    return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 || parts[0] >= 224 ||
      (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
      (parts[0] === 169 && parts[1] === 254) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168) || (parts[0] === 192 && parts[1] === 0 && [0, 2].includes(parts[2])) ||
      (parts[0] === 198 && (parts[1] === 51 || (parts[1] === 18 && parts[2] <= 19))) || parts[0] === 203 && parts[1] === 0 && parts[2] === 113
  }
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return privateAddress(mapped[1])
  if (net.isIPv6(ip)) {
    const hexMapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/i.exec(ip)
    if (hexMapped) {
      const high = Number.parseInt(hexMapped[1], 16)
      const low = Number.parseInt(hexMapped[2], 16)
      return privateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
    }
    return ip === "::" || ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || /^fe[89ab]/.test(ip)
  }
  return true
}

async function validateRemote(value, lookup) {
  const url = new URL(value)
  if (!["http:", "https:"].includes(url.protocol)) fail("image URL must use only data, http, or https")
  if (url.username || url.password) fail("image URL must not contain credentials")
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) fail("image URL must not target a private or local service")
  if (net.isIP(hostname)) {
    if (privateAddress(hostname)) fail("image URL must not target a private or local service")
    return
  }
  let records
  try {
    records = await lookup(hostname, { all: true, verbatim: true })
  } catch {
    fail("image host could not be resolved")
  }
  if (!records.length || records.some((record) => privateAddress(record.address))) fail("image URL must not target a private or local service")
}

async function download(value, index, fetchImpl, lookup, signal, maxBytes) {
  await validateRemote(value, lookup)
  let response
  try {
    response = await fetchImpl(value, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) })
  } catch {
    fail("image download failed")
  }
  if ([301, 302, 303, 307, 308].includes(response.status)) fail("redirecting image URLs are not supported")
  if (!response.ok) fail(`image download failed (HTTP ${response.status})`)
  const length = Number(response.headers.get("content-length") || 0)
  if (length > maxBytes) fail(`image is too large (maximum ${maxBytes} bytes)`)
  const type = response.headers.get("content-type") || ""
  if (type && !type.toLowerCase().startsWith("image/")) fail("remote response is not image content")
  const reader = response.body?.getReader()
  if (!reader) return checked(Buffer.from(await response.arrayBuffer()), type, index, maxBytes)
  const chunks = []
  let size = 0
  while (true) {
    const { done, value: chunk } = await reader.read()
    if (done) break
    size += chunk.length
    if (size > maxBytes) {
      await reader.cancel().catch(() => {})
      fail(`image is too large (maximum ${maxBytes} bytes)`)
    }
    chunks.push(Buffer.from(chunk))
  }
  return checked(Buffer.concat(chunks), type, index, maxBytes)
}

export async function resolveImages(parts, { fetchImpl = fetch, lookup = dns.lookup, signal = new AbortController().signal, maxBytes = MAX_IMAGE_BYTES } = {}) {
  const images = []
  for (const [offset, part] of parts.entries()) {
    const index = offset + 1
    const source = sourceOf(part)
    if (source.startsWith("data:")) {
      const match = /^data:([^,]*),(.*)$/s.exec(source)
      if (!match || !/;base64$/i.test(match[1])) fail("image data URL must use base64")
      let bytes
      try {
        bytes = Buffer.from(match[2], "base64")
      } catch {
        fail("invalid image base64")
      }
      if (!bytes.length || bytes.toString("base64").replace(/=+$/, "") !== match[2].replace(/\s/g, "").replace(/=+$/, "")) fail("invalid image base64")
      if (bytes.length > maxBytes) fail(`image is too large (maximum ${maxBytes} bytes)`)
      images.push(checked(bytes, match[1].replace(/;base64$/i, ""), index, maxBytes))
    } else if (/^https?:\/\//i.test(source)) images.push(await download(source, index, fetchImpl, lookup, signal, maxBytes))
    else fail("image URL must use only data, http, or https")
  }
  return images
}
