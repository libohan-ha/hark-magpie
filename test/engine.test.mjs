import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { devToolsActivePortCandidates, findExistingBrowser, parseDevToolsActivePort } from "../engine/browser.mjs"
import { CDP } from "../engine/cdp.mjs"
import { buildPrompt } from "../engine/prompt.mjs"
import { ATTACH_BINARY_JS, AuthError, HARK_MAX_CHARS, Hark, POLL_JS, expiryMs, fitWithinLimit, parseSetCookies, renewSession, settle, splitForInput, usageCard } from "../engine/hark.mjs"
import { createServer } from "../engine/server.mjs"
import { latestUserContent, resolveImages } from "../engine/images.mjs"
import { dataDir, engineKey, writePrivate } from "../engine/paths.mjs"
import { Store, parseCookieString } from "../engine/store.mjs"
import { VERSION } from "../engine/version.mjs"

test("prompt: relays only the complete latest user message without history or labels", () => {
  const lone = buildPrompt([{ role: "user", content: "hello" }])
  assert.equal(lone.full, "hello")
  assert.equal(lone.last, "hello")
  assert.equal(lone.turns, 1)

  const latest = "first line of the current request\nsecond line, with another sentence."
  const multi = buildPrompt([
    { role: "system", content: "UPSTREAM_SYSTEM_MARKER" },
    { role: "developer", content: "UPSTREAM_DEVELOPER_MARKER" },
    { role: "user", content: "question" },
    { role: "assistant", content: "answer" },
    { role: "assistant", content: "", tool_calls: [{ id: "call-1", function: { name: "shell", arguments: "UPSTREAM_TOOL_CALL_MARKER" } }] },
    { role: "tool", tool_call_id: "call-1", content: "UPSTREAM_TOOL_RESULT_MARKER" },
    { role: "user", content: latest },
    { role: "assistant", content: "TRAILING_ASSISTANT_MARKER" },
    { role: "tool", content: "TRAILING_TOOL_MARKER" },
  ])
  assert.equal(multi.full, latest)
  assert.doesNotMatch(multi.full, /question|answer|UPSTREAM|TRAILING|用户：|助手：/)
  assert.equal(multi.last, latest)
  assert.equal(multi.turns, 1)
})

test("prompt: preserves user content and never falls back when the latest user is empty or unsupported", () => {
  const userText = 'Explain <tool_call>{"name":"USER_XML_MARKER"}</tool_call> and ```tool_call\nUSER_CODE_MARKER\n```'
  assert.equal(buildPrompt([{ role: "user", content: userText }]).full, userText)
  const mixed = buildPrompt([{ role: "user", content: [{ type: "text", text: "mixed " }, { type: "input_text", text: "content" }] }])
  assert.equal(mixed.full, "mixed content")
  assert.throws(() => buildPrompt([
    { role: "system", content: "UPSTREAM_SYSTEM_MARKER" },
    { role: "assistant", content: "answer without a user" },
    { role: "tool", content: "UPSTREAM_TOOL_RESULT_MARKER" },
  ]), /no user message/)
  assert.throws(() => buildPrompt([{ role: "user", content: "DO_NOT_RESEND_OLD_QUESTION" }, { role: "assistant", content: "old answer" }, { role: "user", content: "" }]), /no user message/)
  assert.throws(() => buildPrompt([{ role: "user", content: "DO_NOT_RESEND_OLD_QUESTION" }, { role: "user", content: { type: "text", text: "unsupported" } }]), /unsupported message content/)
})

test("settle: streams delta and settles on final", () => {
  let sent = ""
  const step1 = settle(sent, "Hello")
  assert.equal(step1.delta, "Hello")
  sent = step1.sent

  const step2 = settle(sent, "Hello world!")
  assert.equal(step2.delta, " world!")
  sent = step2.sent

  const step3 = settle(sent, "Hello world!", true)
  assert.equal(step3.delta, "")
})

test("images: selects only the latest user and preserves original data-URL bytes", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex")
  const gif = Buffer.from("47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b", "hex")
  const old = `data:image/png;base64,${Buffer.from("OLD_IMAGE").toString("base64")}`
  const selected = latestUserContent([
    { role: "user", content: [{ type: "text", text: "OLD_TEXT" }, { type: "image_url", image_url: { url: old } }] },
    { role: "assistant", content: "OLD_ASSISTANT" },
    { role: "user", content: [{ type: "input_text", text: "CURRENT_TEXT" }, { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }, { type: "input_image", image_url: `data:image/gif;base64,${gif.toString("base64")}` }] },
  ])
  assert.equal(selected.text, "CURRENT_TEXT")
  const images = await resolveImages(selected.content)
  assert.equal(images.length, 2)
  assert.deepEqual(images[0].bytes, png)
  assert.equal(images[0].mime, "image/png")
  assert.equal(images[0].filename, "image-1.png")
  assert.deepEqual(images[1].bytes, gif)
  assert.equal(images[1].mime, "image/gif")
  assert.ok(!JSON.stringify(selected).includes("OLD_TEXT"))
})

