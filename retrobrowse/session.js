const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');

const keySet = new Set([
  'Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight',
  'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown',
]);
const clamp = (value, fallback, min, max) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
const maxTabs = 8;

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

function restoreUrl(value) {
  if (value === 'about:blank') return value;
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.href.length <= 4096) {
      return url.href;
    }
  } catch {}
  return null;
}

async function runSession(ws, dpr, launch, bookmarks, siteStorage) {
  let browser, context, active, viewport, frame, stream, pendingResize = false;
  let state = '', tabState = '', nextTabId = 0, activation = 0, queue = Promise.resolve(), queued = 0, closed = false;
  let dialogId = 0, pendingDialog, nextZoomPreview = 0;
  const tabs = new Map();
  let recent = [];
  const restoreEntries = [];
  let restoring = false, restorationRequested = false;
  const send = (msg) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  let checkpoint, storageTimer;
  function saveSiteStorage() {
    if (checkpoint || !context) return checkpoint;
    checkpoint = context.storageState().then(siteStorage.save).catch(() => {
      if (browser?.isConnected()) console.error('RetroBrowse could not save remote site storage.');
    }).finally(() => { checkpoint = null; });
    return checkpoint;
  }
  ws.once('close', () => { closed = true; });
  const disconnected = new Promise((resolve) => ws.once('close', resolve));

  function updateTabs() {
    if (restoring && tabs.size) return;
    const next = JSON.stringify({
      type: 'tabs', active: tabs.size ? active?.id : undefined,
      tabs: [...tabs.values()].map(({ page, id, title, restoredUrl }) => {
        const current = restoredUrl || page.url();
        return {
          id, url: restoreUrl(current),
          title: title || ((!current || current === 'about:blank') ? 'Blank page' : current.slice(0, 200)),
        };
      }),
    });
    if (next !== tabState && ws.readyState === WebSocket.OPEN) {
      ws.send(next);
      tabState = next;
    }
  }

  function activate(tab) {
    if (tab === active) return;
    active = tab;
    activation++;
    recent = recent.filter((item) => item !== tab);
    recent.push(tab);
    frame = null;
    state = '';
    updateTabs();
    tab.prepared = (tab.prepared || Promise.resolve()).then(async () => {
      if (tab !== active || tab.page.isClosed()) return;
      await tab.page.setViewportSize(viewport);
      if (tab === active) await tab.page.bringToFront();
    }).catch(() => {});
  }

  function adopt(page) {
    if (closed || tabs.size >= maxTabs) {
      page.close().catch(() => {});
      if (!closed) send({ type: 'error', message: 'You can open up to 8 tabs.' });
      return;
    }
    const tab = {
      id: ++nextTabId, page, title: '', opener: restoring ? undefined : active, fresh: !active, scale: 1, zoomChange: 0,
      navigation: 0,
    };
    tabs.set(tab.id, tab);
    tab.cdp = context.newCDPSession(page).then(async (session) => {
      const { frameTree } = await session.send('Page.getFrameTree');
      session.on('Page.frameStartedNavigating', ({ frameId }) => {
        if (frameId === frameTree.frame.id) markNavigation(tab);
      });
      await session.send('Page.enable');
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      return session;
    }).catch(() => null);
    tab.prepared = tab.cdp;
    page.opener().then((opener) => {
      if (opener) tab.opener = [...tabs.values()].find((item) => item.page === opener) || tab.opener;
    }).catch(() => {});
    page.setDefaultNavigationTimeout(10000);
    page.on('dialog', (dialog) => relayDialog(tab, dialog));
    page.on('framenavigated', (remoteFrame) => {
      if (remoteFrame === page.mainFrame()) {
        markNavigation(tab);
        tab.title = '';
        if (page.url() !== 'about:blank') tab.fresh = false;
        tab.restoredUrl = undefined;
        updateTabs();
      }
    });
    page.on('close', () => {
      tabs.delete(tab.id);
      recent = recent.filter((item) => item !== tab);
      if (closed) return;
      if (pendingDialog?.tab === tab) pendingDialog = null;
      if (tab === active) {
        const next = tab.returnTo && tabs.has(tab.returnTo.id) ? tab.returnTo : recent.at(-1);
        if (next) activate(next);
        else {
          updateTabs();
          ws.close(1000);
        }
      } else updateTabs();
    });
    if (!restoring) activate(tab);
  }

  async function restoreTabs(selected) {
    if (restorationRequested) return;
    restorationRequested = true;
    if (active.fresh && tabs.size === 1 && restoreEntries.length) {
      restoring = true;
      try {
        const restored = [active];
        while (!closed && restored.length < restoreEntries.length) {
          const page = await context.newPage();
          restored.push([...tabs.values()].find((tab) => tab.page === page));
        }
        if (closed) return;
        // Restored tabs have no opener; prefer them in the switcher's recent order.
        recent = restored.slice();
        const index = Number.isInteger(selected) && restored[selected] ? selected : 0;
        activate(restored[index]);
        await Promise.all(restored.map(async (tab, i) => {
          const url = restoreEntries[i];
          await tab.prepared;
          if (tab !== active) await tab.page.setViewportSize(viewport).catch(() => {});
          if (url === 'about:blank') return;
          tab.restoredUrl = url;
          tab.fresh = false;
          await tab.page.goto(url, { waitUntil: 'commit' }).catch(() => {});
        }));
      } finally {
        restoring = false;
        frame = null;
        state = '';
      }
    }
    updateTabs();
    send({ type: 'restored' });
  }

  function relayDialog(tab, dialog) {
    const kind = dialog.type();
    if (tab !== active || !['alert', 'confirm', 'prompt'].includes(kind) || ws.readyState !== WebSocket.OPEN) {
      return dialog.dismiss().catch(() => {});
    }
    const id = ++dialogId;
    const origin = new URL(tab.page.url()).origin;
    pendingDialog = { dialog, id, tab, parts: [], size: 0 };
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
    if (exceeded) send({ type: 'error', message: 'The dialog response is too long.' });
    const action = msg.accepted && !exceeded ?
      dialog.accept(isPrompt ? parts.join('') : undefined) : dialog.dismiss();
    action.catch(() => {});
  }

  // Page-script-free focus detection also handles cross-origin frames.
  async function reportState(tab) {
    if (tab !== active || closed || restoring) return;
    const selected = activation;
    const zoomChange = tab.zoomChange;
    const { page } = tab;
    const url = page.url();
    const [title, focused, scale] = await Promise.all([
      page.title().catch(() => ''),
      Promise.all(page.frames().map((frame) => frame.evaluate(() => {
        const editableInputs = ['text', 'search', 'url', 'tel', 'email', 'password', 'number'];
        let el = document.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
        return Boolean(document.hasFocus() && el && (
          (el.localName === 'input' && editableInputs.includes(el.type) && !el.disabled && !el.readOnly) ||
          (el.localName === 'textarea' && !el.disabled && !el.readOnly) ||
          el.isContentEditable
        ));
      }).catch(() => false))),
      page.evaluate(() => window.visualViewport?.scale || 1).catch(() => tab.scale),
    ]);
    if (activation !== selected || page.url() !== url || closed || restoring || tab.zoomChange !== zoomChange) return;
    tab.title = title.slice(0, 200);
    tab.scale = scale;
    updateTabs();
    const next = JSON.stringify({
      type: 'state', tab: tab.id, url, scale, editable: focused.some(Boolean),
      welcome: tab.fresh && url === 'about:blank',
    });
    if (next !== state && ws.readyState === WebSocket.OPEN) {
      ws.send(next);
      state = next;
    }
  }

  async function panViewport(page, layout, dx, dy) {
    return page.evaluate(({ layout, dx, dy }) => {
      const visible = window.visualViewport;
      const root = document.scrollingElement;
      if (!visible || !root) return dy;
      const startY = visible.pageTop;
      // CDP's layout offsets are measured from the scrollable area's top-left, even in RTL.
      const minX = scrollX - layout.pageX;
      const minY = scrollY - layout.pageY;
      const x = minX + Math.max(0, Math.min(root.scrollWidth - visible.width, visible.pageLeft + dx - minX));
      const y = minY + Math.max(0, Math.min(root.scrollHeight - visible.height, startY + dy - minY));
      const target = document.createElement('span');
      target.style.cssText = 'all: initial; position: absolute; left: 0; top: 0; width: 1px; height: 1px; visibility: hidden';
      const html = document.documentElement;
      const padding = getComputedStyle(html).scrollPadding;
      const resetPadding = padding !== 'auto' && padding !== '0px';
      const originalStyle = resetPadding ? html.getAttribute('style') : null;
      html.append(target);
      try {
        const { left, top } = target.getBoundingClientRect();
        target.style.left = (x - scrollX - left + (visible.width - 1) / 2) + 'px';
        target.style.top = (y - scrollY - top + (visible.height - 1) / 2) + 'px';
        if (resetPadding) html.style.cssText += ';scroll-padding:0!important';
        // Align a target outside page content so Chromium scrolls the root visual viewport.
        target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      } finally {
        target.remove();
        if (resetPadding) {
          if (originalStyle === null) html.removeAttribute('style');
          else html.setAttribute('style', originalStyle);
        }
      }
      const remaining = dy - (visible.pageTop - startY);
      return Math.abs(remaining) >= 1 && Math.sign(remaining) === Math.sign(dy) ? remaining : 0;
    }, { layout, dx, dy });
  }

  async function scrollPanel(page, options) {
    return page.evaluate(({ direction, step, jumpDocument, wheelOnMiss }) => {
      const root = document.scrollingElement;
      if (jumpDocument && root) {
        const before = scrollY;
        window.scrollBy({ top: root.scrollHeight * direction, behavior: 'instant' });
        if (scrollY !== before) return false;
      }
      const visible = window.visualViewport;
      const x = visible ? visible.offsetLeft + visible.width / 2 : innerWidth / 2;
      const y = visible ? visible.offsetTop + visible.height / 2 : innerHeight / 2;
      function hitTest(element, x, y) {
        if (!element) return null;
        const shadowHit = element.shadowRoot?.elementFromPoint(x, y);
        if (shadowHit && shadowHit !== element) return hitTest(shadowHit, x, y);
        if (element.localName !== 'iframe') return element;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const frameX = (x - rect.left) * element.offsetWidth / rect.width - element.clientLeft - parseFloat(style.paddingLeft);
        const frameY = (y - rect.top) * element.offsetHeight / rect.height - element.clientTop - parseFloat(style.paddingTop);
        const child = element.contentDocument;
        if (!child) return element.contentWindow ? false : element;
        const hit = hitTest(child.elementFromPoint(frameX, frameY), frameX, frameY);
        return hit ?? element;
      }
      const hit = hitTest(document.elementFromPoint(x, y), x, y);
      if (hit === false) return true;
      let found = false;
      for (let panel = hit; panel; panel = panel.assignedSlot || panel.parentElement ||
        panel.getRootNode().host || panel.ownerDocument.defaultView.frameElement) {
        if (panel === root || panel.scrollHeight <= panel.clientHeight) continue;
        const owner = panel.ownerDocument;
        if (panel === owner.scrollingElement) {
          const html = getComputedStyle(owner.documentElement);
          const overflow = owner.body && html.overflowX === 'visible' && html.overflowY === 'visible'
            ? getComputedStyle(owner.body).overflowY : html.overflowY;
          if (/^(hidden|clip)$/.test(overflow)) continue;
        } else if (!/^(auto|scroll|overlay)$/.test(getComputedStyle(panel).overflowY)) continue;
        found = true;
        const before = panel.scrollTop;
        panel.scrollBy({ top: step ?? panel.scrollHeight * direction, behavior: 'instant' });
        if (panel.scrollTop !== before) break;
      }
      return wheelOnMiss && !found;
    }, options);
  }

  async function pinch(tab, msg) {
    if (!Number.isFinite(msg.factor) || msg.factor <= 0) return;
    const cdp = await tab.cdp;
    if (!cdp || tab !== active || closed) return;
    const before = (await cdp.send('Page.getLayoutMetrics')).cssVisualViewport;
    const scale = clamp(before.scale * msg.factor, before.scale, 1, 4);
    const x = clamp(msg.x, viewport.width / 2, 0, viewport.width - 1);
    const y = clamp(msg.y, viewport.height / 2, 0, viewport.height - 1);
    const originX = clamp(msg.originX, x, 0, viewport.width - 1);
    const originY = clamp(msg.originY, y, 0, viewport.height - 1);
    await zoom(tab, cdp, before, scale, { originX, originY, x, y });
  }

  function clearSmartTap(tab) {
    const first = tab.smartTap;
    tab.smartTap = null;
    if (first?.target) void first.target.dispose().catch(() => {});
  }

  function markNavigation(tab) {
    tab.navigation++;
    clearSmartTap(tab);
    cancelZoomPreview(tab);
  }

  function cancelZoomPreview(tab) {
    if (!tab.zoomPreview) return;
    send({ type: 'zoom-cancel', tab: tab.id, id: tab.zoomPreview });
    tab.zoomPreview = null;
  }

  function smartTarget(page, x, y) {
    return page.evaluateHandle(({ x, y }) => {
      const view = window.visualViewport;
      x += view?.offsetLeft || 0;
      y += view?.offsetTop || 0;
      let owner = document, left = 0, scale = 1, hit;
      while (true) {
        hit = owner.elementFromPoint(x, y);
        while (hit?.shadowRoot) {
          const inner = hit.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        if (hit?.localName !== 'iframe') break;
        const child = hit.contentDocument;
        if (!child) return { hit };
        const bounds = hit.getBoundingClientRect();
        const style = getComputedStyle(hit);
        const sx = bounds.width / hit.offsetWidth, sy = bounds.height / hit.offsetHeight;
        if (!(sx > 0 && sy > 0)) return { hit };
        const insetX = hit.clientLeft + parseFloat(style.paddingLeft);
        const insetY = hit.clientTop + parseFloat(style.paddingTop);
        left += (bounds.left + insetX * sx) * scale;
        scale *= sx;
        x = (x - bounds.left) / sx - insetX;
        y = (y - bounds.top) / sy - insetY;
        if (x < 0 || y < 0 || x >= child.documentElement?.clientWidth || y >= child.documentElement?.clientHeight) return { hit };
        owner = child;
      }
      let block = null;
      for (let el = hit; el; el = el.assignedSlot || el.parentElement || el.getRootNode().host) {
        const root = el === owner.body || el === owner.documentElement;
        const hasHandler = !root && (typeof el.onclick === 'function' || typeof el.ondblclick === 'function' ||
          el.hasAttribute('onclick') || el.hasAttribute('ondblclick'));
        if (el.matches('a[href], area[href], button, input, select, textarea, label, summary, audio[controls], video[controls], ' +
          '[role~="button"], [role~="link"], [role~="checkbox"], [role~="radio"], [role~="switch"], [role~="tab"], [role~="menuitem"]') ||
          el.isContentEditable || hasHandler) return { hit, interactive: true };
        if (block || root) continue;
        const display = getComputedStyle(el).display;
        if ((display === 'inline' && !/^(img|svg|canvas|video)$/.test(el.localName)) || display === 'contents') continue;
        const bounds = el.getBoundingClientRect();
        if (bounds.width >= 32 && bounds.height >= 12) block = el;
      }
      return { hit, block, left, scale };
    }, { x, y }).catch(() => null);
  }

  async function smartZoom(tab, msg, point) {
    const { page } = tab;
    const first = tab.smartTap;
    if (!first) return;
    tab.smartTap = null;
    const samePage = () => tab === active && !closed && first.navigation === tab.navigation && first.url === page.url();
    const second = first.target && samePage() && await smartTarget(page, point.x, point.y);
    let target;
    try {
      if (second) target = await first.target.evaluate((a, b) => {
        if (a.interactive || b.interactive || !a.hit || !b.hit ||
          (a.hit !== b.hit && (!a.block || a.block !== b.block))) return null;
        const bounds = b.block?.getBoundingClientRect();
        return bounds ? {
          width: bounds.width * b.scale,
          center: b.left + (bounds.left + bounds.width / 2) * b.scale,
        } : {};
      }, second).catch(() => null);
    } finally {
      if (first.target) void first.target.dispose().catch(() => {});
      if (second) void second.dispose().catch(() => {});
    }
    if (!samePage()) return;
    const cdp = target && await tab.cdp;
    if (!samePage()) return;
    if (!cdp) return page.touchscreen.tap(point.x, point.y);
    const before = (await cdp.send('Page.getLayoutMetrics')).cssVisualViewport;
    if (!samePage()) return;
    const x = clamp(msg.x, 0, 0, viewport.width - 1);
    const y = clamp(msg.y, 0, 0, viewport.height - 1);
    const fit = target.width >= 32 ? (before.clientWidth - 24) / target.width : 0;
    const fits = fit > 1.05;
    const scale = before.scale > 1 ? 1 : fits ? Math.min(fit, 4) : 2;
    const originX = scale > 1 && fits ? target.center : x;
    const destX = scale > 1 ? viewport.width / 2 : x;
    const id = tab.zoomPreview = ++nextZoomPreview;
    send({ type: 'zoom-preview', tab: tab.id, id, x: originX, y, destX, factor: scale / before.scale });
    try {
      await zoom(tab, cdp, before, scale, { originX, originY: y, x: destX, y });
    } catch (error) {
      cancelZoomPreview(tab);
      throw error;
    }
  }

  async function zoom(tab, cdp, before, scale, { originX, originY, x, y }) {
    tab.zoomChange++;
    try {
      if (scale !== before.scale) await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: scale });
      const { cssVisualViewport: after, cssLayoutViewport: layout } = await cdp.send('Page.getLayoutMetrics');
      tab.scale = after.scale;
      if (tab !== active || closed) return;
      const dx = before.pageX + originX / before.scale - (after.pageX + x / after.scale);
      const dy = before.pageY + originY / before.scale - (after.pageY + y / after.scale);
      if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) await panViewport(tab.page, layout, dx, dy);
    } finally {
      tab.zoomChange++;
    }
  }

  async function capture() {
    while (!closed) {
      if (!restoring && !pendingResize && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 256 * 1024) {
        const tab = active;
        const selected = activation;
        await tab.prepared;
        const size = viewport;
        const zoomChange = tab.zoomChange;
        const jpeg = activation === selected && !closed && zoomChange % 2 === 0 &&
          await tab.page.screenshot({ type: 'jpeg', quality: 62, timeout: 3000 }).catch(() => null);
        if (jpeg && !closed && !restoring && activation === selected && size === viewport && !pendingResize &&
            zoomChange === tab.zoomChange && ws.readyState === WebSocket.OPEN &&
            (tab.zoomPreview || !frame || !jpeg.equals(frame))) {
          frame = jpeg;
          if (tab.zoomPreview) {
            send({ type: 'zoom-frame', tab: tab.id, id: tab.zoomPreview });
            tab.zoomPreview = null;
          }
          ws.send(jpeg);
        }
        if (!closed) await reportState(tab);
      }
      if (!closed) await delay(200);
    }
  }

  async function dispatch(msg) {
    if (msg.type === 'restore') return restoreTabs(msg.active);
    if (msg.type === 'bookmark-remove') return bookmarks.remove(msg.url);
    if (msg.type === 'tab-switch' || msg.type === 'tab-close') {
      const target = tabs.get(msg.id);
      if (!target) return;
      if (msg.type === 'tab-switch') activate(target);
      else if (tabs.size > 1) await target.page.close();
      return;
    }
    const tab = active;
    if (msg.tab !== undefined && msg.tab !== tab.id) return;
    await tab.prepared;
    if (tab !== active && msg.type !== 'resize') return;
    const { page } = msg.type === 'resize' ? active : tab;
    const point = () => ({
      x: clamp(msg.x, 0, 0, viewport.width - 1) / tab.scale,
      y: clamp(msg.y, 0, 0, viewport.height - 1) / tab.scale,
    });
    switch (msg.type) {
      case 'resize': {
        const width = Math.round(clamp(msg.width, 1024, 240, 1600));
        const height = Math.round(clamp(msg.height, 768, 120, 1600));
        if (width === viewport.width && height === viewport.height) break;
        pendingResize = true;
        try {
          viewport = { width, height };
          await page.setViewportSize(viewport);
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
      case 'bookmark-add': {
        const url = page.url();
        if (msg.url !== url || !restoreUrl(url) || url === 'about:blank') break;
        const title = await page.title().catch(() => '');
        if (!closed && tab === active && page.url() === url && !bookmarks.add(url, title)) {
          send({ type: 'error', message: 'You can save up to 100 bookmarks.' });
        }
        break;
      }
      case 'bookmark-open': {
        if (!bookmarks.has(msg.url)) break;
        let target = page;
        if (msg.newTab === true) {
          if (tabs.size >= maxTabs) {
            send({ type: 'error', message: 'You can open up to 8 tabs.' });
            return;
          }
          target = await context.newPage();
          const opened = [...tabs.values()].find((item) => item.page === target);
          if (!opened) return;
          opened.opener = undefined;
          await opened.prepared;
        }
        await target.goto(msg.url, { waitUntil: 'commit' });
        if (active.page === target) state = '';
        break;
      }
      case 'back': {
        if (tab.opener && tabs.size > 1) {
          tab.history ||= await context.newCDPSession(page);
          const { currentIndex } = await tab.history.send('Page.getNavigationHistory');
          if (currentIndex === 0) {
            if (tabs.has(tab.opener.id)) {
              tab.returnTo = tab.opener;
              await page.close();
            }
            break;
          }
        }
        await page.goBack({ waitUntil: 'commit' });
        break;
      }
      case 'forward': await page.goForward({ waitUntil: 'commit' }); break;
      case 'reload': await page.reload({ waitUntil: 'commit' }); break;
      case 'tap': {
        clearSmartTap(tab);
        const { x, y } = point();
        if (msg.button === 'middle') await page.mouse.click(x, y, { button: 'middle' });
        else if (msg.newTab === true) {
          const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
          await page.keyboard.down(modifier);
          try {
            await page.mouse.click(x, y);
          } finally {
            await page.keyboard.up(modifier);
          }
        } else {
          if (msg.smartCandidate === true) {
            const navigation = tab.navigation, url = page.url();
            const target = await smartTarget(page, x, y);
            tab.smartTap = { navigation, url, target };
            if (tab.navigation !== navigation || page.url() !== url) clearSmartTap(tab);
          }
          await page.touchscreen.tap(x, y);
        }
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
        // Wheel deltas are layout CSS pixels; the client sends distances in the zoomed image.
        await page.mouse.wheel(clamp(msg.dx, 0, -1600, 1600) / tab.scale, clamp(msg.dy, 0, -1600, 1600) / tab.scale);
        break;
      }
      case 'pinch': await pinch(tab, msg); break;
      case 'smart-zoom': await smartZoom(tab, msg, point()); break;
      case 'page-scroll': {
        if (msg.direction !== -1 && msg.direction !== 1) return;
        const jump = msg.edge === true;
        const visible = await page.evaluate(() => {
          const html = getComputedStyle(document.documentElement);
          const overflow = document.body && html.overflowX === 'visible' && html.overflowY === 'visible'
            ? getComputedStyle(document.body).overflowY : html.overflowY;
          return {
            width: window.visualViewport?.width || innerWidth,
            height: window.visualViewport?.height || innerHeight,
            scale: window.visualViewport?.scale || 1,
            documentHeight: document.scrollingElement?.scrollHeight || 0,
            locked: /^(hidden|clip)$/.test(overflow),
          };
        });
        const dy = (jump ? visible.documentHeight : Math.round(visible.height * 0.85)) * msg.direction;
        const cdp = !visible.locked && (jump || visible.scale > 1) && await tab.cdp;
        const layout = cdp && (await cdp.send('Page.getLayoutMetrics')).cssLayoutViewport;
        const remaining = layout ? await panViewport(page, layout, 0, dy) : dy;
        if (jump || visible.locked) {
          if (!layout || Math.abs(dy - remaining) < 1 || visible.documentHeight <= layout.clientHeight) {
            const wheel = await scrollPanel(page, {
              direction: msg.direction,
              step: jump ? null : dy,
              jumpDocument: jump && !visible.locked && !layout,
              wheelOnMiss: visible.locked,
            });
            if (wheel) {
              await page.mouse.move(visible.width / 2, visible.height / 2);
              await page.mouse.wheel(0, jump ? 10_000_000 * msg.direction : dy);
            }
          }
        } else if (remaining) {
          await page.mouse.move(visible.width / 2, visible.height / 2);
          await page.mouse.wheel(0, remaining);
        }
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
    await reportState(tab);
  }

  try {
    browser = await launch();
    if (closed) return;
    browser.once('disconnected', () => ws.close(1011));
    viewport = { width: 1024, height: 768 };
    context = await browser.newContext({
      viewport,
      storageState: siteStorage.initial,
      deviceScaleFactor: dpr,
      isMobile: false,
      hasTouch: true,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
        '(KHTML, like Gecko) Version/18.6 Safari/605.1.15',
      acceptDownloads: false,
    });
    storageTimer = setInterval(() => {
      if (!pendingDialog) saveSiteStorage();
    }, 2000);
    context.on('page', adopt);
    await context.newPage();
    if (closed) return;
    ws.on('message', (data, binary) => {
      if (binary) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      // A native dialog can block the page operation at the front of the queue.
      if (msg.type === 'dialog-answer') return answerDialog(msg);
      if (msg.type === 'ping') return send({ type: 'pong' });
      if (msg.type === 'restore-tab') {
        const url = restoreUrl(msg.url);
        if (url !== null && !restorationRequested && restoreEntries.length < maxTabs) restoreEntries.push(url);
        return;
      }
      const acknowledgedInput = msg.ack === true && (msg.type === 'text' || msg.type === 'key');
      // Keep a slot available for the client's single acknowledged input.
      if (queued >= (acknowledgedInput ? 49 : 48)) return;
      queued++;
      queue = queue.then(async () => {
        if (closed) return;
        try {
          await dispatch(msg);
        } catch {
          send({ type: 'error', message: 'Could not complete the action. Check the URL or try again.' });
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
    send({ type: 'error', message: 'Could not start Chromium. Check the server configuration.' });
    ws.close(1011);
  } finally {
    closed = true;
    clearInterval(storageTimer);
    if (pendingDialog) await pendingDialog.dialog.dismiss().catch(() => {});
    await checkpoint;
    await saveSiteStorage();
    if (browser) await browser.close().catch(() => {});
    await stream;
  }
}

module.exports = { runSession, restoreUrl };
