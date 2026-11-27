// User and ordinary assistant messages → the text typed into the web page.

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
  const turns = []
  for (const message of messages) {
    if (!message || typeof message !== "object") throw new PromptError("unsupported message")
    const role = String(message.role || "").trim().toLowerCase()
    if (role !== "user" && role !== "assistant") continue
    const body = text(message.content).trim()
    if (!body) continue
    turns.push([role, body])
  }
  if (!turns.some(([role]) => role === "user")) throw new PromptError("no user message to send")
  const cut = turns.findLastIndex(([role]) => role === "assistant")
  const last = turns.slice(cut + 1).map(([, body]) => body).join("\n\n")
  if (turns.length === 1 && turns[0][0] === "user") return { full: turns[0][1], last, turns: 1 }
  const blocks = []
  for (const [role, body] of turns) blocks.push(`${role === "assistant" ? "助手" : "用户"}：\n${body}`)
  return { full: blocks.join("\n\n"), last, turns: turns.length }
}
