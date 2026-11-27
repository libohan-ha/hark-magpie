// The latest user message → the text typed into the web page.

export class PromptError extends Error {}

const TEXT_PARTS = new Set(["text", "input_text", "output_text"])
const OTHER_PARTS = {
  image_url: "[图片]",
  input_image: "[图片]",
  image: "[图片]",
  file: "[文件]",
  input_file: "[文件]",
  input_audio: "[音频]",
}

function text(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (!Array.isArray(content)) throw new PromptError("unsupported message content")
  return content.map((item) => {
    if (typeof item === "string") return item
    if (!item || typeof item !== "object") throw new PromptError("unsupported message content")
    const type = item.type || "text"
    if (TEXT_PARTS.has(type)) return item.text || ""
    return OTHER_PARTS[type] ?? `[${type}]`
  }).join("")
}

export function buildPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) throw new PromptError("messages is empty")
  const latest = messages.findLast((message) => message && typeof message === "object" && String(message.role || "").trim().toLowerCase() === "user")
  if (!latest) throw new PromptError("no user message to send")
  const body = text(latest.content).trim()
  if (!body) throw new PromptError("no user message to send")
  return { full: body, last: body, turns: 1 }
}
