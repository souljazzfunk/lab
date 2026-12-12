const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const http = require('node:http');
const { homedir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { chromium } = require('playwright');
const { WebSocket } = require('ws');
const { startServer } = require('../server');

async function until(fn, description) {
  const end = Date.now() + 10000;
  do {
    const result = fn();
    if (result) return result;
    await delay(25);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for ' + description);
}

function jpegSize(bytes) {
  assert.equal(bytes.readUInt16BE(0), 0xffd8);
  for (let i = 2; i + 8 < bytes.length; i += bytes.readUInt16BE(i + 2) + 2) {
    if ([0xffc0, 0xffc2].includes(bytes.readUInt16BE(i))) {
      return [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
    }
  }
  assert.fail('No JPEG dimensions');
}

const executablePath = process.env.RETROBROWSE_CHROMIUM || undefined;
const ios12 = 'Mozilla/5.0 (iPad; CPU OS 12_5_7 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/12.1.2 Mobile/15E148 Safari/604.1';

test('requires a password on all interfaces and rejects unauthenticated or cross-origin sockets', async (t) => {
  assert.throws(() => startServer({ host: '0.0.0.0' }), /PASSWORD is required/);
  const { server, close } = await startServer({ port: 0, password: 'test password' });
  t.after(close);
  const origin = 'http://127.0.0.1:' + server.address().port;
  const connect = (options) => new Promise((resolve, reject) => {
    const ws = new WebSocket(origin.replace('http:', 'ws:') + '/session', options);
    ws.on('error', reject);
    ws.on('open', () => { ws.terminate(); reject(new Error('Unexpected connection')); });
  });
  await assert.rejects(connect({ origin }), /401/);
  const page = await fetch(origin, { redirect: 'manual' });
  assert.equal(page.headers.get('location'), '/login');
  const login = await fetch(origin + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { referer: origin + '/login' },
    body: new URLSearchParams({ password: 'test password' }),
  });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), '/');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  await assert.rejects(connect({ origin: 'https://example.org', headers: { cookie } }), /403/);
});

test('applies a login cooldown to the peer IP even if forwarded addresses change', async (t) => {
  const { server, close } = await startServer({ port: 0, password: 'test password' });
  t.after(close);
  const origin = 'http://127.0.0.1:' + server.address().port;
  const login = (password, i) => fetch(origin + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { origin, 'x-forwarded-for': '192.0.2.' + i },
    body: new URLSearchParams({ password }),
  });
  for (let i = 1; i <= 5; i++) {
    const res = await login('wrong password', i);
    assert.equal(res.headers.get('location'), '/login?error=1');
  }
  const res = await login('test password', 6);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.match(await res.text(), /role="alert">Too many sign-in attempts/);
});

