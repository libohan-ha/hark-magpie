// The latest user message's text → the text typed into the web page.
import { latestUserContent } from "./images.mjs"

export class PromptError extends Error {}

export function buildPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) throw new PromptError("messages is empty")
  let body
  try {
    body = latestUserContent(messages).text
  } catch (err) {
    throw new PromptError(err.message)
  }
  return { full: body, last: body, turns: 1 }
}
