const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');

const keySet = new Set([
  'Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight',
  'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown',
]);
const clamp = (value, fallback, min, max) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;

function destination(value) {
  const text = value.trim();
  if (!text) return null;
  let url;
  if (/^https?:\/\//i.test(text)) {
    url = new URL(text);
  } else if (/^[^\s/?#]+\.[^\s/?#]+(?:[/?#].*)?$/.test(text) && !/^(?:javascript|data|file):/i.test(text)) {
    url = new URL('https://' + text);
  } else {
    url = new URL('https://www.google.com/search');
    url.searchParams.set('q', text);
  }
  if (url.username || url.password) throw new Error('Credentials in URLs are not supported');
  return url.href;
}

async function runSession(ws, dpr, launch) {
  let browser, page, viewport, frame, stream, pendingResize = false;
  let state = '', queue = Promise.resolve(), queued = 0, closed = false;
  let dialogId = 0, pendingDialog;
  const send = (msg) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const close = async () => {
    closed = true;
    if (browser) await browser.close().catch(() => {});
  };
  ws.once('close', close);
  const disconnected = new Promise((resolve) => ws.once('close', resolve));

  function relayDialog(dialog) {
    const kind = dialog.type();
    if (!['alert', 'confirm', 'prompt'].includes(kind) || ws.readyState !== WebSocket.OPEN) {
      return dialog.dismiss().catch(() => {});
    }
    const id = ++dialogId;
    const origin = new URL(page.url()).origin;
    pendingDialog = { dialog, id, parts: [], size: 0 };
    send({ type: 'dialog', id, kind, origin, message: dialog.message(), defaultValue: dialog.defaultValue() });
  }

  function answerDialog(msg) {
    if (!pendingDialog || msg.id !== pendingDialog.id) return;
    const { dialog, parts } = pendingDialog;
    const isPrompt = dialog.type() === 'prompt';
    if (typeof msg.accepted !== 'boolean') {
      if (isPrompt && typeof msg.value === 'string' && msg.value.length <= 4096) {
        pendingDialog.size += msg.value.length;
        if (pendingDialog.size <= 1024 * 1024) parts.push(msg.value);
      }
      return;
    }
    const exceeded = pendingDialog.size > 1024 * 1024;
    pendingDialog = null;
    if (exceeded) send({ type: 'error', message: 'ダイアログの入力が長すぎます。' });
    const action = msg.accepted && !exceeded ?
      dialog.accept(isPrompt ? parts.join('') : undefined) : dialog.dismiss();
    action.catch(() => {});
  }

  // Page-script-free focus detection also handles cross-origin frames.
  async function reportState() {
    const focused = await Promise.all(page.frames().map((frame) => frame.evaluate(() => {
      const editableInputs = ['text', 'search', 'url', 'tel', 'email', 'password', 'number'];
      let el = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      return Boolean(document.hasFocus() && el && (
        (el.localName === 'input' && editableInputs.includes(el.type) && !el.disabled && !el.readOnly) ||
        (el.localName === 'textarea' && !el.disabled && !el.readOnly) ||
        el.isContentEditable
      ));
    }).catch(() => false)));
    const next = JSON.stringify({ type: 'state', url: page.url(), editable: focused.some(Boolean) });
    if (next !== state && ws.readyState === WebSocket.OPEN) {
      ws.send(next);
      state = next;
    }
  }

  async function capture() {
    while (!closed) {
      if (!pendingResize && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 256 * 1024) {
        const size = viewport;
        const jpeg = await page.screenshot({ type: 'jpeg', quality: 62, timeout: 3000 }).catch(() => null);
        if (jpeg && !closed && size === viewport && !pendingResize && (!frame || !jpeg.equals(frame))) {
          frame = jpeg;
          if (ws.readyState === WebSocket.OPEN) ws.send(jpeg);
        }
        if (!closed) await reportState();
      }
      if (!closed) await delay(200);
    }
  }

  async function dispatch(msg) {
    const point = () => ({
      x: clamp(msg.x, 0, 0, viewport.width - 1),
      y: clamp(msg.y, 0, 0, viewport.height - 1),
    });
    switch (msg.type) {
      case 'resize': {
        const width = Math.round(clamp(msg.width, 1024, 240, 1600));
        const height = Math.round(clamp(msg.height, 768, 120, 1600));
        if (width === viewport.width && height === viewport.height) break;
        pendingResize = true;
        try {
          const size = { width, height };
          await page.setViewportSize(size);
          viewport = size;
          frame = null;
        } finally {
          pendingResize = false;
        }
        break;
      }
      case 'navigate': {
        const url = typeof msg.value === 'string' && msg.value.length <= 4096 && destination(msg.value);
        if (url) await page.goto(url, { waitUntil: 'commit' });
        break;
      }
      case 'back': await page.goBack({ waitUntil: 'commit' }); break;
      case 'forward': await page.goForward({ waitUntil: 'commit' }); break;
      case 'reload': await page.reload({ waitUntil: 'commit' }); break;
      case 'tap': {
        const { x, y } = point();
        await page.touchscreen.tap(x, y);
        break;
      }
      case 'longpress': {
        const { x, y } = point();
        await page.mouse.click(x, y, { button: 'right' });
        break;
      }
      case 'scroll': {
        const { x, y } = point();
        await page.mouse.move(x, y);
        await page.mouse.wheel(clamp(msg.dx, 0, -1600, 1600), clamp(msg.dy, 0, -1600, 1600));
        break;
      }
      case 'text':
        if (typeof msg.value === 'string' && msg.value.length <= 4096) await page.keyboard.insertText(msg.value);
        break;
      case 'key':
        if (keySet.has(msg.value)) await page.keyboard.press(msg.value);
        break;
      default: return;
    }
    await reportState();
  }

  try {
    browser = await launch();
    if (closed) return;
    browser.once('disconnected', () => ws.close(1011));
    viewport = { width: 1024, height: 768 };
    const chromeVersion = browser.version();
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: dpr,
      hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/' + chromeVersion + ' Safari/537.36',
      acceptDownloads: false,
    });
    page = await context.newPage();
    page.setDefaultNavigationTimeout(10000);
    page.on('dialog', relayDialog);
    page.on('popup', (popup) => popup.close().catch(() => {}));
    page.on('close', () => { if (!closed) ws.close(1011); });
    if (closed) return;
    ws.on('message', (data, binary) => {
      if (binary) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      // A native dialog can block the page operation at the front of the queue.
      if (msg.type === 'dialog-answer') return answerDialog(msg);
      const acknowledgedInput = msg.ack === true && (msg.type === 'text' || msg.type === 'key');
      // Keep a slot available for the client's single acknowledged input.
      if (queued >= (acknowledgedInput ? 49 : 48)) return;
      queued++;
      queue = queue.then(async () => {
        if (closed) return;
        try {
          await dispatch(msg);
        } catch {
          send({ type: 'error', message: '操作を完了できませんでした。URL を確認するか、もう一度お試しください。' });
        }
      }).finally(() => {
        queued--;
        if (acknowledgedInput) send({ type: 'input-ack' });
      });
    });
    // The initial resize from the client starts the stream at the right orientation.
    ws.once('message', () => {
      stream = queue.then(capture).catch(() => ws.close(1011));
    });
    send({ type: 'ready', dpr });
    await disconnected;
  } catch {
    send({ type: 'error', message: 'Chromium を起動できませんでした。サーバーの設定を確認してください。' });
    ws.close(1011);
  } finally {
    await close();
    await stream;
  }
}

module.exports = { runSession };