test('renews a signed login cookie after restart and rejects it after a password change', async (t) => {
  const dataDir = await mkdtemp(path.join(homedir(), '.retrobrowse-test-'));
  let app;
  t.after(async () => {
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const start = async (password, port = 0) => {
    app = await startServer({ port, password, dataDir, secureCookie: true });
    return 'http://127.0.0.1:' + app.server.address().port;
  };
  const origin = await start('test password');
  const port = app.server.address().port;
  const login = await fetch(origin + '/login', {
    method: 'POST', redirect: 'manual', headers: { origin },
    body: new URLSearchParams({ password: 'test password' }),
  });
  assert.equal(login.status, 303);
  const cookieHeader = login.headers.get('set-cookie');
  assert.match(cookieHeader, /Max-Age=31536000; Path=\/; HttpOnly; SameSite=Strict; Secure/);
  const status = (cookie) => fetch(origin + '/session-status', { headers: { cookie } });
  const cookie = cookieHeader.split(';')[0];
  await app.close();
  await start('test password', port);
  const authorized = await status(cookie);
  assert.equal(authorized.status, 204);
  assert.match(authorized.headers.get('set-cookie'), /Max-Age=31536000/);
  await app.close();
  await start('new password', port);
  const rejected = await status(cookie);
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get('set-cookie'), null);
  await app.close();
  await start('test password', port);
  const reverted = await status(cookie);
  assert.equal(reverted.status, 401);
  assert.equal(reverted.headers.get('set-cookie'), null);
});

test('resizes JPEGs and forwards navigation, taps, long press, scrolling and text over WebSocket', async (t) => {
  const events = [];
  let slowResponse;
  const fixture = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/event') {
      events.push(url.searchParams.get('value'));
      return res.writeHead(204).end();
    }
    if (url.pathname === '/slow') {
      slowResponse = res;
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><meta charset="utf-8"><style>
      body { background: #edb; height: 1800px; margin: 0; }
      #field { position: absolute; left: 30px; top: 30px; width: 180px; height: 35px; }
      #next { position: absolute; top: 85px; left: 30px; }
      #slow { position: absolute; top: 120px; left: 30px; }
    </style><input id="field"><a id="next" href="/next">Next</a><a id="slow" href="/slow">Slow</a><output></output><script>
      const field = document.querySelector('input');
      const output = document.querySelector('output');
      const report = (value) => fetch('/event?value=' + encodeURIComponent(value));
      field.addEventListener('click', () => report('clicked'));
      let slowClicks = 0;
      document.querySelector('#slow').addEventListener('click', () => {
        document.title = 'Slow click ' + ++slowClicks;
        report('slow click');
      });
      addEventListener('pageshow', () => report('loaded:' + location.pathname));
      field.addEventListener('input', () => {
        output.value = field.value;
        report(output.value);
      });
      document.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        report('long press');
      });
      document.addEventListener('scroll', () => { if (scrollY > 0) report('scrolled'); });
    </script>`);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fixture.close(resolve)));
  const app = await startServer({ port: 0, dpr: 2, executablePath });
  t.after(app.close);
  const port = app.server.address().port;
  const origin = 'http://127.0.0.1:' + port;
  const target = 'http://127.0.0.1:' + fixture.address().port;
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/session', { origin });
  t.after(() => ws.terminate());
  const messages = [];
  const frames = [];
  ws.on('message', (data, binary) => {
    if (binary) frames.push(data);
    else messages.push(JSON.parse(data));
  });
  const send = (type, fields) => ws.send(JSON.stringify({ type, ...fields }));
  const ready = await until(() => messages.find((m) => m.type === 'ready' || m.type === 'error'), 'Chromium');
  assert.equal(ready.type, 'ready', ready.message);
  assert.equal(ready.dpr, 2);
  send('resize', { width: 500, height: 400 });
  await until(() => frames.length, 'initial JPEG');
  assert.deepEqual(jpegSize(frames[0]), [1000, 800]);
  send('navigate', { value: target });
  await until(() => messages.some((m) => m.url === target + '/'), 'navigation');
  await until(() => frames.length > 1, 'updated JPEG');
  send('tap', { x: 60, y: 50 });
  await until(() => events.includes('clicked'), 'remote field click');
  await until(() => messages.some((m) => m.editable), 'editable focus');
  send('text', { value: '日本語' });
  await until(() => events.includes('日本語'), 'remote DOM text');
  send('key', { value: 'Backspace' });
  await until(() => events.includes('日本'), 'remote Backspace');
  send('longpress', { x: 240, y: 200 });
  await until(() => events.includes('long press'), 'remote contextmenu');
  send('scroll', { x: 240, y: 200, dx: 0, dy: 200 });
  await until(() => events.includes('scrolled'), 'remote scroll');
  send('navigate', { value: target + '/next' });
  await until(() => messages.some((m) => m.url === target + '/next'), 'second navigation');
  messages.length = 0;
  send('back');
  await until(() => messages.some((m) => m.url === target + '/'), 'back');
  messages.length = 0;
  send('forward');
  await until(() => messages.some((m) => m.url === target + '/next'), 'forward');
  send('resize', { width: 400, height: 500 });
  await until(() => frames.some((f) => jpegSize(f).join() === '800,1000'), 'rotated JPEG');

  async function secondTap(x, y) {
    const start = messages.length;
    send('smart-zoom', { x, y });
    send('key', { value: 'Home', ack: true });
    await until(() => messages.slice(start).some((m) => m.type === 'input-ack'), 'smart zoom processed');
    assert.ok(!messages.slice(start).some((m) => m.type === 'zoom-preview'));
    return messages.slice(start);
  }
  const nextLoads = events.filter((event) => event === 'loaded:/next').length;
  send('tap', { x: 60, y: 50, smartCandidate: true });
  await until(() => events.filter((event) => event === 'clicked').length === 2, 'first tap before reload');
  send('reload');
  await until(() => events.filter((event) => event === 'loaded:/next').length > nextLoads, 'same-URL reload');
  const afterReload = await secondTap(60, 50);
  assert.equal(events.filter((event) => event === 'clicked').length, 2);
  assert.ok(!afterReload.some((m) => m.editable));

  send('tap', { x: 45, y: 130, smartCandidate: true });
  try {
    await until(() => slowResponse && events.includes('slow click'), 'navigation pending before commit');
    const [whilePending] = await Promise.all([
      secondTap(45, 130),
      delay(150).then(() => slowResponse.writeHead(204).end()),
    ]);
    assert.equal(events.filter((event) => event === 'slow click').length, 1);
    assert.ok(!whilePending.some((m) => m.tabs?.some((tab) => tab.title === 'Slow click 2')));
  } finally {
    if (slowResponse && !slowResponse.writableEnded) slowResponse.writeHead(204).end();
  }
});

test('iPad-sized client logs in, draws the frame and sends canvas and keyboard input', async (t) => {
  const pasteBlock = '"'.repeat(4095) + '😀' + 'x';
  const layouts = [];
  const motion = [];
  let userAgent;
  const fixture = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/layout') {
      layouts.push(JSON.parse(url.searchParams.get('value')));
      return res.writeHead(204).end();
    }
    if (url.pathname === '/motion') {
      motion.push(JSON.parse(url.searchParams.get('value')));
      return res.writeHead(204).end();
    }
    if (url.pathname === '/embedded') {
      const embedded = url.searchParams.get('mode');
      res.setHeader('Content-Type', 'text/html');
      return res.end(`<!doctype html><style>iframe { position: fixed; inset: 5%; width: 90%; height: 90%; border: 12px solid; }</style>
        <script>addEventListener('message', ({ data }) => {
          fetch('/motion?value=' + encodeURIComponent(JSON.stringify(data)));
        });</script>
        <iframe ${embedded === 'cross' ? 'sandbox="allow-scripts"' : ''} src="/frame?mode=${embedded}"></iframe>`);
    }
    if (url.pathname === '/frame') {
      const embedded = url.searchParams.get('mode');
      res.setHeader('Content-Type', 'text/html');
      return res.end(`<!doctype html><div id="host"></div><script>
        const shadow = document.getElementById('host').attachShadow({ mode: 'open' });
        shadow.innerHTML = '<main style="position:fixed;inset:0;overflow:auto"><div style="height:5000px"></div></main>';
        const panel = shadow.querySelector('main');
        const report = () => parent.postMessage({ embedded: ${JSON.stringify(embedded)},
          panel: panel.scrollTop, panelBottom: panel.scrollHeight - panel.clientHeight }, '*');
        panel.addEventListener('scroll', report);
        report();
      </script>`);
    }
    if (url.pathname === '/locked') {
      const scope = url.searchParams.get('scope');
      const lock = scope === 'html' ? 'html' : 'body';
      res.setHeader('Content-Type', 'text/html');
      return res.end(`<!doctype html><style>
        ${lock} { overflow: hidden; } body { height: 6000px; }
        ${scope === 'auto' ? 'html { overflow: auto; }' : ''}
        dialog { width: 65vw; height: 65vh; overflow: ${scope === 'closed' ? 'hidden' : 'auto'}; }
      </style><dialog><div style="height:5000px"></div></dialog><script>
        const dialog = document.querySelector('dialog');
        let panel = dialog;
        if (${scope === 'closed'}) {
          const host = dialog.firstElementChild;
          host.style.height = 'auto';
          const shadow = host.attachShadow({ mode: 'closed' });
          shadow.innerHTML = '<main style="height:65vh;overflow:auto;overscroll-behavior:contain"><div style="height:5000px"></div></main>';
          panel = shadow.querySelector('main');
        }
        dialog.showModal();
        const report = () => fetch('/motion?value=' + encodeURIComponent(JSON.stringify({
          lock: ${JSON.stringify(scope)}, scale: visualViewport.scale, top: visualViewport.pageTop, scroll: scrollY,
          panel: panel.scrollTop, panelBottom: panel.scrollHeight - panel.clientHeight
        })));
        for (const target of [window, visualViewport, panel]) target.addEventListener('scroll', report);
        visualViewport.addEventListener('resize', report);
        report();
      </script>`);
    }
    userAgent = req.headers['user-agent'];
    const rtl = url.pathname === '/rtl';
    const panelOnly = url.pathname === '/panel';
    const rootStyle = rtl ? ' style="scroll-padding: 0 100px 50% 0 !important; scroll-padding-block-end: 250px !important"' : '';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html${rootStyle}><style>body { background: #008000; height: 6000px; }
      body[dir="rtl"] { width: 1100px; }
      body.panel-only { height: auto; margin: 0; }
      body.panel-only aside { left: 0; }
      input { position: absolute; top: 50px; left: 50px; }
      aside { position: fixed; inset: 0 0 0 345px; overflow: auto; overscroll-behavior: contain; }
      aside div { height: 5000px; }</style>
      <body${rtl ? ' dir="rtl"' : panelOnly ? ' class="panel-only"' : ''}>
      <input><aside${panelOnly ? '' : ' hidden'}><div></div></aside><script>
        const reportLayout = () => fetch('/layout?value=' + encodeURIComponent(JSON.stringify({
          width: innerWidth, screenWidth: screen.width, dpr: devicePixelRatio,
          touchPoints: navigator.maxTouchPoints
        })));
        reportLayout();
        window.addEventListener('resize', reportLayout);
        const panel = document.querySelector('aside');
        const reportMotion = () => fetch('/motion?value=' + encodeURIComponent(JSON.stringify({
          scale: visualViewport.scale, top: visualViewport.pageTop, left: visualViewport.pageLeft,
          scroll: scrollY, panel: panel.scrollTop, bottom: document.scrollingElement.scrollHeight - visualViewport.height,
          rtl: ${rtl}, panelOnly: ${panelOnly}, panelBottom: panel.scrollHeight - panel.clientHeight,
          padding: getComputedStyle(document.documentElement).scrollPadding
        })));
        if (${rtl || panelOnly}) reportMotion();
        window.addEventListener('scroll', reportMotion);
        visualViewport.addEventListener('resize', () => {
          panel.hidden = !${panelOnly} && visualViewport.scale === 1;
          reportMotion();
        });
        visualViewport.addEventListener('scroll', reportMotion);
        panel.addEventListener('scroll', reportMotion);
        const expected = 'テスト' + ${JSON.stringify(pasteBlock)}.repeat(50).slice(0, -1);
        const field = document.querySelector('input');
        field.addEventListener('input', () => {
          document.body.style.background = field.value === 'テスト' ? '#0000ff' :
            (field.value === expected ? '#ffff00' : '#ff0000');
        });
      </script>`);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  let app, viewer;
  t.after(async () => {
    await viewer?.close();
    await app?.close();
    await new Promise((resolve) => fixture.close(resolve));
  });
  app = await startServer({ port: 0, password: 'fixture-password', executablePath });
  viewer = await chromium.launch({ executablePath, chromiumSandbox: true });
  const page = await viewer.newPage({ viewport: { width: 1024, height: 768 }, userAgent: ios12, hasTouch: true });
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await page.getByLabel('Server password').fill('wrong-fixture-password');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: 'Incorrect password' }).waitFor();
  await page.getByLabel('Server password').fill('fixture-password');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText('Connected', { exact: true }).waitFor();
  const welcome = page.locator('#welcome');
  await welcome.waitFor();
  assert.notEqual(await welcome.evaluate((node) => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
  await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port);
  await page.locator('#address').press('Enter');
  await welcome.waitFor({ state: 'hidden' });
  await until(() => layouts.find((layout) => layout.width === 1024), 'landscape CSS viewport');
  assert.match(userAgent, /Macintosh.*Version\/\d+\.\d+ Safari\//);
  assert.deepEqual(layouts[0], { width: 1024, screenWidth: 1024, dpr: 1, touchPoints: 5 });
  await page.waitForFunction(() => document.querySelector('canvas').getContext('2d').getImageData(10, 10, 1, 1).data[1] > 100 &&
    document.querySelector('canvas').getContext('2d').getImageData(10, 10, 1, 1).data[2] < 30);
  await page.locator('canvas').tap({ position: { x: 80, y: 60 } });
  await page.getByText('Text field selected', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'typing');
  await page.evaluate(() => {
    document.getElementById('typing').addEventListener('focus', () => {
      document.body.setAttribute('data-keyboard-refocused', 'true');
    });
  });
  await page.locator('#keyboard').dispatchEvent('click');
  const keyboard = page.getByRole('button', { name: 'Keyboard' });
  assert.equal(await keyboard.getAttribute('aria-pressed'), 'true');
  assert.equal(await keyboard.textContent(), '');
  assert.equal(await keyboard.getAttribute('title'), 'Show the keyboard for website input');
  assert.equal(await page.locator('body').getAttribute('data-keyboard-refocused'), 'true');
  await page.keyboard.insertText('テスト');
  await page.waitForFunction(() => {
    const pixel = document.querySelector('canvas').getContext('2d').getImageData(10, 10, 1, 1).data;
    return pixel[2] > 200 && pixel[0] < 30 && pixel[1] < 30;
  });
  await page.keyboard.insertText(pasteBlock.repeat(50));
  await page.keyboard.press('Backspace');
  await page.waitForFunction(() => {
    const pixel = document.querySelector('canvas').getContext('2d').getImageData(10, 10, 1, 1).data;
    return pixel[0] > 200 && pixel[1] > 200 && pixel[2] < 30;
  });
  await page.setViewportSize({ width: 768, height: 1024 });
  const portrait = await until(() => layouts.find((layout) => layout.width === 768), 'portrait CSS viewport');
  assert.deepEqual(portrait, { width: 768, screenWidth: 768, dpr: 1, touchPoints: 5 });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('canvas');
    return canvas.width === 768 && canvas.height === document.getElementById('screen').clientHeight;
  });
  const screen = await page.locator('#screen').boundingBox();
  const toolbar = await page.locator('footer').boundingBox();
  assert.equal(screen.y + screen.height, toolbar.y);
  assert.equal(toolbar.y + toolbar.height, 1024);
  await page.locator('#tabs-button').click();
  const tabList = await page.locator('#tab-list').boundingBox();
  assert.ok(tabList.y + tabList.height <= toolbar.y);
  await page.locator('#tabs-button').click();

  const cdp = await page.context().newCDPSession(page);
  const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: points.map(([x, y], id) => ({ x, y, id })),
  });
  async function holdScroll(button, check, description) {
    const box = await button.boundingBox();
    const start = motion.length;
    await touch('touchStart', [[box.x + box.width / 2, box.y + box.height / 2]]);
    try {
      return await until(() => motion.slice(start).find(check), description);
    } finally {
      await touch('touchEnd', []);
    }
  }
  await touch('touchStart', [[280, 320], [380, 320]]);
  await touch('touchMove', [[230, 320], [430, 320]]);
  await page.waitForFunction(() => document.querySelector('canvas').style.transform.includes('scale(2)'));
  await touch('touchEnd', []);
  const zoomed = await until(() => motion.find((event) => event.scale > 1.9 && event.top > 100), 'remote centered zoom');

  await touch('touchStart', [[420, 320], [520, 320]]);
  await touch('touchMove', [[380, 220], [480, 220]]);
  await touch('touchEnd', []);
  const panned = await until(() => motion.slice(motion.indexOf(zoomed) + 1)
    .find((event) => event.scale > 1.9 && Math.abs(event.top - zoomed.top - 50) <= 2 &&
      Math.abs(event.left - zoomed.left - 20) <= 2), 'remote two-finger pan over a scrollable panel');
  assert.equal(panned.panel, 0);

  await touch('touchStart', [[150, 320]]);
  await touch('touchMove', [[150, 220]]);
  await touch('touchEnd', []);
  const dragged = await until(() => motion.slice(motion.indexOf(panned) + 1)
    .find((event) => event.top > panned.top), 'zoomed drag scroll');
  assert.ok(Math.abs(dragged.top - panned.top - 50) <= 2);

  const down = page.getByRole('button', { name: 'Scroll down' });
  const up = page.getByRole('button', { name: 'Scroll up' });
  const zoomedStep = Math.round(screen.height / 2 * 0.85);
  await down.tap();
  const zoomedDown = await until(() => motion.slice(motion.indexOf(dragged) + 1)
    .find((event) => Math.abs(event.top - dragged.top - zoomedStep) <= 2), 'zoomed page down');
  assert.equal(zoomedDown.panel, 0);
  await up.tap();
  await until(() => motion.slice(motion.indexOf(zoomedDown) + 1)
    .find((event) => Math.abs(event.top - dragged.top) <= 2), 'zoomed page up');

  await touch('touchStart', [[230, 320], [430, 320]]);
  await touch('touchMove', [[290, 320], [370, 320]]);
  await touch('touchEnd', []);
  const unzoomed = await until(() => motion.find((event) => event.scale === 1), 'remote return to normal scale');

  const step = Math.round(screen.height * 0.85);
  await down.tap();
  const scrolled = await until(() => motion.find((event) => event.scroll >= unzoomed.scroll + step), 'one page down');
  const bottom = await holdScroll(down, (event) => event.scale === 1 && event.top > scrolled.top && Math.abs(event.top - event.bottom) <= 1,
    'held down jumps to the document bottom');
  await up.tap();
  const oneUp = await until(() => motion.slice(motion.indexOf(bottom) + 1)
    .find((event) => event.scroll <= bottom.scroll - step), 'one page up');
  assert.ok(Math.abs(bottom.scroll - oneUp.scroll - step) <= 2);
  const upBox = await up.boundingBox();
  await page.mouse.move(upBox.x + upBox.width / 2, upBox.y + upBox.height / 2);
  await page.mouse.down();
  await until(() => motion.slice(motion.indexOf(oneUp) + 1)
    .find((event) => event.scale === 1 && event.top === 0), 'held up with a mouse jumps to the document top');
  await page.mouse.up();

  const beforeEdgeZoom = motion.length;
  await touch('touchStart', [[280, 320], [380, 320]]);
  await touch('touchMove', [[230, 320], [430, 320]]);
  await touch('touchEnd', []);
  await until(() => motion.slice(beforeEdgeZoom).find((event) => event.scale > 1.9 && event.left > 150), 'zoom for edge scrolling');
  const zoomBottom = await holdScroll(down, (event) => event.scale > 1.9 && Math.abs(event.top - event.bottom) <= 1,
    'held down jumps to the visual viewport bottom');
  assert.equal(zoomBottom.panel, 0);
  await down.tap();
  const panelScrolled = await until(() => motion.slice(motion.indexOf(zoomBottom) + 1)
    .find((event) => event.panel > 0), 'short page down reaches the panel at the document edge');
  assert.ok(Math.abs(panelScrolled.top - panelScrolled.bottom) <= 1);
  await holdScroll(up, (event) => event.scale > 1.9 && event.top === 0, 'held up jumps to the visual viewport top');

  await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port + '/rtl');
  await page.locator('#address').press('Enter');
  await until(() => motion.find((event) => event.rtl && event.scale === 1), 'RTL page load');
  await touch('touchStart', [[150, 320], [250, 320]]);
  await touch('touchMove', [[100, 320], [300, 320]]);
  await touch('touchEnd', []);
  const rtlZoom = await until(() => motion.find((event) => event.rtl && event.scale > 1.9 &&
    Math.abs(event.left - 100) <= 2 && Math.abs(event.top - 160) <= 2), 'RTL centered zoom with asymmetric root padding');
  await touch('touchStart', [[100, 320], [200, 320]]);
  await touch('touchMove', [[600, 320], [700, 320]]);
  await touch('touchEnd', []);
  const rtlPan = await until(() => motion.slice(motion.indexOf(rtlZoom) + 1)
    .find((event) => Math.abs(event.left - (rtlZoom.left - 250)) <= 2), 'RTL pan into negative origin');
  assert.equal(rtlPan.padding, '0px 100px 250px 0px');

  await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port + '/panel');
  await page.locator('#address').press('Enter');
  await until(() => motion.find((event) => event.panelOnly && event.scale === 1), 'full-screen scroll panel');
  await holdScroll(down, (event) => event.panelOnly && event.panel > 0 && event.panel === event.panelBottom,
    'held down jumps to the bottom of the full-screen panel');
  await holdScroll(up, (event) => event.panelOnly && event.panel === 0, 'held up jumps to the top of the full-screen panel');

  for (const mode of ['same', 'cross']) {
    await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port + '/embedded?mode=' + mode);
    await page.locator('#address').press('Enter');
    await until(() => motion.find((event) => event.embedded === mode && event.panel === 0), mode + '-origin frame load');
    await holdScroll(down, (event) => event.embedded === mode && event.panel > 0 && event.panel === event.panelBottom,
      'held down reaches the bottom of the ' + mode + '-origin frame panel');
  }

  for (const scope of ['html', 'body']) {
    await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port + '/locked?scope=' + scope);
    await page.locator('#address').press('Enter');
    await until(() => motion.find((event) => event.lock === scope && event.scale === 1), scope + ' scroll lock and dialog');
    const center = screen.height / 2;
    await touch('touchStart', [[334, center], [434, center]]);
    await touch('touchMove', [[284, center], [484, center]]);
    await touch('touchEnd', []);
    await until(() => motion.find((event) => event.lock === scope && event.scale > 1.9 &&
      Math.abs(event.top - center / 2) <= 2), 'zoomed scroll-locked dialog');
    await down.tap();
    const dialogStep = await until(() => motion.find((event) => event.lock === scope && event.panel > 0),
      'short down scrolls the dialog instead of the locked document');
    assert.ok(Math.abs(dialogStep.panel - zoomedStep) <= 1);
    assert.ok(Math.abs(dialogStep.top - center / 2) <= 2);
    const dialogBottom = await holdScroll(down, (event) => event.lock === scope && event.panel === event.panelBottom,
      'held down jumps to the dialog bottom instead of moving the locked document');
    const dialogTop = await holdScroll(up, (event) => event.lock === scope && event.panel === 0,
      'held up jumps to the dialog top instead of moving the locked document');
    for (const event of [dialogStep, dialogBottom, dialogTop]) {
      assert.equal(event.scroll, 0);
      assert.equal(event.top, dialogStep.top);
    }
  }
  await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port + '/locked?scope=auto');
  await page.locator('#address').press('Enter');
  await until(() => motion.find((event) => event.lock === 'auto' && event.scale === 1), 'auto viewport with a hidden body');
  const autoViewport = await holdScroll(down, (event) => event.lock === 'auto' && event.scroll > 4000,
    'held down scrolls the viewport when html, not body, controls overflow');
  assert.equal(autoViewport.panel, 0);

  await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port + '/locked?scope=closed');
  await page.locator('#address').press('Enter');
  await until(() => motion.find((event) => event.lock === 'closed'), 'locked dialog with a closed shadow root');
  await down.tap();
  const closedStep = await until(() => motion.find((event) => event.lock === 'closed' && event.panel > 0),
    'short down uses native wheel in the closed shadow root');
  assert.ok(Math.abs(closedStep.panel - step) <= 1);
  const center = screen.height / 2;
  await touch('touchStart', [[334, center], [434, center]]);
  await touch('touchMove', [[284, center], [484, center]]);
  await touch('touchEnd', []);
  const closedZoom = await until(() => motion.find((event) => event.lock === 'closed' && event.scale === 2 &&
    Math.abs(event.top - center / 2) <= 2), 'zoomed closed-shadow panel');
  await down.tap();
  const closedZoomStep = await until(() => motion.slice(motion.indexOf(closedZoom) + 1)
    .find((event) => event.lock === 'closed' && event.panel > closedZoom.panel), 'short down scrolls the zoomed closed-shadow panel');
  assert.ok(Math.abs(closedZoomStep.panel - closedZoom.panel - zoomedStep) <= 1,
    'expected a ' + zoomedStep + 'px zoomed step, got ' + (closedZoomStep.panel - closedZoom.panel) + 'px');
  const closedBottom = await holdScroll(down, (event) => event.lock === 'closed' && event.panel === event.panelBottom,
    'held down uses native wheel to reach the closed shadow panel bottom');
  assert.equal(closedBottom.scroll, 0);
});