test("images: supports JPEG and WebP plus OpenAI and Anthropic image shapes", async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])
  const webp = Buffer.from("524946460400000057454250", "hex")
  const images = await resolveImages([
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}` } },
    { type: "image", source: { type: "base64", media_type: "image/webp", data: webp.toString("base64") } },
  ])
  assert.equal(images.length, 2)
  assert.deepEqual(images[0].bytes, jpeg)
  assert.equal(images[0].filename, "image-1.jpg")
  assert.deepEqual(images[1].bytes, webp)
  assert.equal(images[1].filename, "image-2.webp")
})

test("images: allows image-only input and rejects local files and private remote targets", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex")
  const only = latestUserContent([{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }] }])
  assert.equal(only.text, "")
  assert.equal((await resolveImages(only.content)).length, 1)
  await assert.rejects(() => resolveImages([{ type: "image_url", image_url: { url: "file:///etc/passwd" } }]), /only data, http, or https/)
  await assert.rejects(() => resolveImages([{ type: "image_url", image_url: { url: "http://127.0.0.1/private.png" } }]), /private|local/)
  await assert.rejects(() => resolveImages([{ type: "image_url", image_url: { url: "http://localhost/private.png" } }]), /private|local/)
  await assert.rejects(() => resolveImages([{ type: "image_url", image_url: { url: "http://[::ffff:127.0.0.1]/private.png" } }]), /private|local/)
  await assert.rejects(() => resolveImages([{ type: "image_url", image_url: { url: "https://user:secret@example.com/image.png" } }]), /credentials/)
  await assert.rejects(() => resolveImages([{ type: "image_url", image_url: { url: "data:image/png;base64,NOT_AN_IMAGE" } }]), /base64|format/)
})

test("images: downloads public HTTP images without mutating MIME and enforces size limits", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex")
  let requests = 0
  const fetchImage = async (url) => {
    requests++
    assert.equal(url, "https://images.example/public.png")
    return new Response(png, { status: 200, headers: { "content-type": "image/png; charset=binary" } })
  }
  const [image] = await resolveImages([{ type: "image_url", image_url: { url: "https://images.example/public.png" } }], { fetchImpl: fetchImage, lookup: async () => [{ address: "93.184.216.34" }] })
  assert.equal(requests, 1)
  assert.deepEqual(image.bytes, png)
  assert.equal(image.mime, "image/png")
  await assert.rejects(() => resolveImages([{ type: "image_url", image_url: { url: "https://images.example/not-image" } }], {
    fetchImpl: async () => new Response("<html>secret</html>", { status: 200, headers: { "content-type": "text/html" } }),
    lookup: async () => [{ address: "93.184.216.34" }],
  }), /image content/)
  await assert.rejects(() => resolveImages([{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }], { maxBytes: 8 }), /too large/)
})

test("hark: binary upload creates the original file bytes without logging base64", () => {
  const bytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex")
  let received
  class FileMock {
    constructor(parts, name, options) {
      received = { parts, name, options }
    }
  }
  class DataTransferMock {
    constructor() { this.items = { add: (file) => { this.file = file } } }
  }
  const input = { dispatchEvent: () => {} }
  const document = { querySelector: () => input }
  const result = new Function("document", "File", "DataTransfer", "Uint8Array", `return ${ATTACH_BINARY_JS([{ filename: "image-1.png", mime: "image/png", bytes }])}`)(document, FileMock, DataTransferMock, Uint8Array)
  assert.equal(result, "triggered")
  assert.equal(received.name, "image-1.png")
  assert.equal(received.options.type, "image/png")
  assert.deepEqual(Buffer.from(received.parts[0]), bytes)
})

test("hark: waits for every image attachment before sending", async () => {
  const hark = new Hark({})
  let polls = 0
  const page = {
    js: async () => {
      polls++
      return JSON.stringify(polls === 1 ? { state: "uploading", count: 1 } : { state: "ready", count: 2 })
    },
  }
  assert.equal(await hark.waitForAttachments(page, 2), true)
  assert.equal(polls, 2)
})

test("hark: image-only messages upload before clicking send with an empty composer", async () => {
  const hark = new Hark({})
  const calls = []
  const bytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex")
  const page = {
    js: async (script) => {
      if (script.includes("window.location.pathname")) return false
      if (script.includes("btn.click()")) { calls.push("send"); return "clicked" }
      if (script.includes("HTMLTextAreaElement")) { calls.push("empty-text"); assert.ok(script.endsWith(')("")')); return 0 }
      if (script.includes("__reactProps")) return JSON.stringify({ cnt: 0, txt: "answer", streaming: false })
      if (script.includes("DataTransfer")) {
        calls.push("images")
        return "triggered"
      }
      if (script.includes("message-list")) return JSON.stringify([])
      if (script.includes("textarea")) return "ready"
      return null
    },
  }
  hark.ensurePage = async () => ({ page })
  hark.acct = () => ({ busy: false })
  const evaluate = page.js
  page.js = async script => script.includes(".espofy1") ? JSON.stringify({ state: calls.includes("images") ? "ready" : "pending", count: calls.includes("images") ? 1 : 0 }) : evaluate(script)
  hark.chatTimeoutMs = 0
  await hark.chatStream({ id: "test" }, "", { images: [{ filename: "image-1.png", mime: "image/png", bytes }], signal: new AbortController().signal })
  assert.deepEqual(calls, ["images", "empty-text", "send"])
})

test("paths: dataDir per OS and private files", () => {
  const win = dataDir({ APPDATA: "C:\\Users\\test\\AppData\\Roaming" }, "win32")
  assert.equal(win, "C:\\Users\\test\\AppData\\Roaming\\hark-web")

  const mac = dataDir({}, "darwin", "/Users/test")
  assert.equal(mac, "/Users/test/Library/Application Support/hark-web")

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hark-test-"))
  try {
    const key1 = engineKey(tmpDir)
    assert.ok(key1 && key1.length >= 32)
    const key2 = engineKey(tmpDir)
    assert.equal(key1, key2)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("store: add, update, retrieve, deduplicate, and parse cookies", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hark-store-"))
  const file = path.join(tmpDir, "accounts.json")
  try {
    const store = new Store(file)
    const saved = store.add({ session: "s1" }, { session: 1800000000 }, "User 1", "uid-100")
    assert.ok(saved.handle.startsWith("hark-"))
    assert.equal(store.count(), 1)

    // Deduplicate on same userId
    const updated = store.add({ session: "s2" }, { session: 1800000000 }, "User 1 New", "uid-100")
    assert.equal(updated.handle, saved.handle)
    assert.equal(store.count(), 1)
    assert.equal(store.get(saved.handle).cookies.session, "s2")

    // Cookie string parser
    const parsed = parseCookieString("__Secure-hark.session_token=abc123xyz; hark_region=US")
    assert.equal(parsed.cookies["__Secure-hark.session_token"], "abc123xyz")
    assert.equal(parsed.cookies.hark_region, "US")
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("usage: transforms Hark billing summary into structured windows", () => {
  const summary = {
    plan: { id: "pro", name: "Hark Pro" },
    meters: {
      harkTokens: {
        dailyLimit: 8000000,
        dailyUsed: 800000,
        dailyResetsAt: "2026-11-13T11:30:27Z",
        poolLimit: 40000000,
        poolUsed: 4000000,
        poolResetsAt: "2026-12-12T11:29:41Z",
      },
    },
  }
  const card = usageCard(summary)
  assert.equal(card.plan, "Hark Pro")
  assert.equal(card.windows.length, 2)
  assert.equal(card.windows[0].name, "每日 Token")
  assert.equal(card.windows[0].used, 10)
  assert.equal(card.windows[1].name, "周期额度池")
  assert.equal(card.windows[1].used, 10)
})

test("browser: parseDevToolsActivePort and candidate paths", () => {
  assert.equal(parseDevToolsActivePort(""), null)
  assert.equal(parseDevToolsActivePort("notaport\n/devtools/browser/abc"), null)
  assert.equal(parseDevToolsActivePort("9222\nrelative"), null)

  const parsed = parseDevToolsActivePort("9222\r\n/devtools/browser/1234-5678\r\n")
  assert.deepEqual(parsed, {
    port: 9222,
    wsPath: "/devtools/browser/1234-5678",
    wsUrl: "ws://127.0.0.1:9222/devtools/browser/1234-5678",
  })

  const win = devToolsActivePortCandidates("win32", { LOCALAPPDATA: "C:\\Users\\Demo\\AppData\\Local" })
  assert.ok(win.some((p) => p.endsWith("Google\\Chrome\\User Data\\DevToolsActivePort")))
  const mac = devToolsActivePortCandidates("darwin", { HOME: "/Users/demo" })
  assert.ok(mac.some((p) => p === "/Users/demo/Library/Application Support/Google/Chrome/DevToolsActivePort"))
  const lin = devToolsActivePortCandidates("linux", { HOME: "/home/demo", XDG_CONFIG_HOME: "/home/demo/.cfg" })
  assert.ok(lin.some((p) => p === "/home/demo/.cfg/google-chrome/DevToolsActivePort"))
})

function startMockCdpServer(onJsonMessage, { jsonVersion = false } = {}) {
  const encodeTextFrame = (text) => {
    const payload = Buffer.from(text, "utf8")
    if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
    const hdr = Buffer.alloc(4)
    hdr[0] = 0x81
    hdr[1] = 126
    hdr.writeUInt16BE(payload.length, 2)
    return Buffer.concat([hdr, payload])
  }

  const sockets = new Set()
  const server = http.createServer((req, res) => {
    if (jsonVersion && req.url === "/json/version") {
      const { port } = server.address()
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock` }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  server.on("upgrade", (req, socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    const key = req.headers["sec-websocket-key"]
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    let buf = Buffer.alloc(0)
    const send = (obj) => socket.write(encodeTextFrame(JSON.stringify(obj)))
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        }
        const need = offset + (masked ? 4 : 0) + len
        if (buf.length < need) return
        const maskKey = masked ? buf.subarray(offset, offset + 4) : null
        const dataStart = offset + (masked ? 4 : 0)
        const payload = Buffer.from(buf.subarray(dataStart, dataStart + len))
        if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4]
        buf = buf.subarray(need)
        if (opcode === 0x8) {
          socket.end()
          return
        }
        if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString("utf8"))
          onJsonMessage(msg, send)
        }
      }
    })
  })

  const closeAll = async () => {
    for (const s of sockets) s.destroy()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, close: closeAll }))
  })
}

