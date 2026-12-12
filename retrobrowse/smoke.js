const { chromium } = require('playwright');
const { startServer } = require('./server');

async function main() {
  const [url, screenshot, orientation = 'landscape'] = process.argv.slice(2);
  if (!url || !screenshot || !['landscape', 'portrait'].includes(orientation)) {
    throw new Error('Usage: node smoke.js <url> <screenshot-path> [landscape|portrait]');
  }
  const viewport = orientation === 'portrait' ? { width: 768, height: 1024 } : { width: 1024, height: 768 };
  const executablePath = process.env.RETROBROWSE_CHROMIUM || undefined;
  const app = await startServer({ port: 0, executablePath });
  let viewer;
  try {
    viewer = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await viewer.newPage({
      viewport,
      hasTouch: true,
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 12_5_7 like Mac OS X) AppleWebKit/605.1.15 ' +
        '(KHTML, like Gecko) Version/12.1.2 Mobile/15E148 Safari/604.1',
    });
    await page.goto('http://127.0.0.1:' + app.server.address().port);
    await page.getByText('Connected', { exact: true }).waitFor();
    await page.locator('#address').fill(url);
    await page.locator('#address').press('Enter');
    await page.waitForFunction(() => {
      if (!document.getElementById('welcome').hidden) return false;
      const canvas = document.querySelector('canvas');
      const raw = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 4000; i < raw.length; i += 4000) {
        if (raw[i] !== raw[0] || raw[i + 1] !== raw[1] || raw[i + 2] !== raw[2]) return true;
      }
      return false;
    });
    await page.screenshot({ path: screenshot });
    console.log('Saved ' + viewport.width + '×' + viewport.height + ' visual smoke screenshot: ' + screenshot);
  } finally {
    if (viewer) await viewer.close();
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