test('double tap fits an article, falls back on blank space, and resets zoom in both viewer modes', async (t) => {
  const motion = [], clicks = [];
  const fixture = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/motion') {
      motion.push(JSON.parse(url.searchParams.get('v')));
      return res.writeHead(204).end();
    }
    if (url.pathname === '/click') {
      clicks.push(Number(url.searchParams.get('x')));
      return res.writeHead(204).end();
    }
    res.setHeader('Content-Type', 'text/html');
    if (url.pathname === '/frame-content') {
      return res.end(`<!doctype html><style>
        body { margin: 0; }
        article { position: absolute; left: 20px; top: 12px; width: 266px; height: 110px; }
        button { position: absolute; left: 40px; top: 65px; }
      </style><article><button>Frame action</button></article>
      <script>addEventListener('click', (event) => fetch('/click?x=' + event.clientX, { mode: 'no-cors' }));</script>`);
    }
    res.end(`<!doctype html><style>
      body { margin: 0; background: #cee5f5; height: 2400px; }
      article { position: absolute; left: 280px; top: 180px; width: 380px; height: 260px; background: #192e42; }
      .control { position: absolute; left: 50px; width: 40px; height: 24px; }
      aside { position: absolute; top: 490px; width: 100px; height: 40px; }
      section { position: absolute; height: 50px; }
      iframe { position: absolute; left: 675px; width: 320px; height: 140px; border: 4px solid; }
    </style><article><p><span>Reading column</span></p>
      <button class="control" style="top:90px"><span>Go</span></button>
      <div class="control" style="top:130px" role="button">Role</div>
      <div class="control" style="top:170px" ondblclick="void 0">Handler</div>
      <a class="control" style="top:210px" href="/other" onclick="event.preventDefault()">Link</a>
    </article><aside style="left:230px">First block</aside><aside style="left:332px">Second block</aside>
    <section style="top:540px;left:52px;width:920px">Wide column</section>
    <section style="top:610px;left:27px;width:970px">Nearly full-width column</section>
    <iframe style="top:100px" src="/frame-content"></iframe>
    <iframe style="top:300px" sandbox="allow-scripts" src="/frame-content"></iframe><script>
      document.body.onclick = () => {};
      document.documentElement.ondblclick = () => {};
      document.onclick = () => {};
      const view = visualViewport;
      function report() {
        fetch('/motion?v=' + encodeURIComponent(JSON.stringify({
          scale: view.scale, x: view.pageLeft, y: view.pageTop, height: innerHeight
        })));
      }
      view.addEventListener('scroll', report);
      view.addEventListener('resize', report);
      addEventListener('resize', report);
      addEventListener('click', (event) => fetch('/click?x=' + event.clientX));
      report();
    </script>`);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  let app, viewer;
  t.after(async () => {
    await viewer?.close();
    await app?.close();
    await new Promise((resolve) => fixture.close(resolve));
  });
  app = await startServer({ port: 0, executablePath });
  viewer = await chromium.launch({ executablePath, chromiumSandbox: true });
  const page = await viewer.newPage({ viewport: { width: 1024, height: 768 }, hasTouch: true, userAgent: ios12 });
  let delayZoomFrame = false, releaseZoomFrame, delayedFrames;
  await page.routeWebSocket('**/session', (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (delayZoomFrame && typeof message === 'string' && JSON.parse(message).type === 'zoom-preview') {
        delayZoomFrame = false;
        delayedFrames = [];
        releaseZoomFrame = () => {
          const frames = delayedFrames;
          delayedFrames = null;
          frames.forEach((part) => ws.send(part));
        };
      }
      if (delayedFrames && (typeof message !== 'string' || JSON.parse(message).type === 'zoom-frame')) {
        delayedFrames.push(message);
      } else {
        ws.send(message);
      }
    });
  });
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await page.getByText('Connected', { exact: true }).waitFor();
  await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port);
  await page.locator('#address').press('Enter');
  await page.waitForFunction(() => {
    const canvas = document.getElementById('frame');
    return canvas.width === 1024 && canvas.getContext('2d').getImageData(20, 20, 1, 1).data[2] > 230 &&
      canvas.getContext('2d').getImageData(350, 240, 1, 1).data[2] < 100;
  });
  const cdp = await page.context().newCDPSession(page);
  async function tap(x, y) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  async function doubleTap(x, y, check, label) {
    const start = motion.length, clickStart = clicks.length;
    await tap(x, y);
    await tap(x, y);
    await until(() => motion.slice(start).find(check), label)
      .catch((error) => assert.fail(error.message + ': ' + JSON.stringify(motion.slice(start))));
    await until(() => clicks.length > clickStart, 'initial click for ' + label);
    assert.equal(clicks.length, clickStart + 1);
  }
  await tap(72, 60);
  await until(() => clicks.includes(72), 'ordinary single tap');
  for (const [x1, x2, y] of [[350, 350, 280], [389, 360, 280], [360, 389, 280],
    [350, 350, 320], [350, 350, 360], [350, 350, 400], [323, 338, 510]]) {
    const start = clicks.length;
    await tap(x1, y);
    await tap(x2, y);
    await until(() => clicks.length >= start + 2, 'both taps at ' + [x1, x2, y].join(','));
    assert.deepEqual(clicks.slice(start).sort((a, b) => a - b), [x1, x2].sort((a, b) => a - b));
  }
  const fit = (1024 - 24) / 380;
  const remoteClickStart = clicks.length;
  delayZoomFrame = true;
  await doubleTap(350, 240, (event) => Math.abs(event.scale - fit) < 0.01 &&
    Math.abs(event.x - (470 - 512 / fit)) < 2 && Math.abs(event.y - (240 - 240 / fit)) < 2, 'fit article');
  try {
    await delay(300);
    await page.mouse.click(350, 240);
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await until(() => delayedFrames?.some(Buffer.isBuffer), 'zoomed JPEG held in transit');
    await delay(275);
    assert.equal(clicks.length, remoteClickStart + 1, 'synthetic click did not reach the site');
    assert.notEqual(await page.locator('#frame').evaluate((canvas) => canvas.style.transform), '',
      'keep the zoom preview until the zoomed JPEG can be drawn');
    assert.equal(motion.at(-1).scale > 1, true, 'the remote viewport remains zoomed');
  } finally {
    releaseZoomFrame();
  }
  await page.waitForFunction(() => {
    const canvas = document.getElementById('frame');
    const blue = canvas.getContext('2d').getImageData(500, 540, 1, 1).data[2];
    return canvas.style.transform === '' && blue < 110;
  });
  await doubleTap(350, 240, (event) => event.scale === 1, 'reset in toolbar mode');

  await page.getByRole('button', { name: 'Full-screen mode' }).tap();
  const fullScreen = await until(() => motion.at(-1)?.height === 768 && motion.at(-1), 'full screen resize');
  await page.waitForFunction(() => document.getElementById('frame').height === 768);
  await doubleTap(420, 70, (event) => event.scale === 2 && Math.abs(event.x - 164) < 2 &&
    Math.abs(event.y - (fullScreen.y + 35)) < 2, 'center fallback in overlay mode');
  await doubleTap(420, 70, (event) => event.scale === 1, 'reset in overlay mode');
  const wideFit = (1024 - 24) / 920;
  await doubleTap(420, 560, (event) => Math.abs(event.scale - wideFit) < 0.001 &&
    Math.abs(event.x - (512 - 512 / wideFit)) < 2, 'exact fit below 1.5× for a wide column');
  await doubleTap(420, 560, (event) => event.scale === 1, 'reset after wide fit');
  await doubleTap(420, 630, (event) => event.scale === 2 && Math.abs(event.x - 164) < 2,
    'tap-centered fallback instead of a barely perceptible fit');
  await doubleTap(420, 630, (event) => event.scale === 1, 'reset after nearly full-width fallback');
  const clickStart = clicks.length;
  await tap(760, 192);
  await tap(760, 192);
  await until(() => clicks.length === clickStart + 2, 'both clicks reach a same-origin iframe control');
  const frameFit = (1024 - 24) / 266;
  await doubleTap(730, 145, (event) => Math.abs(event.scale - frameFit) < 0.01 &&
    Math.abs(event.x - (832 - 512 / frameFit)) < 2, 'fit and center a same-origin iframe column');
  await doubleTap(730, 145, (event) => event.scale === 1, 'reset after same-origin iframe zoom');
  await doubleTap(730, 345, (event) => event.scale === 2 && Math.abs(event.x - 474) < 2,
    'tap-centered fallback in a cross-origin iframe');
});

