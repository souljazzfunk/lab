(function () {
  'use strict';

  var address = document.getElementById('address');
  var screen = document.getElementById('screen');
  var canvas = document.getElementById('frame');
  var context = canvas.getContext('2d');
  var typing = document.getElementById('typing');
  var keyboard = document.getElementById('keyboard');
  var toolbar = document.getElementById('toolbar');
  var overlay = document.getElementById('overlay-controls');
  var overlayEnter = document.getElementById('overlay-enter');
  var overlayExit = document.getElementById('overlay-exit');
  var reconnect = document.getElementById('reconnect');
  var welcome = document.getElementById('welcome');
  var status = document.getElementById('status');
  var tabsButton = document.getElementById('tabs-button');
  var overlayTabs = document.getElementById('overlay-tabs');
  var tabCount = document.getElementById('tab-count');
  var overlayTabCount = document.getElementById('overlay-tab-count');
  var tabList = document.getElementById('tab-list');
  var bookmarkToggle = document.getElementById('bookmark-toggle');
  var bookmarksButton = document.getElementById('bookmarks-button');
  var bookmarksPanel = document.getElementById('bookmarks-panel');
  var bookmarksEmpty = document.getElementById('bookmarks-empty');
  var bookmarkList = document.getElementById('bookmark-list');
  var dialogShade = document.getElementById('dialog-shade');
  var dialogForm = document.getElementById('site-dialog');
  var dialogOrigin = document.getElementById('dialog-origin');
  var dialogMessage = document.getElementById('dialog-message');
  var dialogValue = document.getElementById('dialog-value');
  var dialogCancel = document.getElementById('dialog-cancel');
  var dialogOK = document.getElementById('dialog-ok');
  var currentDialog, dialogFocus, dialogComposing = false;
  var bookmarks = [], currentUrl = '';
  var activeTab;
  var socket, ready, dpr, frameWidth, frameHeight, pendingFrame, decoding, generation = 0;
  var request, retryTimer, connectTimer, pingTimer, retryDelay = 500, authRequired = false;
  var restoring, latestTabs, latestState, savedTabs;
  var storageKey = 'retrobrowse.tabs';
  var resizeTimer, gesture, pressTimer, composing = false, editable = false, lastTouch = 0;
  var scrollTimer;
  var pageScale = 1;
  var lastTap, zoomPreview;
  var inputQueue = [], inputInFlight = false;
  var caretMarker = '\u200b';
  var keys = [
    'Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight',
    'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'
  ];
  var legacyKeys = {
    8: 'Backspace', 9: 'Tab', 13: 'Enter', 27: 'Escape', 33: 'PageUp', 34: 'PageDown',
    35: 'End', 36: 'Home', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown',
    46: 'Delete'
  };

  function readTabs(storage) {
    try {
      var saved = JSON.parse(window[storage].getItem(storageKey));
      if (saved && Array.isArray(saved.urls) && saved.urls.length && saved.urls.length <= 8 &&
          saved.urls.every(function (url) { return typeof url === 'string' && url.length <= 4096; })) {
        return saved;
      }
    } catch (error) {}
  }

  savedTabs = readTabs('sessionStorage') || readTabs('localStorage');

  function send(type, data) {
    if (!ready || socket.readyState !== 1) return;
    data = data || {};
    data.type = type;
    socket.send(JSON.stringify(data));
  }

  function flushInput() {
    while (ready && !inputInFlight && inputQueue.length) {
      var input = inputQueue.shift();
      inputInFlight = input.type === 'text' || input.type === 'key';
      if (inputInFlight) input.data.ack = true;
      send(input.type, input.data);
    }
  }

  function queueInput(type, data) {
    if (!ready || restoring) return;
    data = data || {};
    if (type !== 'tab-switch' && type !== 'tab-close') data.tab = activeTab;
    inputQueue.push({ type: type, data: data });
    flushInput();
  }

  function eachTextChunk(value, callback) {
    for (var start = 0; start < value.length;) {
      // 4096 UTF-16 units fit the server limits even with JSON escaping.
      var end = Math.min(start + 4096, value.length);
      var last = value.charCodeAt(end - 1);
      if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
      callback(value.slice(start, end));
      start = end;
    }
  }

  function showDialog(msg) {
    currentDialog = msg;
    dialogFocus = document.activeElement;
    showTabs(false);
    showBookmarks(false);
    dialogOrigin.textContent = !msg.origin || msg.origin === 'null' ? 'Unknown source' : msg.origin;
    dialogMessage.textContent = msg.message;
    dialogValue.hidden = msg.kind !== 'prompt';
    dialogValue.value = msg.defaultValue || '';
    dialogCancel.hidden = msg.kind === 'alert';
    dialogShade.hidden = false;
    (dialogValue.hidden ? dialogOK : dialogValue).focus();
    if (!dialogValue.hidden) dialogValue.select();
  }

  function hideDialog() {
    dialogShade.hidden = true;
    currentDialog = null;
    dialogComposing = false;
    dialogValue.value = '';
    if (dialogFocus) dialogFocus.focus();
    dialogFocus = null;
  }

  function answerDialog(accepted) {
    if (!currentDialog) return;
    var msg = currentDialog;
    if (accepted && msg.kind === 'prompt') {
      eachTextChunk(dialogValue.value, function (part) {
        send('dialog-answer', { id: msg.id, value: part });
      });
    }
    send('dialog-answer', { id: msg.id, accepted: accepted });
    hideDialog();
  }

  function resize() {
    lastTap = null;
    document.body.style.height = window.innerHeight + 'px';
    send('resize', { width: screen.clientWidth, height: screen.clientHeight });
  }

  function scheduleResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resize, 120);
  }

  function resetTyping() {
    typing.value = caretMarker;
    typing.setSelectionRange(1, 1);
  }

  function openKeyboard() {
    if (document.activeElement === typing) return;
    resetTyping();
    typing.focus();
  }

  function applyState(state) {
    var showWelcome = state.welcome && welcome.hidden;
    welcome.hidden = !state.welcome;
    if (currentUrl !== state.url) clearZoomPreview();
    currentUrl = state.url;
    pageScale = state.scale || 1;
    updateBookmarkToggle();
    if (showWelcome && !toolbar.hidden && !currentDialog && bookmarks.length && latestTabs && latestTabs.tabs.some(function (tab) {
      return tab.id === activeTab && tab.url === 'about:blank';
    })) showBookmarks(true);
    if (document.activeElement !== address) {
      address.value = state.url === 'about:blank' ? '' : state.url;
    }
    if (editable !== state.editable) {
      editable = state.editable;
      keyboard.setAttribute('aria-pressed', String(editable));
      if (editable && !currentDialog && document.activeElement !== address) openKeyboard();
      if (!editable && document.activeElement === typing) typing.blur();
      status.textContent = editable ? 'Text field selected — tap the keyboard icon if the keyboard does not appear.' : 'Connected';
    }
  }

  function showTabs(open) {
    if (open) showBookmarks(false);
    tabList.hidden = !open;
    tabsButton.setAttribute('aria-expanded', String(open));
    overlayTabs.setAttribute('aria-expanded', String(open));
  }

  function updateTabButtons(count, disabled) {
    tabsButton.disabled = overlayTabs.disabled = disabled;
    tabsButton.setAttribute('aria-label', 'Tabs: ' + count);
    overlayTabs.setAttribute('aria-label', 'Tabs: ' + count);
    tabCount.textContent = overlayTabCount.textContent = count;
  }

  function showBookmarks(open) {
    if (open) showTabs(false);
    bookmarksPanel.hidden = !open;
    bookmarksButton.setAttribute('aria-expanded', String(open));
  }

  function updateBookmarkToggle() {
    var saved = bookmarks.some(function (bookmark) { return bookmark.url === currentUrl; });
    bookmarkToggle.disabled = !ready || restoring || !/^https?:\/\//i.test(currentUrl) || currentUrl.length > 4096;
    bookmarkToggle.setAttribute('aria-pressed', String(saved));
  }

  function bookmarkButton(label, action) {
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', action);
    return button;
  }

  function renderBookmarks(entries) {
    bookmarks = entries;
    updateBookmarkToggle();
    bookmarksEmpty.hidden = bookmarks.length > 0;
    bookmarkList.textContent = '';
    bookmarks.forEach(function (bookmark) {
      var row = document.createElement('div');
      row.className = 'tab-row';
      var label = bookmark.title || bookmark.url;
      function open(newTab) {
        if (document.activeElement === address) address.blur();
        queueInput('bookmark-open', { url: bookmark.url, newTab: newTab });
        showBookmarks(false);
      }
      var select = bookmarkButton('', function () { open(false); });
      var title = document.createElement('span');
      title.className = 'bookmark-label';
      title.textContent = label;
      select.appendChild(title);
      if (label !== bookmark.url) {
        var url = document.createElement('span');
        url.className = 'bookmark-label bookmark-url';
        url.textContent = bookmark.url;
        select.appendChild(url);
      }
      var newTab = bookmarkButton('＋', function () { open(true); });
      newTab.setAttribute('aria-label', 'Open ' + label + ' in a new tab');
      var remove = bookmarkButton('×', function () { queueInput('bookmark-remove', { url: bookmark.url }); });
      remove.setAttribute('aria-label', 'Remove bookmark: ' + label);
      row.appendChild(select);
      row.appendChild(newTab);
      row.appendChild(remove);
      bookmarkList.appendChild(row);
    });
  }

  function saveTabs(message) {
    var selected = 0;
    var urls = [];
    message.tabs.forEach(function (tab) {
      if (typeof tab.url !== 'string') return;
      if (tab.id === message.active) selected = urls.length;
      urls.push(tab.url);
    });
    savedTabs = urls.length ? { urls: urls, active: selected } : null;
    var snapshot = savedTabs && JSON.stringify(savedTabs);
    ['sessionStorage', 'localStorage'].forEach(function (storage) {
      try {
        if (snapshot) window[storage].setItem(storageKey, snapshot);
        else window[storage].removeItem(storageKey);
      } catch (error) {}
    });
  }

  function applyTabs(message) {
    if (activeTab !== message.active) {
      activeTab = message.active;
      pageScale = 1;
      currentUrl = '';
      updateBookmarkToggle();
      generation++;
      pendingFrame = null;
      frameWidth = 0;
      stopGesture();
      clearTapGesture();
      stopPageScroll();
      welcome.hidden = true;
      context.clearRect(0, 0, canvas.width, canvas.height);
      if (document.activeElement !== address) address.value = '';
      if (document.activeElement === typing) typing.blur();
      editable = false;
      keyboard.setAttribute('aria-pressed', 'false');
      if (ready && !restoring) status.textContent = 'Connected';
    }
    updateTabButtons(message.tabs.length, restoring || !message.tabs.length);
    tabList.textContent = '';
    message.tabs.forEach(function (tab) {
      var row = document.createElement('div');
      row.className = 'tab-row';
      var select = document.createElement('button');
      select.type = 'button';
      select.textContent = tab.title;
      select.setAttribute('aria-pressed', String(tab.id === activeTab));
      select.addEventListener('click', function () {
        queueInput('tab-switch', { id: tab.id });
        showTabs(false);
      });
      var close = document.createElement('button');
      close.type = 'button';
      close.textContent = '×';
      close.setAttribute('aria-label', 'Close tab: ' + tab.title);
      close.disabled = message.tabs.length === 1;
      close.addEventListener('click', function () {
        queueInput('tab-close', { id: tab.id });
        showTabs(false);
      });
      row.appendChild(select);
      row.appendChild(close);
      tabList.appendChild(row);
    });
  }

  function draw() {
    if (!pendingFrame || decoding) return;
    decoding = true;
    var current = generation;
    var preview = pendingFrame.preview;
    var image = new Image();
    var url = URL.createObjectURL(pendingFrame.blob);
    pendingFrame = null;
    function done() {
      URL.revokeObjectURL(url);
      decoding = false;
      draw();
    }
    image.onload = function () {
      if (current === generation) {
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        frameWidth = image.naturalWidth / dpr;
        frameHeight = image.naturalHeight / dpr;
        context.drawImage(image, 0, 0);
        if (zoomPreview && zoomPreview === preview) clearZoomPreview();
      }
      done();
    };
    image.onerror = done;
    image.src = url;
  }

  function retry(message) {
    ready = false;
    bookmarksButton.disabled = true;
    updateBookmarkToggle();
    showBookmarks(false);
    reconnect.hidden = false;
    tabsButton.disabled = true;
    overlayTabs.disabled = true;
    showTabs(false);
    status.textContent = 'Reconnecting…' + (message ? ' ' + message : '');
    retryTimer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  }

  function disconnect(channel, message) {
    if (channel !== socket) return;
    socket = null;
    clearTimeout(connectTimer);
    clearTimeout(pingTimer);
    pingTimer = null;
    stopGesture();
    clearTapGesture();
    stopPageScroll();
    if (currentDialog) hideDialog();
    if (channel.readyState < 2) channel.close();
    retry(message);
  }

  function resume() {
    if (authRequired || document.hidden) return;
    if (!socket && !request) connect();
    else if (ready && socket && socket.readyState === 1) {
      var channel = socket;
      clearTimeout(pingTimer);
      pingTimer = setTimeout(function () { disconnect(channel); }, 5000);
      send('ping');
    }
  }

  function connect() {
    if (socket || request || authRequired) return;
    clearTimeout(retryTimer);
    generation++;
    ready = false;
    restoring = true;
    latestTabs = null;
    latestState = null;
    inputQueue = [];
    inputInFlight = false;
    activeTab = undefined;
    pageScale = 1;
    currentUrl = '';
    updateBookmarkToggle();
    updateTabButtons(0, true);
    tabList.textContent = '';
    showTabs(false);
    editable = false;
    pendingFrame = null;
    frameWidth = 0;
    context.clearRect(0, 0, canvas.width, canvas.height);
    welcome.hidden = true;
    keyboard.setAttribute('aria-pressed', 'false');
    reconnect.hidden = true;
    status.textContent = retryDelay === 500 ? 'Connecting…' : 'Reconnecting…';
    var check = request = new XMLHttpRequest();
    check.open('GET', '/session-status', true);
    check.timeout = 5000;
    check.onloadend = function () {
      request = null;
      if (check.status === 401) {
        authRequired = true;
        location.replace('/login');
      } else if (check.status === 204) {
        openSession();
      } else {
        retry();
      }
    };
    check.send();
  }

  function openSession() {
    var channel = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/session');
    var restore = savedTabs;
    var lastError = '';
    var markedFrame;
    socket = channel;
    connectTimer = setTimeout(function () { disconnect(channel, lastError); }, 30000);
    channel.binaryType = 'blob';
    channel.onmessage = function (event) {
      if (channel !== socket) return;
      if (typeof event.data !== 'string') {
        if (restoring && restore) return;
        pendingFrame = { blob: event.data, preview: markedFrame };
        draw();
        return;
      }
      var msg = JSON.parse(event.data);
      if (msg.type === 'ready') {
        dpr = msg.dpr || 1;
        ready = true;
        resize();
        if (restore) restore.urls.forEach(function (url) { send('restore-tab', { url: url }); });
        send('restore', { active: restore ? restore.active : 0 });
      } else if (msg.type === 'restored') {
        clearTimeout(connectTimer);
        restoring = false;
        retryDelay = 500;
        if (latestTabs) {
          applyTabs(latestTabs);
          saveTabs(latestTabs);
        }
        status.textContent = 'Connected';
        bookmarksButton.disabled = false;
        if (latestState && latestState.tab === activeTab) applyState(latestState);
      } else if (msg.type === 'bookmarks') {
        renderBookmarks(msg.entries);
      } else if (msg.type === 'tabs') {
        latestTabs = msg;
        applyTabs(msg);
        if (!restoring || !msg.tabs.length) saveTabs(msg);
      } else if (msg.type === 'state') {
        latestState = msg;
        if (!restoring && msg.tab === activeTab) applyState(msg);
      } else if (msg.type === 'zoom-preview') {
        if (!restoring && msg.tab === activeTab && !gesture && frameWidth) previewZoom(msg);
      } else if (msg.type === 'zoom-frame') {
        markedFrame = msg.id;
      } else if (msg.type === 'zoom-cancel') {
        if (zoomPreview === msg.id) clearZoomPreview();
      } else if (msg.type === 'pong') {
        clearTimeout(pingTimer);
        pingTimer = null;
      } else if (msg.type === 'input-ack') {
        inputInFlight = false;
        flushInput();
      } else if (msg.type === 'dialog') {
        showDialog(msg);
      } else if (msg.type === 'error') {
        lastError = msg.message;
        status.textContent = lastError;
      }
    };
    channel.onerror = channel.onclose = function () { disconnect(channel, lastError); };
  }

  function point(event) {
    var bounds = screen.getBoundingClientRect();
    return {
      x: (event.clientX - bounds.left) * frameWidth / bounds.width,
      y: (event.clientY - bounds.top) * frameHeight / bounds.height
    };
  }

  function stopGesture() {
    clearTimeout(pressTimer);
    if (gesture && gesture.pinch) canvas.style.transform = '';
    gesture = null;
  }

  function clearZoomPreview() {
    if (!zoomPreview) return;
    zoomPreview = null;
    canvas.style.transform = '';
  }

  function clearTapGesture() {
    lastTap = null;
    clearZoomPreview();
  }

  function previewZoom(msg) {
    clearZoomPreview();
    var bounds = screen.getBoundingClientRect();
    var x = msg.x * bounds.width / frameWidth;
    var y = msg.y * bounds.height / frameHeight;
    var destX = msg.destX * bounds.width / frameWidth;
    var factor = msg.factor;
    var left = destX - x * factor;
    if (factor > 1) left = Math.max(bounds.width * (1 - factor), Math.min(0, left));
    canvas.style.transformOrigin = x + 'px ' + y + 'px';
    canvas.style.transform = 'translateX(' + (left + x * (factor - 1)) + 'px) scale(' + factor + ')';
    zoomPreview = msg.id;
  }

  function finishTap(tap) {
    var now = Date.now();
    var dx = lastTap ? tap.clientX - lastTap.x : 0;
    var dy = lastTap ? tap.clientY - lastTap.y : 0;
    if (lastTap && now - lastTap.time <= 300 && dx * dx + dy * dy <= 30 * 30) {
      lastTap = null;
      queueInput('smart-zoom', { x: tap.x, y: tap.y });
    } else {
      lastTap = { x: tap.clientX, y: tap.clientY, time: now };
      queueInput('tap', { x: tap.x, y: tap.y, smartCandidate: true });
    }
  }

  function pinchCenter(touches) {
    return {
      clientX: (touches[0].clientX + touches[1].clientX) / 2,
      clientY: (touches[0].clientY + touches[1].clientY) / 2
    };
  }

  function pinchDistance(touches) {
    var x = touches[0].clientX - touches[1].clientX;
    var y = touches[0].clientY - touches[1].clientY;
    return Math.max(1, Math.sqrt(x * x + y * y));
  }

  function movePinch(touches) {
    var middle = pinchCenter(touches);
    var factor = pinchDistance(touches) / gesture.distance;
    factor = Math.abs(factor - 1) < 0.025 ? 1 : factor;
    factor = Math.max(1 / gesture.scale, Math.min(4 / gesture.scale, factor));
    if (factor === 1 && gesture.scale === 1) middle = gesture.start;
    var dx = middle.clientX - gesture.start.clientX;
    var dy = middle.clientY - gesture.start.clientY;
    gesture.factor = factor;
    gesture.end = middle;
    canvas.style.transform = 'translate(' + dx + 'px, ' + dy + 'px) scale(' + factor + ')';
  }

  function stopPageScroll() {
    clearTimeout(scrollTimer);
    scrollTimer = null;
  }

  function blurOverlayButton() {
    var focused = document.activeElement;
    if (focused === overlayEnter || overlay.contains(focused)) focused.blur();
  }

  function hitsPage(event) {
    return event.target === canvas || event.target === screen;
  }

  screen.addEventListener('touchstart', function (event) {
    if (!hitsPage(event)) return;
    // iOS 12 does not support touch-action: none for drag gestures.
    event.preventDefault();
    blurOverlayButton();
    clearZoomPreview();
    lastTouch = Date.now();
    stopGesture();
    if (!frameWidth || !ready || restoring) return;
    if (event.touches.length === 2) {
      lastTap = null;
      var center = pinchCenter(event.touches);
      var bounds = screen.getBoundingClientRect();
      canvas.style.transformOrigin = (center.clientX - bounds.left) + 'px ' + (center.clientY - bounds.top) + 'px';
      gesture = { pinch: true, start: center, end: center, factor: 1, scale: pageScale, distance: pinchDistance(event.touches) };
      return;
    }
    if (event.touches.length !== 1) {
      lastTap = null;
      return;
    }
    var touch = event.touches[0];
    var pos = point(touch);
    pos.clientX = touch.clientX;
    pos.clientY = touch.clientY;
    gesture = { start: pos, last: pos, dragged: false };
    pressTimer = setTimeout(function () {
      lastTap = null;
      queueInput('longpress', pos);
      gesture.pressed = true;
    }, 550);
  }, { passive: false });

  screen.addEventListener('touchmove', function (event) {
    if (!hitsPage(event)) return;
    event.preventDefault();
    lastTouch = Date.now();
    if (!gesture) return;
    if (gesture.pinch) {
      if (event.touches.length === 2) movePinch(event.touches);
      return;
    }
    if (gesture.pressed || event.touches.length !== 1) return;
    var next = point(event.touches[0]);
    if (!gesture.dragged && Math.abs(gesture.start.x - next.x) + Math.abs(gesture.start.y - next.y) < 8) return;
    clearTimeout(pressTimer);
    lastTap = null;
    gesture.dragged = true;
    send('scroll', { tab: activeTab, x: next.x, y: next.y, dx: gesture.last.x - next.x, dy: gesture.last.y - next.y });
    gesture.last = next;
  }, { passive: false });

  screen.addEventListener('touchend', function (event) {
    if (!hitsPage(event)) return;
    event.preventDefault();
    lastTouch = Date.now();
    if (gesture && gesture.pinch) {
      var origin = point(gesture.start);
      var dest = point(gesture.end);
      if (gesture.factor !== 1 || origin.x !== dest.x || origin.y !== dest.y) {
        queueInput('pinch', { originX: origin.x, originY: origin.y, x: dest.x, y: dest.y, factor: gesture.factor });
      }
    } else if (gesture && !gesture.dragged && !gesture.pressed) finishTap(gesture.start);
    stopGesture();
  }, { passive: false });
  screen.addEventListener('touchcancel', function (event) {
    if (!hitsPage(event)) return;
    stopGesture();
    clearTapGesture();
  });
  ['gesturestart', 'gesturechange'].forEach(function (type) {
    document.addEventListener(type, function (event) { event.preventDefault(); }, { passive: false });
  });
  screen.addEventListener('mousedown', function (event) {
    if (!hitsPage(event)) return;
    event.preventDefault();
    blurOverlayButton();
  });
  screen.addEventListener('click', function (event) {
    if (!hitsPage(event) || !frameWidth || Date.now() - lastTouch <= 500) return;
    var pos = point(event);
    pos.newTab = event.ctrlKey || event.metaKey;
    queueInput('tap', pos);
  });
  screen.addEventListener('auxclick', function (event) {
    if (!hitsPage(event) || event.button !== 1 || !frameWidth) return;
    event.preventDefault();
    var pos = point(event);
    pos.button = 'middle';
    queueInput('tap', pos);
  });
  screen.addEventListener('contextmenu', function (event) {
    if (!hitsPage(event)) return;
    event.preventDefault();
    if (frameWidth && Date.now() - lastTouch > 500) queueInput('longpress', point(event));
  });
  screen.addEventListener('wheel', function (event) {
    if (!hitsPage(event)) return;
    event.preventDefault();
    if (!frameWidth) return;
    var pos = point(event);
    var unit = event.deltaMode === 1 ? 16 : (event.deltaMode === 2 ? frameHeight : 1);
    pos.dx = event.deltaX * unit;
    pos.dy = event.deltaY * unit;
    pos.tab = activeTab;
    send('scroll', pos);
  }, { passive: false });

  function forwardText() {
    // An empty field no longer contains the marker: the soft keyboard deleted it.
    if (typing.value === '') queueInput('key', { value: 'Backspace' });
    else {
      eachTextChunk(typing.value.replace(caretMarker, ''), function (part) {
        queueInput('text', { value: part });
      });
    }
    resetTyping();
  }

  typing.addEventListener('compositionstart', function () { composing = true; });
  typing.addEventListener('compositionend', function () {
    composing = false;
    forwardText();
  });
  typing.addEventListener('input', function (event) {
    if (!composing && !event.isComposing) forwardText();
  });
  function forwardKey(event) {
    if (composing || event.isComposing || event.keyCode === 229) return;
    var key = event.key || legacyKeys[event.keyCode];
    if (keys.indexOf(key) < 0) return;
    event.preventDefault();
    queueInput('key', { value: key });
  }
  typing.addEventListener('keydown', forwardKey);
  document.addEventListener('keydown', function (event) {
    if (!currentDialog && event.target === document.body) forwardKey(event);
  });
  dialogForm.addEventListener('submit', function (event) {
    event.preventDefault();
    answerDialog(true);
  });
  dialogCancel.addEventListener('click', function () { answerDialog(false); });
  dialogValue.addEventListener('compositionstart', function () { dialogComposing = true; });
  dialogValue.addEventListener('compositionend', function () { dialogComposing = false; });
  dialogForm.addEventListener('keydown', function (event) {
    var key = event.key || legacyKeys[event.keyCode];
    if (key === 'Escape') {
      if (dialogComposing || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      answerDialog(dialogCancel.hidden);
    } else if (key === 'Tab') {
      var first = !dialogValue.hidden ? dialogValue : !dialogCancel.hidden ? dialogCancel : dialogOK;
      if ((event.shiftKey && event.target === first) || (!event.shiftKey && event.target === dialogOK)) {
        event.preventDefault();
        (event.shiftKey ? dialogOK : first).focus();
      }
    }
  });
  keyboard.addEventListener('click', function () {
    if (!ready) return;
    if (document.activeElement === typing) typing.blur();
    openKeyboard();
  });
  tabsButton.addEventListener('click', function () { showTabs(tabList.hidden); });
  overlayTabs.addEventListener('click', function () { showTabs(tabList.hidden); });
  bookmarksButton.addEventListener('click', function () { showBookmarks(bookmarksPanel.hidden); });
  bookmarkToggle.addEventListener('click', function () {
    var saved = bookmarkToggle.getAttribute('aria-pressed') === 'true';
    queueInput(saved ? 'bookmark-remove' : 'bookmark-add', { url: currentUrl });
  });
  address.addEventListener('focus', function () {
    if (!address.value && ready && !restoring) showBookmarks(true);
  });
  address.addEventListener('input', function () {
    if (!ready || restoring) return;
    showBookmarks(!address.value);
  });
  document.getElementById('navigation').addEventListener('submit', function (event) {
    event.preventDefault();
    showBookmarks(false);
    queueInput('navigate', { value: address.value });
    address.blur();
  });
  [['back', 'overlay-left'], ['forward', 'overlay-right'], ['reload']].forEach(function (ids) {
    ids.forEach(function (id) {
      document.getElementById(id).addEventListener('click', function () { queueInput(ids[0]); });
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('.page-scroll'), function (button) {
    function scroll(edge) {
      queueInput('page-scroll', {
        direction: Number(button.getAttribute('data-direction')),
        edge: edge
      });
    }
    function start() {
      stopPageScroll();
      scrollTimer = setTimeout(function () {
        stopPageScroll();
        scroll(true);
      }, 380);
    }
    function finish() {
      if (!scrollTimer) return;
      stopPageScroll();
      scroll(false);
    }
    button.addEventListener('mousedown', function (event) { if (event.button === 0) start(); });
    button.addEventListener('mouseup', function (event) { if (event.button === 0) finish(); });
    button.addEventListener('mouseleave', stopPageScroll);
    button.addEventListener('touchstart', function (event) { event.preventDefault(); start(); }, { passive: false });
    button.addEventListener('touchend', finish);
    button.addEventListener('touchcancel', stopPageScroll);
    button.addEventListener('contextmenu', function (event) { event.preventDefault(); });
    button.addEventListener('click', function (event) { if (!event.detail) scroll(false); });
  });
  window.addEventListener('mouseup', stopPageScroll);
  window.addEventListener('blur', stopPageScroll);
  function setOverlay(enabled) {
    stopPageScroll();
    showTabs(false);
    showBookmarks(false);
    toolbar.hidden = enabled;
    overlay.hidden = !enabled;
    document.body.classList.toggle('full-screen', enabled);
    resize();
  }
  function toggleOverlay(enabled) {
    setOverlay(enabled);
    try { window.localStorage.setItem('retrobrowse.overlay', enabled ? '1' : '0'); } catch (error) {}
    (enabled ? overlayExit : overlayEnter).focus();
  }
  overlayEnter.addEventListener('click', function () { toggleOverlay(true); });
  overlayExit.addEventListener('click', function () { toggleOverlay(false); });
  reconnect.addEventListener('click', connect);
  window.addEventListener('resize', scheduleResize);
  window.addEventListener('orientationchange', scheduleResize);
  window.addEventListener('pageshow', resume);
  window.addEventListener('online', resume);
  document.addEventListener('visibilitychange', resume);
  try { setOverlay(window.localStorage.getItem('retrobrowse.overlay') === '1'); } catch (error) {}
  connect();
}());
