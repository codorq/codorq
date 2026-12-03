import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const baseUrl = process.env.CODORQ_THEME_EVIDENCE_URL || 'http://127.0.0.1:4195/app'
const outputDir = resolve(process.env.CODORQ_THEME_EVIDENCE_DIR || join(root, 'docs/evidence/a0744280/browser'))
const fixtureState = process.env.CODORQ_THEME_EVIDENCE_STATE || 'populated'
const stateVariant = process.env.CODORQ_THEME_EVIDENCE_VARIANT || fixtureState
const resetMatrix = process.env.CODORQ_THEME_EVIDENCE_RESET === '1'

let playwright
try {
  playwright = await import('playwright')
} catch {
  console.error('playwright is required: npm install --no-save --package-lock=false playwright')
  process.exit(2)
}

mkdirSync(outputDir, { recursive: true })
const browser = await playwright.chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || '/Applications/Chromium.app/Contents/MacOS/Chromium',
  args: ['--no-sandbox', '--disable-setuid-sandbox']
})

const themes = ['dark', 'dark-blue']
const pages = [
  { label: 'Cockpit', controls: ['Cockpit'] },
  // Tasks is a secondary Work navigation item. Selecting it directly can accidentally match an
  // unrelated control, or fail before Work has rendered its sub-navigation at all.
  { label: 'Work/Tasks', controls: ['Work', 'Tasks'] },
  { label: 'Workspaces', controls: ['Workspaces'] },
  { label: 'Review / QA', controls: ['Review / QA'] },
  { label: 'Admin', controls: ['Admin'] },
  { label: 'Observability', controls: ['Observability'] }
]
const zooms = [1, 1.25]
const records = []

function slug(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

async function selectPage(page, label) {
  const control = page.locator('.tab, .tab-primary, button').filter({ hasText: new RegExp(`^\\s*${label}\\s*$`, 'i') }).first()
  if (!await control.count()) throw new Error(`Navigation control not found: ${label}`)
  await control.click()
  await page.waitForTimeout(250)
}

async function selectPagePath(page, labels) {
  for (const label of labels) await selectPage(page, label)
}

async function prepareStateBoundary(page, pageInfo) {
  // The read-only namespace field belongs to the selected workspace inspector. Selecting the
  // seeded workspace reaches the same operator state a user reaches by opening a workspace.
  if (stateVariant === 'readonly' && pageInfo.label === 'Workspaces') {
    const workspace = page.getByText('Theme evidence workspace', { exact: true }).first()
    if (!await workspace.count()) throw new Error('Seeded workspace was not rendered for read-only evidence')
    await workspace.click()
    await page.waitForTimeout(250)
    await selectPage(page, 'Board')
    const newTask = page.getByRole('button', { name: 'New Task' }).first()
    if (!await newTask.count()) throw new Error('New Task action was not rendered for read-only evidence')
    await newTask.click()
    await page.locator('input[readonly]').first().waitFor({ timeout: 5000 })
  }
}

async function auditPage(page) {
  return page.evaluate(() => {
    const parse = (input) => {
      const match = input.match(/rgba?\(([^)]+)\)/)
      if (!match) return null
      const values = match[1].split(/[ ,/]+/).map(Number)
      return values.length >= 3 ? { r: values[0], g: values[1], b: values[2], a: Number.isFinite(values[3]) ? values[3] : 1 } : null
    }
    const composite = (fg, bg) => {
      const a = fg.a + bg.a * (1 - fg.a)
      if (a === 0) return { r: 0, g: 0, b: 0, a: 0 }
      return {
        r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
        g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
        b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
        a
      }
    }
    const backgroundFor = (element) => {
      const ancestors = []
      let node = element
      while (node) {
        ancestors.push(node)
        node = node.parentElement
      }
      let color = { r: 0, g: 0, b: 0, a: 0 }
      // Paint starts at the canvas and proceeds toward the text element. Compositing parent
      // layers over child layers (the prior order) falsely made the first translucent ancestor
      // opaque and understated contrast failures on nested cards.
      for (const ancestor of ancestors.reverse()) {
        const next = parse(getComputedStyle(ancestor).backgroundColor)
        if (next && next.a > 0) color = composite(next, color)
      }
      return color.a < 0.999 ? composite(color, { r: 255, g: 255, b: 255, a: 1 }) : color
    }
    const luminance = ({ r, g, b }) => {
      const channel = (value) => {
        const normalized = value / 255
        return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
    }
    const ratio = (a, b) => {
      const first = luminance(a)
      const second = luminance(b)
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
    }
    const rows = []
    for (const element of document.querySelectorAll('body *')) {
      const style = getComputedStyle(element)
      const rect = element.getBoundingClientRect()
      if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) continue
      const ownText = [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim())
      if (!ownText) continue
      const foreground = parse(style.color)
      if (!foreground) continue
      const contrast = ratio(composite(foreground, backgroundFor(element)), backgroundFor(element))
      const size = Number.parseFloat(style.fontSize)
      const weight = Number.parseInt(style.fontWeight, 10) || 400
      const large = size >= 24 || (size >= 18.66 && weight >= 700)
      const threshold = large ? 3 : 4.5
      if (contrast + 0.01 < threshold) rows.push({
        tag: element.tagName.toLowerCase(),
        className: String(element.className || '').slice(0, 120),
        text: element.textContent.trim().slice(0, 120),
        contrast: Number(contrast.toFixed(2)),
        threshold
      })
    }
    const textMatches = (selector) => [...document.querySelectorAll(selector)].filter((element) => {
      const style = getComputedStyle(element)
      const rect = element.getBoundingClientRect()
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
    }).length
    const visibleTextMatches = (pattern) => [...document.querySelectorAll('body *')].filter((element) => {
      const style = getComputedStyle(element)
      const rect = element.getBoundingClientRect()
      const ownText = [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && pattern.test(node.textContent || ''))
      return ownText && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
    }).length
    // These are rendered application semantics, captured alongside the contrast result. They
    // make the state matrix reproducible without manufacturing a lookalike overlay in the audit.
    const stateBoundary = {
      disabledControls: textMatches('button:disabled, input:disabled, select:disabled, textarea:disabled'),
      readOnlyFields: textMatches('input[readonly], textarea[readonly], [aria-readonly="true"]'),
      warningSignals: textMatches('.release-move-warning, .launch-warning, .kpi-card-warn, .finding-high, .finding-medium, .finding-low, [data-testid*="warning"], [role="alert"]'),
      errorSignals: textMatches('.error, .error-message, [role="alert"]') + visibleTextMatches(/Failed to load config/i)
    }
    return { checkedTextNodes: document.querySelectorAll('body *').length, failures: rows, stateBoundary }
  })
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 })
  // Loading and configuration failure are real app states, not synthetic overlays.  The route
  // interception keeps them deterministic while exercising App's own first-paint branches.
  if (stateVariant === 'loading') {
    await context.route('**/api/config', async () => { await new Promise(() => {}) })
  } else if (stateVariant === 'error') {
    await context.route('**/api/config', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'evidence fixture unavailable' }) }))
  }
  const page = await context.newPage()
  await page.addInitScript((theme) => localStorage.setItem('codorq-theme', theme), 'dark')
  await page.goto(baseUrl, { waitUntil: stateVariant === 'loading' ? 'domcontentloaded' : 'networkidle' })
  if (stateVariant === 'loading') await page.getByText('Loading...', { exact: true }).waitFor({ timeout: 15000 })
  else if (stateVariant === 'error') await page.getByText(/Failed to load config/).waitFor({ timeout: 15000 })
  else await page.waitForSelector('.topbar, .tabbar-primary', { timeout: 15000 })

  for (const theme of themes) {
    if (stateVariant === 'loading' || stateVariant === 'error') {
      await page.evaluate((nextTheme) => { document.documentElement.setAttribute('data-theme', nextTheme) }, theme)
    } else {
      await page.selectOption('#topbar-theme', theme)
    }
    for (const zoom of zooms) {
      await page.evaluate((factor) => { document.body.style.zoom = String(factor) }, zoom)
      for (const pageInfo of (stateVariant === 'loading' || stateVariant === 'error' ? [{ label: 'Bootstrap', controls: [] }] : pages)) {
        await selectPagePath(page, pageInfo.controls)
        await prepareStateBoundary(page, pageInfo)
        const interactive = page.locator('button:not([disabled]), input:not([disabled]), select:not([disabled])').first()
        if (await interactive.count()) {
          await interactive.focus()
          await interactive.hover()
        }
        const audit = await auditPage(page)
        const filename = `${slug(theme)}-${slug(pageInfo.label)}-${slug(stateVariant)}-${Math.round(zoom * 100)}-focus-hover.png`
        await page.screenshot({ path: join(outputDir, filename), fullPage: true })
        records.push({ theme, page: pageInfo.label, zoomPercent: Math.round(zoom * 100), state: `${stateVariant}+focus+hover`, screenshot: filename, ...audit })
      }
    }
  }
  await context.close()
} finally {
  await browser.close()
}