test('overlay fills the viewport, navigates history, scrolls vertically, and survives reload', async (t) => {
  const positions = [], keys = [];
  const fixture = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/position') {
      positions.push(JSON.parse(url.searchParams.get('v')));
      return res.writeHead(204).end();
    }
    if (url.pathname === '/key') {
      keys.push(url.searchParams.get('v'));
      return res.writeHead(204).end();
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><style>body { margin:0; height:4000px; }</style><script>
      const report = () => fetch('/position?v=' + encodeURIComponent(JSON.stringify({
        y: scrollY, width: innerWidth, height: innerHeight, path: location.pathname
      })));
      for (const event of ['pageshow', 'resize', 'scroll']) addEventListener(event, report);
      addEventListener('keydown', (event) => {
        event.preventDefault();
        fetch('/key?v=' + encodeURIComponent(event.key));
      });
    </script>`);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  let app, viewer;
  t.after(async () => {
    await viewer?.close();
    await app?.close();
    await new Promise((resolve) => fixture.close(resolve));
  });
  app = await startServer({ port: 0, executablePath });
  viewer = await chromium.launch({ executablePath, chromiumSandbox: true });
  const page = await viewer.newPage({ viewport: { width: 1024, height: 768 }, hasTouch: true, userAgent: ios12 });
  async function assertBottomRow(width, height) {
    let lastRight = 0;
    for (const direction of ['left', 'right', 'up', 'down', 'tabs']) {
      const { x, y, width: buttonWidth, height: buttonHeight } = await page.locator('#overlay-' + direction).boundingBox();
      assert.ok(x >= lastRight);
      assert.ok(buttonWidth >= (width - 68) / 5 && buttonHeight >= 120);
      assert.equal(y + buttonHeight, height);
      lastRight = x + buttonWidth;
    }
  }
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await page.getByText('Connected', { exact: true }).waitFor();
  for (const path of ['/first', '/second']) {
    await page.locator('#address').fill('http://127.0.0.1:' + fixture.address().port + path);
    await page.locator('#address').press('Enter');
    await until(() => positions.at(-1)?.path === path, 'remote page ' + path);
  }
  await page.getByRole('button', { name: 'Full-screen mode' }).tap();
  await page.locator('#toolbar').waitFor({ state: 'hidden' });
  await until(() => positions.find((value) => value.width === 1024 && value.height === 768), 'full remote landscape viewport');
  await assertBottomRow(1024, 768);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'overlay-exit');
  const overlayTabs = page.getByRole('button', { name: 'Tabs: 1', exact: true });
  await overlayTabs.tap();
  await page.getByRole('navigation', { name: 'Open tabs' }).waitFor();
  assert.equal(await overlayTabs.getAttribute('aria-expanded'), 'true');
  await page.locator('#tab-list button[aria-pressed="true"]').tap();
  await page.locator('#tab-list').waitFor({ state: 'hidden' });
  assert.equal(await overlayTabs.getAttribute('aria-expanded'), 'false');
  await page.locator('#frame').tap();
  await page.keyboard.press('ArrowRight');
  await until(() => keys.includes('ArrowRight'), 'right arrow forwarded after tapping the canvas');
  await page.locator('#overlay-left').tap();
  await page.waitForFunction(() => document.getElementById('address').value.endsWith('/first'));
  await page.locator('#overlay-left').focus();
  await page.locator('#frame').tap();
  await page.keyboard.press('ArrowUp');
  await until(() => keys.includes('ArrowUp'), 'up arrow forwarded after leaving the overlay back button');
  await page.locator('#overlay-right').tap();
  await page.waitForFunction(() => document.getElementById('address').value.endsWith('/second'));
  await page.locator('#overlay-right').focus();
  await page.locator('#frame').click();
  await page.keyboard.press('ArrowDown');
  await until(() => keys.includes('ArrowDown'), 'down arrow forwarded after leaving the overlay forward button');
  await page.locator('#overlay-down').tap();
  await until(() => positions.find((value) => value.y === Math.round(768 * 0.85)), 'vertical step down');
  await page.locator('#overlay-up').tap();
  await until(() => positions.at(-1).y === 0, 'vertical step up');

  const cdp = await page.context().newCDPSession(page);
  for (const [side, edge] of [['down', 4000 - 768], ['up', 0]]) {
    const box = await page.locator('#overlay-' + side).boundingBox();
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    });
    try {
      await until(() => positions.at(-1).y === edge, 'vertical jump ' + side);
    } finally {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
  }
  await page.setViewportSize({ width: 768, height: 1024 });
  await until(() => positions.find((value) => value.width === 768 && value.height === 1024), 'full remote portrait viewport');
  await assertBottomRow(768, 1024);
  await page.reload();
  await page.locator('#overlay-controls').waitFor();
  await page.locator('#toolbar').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Show toolbar' }).tap();
  await page.locator('#toolbar').waitFor();
  await until(() => positions.at(-1).width === 768 && positions.at(-1).height < 1024, 'remote viewport restored below toolbar');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'overlay-enter');
  await page.locator('#frame').click();
  await page.keyboard.press('ArrowLeft');
  await until(() => keys.includes('ArrowLeft'), 'left arrow forwarded after clicking the canvas');
});

test('automatically reconnects after server restart, restores both tabs, and redirects on authentication failure', async (t) => {
  const dataDir = await mkdtemp(path.join(homedir(), '.retrobrowse-test-'));
  const firstTabWidths = [];
  const siteCookies = [], siteStorageValues = [];
  const fixture = http.createServer((req, res) => {
    if (req.url.startsWith('/viewport?')) {
      const { searchParams } = new URL(req.url, 'http://localhost');
      firstTabWidths.push(Number(searchParams.get('width')));
      siteStorageValues.push(searchParams.get('stored'));
      return res.writeHead(204).end();
    }
    if (req.url === '/') {
      siteCookies.push(req.headers.cookie || '');
      if (siteCookies.length === 1) res.setHeader('Set-Cookie', 'site_session=kept; HttpOnly; Path=/');
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(req.url === '/second'
      ? '<title>Second tab</title><style>body { background: #008000; }</style>' +
        '<a href="/oversized#' + 'x'.repeat(4096) + '" target="_blank">Oversized tab</a>'
      : '<title>First tab</title><style>body { background: #ff0000; }</style>' +
        '<a href="/second" target="_blank">Second tab</a>' +
        (req.url === '/' ? '<script>fetch("/viewport?width=" + innerWidth + "&stored=" + localStorage.getItem("site"));' +
          'localStorage.setItem("site", "kept");</script>' : ''));
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  let app, viewer;
  t.after(async () => {
    await viewer?.close();
    await app?.close();
    await new Promise((resolve) => fixture.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  app = await startServer({ port: 0, password: 'test password', dataDir, executablePath });
  const port = app.server.address().port;
  const target = 'http://127.0.0.1:' + fixture.address().port;
  viewer = await chromium.launch({ executablePath, chromiumSandbox: true });
  const context = await viewer.newContext({ viewport: { width: 768, height: 1024 }, userAgent: ios12, hasTouch: true });
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:' + port);
  await page.getByLabel('Server password').fill('test password');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText('Connected', { exact: true }).waitFor();
  const address = page.locator('#address');
  await address.fill(target);
  await address.press('Enter');
  await page.waitForFunction(() => document.querySelector('#address').value.endsWith('/'));
  await page.waitForFunction(() => {
    const pixel = document.querySelector('canvas').getContext('2d').getImageData(100, 100, 1, 1).data;
    return pixel[0] > 200 && pixel[1] < 30 && pixel[2] < 30;
  });
  await page.locator('canvas').tap({ position: { x: 36, y: 17 } });
  const tabs = page.getByRole('button', { name: 'Tabs: 2', exact: true });
  await tabs.waitFor();
  await page.waitForFunction((url) => document.querySelector('#address').value === url, target + '/second');
  await page.waitForFunction(() => document.querySelector('canvas').getContext('2d')
    .getImageData(100, 100, 1, 1).data[1] > 100);
  await page.locator('canvas').tap({ position: { x: 36, y: 17 } });
  const threeTabs = page.getByRole('button', { name: 'Tabs: 3', exact: true });
  await threeTabs.waitFor();
  await page.waitForFunction(() => document.querySelector('#address').value.length > 4096);
  await threeTabs.click();
  await page.getByRole('button', { name: 'Second tab', exact: true }).click();
  await page.waitForFunction((url) => document.querySelector('#address').value === url, target + '/second');
  await page.evaluate(() => { window.restartMarker = true; });

  assert.deepEqual(firstTabWidths, [768]);
  await app.close();
  await page.getByText('Reconnecting…', { exact: true }).waitFor();
  app = await startServer({ port, password: 'test password', dataDir, executablePath });
  await page.getByText('Connected', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.restartMarker), true, 'must not reload the viewer');
  await tabs.waitFor();
  await page.waitForFunction((url) => document.querySelector('#address').value === url, target + '/second');
  await page.waitForFunction(() => {
    const pixel = document.querySelector('canvas').getContext('2d').getImageData(100, 100, 1, 1).data;
    return pixel[0] < 30 && pixel[1] > 100 && pixel[2] < 30;
  });
  await until(() => firstTabWidths.length === 2, 'restored background tab initial viewport');
  assert.deepEqual(firstTabWidths, [768, 768]);
  assert.deepEqual(siteCookies, ['', 'site_session=kept']);
  assert.deepEqual(siteStorageValues, ['null', 'kept']);

  const otherViewer = await context.newPage();
  await otherViewer.goto('http://127.0.0.1:' + port);
  await otherViewer.waitForFunction((url) => document.querySelector('#address').value === url, target + '/second');
  await otherViewer.getByRole('button', { name: 'Tabs: 2', exact: true }).click();
  await otherViewer.getByRole('button', { name: target + '/', exact: true }).click();
  await otherViewer.waitForFunction((url) => document.querySelector('#address').value === url, target + '/');
  await otherViewer.close();

  await page.reload();
  await page.waitForFunction((url) => document.querySelector('#address').value === url, target + '/second');
  await tabs.click();
  await page.getByRole('button', { name: target + '/', exact: true }).click();
  await page.waitForFunction((url) => document.querySelector('#address').value === url, target + '/');

  await app.close();
  app = await startServer({ port, password: 'new password', dataDir, executablePath });
  await page.getByLabel('Server password').waitFor();
  assert.equal(new URL(page.url()).pathname, '/login');
});

test('toggles shared bookmarks, opens them in either tab, and retains them after restart', async (t) => {
  const dataDir = await mkdtemp(path.join(homedir(), '.retrobrowse-test-'));
  const fixture = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<title>ブックマークのテスト</title>');
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  let app, viewer;
  t.after(async () => {
    await viewer?.close();
    await app?.close();
    await new Promise((resolve) => fixture.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const options = { password: 'bookmark password', dataDir, executablePath };
  app = await startServer({ ...options, port: 0 });
  const port = app.server.address().port;
  const origin = 'http://127.0.0.1:' + port;
  const target = 'http://127.0.0.1:' + fixture.address().port + '/';
  viewer = await chromium.launch({ executablePath, chromiumSandbox: true });
  const context = await viewer.newContext({ viewport: { width: 1024, height: 768 } });
  const first = await context.newPage();
  await first.goto(origin);
  await first.getByLabel('Server password').fill(options.password);
  await first.getByRole('button', { name: 'Connect', exact: true }).click();
  await first.getByText('Connected', { exact: true }).waitFor();
  const second = await context.newPage();
  await second.goto(origin);
  await second.getByText('Connected', { exact: true }).waitFor();
  await second.locator('#address').focus();
  await second.getByText('No bookmarks yet.').waitFor();
  const address = first.locator('#address');
  await address.fill(target);
  await address.press('Enter');
  const star = first.locator('#bookmark-toggle');
  await first.waitForFunction(() => !document.getElementById('bookmark-toggle').disabled);
  await first.locator('#tabs-button').click();
  await first.locator('#tab-list').getByRole('button', { name: 'ブックマークのテスト', exact: true }).waitFor();
  await first.locator('#tabs-button').click();
  await star.click();
  await first.locator('#bookmark-toggle[aria-pressed="true"]').waitFor();
  const entry = (page) => page.locator('#bookmark-list button').filter({ hasText: target });
  await entry(second).click();
  await second.waitForFunction((url) => document.querySelector('#address').value === url, target);
  assert.equal(await second.locator('#tabs-button').getAttribute('aria-label'), 'Tabs: 1');
  await second.locator('#address').fill('');
  assert.equal(await second.locator('#address').inputValue(), '');
  await entry(second).click();
  await second.waitForFunction((url) => document.querySelector('#address').value === url, target);

  await app.close();
  app = await startServer({ ...options, port });
  await first.getByText('Connected', { exact: true }).waitFor();
  await first.locator('#bookmark-toggle[aria-pressed="true"]').waitFor();
  assert.equal(await first.locator('#bookmarks-panel').isHidden(), true);
  await first.locator('#bookmarks-button').click();
  await first.getByRole('button', { name: 'Open ブックマークのテスト in a new tab' }).click();
  await first.getByRole('button', { name: 'Tabs: 2', exact: true }).waitFor();
  await first.locator('#bookmark-toggle[aria-pressed="true"]').waitFor();
  await star.click();
  await first.locator('#bookmark-toggle[aria-pressed="false"]').waitFor();
  await second.getByText('Connected', { exact: true }).waitFor();
  await second.locator('#bookmarks-button').click();
  await second.getByText('No bookmarks yet.').waitFor();
  await star.click();
  await first.locator('#bookmark-toggle[aria-pressed="true"]').waitFor();
  await first.locator('#bookmarks-button').click();
  await first.getByRole('button', { name: 'Remove bookmark: ブックマークのテスト' }).click();
  await first.getByText('No bookmarks yet.').waitFor();
});

test('relays native dialogs to the viewer and returns accept, cancel and prompt text to the remote site', async (t) => {
  const answers = [];
  const fixture = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/answer') {
      answers.push(JSON.parse(url.searchParams.get('value')));
      return res.writeHead(204).end();
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><style>body { background: #008000; }
      button { position: absolute; top: 50px; left: 50px; width: 100px; height: 40px; }</style>
      <button>Dialog</button><script>
        const steps = [
          () => { alert('Notice'); return 'alert returned'; },
          () => confirm('Continue?'),
          () => confirm('Cancel?'),
          () => prompt('Name?', 'Initial value'),
          () => prompt('Dismiss?', 'Unused value')
        ];
        document.querySelector('button').onclick = () => {
          const result = steps.shift()();
          fetch('/answer?value=' + encodeURIComponent(JSON.stringify(result)));
        };
      </script>`);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fixture.close(resolve)));
  const app = await startServer({ port: 0, executablePath });
  t.after(app.close);
  const viewer = await chromium.launch({ executablePath, chromiumSandbox: true });
  t.after(() => viewer.close());
  const page = await viewer.newPage();
  const fixtureOrigin = 'http://127.0.0.1:' + fixture.address().port;
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await page.getByText('Connected', { exact: true }).waitFor();
  await page.locator('#address').fill(fixtureOrigin + '/path?query=private');
  await page.locator('#address').press('Enter');
  await page.waitForFunction(() => {
    const pixel = document.querySelector('canvas').getContext('2d').getImageData(10, 10, 1, 1).data;
    return pixel[0] < 30 && pixel[1] > 100 && pixel[2] < 30;
  });
  const steps = [
    ['Notice', null, true], ['Continue?', null, true], ['Cancel?', null, false],
    ['Name?', 'Initial value', true], ['Dismiss?', 'Unused value', false],
  ];
  const dialog = page.getByRole('dialog', { name: 'Message from website' });
  const reply = dialog.getByRole('textbox');
  for (const [i, [message, initial, accept]] of steps.entries()) {
    await page.locator('canvas').click({ position: { x: 80, y: 60 } });
    await dialog.getByText(message, { exact: true }).waitFor();
    assert.equal(await dialog.locator('#dialog-origin').textContent(), fixtureOrigin);
    assert.equal(await reply.isVisible(), initial !== null);
    assert.equal(await dialog.getByRole('button', { name: 'Cancel' }).isVisible(), i !== 0);
    if (initial !== null) {
      assert.equal(await reply.inputValue(), initial);
      if (accept) await reply.fill('日本語の回答');
    }
    if (initial !== null && !accept) {
      const imeKeys = [{ isComposing: true }, { keyCode: 229 }, {}];
      for (const key of imeKeys) {
        if (!Object.keys(key).length) await reply.dispatchEvent('compositionstart');
        await reply.dispatchEvent('keydown', { key: 'Escape', ...key });
        assert.equal(await dialog.isVisible(), true, 'IME Escape does not dismiss the prompt');
      }
      await reply.dispatchEvent('compositionend');
      await reply.press('Escape');
    } else {
      await dialog.getByRole('button', { name: accept ? 'OK' : 'Cancel' }).click();
    }
    await until(() => answers.length > i, 'remote modal answer ' + i);
  }
  assert.deepEqual(answers, ['alert returned', true, false, '日本語の回答', null]);
});

