import { execSync } from 'child_process';

async function run() {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch (err) {
    console.log('Playwright is not installed in the local node_modules.');
    console.log('Installing playwright to temp directory to run smoke screenshot...');
    execSync('npm install --no-save playwright', { stdio: 'inherit' });
    playwright = await import('playwright');
  }

  const { chromium } = playwright;
  console.log('Launching headless Chromium (with --no-sandbox)...');
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  try {
    const page = await browser.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });

    const targetUrl = process.env.CODORQ_UI_URL || 'http://127.0.0.1:4173/app';
    console.log(`Navigating to Codorq Web UI: ${targetUrl}...`);
    await page.goto(targetUrl, { waitUntil: 'networkidle' });

    console.log('Waiting for mounted cockpit UI (.topbar / .tabbar-primary)...');
    // Wait for a selector that only renders after React mounts the loaded cockpit
    // (the static #root and the <Shell>Loading...</Shell> placeholder are intentionally
    // NOT accepted, so the smoke cannot pass on the initial Loading shell).
    await page.waitForSelector('.topbar, .tabbar-primary', { timeout: 15000 });

    // Guard against capturing the Loading/error placeholder even if markup changes.
    await page.waitForFunction(
      () => {
        const text = document.querySelector('.shell')?.textContent?.trim() || '';
        return !/^Loading\.\.\./.test(text) && !/^Failed to load config/.test(text);
      },
      { timeout: 15000 }
    );

    // Brief settling time to let logs and workspaces load fully
    await page.waitForTimeout(2000);

    const outputPath = process.env.CODORQ_UI_SCREENSHOT_PATH || 'ui-smoke-screenshot.png';
    await page.screenshot({ path: outputPath });
    console.log(`UI Smoke validation successful. Screenshot saved to: ${outputPath}`);
  } catch (error) {
    console.error('UI Smoke validation failed:', error);
    process.exit(1);
  } finally {
    await browser.close();
  }
}

run();
