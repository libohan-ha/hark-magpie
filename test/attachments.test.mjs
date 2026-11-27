import test from 'node:test'
import assert from 'node:assert/strict'
import { CLEANUP_ATTACHMENTS_JS, HARK_MAX_CHARS, Hark } from '../engine/hark.mjs'

function composer(attachments) {
  const cards = attachments.map(attachment => ({
    __reactProps$test: { children: [{ props: { attachment } }, { props: { attachment } }] },
    querySelector: () => ({ click: () => { attachments.splice(attachments.indexOf(attachment), 1) } }),
  }))
  const box = {
    querySelectorAll: selector => selector === '.espofy5' ? [] : selector === '.espofy1, .espofy5' ? [...cards, ...attachments.filter(attachment => attachment.contentType === 'text/plain').map(() => ({}))] : cards,
    querySelector: () => null,
  }
  return { querySelector: () => box }
}

function pageWith(attachments) {
  const globals = { __harkRelayFiles: new Set() }
  return { globals, js: async script => new Function('document', 'globalThis', `return ${script}`)(composer(attachments), globals) }
}

test('uploaded image previews count as complete only after attachment status is complete', async () => {
  const hark = new Hark({})
  const attachments = [{ id: 'image-a', status: 'complete' }, { id: 'image-b', status: 'complete' }]
  assert.equal(await hark.waitForAttachments(pageWith(attachments), 2, 350), true)
})

test('text-file inner preview nodes do not duplicate mixed attachment counts', async () => {
  const hark = new Hark({})
  const attachments = [{ id: 'image', status: 'complete' }, { id: 'text', status: 'complete', contentType: 'text/plain' }]
  assert.equal(await hark.waitForAttachments(pageWith(attachments), 2, 350), true)
})

test('adding text to ready images waits for the additional file, not the old image count', async () => {
  const hark = new Hark({})
  let polls = 0
  let triggered = false
  const page = { js: async script => {
    if (script.includes('DataTransfer')) { triggered = true; return 'triggered' }
    if (triggered) polls++
    return JSON.stringify({ state: 'ready', count: polls >= 2 ? 2 : 1 })
  } }
  assert.equal(await hark.attachTextFile(page, 'synthetic text'), true)
  assert.equal(polls, 2)
})

test('slow images with a local preview are not ready until every upload completes', async () => {
  const hark = new Hark({})
  const attachments = [{ id: 'image-a', status: 'complete' }, { id: 'image-b', status: 'uploading' }]
  let polls = 0
  const page = pageWith(attachments)
  const evaluate = page.js
  page.js = async script => {
    polls++
    if (polls === 3) attachments[1].status = 'complete'
    return evaluate(script)
  }
  assert.equal(await hark.waitForAttachments(page, 2, 1500), true)
  assert.equal(polls, 3)
})

test('unknown preview state and an incomplete image count fail closed', async () => {
  const hark = new Hark({})
  assert.equal(await hark.waitForAttachments(pageWith([{ id: 'unknown' }]), 1, 300), false)
  assert.equal(await hark.waitForAttachments(pageWith([{ id: 'one', status: 'complete' }]), 2, 300), false)
})

test('cleanup preserves unrelated files added to the page during an upload', async () => {
  const ownedFile = {}
  const userFile = {}
  const attachments = [{ id: 'request', file: ownedFile }, { id: 'user', file: userFile }]
  const page = pageWith(attachments)
  page.globals.__harkRelayFiles.add(ownedFile)
  await page.js(CLEANUP_ATTACHMENTS_JS)
  assert.deepEqual(attachments, [{ id: 'user', file: userFile }])
})

test('failed upload removes only request attachments and a retry can upload again', async () => {
  const hark = new Hark({})
  const attachments = []
  let attempts = 0
  let sends = 0
  const page = pageWith(attachments)
  const evaluate = page.js
  page.js = async script => {
    if (script.includes('DataTransfer')) {
      attempts++
      assert.equal(attachments.length, 0)
      const file = {}
      page.globals.__harkRelayFiles.add(file)
      attachments.push({ id: `attempt-${attempts}`, status: attempts === 1 ? 'failed' : 'complete', file })
      return 'triggered'
    }
    if (script.includes('window.location.pathname')) return false
    if (script.includes('btn.click()')) { sends++; return 'clicked' }
    if (script.includes('HTMLTextAreaElement')) return 0
    if (script.includes('message-list')) return '[]'
    return evaluate(script)
  }
  hark.ensurePage = async () => ({ page })
  hark.chatTimeoutMs = 0
  const images = [{ filename: 'test.png', mime: 'image/png', bytes: Buffer.from([1]) }]
  await assert.rejects(hark.chatStream({ id: 'test' }, '', { images }), /上传未完成/)
  assert.equal(attachments.length, 0)
  assert.equal(sends, 0)
  await hark.chatStream({ id: 'test' }, '', { images })
  assert.equal(attempts, 2)
  assert.equal(sends, 1)
})

test('pre-existing draft attachments are preserved and never sent with a new request', async () => {
  const hark = new Hark({})
  const attachments = [{ id: 'user-draft', status: 'complete' }]
  const page = pageWith(attachments)
  const evaluate = page.js
  page.js = async script => {
    if (script.includes('window.location.pathname')) return false
    if (script.includes('HTMLTextAreaElement')) return 0
    if (script.includes('btn.click()')) return 'clicked'
    if (script.includes('message-list')) return '[]'
    return evaluate(script)
  }
  hark.ensurePage = async () => ({ page })
  hark.chatTimeoutMs = 0
  await assert.rejects(hark.chatStream({ id: 'test' }, 'new text'), /附件/)
  assert.deepEqual(attachments, [{ id: 'user-draft', status: 'complete' }])
})

test('failed long-text attachment never sends truncated text or unfinished files', async () => {
  const hark = new Hark({})
  let sends = 0
  const page = pageWith([])
  const evaluate = page.js
  page.js = async script => {
    if (script.includes('window.location.pathname')) return false
    if (script.includes('HTMLTextAreaElement')) return 0
    if (script.includes('btn.click()')) { sends++; return 'clicked' }
    if (script.includes('message-list')) return '[]'
    return evaluate(script)
  }
  hark.ensurePage = async () => ({ page })
  hark.attachTextFile = async () => false
  hark.chatTimeoutMs = 0
  await assert.rejects(hark.chatStream({ id: 'test' }, 'x'.repeat(HARK_MAX_CHARS + 1)), /附件上传未完成/)
  assert.equal(sends, 0)
})
