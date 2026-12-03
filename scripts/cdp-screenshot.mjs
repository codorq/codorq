// Screenshots a page over the Chrome DevTools protocol.
//
// The --screenshot flag waits for the page to go idle, and the Codorq cockpit never does: its tabs
// hold an open event stream, so `chrome --headless --screenshot` returns on #tasks and hangs
// forever on #agents. CDP does not depend on idleness — it navigates, waits for content the caller
// names, and captures on demand — so it is the only reliable way to shoot a live dashboard.
import { spawn } from 'node:child_process'
import { writeFileSync, existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function chromePath() {
  const explicit = process.env.CHROME_PATH
  if (explicit) return explicit
  for (const candidate of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ]) if (existsSync(candidate)) return candidate
  throw new Error('no Chrome found; set CHROME_PATH')
}

async function endpoint(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) return (await res.json()).webSocketDebuggerUrl
    } catch {}
    await sleep(200)
  }
  throw new Error('Chrome never exposed a DevTools endpoint')
}

/** Minimal CDP client: one socket, id-matched replies, flat sessions. */
class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        msg.error ? reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error)})`)) : resolve(msg.result)
      }
    })
  }

  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('CDP socket failed')), { once: true })
    })
    return new Cdp(ws)
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP ${method} timed out`))
      }, 30000)
    })
  }

  close() { this.ws.close() }
}

/**
 * Launches one headless Chrome and returns a `shoot(url, file, waitText)` function.
 * `waitText` is the copy that proves the view actually rendered its data; without it the shot can
 * catch an empty shell, which is how a demo ends up showing a loading state on a slide.
 */
export async function openCapturer({ port = 9333, width = 1920, height = 1080 } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'cq-chrome-'))
  const chrome = spawn(chromePath(), [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`, 'about:blank'
  ], { stdio: 'ignore' })

  const browser = await Cdp.connect(await endpoint(port))
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })

  await browser.send('Page.enable', {}, sessionId)
  await browser.send('Runtime.enable', {}, sessionId)
  await browser.send('Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: 1, mobile: false }, sessionId)

  /**
   * `expand` names disclosure controls to open before the shot. The cockpit collapses review
   * findings and QA results behind a summary, so a station whose whole point is the finding
   * photographs a collapsed "Review findings (1)" row unless they are opened first.
   */
  async function shoot(url, file, waitText, { settleMs = 900, timeoutMs = 25000, expand = [] } = {}) {
    await browser.send('Page.navigate', { url }, sessionId)
    const deadline = Date.now() + timeoutMs
    let seen = false
    while (Date.now() < deadline) {
      // Case-insensitive on purpose: innerText reflects CSS text-transform, and the cockpit
      // uppercases task titles in its list cards, so an exact match misses content that is on
      // screen.
      const { result } = await browser.send('Runtime.evaluate', {
        expression: `document.body ? document.body.innerText.toLowerCase().includes(${JSON.stringify(waitText.toLowerCase())}) : false`,
        returnByValue: true
      }, sessionId)
      if (result.value === true) { seen = true; break }
      await sleep(300)
    }
    for (const label of expand) {
      await browser.send('Runtime.evaluate', {
        expression: `(() => {
          const target = [...document.querySelectorAll('summary, button, [role="button"]')]
            .find((el) => el.textContent && el.textContent.trim().toLowerCase().startsWith(${JSON.stringify('')} + ${JSON.stringify(label.toLowerCase())}));
          if (target) { target.click(); return true }
          return false
        })()`,
        returnByValue: true
      }, sessionId)
      await sleep(250)
    }
    if (expand.length) {
      const { result } = await browser.send('Runtime.evaluate', {
        expression: `document.body ? document.body.innerText.toLowerCase().includes(${JSON.stringify(waitText.toLowerCase())}) : false`,
        returnByValue: true
      }, sessionId)
      seen = result.value === true
    }

    // A missing marker is reported, not fatal. Aborting the run leaves nothing to look at, and the
    // reason a view lacks its expected copy is usually only visible in the frame itself. The caller
    // gets `matched: false` and is expected to refuse to ship that frame unreviewed.
    await sleep(settleMs)   // let the last paint land before the shot
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId)
    writeFileSync(file, Buffer.from(data, 'base64'))
    if (!seen) process.stderr.write(`  warning: "${waitText}" never appeared at ${url}\n`)
    return { matched: seen }
  }

  return {
    shoot,
    async close() {
      try { await browser.send('Browser.close') } catch {}
      browser.close()
      chrome.kill()
    }
  }
}