test("cdp: flattened CDPSession routes commands/events and handles detach", async () => {
  const mock = await startMockCdpServer((msg, send) => {
    if (msg.method === "Target.attachToTarget") {
      assert.equal(msg.params.targetId, "tgt-1")
      assert.equal(msg.params.flatten, true)
      send({ id: msg.id, result: { sessionId: "ses-1" } })
      return
    }
    if (msg.method === "Runtime.evaluate") {
      assert.equal(msg.sessionId, "ses-1")
      send({ method: "Runtime.consoleAPICalled", params: { type: "log" }, sessionId: "ses-1" })
      send({ id: msg.id, result: { result: { value: 42 } }, sessionId: "ses-1" })
      return
    }
    if (msg.method === "Target.detachFromTarget") {
      send({ id: msg.id, result: {} })
    }
  })

  try {
    const client = await CDP.connect(`ws://127.0.0.1:${mock.port}/devtools/browser/mock`)
    const ses = await client.attach("tgt-1")

    const events = []
    ses.on("Runtime.consoleAPICalled", (p) => events.push(p))
    const val = await ses.js("6 * 7")
    assert.equal(val, 42)
    assert.deepEqual(events, [{ type: "log" }])

    let detached = false
    ses.onClose(() => { detached = true })
    ses.close()
    assert.equal(detached, true)
    await assert.rejects(() => ses.send("Page.reload"), /session closed/)
    client.close()
  } finally {
    await mock.close()
  }
})