const manifestPath = join(outputDir, 'manifest.json')
const previousRecords = !resetMatrix && existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, 'utf8')).records || []
  : []
const retainedRecords = previousRecords.filter((record) => record.state !== `${stateVariant}+focus+hover`)
const allRecords = [...retainedRecords, ...records]
const manifest = {
  generatedAt: new Date().toISOString(),
  command: process.env.CODORQ_THEME_EVIDENCE_COMMAND || 'npm run theme:evidence-matrix',
  baseUrl,
  viewport: { width: 1440, height: 1000, deviceScaleFactor: 1 },
  browser: 'Chromium headless',
  records: allRecords,
  totals: {
    captures: allRecords.length,
    checkedDomElements: allRecords.reduce((sum, row) => sum + row.checkedTextNodes, 0),
    contrastFailures: allRecords.reduce((sum, row) => sum + row.failures.length, 0)
  }
}
const manifestTempPath = `${manifestPath}.next-${process.pid}`
writeFileSync(manifestTempPath, `${JSON.stringify(manifest, null, 2)}\n`)
renameSync(manifestTempPath, manifestPath)
console.log(JSON.stringify(manifest.totals))
const requiredBoundary = {
  disabled: 'disabledControls',
  readonly: 'readOnlyFields',
  warning: 'warningSignals',
  error: 'errorSignals'
}[stateVariant]
if (requiredBoundary) {
  const matchingRecords = records.filter((record) => record.stateBoundary[requiredBoundary] > 0)
  if (matchingRecords.length === 0) {
    console.error(`No rendered ${stateVariant} state boundary found in this capture run`)
    process.exitCode = 1
  } else {
    console.log(JSON.stringify({ stateVariant, stateBoundary: requiredBoundary, capturesWithBoundary: matchingRecords.length }))
  }
}
if (manifest.totals.contrastFailures > 0) process.exitCode = 1