test('opens target-blank, window.open, and modified links in tabs that can be switched and closed', async (t) => {
  let modifiedLoads = 0;
  const fixture = http.createServer((req, res) => {
    if (req.url === '/modified') modifiedLoads++;
    const routes = {
      '/': ['Opener', '#800000',
        '<a href="/blank" target="_blank">target blank</a>' +
        '<button onclick="window.open(\'/popup\')">window.open</button><a href="/modified">modified click</a>' +
        '<button id="write">Write a blank popup</button><script>' +
        'document.getElementById("write").onclick = () => {' +
        'const popup = window.open(); popup.document.write(' +
        '`<title>Written popup</title><body style="background:#008080">Written content</body>`);' +
        'popup.document.close(); };' +
        '</script>'],
      '/blank': ['Blank link', '#008000', '<p>First new tab</p>'],
      '/popup': ['Script popup', '#000080', '<a href="/inside">Open in same tab</a>'],
      '/inside': ['Popup history', '#800080', '<p>Popup history</p>'],
      '/modified': ['Modified link', '#808000', '<button onclick="window.close()">Close this tab</button>'],
    };
    const [title, background, body] = routes[req.url] || routes['/'];
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>${title}</title>
      <style>body { background: ${background}; } main { position: absolute; top: 50px; left: 50px; }
      main > * { display: block; width: 180px; height: 40px; box-sizing: border-box; }</style>
      <main>${body}</main>`);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fixture.close(resolve)));
  const app = await startServer({ port: 0, executablePath });
  t.after(app.close);
  const viewer = await chromium.launch({ executablePath, chromiumSandbox: true });
  t.after(() => viewer.close());
  const page = await viewer.newPage({ viewport: { width: 1024, height: 768 }, userAgent: ios12, hasTouch: true });
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await page.getByText('Connected', { exact: true }).waitFor();
  const url = 'http://127.0.0.1:' + fixture.address().port;
  const address = page.locator('#address');
  const active = (path) => page.waitForFunction((value) => document.getElementById('address').value === value, url + path);
  const color = (expected) => page.waitForFunction((rgb) => {
    const pixel = document.querySelector('canvas').getContext('2d').getImageData(10, 10, 1, 1).data;
    return rgb.every((value, index) => Math.abs(pixel[index] - value) < 20) && pixel[3] === 255;
  }, expected);
  const tabs = (count) => page.getByRole('button', { name: 'Tabs: ' + count, exact: true });
  const remote = page.locator('canvas');
  await address.fill(url);
  await address.press('Enter');
  await color([128, 0, 0]);
  await remote.tap({ position: { x: 80, y: 58 } });
  await active('/blank');
  await color([0, 128, 0]);
  await tabs(2).click();
  await page.getByRole('button', { name: 'Opener', exact: true }).click();
  await active('/');
  await color([128, 0, 0]);
  await remote.tap({ position: { x: 80, y: 101 } });
  await active('/popup');
  await color([0, 0, 128]);
  await tabs(3).click();
  await page.getByRole('button', { name: 'Blank link', exact: true }).click();
  await active('/blank');
  await color([0, 128, 0]);
  await tabs(3).click();
  await page.getByRole('button', { name: 'Close tab: Blank link', exact: true }).click();
  await active('/popup');
  await color([0, 0, 128]);
  await remote.tap({ position: { x: 80, y: 58 } });
  await active('/inside');
  await page.getByRole('button', { name: 'Back' }).click();
  await active('/popup');
  await page.getByRole('button', { name: 'Back' }).click();
  await active('/');
  await tabs(1).waitFor();
  await color([128, 0, 0]);
  await remote.tap({ position: { x: 80, y: 180 } });
  await color([0, 128, 128]);
  assert.equal(await address.inputValue(), '');
  await page.locator('#welcome').waitFor({ state: 'hidden' });
  await tabs(2).click();
  await page.getByRole('button', { name: 'Close tab: Written popup', exact: true }).click();
  await active('/');
  await color([128, 0, 0]);
  await page.waitForTimeout(550);
  await remote.click({ position: { x: 80, y: 140 }, button: 'middle' });
  await active('/modified');
  await color([128, 128, 0]);
  await page.getByRole('button', { name: 'Back' }).click();
  await active('/');
  await color([128, 0, 0]);
  await remote.click({ position: { x: 80, y: 140 }, modifiers: ['Control'] });
  await active('/modified');
  await tabs(2).click();
  await page.getByRole('button', { name: 'Opener', exact: true }).click();
  await active('/');
  await color([128, 0, 0]);
  await remote.tap({ position: { x: 80, y: 58 } });
  await active('/blank');
  await tabs(3).click();
  await page.getByRole('button', { name: 'Modified link', exact: true }).click();
  await active('/modified');
  await tabs(3).click();
  await page.getByRole('button', { name: 'Close tab: Opener', exact: true }).click();
  await tabs(2).waitFor();
  const loadsBeforeBack = modifiedLoads;
  await page.getByRole('button', { name: 'Back' }).click();
  await page.getByRole('button', { name: 'Reload' }).click();
  await until(() => modifiedLoads > loadsBeforeBack, 'reload of the still-open popup');
  await active('/modified');
  await tabs(2).waitFor();
  await tabs(2).click();
  await page.getByRole('button', { name: 'Close tab: Blank link', exact: true }).click();
  await tabs(1).waitFor();
  await color([128, 128, 0]);
  await remote.tap({ position: { x: 80, y: 58 } });
  await page.locator('#welcome').waitFor();
  assert.equal(await address.inputValue(), '');
});