test("browser: findExistingBrowser connects via DevToolsActivePort when /json/version returns 404", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hark-cdp-"))
  const mock = await startMockCdpServer((msg, send) => {
    if (msg.method === "Browser.getVersion") {
      send({ id: msg.id, result: { product: "Chrome/136.0.0.0" } })
    }
  })

  try {
    const activePortFile = path.join(tmpDir, "Google", "Chrome", "User Data", "DevToolsActivePort")
    writePrivate(activePortFile, `${mock.port}\n/devtools/browser/mock\n`)

    const found = await findExistingBrowser({
      connectPort: mock.port,
      platform: "win32",
      env: { LOCALAPPDATA: tmpDir },
    })
    assert.ok(found)
    assert.equal(found.existing, true)
    assert.equal(found.port, mock.port)
    assert.equal(found.source, `DevToolsActivePort:${mock.port}`)
    found.close()

    // Auto-discovery mode (connectPort = null) picks up DevToolsActivePort too
    const autoFound = await findExistingBrowser({
      platform: "win32",
      env: { LOCALAPPDATA: tmpDir },
    })
    assert.ok(autoFound)
    assert.equal(autoFound.existing, true)
    assert.equal(autoFound.port, mock.port)
    assert.equal(autoFound.source, `DevToolsActivePort:${mock.port}`)
    autoFound.close()
  } finally {
    await mock.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("hark: POLL_JS ignores prior-turn OK and joins multi-entry text + code card", () => {
  const makeEntry = ({ id = null, user = false, bot = false, kind = "text", text = "" }) => {
    const bubble = id ? { getAttribute: (k) => (k === "data-bubble-id" ? id : k === "data-bubble-kind" ? kind : null) } : null
    return {
      innerText: text,
      querySelector: (sel) => {
        if (sel === '[data-testid="message-bubble"]') return bubble
        if (sel === "._151xtfxe") return user ? {} : null
        if (sel === "._151xtfxi, ._151xtfxf") return bot ? {} : null
        if (sel === '[data-testid="message-text"]') return id ? { innerText: text } : null
        return null
      },
    }
  }

  const runPoll = (entries, seenIds, { stop = false } = {}) => {
    const list = {
      scrollHeight: 100,
      clientHeight: 100,
      scrollTop: 0,
      querySelectorAll: (sel) => {
        if (sel === '[data-entry-kind="message"]') return entries
        return []
      },
    }
    const doc = {
      body: list,
      querySelector: (sel) => {
        if (sel === '[data-testid="message-list"]') return list
        if (sel === '[data-testid="send-button"]') return { getAttribute: () => "false", disabled: false }
        if (sel.includes("stop-button")) return stop ? {} : null
        return null
      },
    }
    return JSON.parse(new Function("document", `return ${POLL_JS(seenIds)}`)(doc))
  }

  const oldEntries = [
    makeEntry({ id: "u1", user: true, text: "Reply with just: OK" }),
    makeEntry({ id: "b1", bot: true, kind: "text", text: "OK" }),
  ]

  // Before new user message mounts in DOM, must NOT leak old "OK"
  const beforeMount = runPoll(oldEntries, ["u1", "b1"])
  assert.equal(beforeMount.hasUser, false)
  assert.equal(beforeMount.txt, "")
  assert.equal(beforeMount.streaming, true)

  // New user prompt + intro text bubble + code card (no bubble id) while streaming
  const fullEntries = [
    ...oldEntries,
    makeEntry({ id: "u2", user: true, text: "写一段langchain的基础代码" }),
    makeEntry({ id: "b2", bot: true, kind: "text", text: "这是基础示例：" }),
    makeEntry({ id: null, text: "LangChain\nfrom langchain_openai import ChatOpenAI" }),
  ]
  const mid = runPoll(fullEntries, ["u1", "b1"], { stop: true })
  assert.equal(mid.hasUser, true)
  assert.equal(mid.cnt, 2)
  assert.equal(mid.streaming, true)
  assert.equal(mid.txt, "这是基础示例：\n\nLangChain\nfrom langchain_openai import ChatOpenAI")

  const done = runPoll(fullEntries, ["u1", "b1"], { stop: false })
  assert.equal(done.streaming, false)
  assert.equal(done.txt, "这是基础示例：\n\nLangChain\nfrom langchain_openai import ChatOpenAI")
})

test("hark: POLL_JS waits for complete summary-card Markdown and preserves multi-block order", () => {
  const card = (markdown) => {
    const props = { children: [{ props: {} }, [{ props: { title: "同类练习" } }, { props: { markdown } }]] }
    return {
      innerText: "同类练习\n第 1 题预览\n第 2 题预览",
      __reactProps$test: props,
    }
  }
  const makeEntry = ({ id, text, summary }) => ({
    innerText: text,
    querySelector: (selector) => {
      if (selector === '[data-testid="message-bubble"]') return { getAttribute: (name) => name === "data-bubble-id" ? id : "text" }
      if (selector === '[data-testid="message-text"]') return { innerText: text }
      if (selector === "._151xtfxe") return null
      if (selector === '[data-artifact-card="true"]') return summary ?? null
      return null
    },
  })
  const runPoll = (entries) => {
    const list = { scrollHeight: 100, clientHeight: 100, querySelectorAll: () => entries }
    const doc = {
      body: list,
      querySelector: (selector) => {
        if (selector === '[data-testid="message-list"]') return list
        if (selector === '[data-testid="send-button"]') return { getAttribute: () => "false", disabled: false }
        return null
      },
    }
    return JSON.parse(new Function("document", `return ${POLL_JS(["old-user", "old-bot"])}`)(doc))
  }
  const newUser = makeEntry({ id: "new-user", text: "出题" })
  newUser.querySelector = ((original) => (selector) => selector === "._151xtfxe" ? {} : original(selector))(newUser.querySelector)
  const intro = makeEntry({ id: "intro", text: "答案在最后。" })
  const artifact = makeEntry({ id: "artifact", text: "", summary: card("") })
  const ending = makeEntry({ id: "ending", text: "请完成后告诉我。" })
  const entries = [newUser, intro, artifact, ending]

  const preview = runPoll(entries)
  assert.equal(preview.txt, "答案在最后。")
  assert.equal(preview.streaming, true)

  const completeMarkdown = "## 第 1 题\n完整选项\n\n## 第 2 题\n完整题干\n\n## 第 3 题\n完整题干\n\n## 第 4 题\n完整题干\n\n## 答案\n全部答案"
  artifact.querySelector = ((original) => (selector) => selector === '[data-artifact-card="true"]' ? card(completeMarkdown) : original(selector))(artifact.querySelector)
  const completed = runPoll(entries)
  assert.equal(completed.txt, `答案在最后。\n\n同类练习\n\n${completeMarkdown}\n\n请完成后告诉我。`)
  assert.equal(completed.streaming, false)

  const growing = settle(preview.txt, completed.txt)
  assert.equal(growing.sent, completed.txt)
  assert.equal(growing.delta, "\n\n同类练习\n\n" + completeMarkdown + "\n\n请完成后告诉我。")
  assert.equal(settle(completed.txt, completed.txt, true).delta, "")
})

test("hark: splitForInput and fitWithinLimit keep composer text below 40k limit", () => {
  const small = splitForInput("hello", "hello")
  assert.equal(small.text, "hello")
  assert.equal(small.attachmentText, "")

  const bigSys = "RULE: always start with OK.\n" + "X".repeat(50_000)
  const full = `背景与任务设定：\n${bigSys}\n\n用户：\n写一段代码`
  const plan = splitForInput(full, "写一段代码")
  assert.ok(plan.text.length <= HARK_MAX_CHARS)
  assert.ok(plan.text.includes("写一段代码"))
  assert.ok(plan.text.includes("prompt-context.txt"))
  assert.equal(plan.attachmentText, full)

  const fitted = fitWithinLimit(full, "写一段代码", 1000)
  assert.ok(fitted.length <= 1000)
  assert.ok(fitted.includes("写一段代码"))
})

test("store: sync reloads external writes to accounts.json", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hark-store-sync-"))
  const file = path.join(tmpDir, "accounts.json")
  try {
    const serverStore = new Store(file)
    assert.equal(serverStore.count(), 0)

    const cliStore = new Store(file)
    const saved = cliStore.add({ "__Secure-hark.session_token": "tok-cli" }, { "__Secure-hark.session_token": 1800000000 }, "CLI User", "uid-cli")

    assert.equal(serverStore.count(), 1)
    const loaded = serverStore.get(saved.handle)
    assert.ok(loaded)
    assert.equal(loaded.cookies["__Secure-hark.session_token"], "tok-cli")
    assert.equal(loaded.userId, "uid-cli")
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("server: POST /v1/import syncs live store and closes stale account on re-import", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hark-srv-import-"))
  const closedAccounts = []
  let tokenCounter = 0

  const upstream = http.createServer((req, res) => {
    if (req.url === "/api/auth/get-session") {
      tokenCounter++
      const body = JSON.stringify({
        user: { id: "uid-shared", name: "Tester", email: "tester@example.com" },
        session: { expiresAt: "2030-01-01T00:00:00.000Z" },
      })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(body)
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((r) => upstream.listen(0, "127.0.0.1", r))
  const site = `http://127.0.0.1:${upstream.address().port}`
  const store = new Store(path.join(tmpDir, "accounts.json"))
  const hark = {
    fetchImpl: fetch,
    usageOf: () => ({ at: Date.now(), plan: "Hark Pro", windows: [] }),
    readUsage: async () => ({ at: Date.now(), plan: "Hark Pro", windows: [] }),
    closeAccount: async (id) => { closedAccounts.push(id) },
    chatStream: async (acct, _prompt, { onChunk }) => {
      onChunk(`acct:${acct.cookies["__Secure-hark.session_token"]}`)
      return `acct:${acct.cookies["__Secure-hark.session_token"]}`
    },
  }
  const server = createServer({
    hark,
    logins: { start: async () => "id", get: () => null },
    store,
    key: "test-key",
    site,
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${server.address().port}`

  try {
    const imp1 = await fetch(`${base}/v1/import`, {
      method: "POST",
      headers: { authorization: "Bearer test-key", "content-type": "application/json" },
      body: JSON.stringify({ cookieString: "__Secure-hark.session_token=tok-1" }),
    })
    assert.equal(imp1.status, 200)
    const body1 = await imp1.json()
    assert.equal(body1.ok, true)
    const handle = body1.account.handle
    assert.ok(handle.startsWith("hark-"))
    assert.equal(closedAccounts.length, 0)

    // Immediately usable via in-memory store on next request without engine restart
    const chatRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-key",
        "x-hark-account": handle,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "hark", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(chatRes.status, 200)
    const chatBody = await chatRes.json()
    assert.equal(chatBody.choices[0].message.content, "acct:tok-1")

    // Re-importing identical cookies keeps the open account alive without closing it
    const impSame = await fetch(`${base}/v1/import`, {
      method: "POST",
      headers: { authorization: "Bearer test-key", "content-type": "application/json" },
      body: JSON.stringify({ cookieString: "__Secure-hark.session_token=tok-1" }),
    })
    assert.equal(impSame.status, 200)
    const bodySame = await impSame.json()
    assert.equal(bodySame.account.handle, handle)
    assert.equal(bodySame.account.again, true)
    assert.equal(bodySame.account.changed, false)
    assert.deepEqual(closedAccounts, [])

    // Re-importing changed cookies for same userId closes stale browser account state and updates cookies
    const imp2 = await fetch(`${base}/v1/import`, {
      method: "POST",
      headers: { authorization: "Bearer test-key", "content-type": "application/json" },
      body: JSON.stringify({ cookieString: "__Secure-hark.session_token=tok-2" }),
    })
    assert.equal(imp2.status, 200)
    const body2 = await imp2.json()
    assert.equal(body2.account.handle, handle)
    assert.equal(body2.account.again, true)
    assert.equal(body2.account.changed, true)
    assert.deepEqual(closedAccounts, [handle])
    assert.equal(store.get(handle).cookies["__Secure-hark.session_token"], "tok-2")
    assert.equal(tokenCounter, 3)
  } finally {
    await new Promise((r) => server.close(r))
    await new Promise((r) => upstream.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("server: sends only the latest user message in short text and long attachments", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hark-pure-chat-"))
  const store = new Store(path.join(tmpDir, "accounts.json"))
  const account = store.add({ "__Secure-hark.session_token": "test-token" }, { "__Secure-hark.session_token": 1800000000 }, "Tester", "test-user")
  const outbound = []
  const outboundImages = []
  const reply = 'Plain reply\n```tool_call\n{"name":"not_a_real_tool","arguments":{}}\n```'
  const server = createServer({
    hark: {
      chatStream: async (_account, prompt, { lastPrompt, images, onChunk }) => {
        outbound.push(splitForInput(prompt, lastPrompt))
        outboundImages.push(images)
        onChunk(reply)
        return reply
      },
    },
    logins: { start: async () => "id", get: () => null },
    store,
    key: "test-key",
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const chat = (body) => fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer test-key", "x-hark-account": account.handle, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const messages = [
    { role: "system", content: "UPSTREAM_SYSTEM_MARKER" },
    { role: "developer", content: [{ type: "text", text: "UPSTREAM_DEVELOPER_MARKER" }] },
    { role: "user", content: [{ type: "text", text: "first user" }] },
    { role: "assistant", content: "ordinary history" },
    { role: "assistant", content: "keep this assistant text", tool_calls: [{ id: "call-1", function: { name: "shell", arguments: "UPSTREAM_TOOL_CALL_MARKER" } }] },
    { role: "tool", tool_call_id: "call-1", content: "UPSTREAM_TOOL_RESULT_MARKER" },
    { role: "user", content: "USER_QUESTION_MARKER" },
    { role: "assistant", content: "TRAILING_ASSISTANT_MARKER" },
    { role: "tool", content: "TRAILING_TOOL_MARKER" },
  ]
  const tools = [{ type: "function", function: { name: "UPSTREAM_TOOL_DEFINITION_MARKER", description: "agent only" } }]

  try {
    const plain = await chat({ messages, tools, tool_choice: "required", stream: false })
    assert.equal(plain.status, 200)
    const plainBody = await plain.json()
    assert.equal(plainBody.choices[0].message.content, reply)
    assert.equal(plainBody.choices[0].message.tool_calls, undefined)
    assert.equal(plainBody.choices[0].finish_reason, "stop")

    const streamed = await chat({ messages, tools, stream: true })
    assert.equal(streamed.status, 200)
    const sse = await streamed.text()
    assert.match(sse, /Plain reply/)
    assert.doesNotMatch(sse, /"tool_calls"/)
    assert.match(sse, /"finish_reason":"stop"/)

    const longUser = `USER_LONG_START_MARKER\n${"clean user text\n".repeat(3000)}USER_LONG_END_MARKER`
    const longResponse = await chat({ messages: [{ role: "system", content: "UPSTREAM_LONG_SYSTEM_MARKER" }, { role: "user", content: longUser }], tools, stream: false })
    assert.equal(longResponse.status, 200)
    await longResponse.json()

    for (const plan of outbound) {
      const sent = `${plan.text}\n${plan.attachmentText}`
      assert.doesNotMatch(sent, /UPSTREAM|TRAILING|first user|ordinary history|keep this assistant text/)
      assert.match(sent, /USER_QUESTION_MARKER|USER_LONG_START_MARKER/)
      assert.match(sent, /USER_QUESTION_MARKER|USER_LONG_END_MARKER/)
    }
    assert.equal(outbound[0].text, "USER_QUESTION_MARKER")
    assert.equal(outbound[0].attachmentText, "")
    assert.equal(outbound[2].attachmentText, longUser)
    assert.deepEqual(outboundImages, [[], [], []])

    const empty = await chat({ messages: [{ role: "system", content: "UPSTREAM_SYSTEM_MARKER" }, { role: "tool", content: "UPSTREAM_TOOL_RESULT_MARKER" }], tools, stream: false })
    assert.equal(empty.status, 400)
    assert.match((await empty.json()).error.message, /no user message/)
    const emptyLatest = await chat({ messages: [{ role: "user", content: "DO_NOT_RESEND_OLD_QUESTION" }, { role: "assistant", content: "old answer" }, { role: "user", content: [] }], stream: true })
    assert.equal(emptyLatest.status, 400)
    assert.match((await emptyLatest.json()).error.message, /no user message/)
    assert.equal(outbound.length, 3)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("server: uploads only latest-user original images, including image-only messages", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hark-image-chat-"))
  const store = new Store(path.join(tmpDir, "accounts.json"))
  const account = store.add({ "__Secure-hark.session_token": "test-token" }, { "__Secure-hark.session_token": 1800000000 }, "Tester", "test-user")
  const calls = []
  const server = createServer({
    hark: {
      chatStream: async (_account, prompt, options) => {
        calls.push({ prompt, images: options.images })
        options.onChunk("image received")
        return "image received"
      },
    },
    logins: { start: async () => "id", get: () => null },
    store,
    key: "test-key",
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex")
  const current = `data:image/png;base64,${png.toString("base64")}`
  const old = `data:image/png;base64,${Buffer.from("OLD_IMAGE").toString("base64")}`
  const post = (content) => fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer test-key", "x-hark-account": account.handle, "content-type": "application/json" },
    body: JSON.stringify({ stream: false, messages: [{ role: "user", content: [{ type: "text", text: "OLD_TEXT" }, { type: "image_url", image_url: { url: old } }] }, { role: "user", content }] }),
  })
  try {
    const invalid = await post([{ type: "image_url", image_url: { url: "data:image/png;base64,bm90LWFuLWltYWdl" } }])
    assert.equal(invalid.status, 400)
    await invalid.json()
    const mixed = await post([{ type: "text", text: "CURRENT_TEXT" }, { type: "image_url", image_url: { url: current } }])
    assert.equal(mixed.status, 200)
    await mixed.json()
    const only = await post([{ type: "image_url", image_url: { url: current } }])
    assert.equal(only.status, 200)
    await only.json()
    assert.equal(calls[0].prompt, "CURRENT_TEXT")
    assert.equal(calls[1].prompt, "")
    for (const call of calls) {
      assert.equal(call.images.length, 1)
      assert.deepEqual(call.images[0].bytes, png)
      assert.equal(call.images[0].mime, "image/png")
    }
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("renewSession: falls back to in-page fetch on Cloudflare 403 and fails fast on 401", async () => {
  let released = false
  let fallbackCalled = 0

  // 1) Cloudflare 403 on direct fetch -> page fallback succeeds & prefers exact-host cookie
  const renewed = await renewSession(
    "https://hark.com",
    { "__Secure-hark.session_token": "old-tok" },
    {},
    {
      fetchImpl: async () => new Response("Cloudflare 403", { status: 403 }),
      getPage: async () => ({
        page: {
          closed: false,
          js: async () => ({
            status: 200,
            body: {
              user: { id: "u-cf", name: "CF User", email: "cf@example.com" },
              session: { expiresAt: "2030-05-01T00:00:00.000Z" },
            },
          }),
          send: async (method) => {
            if (method === "Network.getCookies") {
              return {
                cookies: [
                  { name: "__Secure-hark.session_token", value: "exact-host-tok", domain: "hark.com", expires: 1900000000 },
                  { name: "__Secure-hark.session_token", value: "stale-dot-tok", domain: ".hark.com", expires: 1800000000 },
                ],
              }
            }
            return {}
          },
        },
        release: () => { released = true },
      }),
    },
  )
  assert.equal(released, true)
  assert.equal(renewed.userId, "u-cf")
  assert.equal(renewed.cookies["__Secure-hark.session_token"], "exact-host-tok")

  // 2) Direct HTTP 401 -> AuthError without touching page fallback
  await assert.rejects(
    () => renewSession(
      "https://hark.com",
      { "__Secure-hark.session_token": "bad" },
      {},
      {
        fetchImpl: async () => new Response('{"error":"unauthorized"}', { status: 401 }),
        getPage: async () => { fallbackCalled++; return null },
      },
    ),
    AuthError,
  )
  assert.equal(fallbackCalled, 0)

  // 3) Direct 403 + in-page 401 -> AuthError
  await assert.rejects(
    () => renewSession(
      "https://hark.com",
      { "__Secure-hark.session_token": "expired" },
      {},
      {
        fetchImpl: async () => new Response("Cloudflare 403", { status: 403 }),
        getPage: async () => ({
          page: { closed: false, js: async () => ({ status: 401, body: null }) },
        }),
      },
    ),
    AuthError,
  )
})

test("hark: setCookies writes once per cookie via url (no dual-domain entries) and renewAccount uses open page fallback", async () => {
  const sent = []
  const fakeBrowser = {
    send: async (method, params) => {
      sent.push({ method, params })
      return {}
    },
  }
  const hark = new Hark({
    site: "https://hark.com",
    fetchImpl: async () => new Response("cf blocked", { status: 403 }),
  })
  await hark.setCookies(fakeBrowser, "ctx-1", {
    "__Secure-hark.session_token": "tok-abc",
    "__Host-csrf": "csrf-123",
  }, {})

  assert.equal(sent.length, 1)
  assert.equal(sent[0].method, "Storage.setCookies")
  assert.equal(sent[0].params.browserContextId, "ctx-1")
  assert.equal(sent[0].params.cookies.length, 2)
  assert.deepEqual(sent[0].params.cookies.map((c) => c.name), ["__Secure-hark.session_token", "__Host-csrf"])
  for (const c of sent[0].params.cookies) {
    assert.equal(c.url, "https://hark.com")
    assert.equal("domain" in c, false)
  }

  // renewAccount falls back to already open a.home.page when HTTP fetch returns 403
  hark.acct("acct-1").home = {
    page: {
      closed: false,
      js: async () => ({
        status: 200,
        body: { user: { id: "u-1", name: "Alice" }, session: { expiresAt: "2031-01-01T00:00:00.000Z" } },
      }),
      send: async () => ({ cookies: [{ name: "__Secure-hark.session_token", value: "tok-fresh", domain: "hark.com", expires: 1950000000 }] }),
    },
  }
  const res = await hark.renewAccount({ id: "acct-1", cookies: { "__Secure-hark.session_token": "tok-old" }, cookies_exp: {} })
  assert.equal(res.userId, "u-1")
  assert.equal(res.cookies["__Secure-hark.session_token"], "tok-fresh")
})
