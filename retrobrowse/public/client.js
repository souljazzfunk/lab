(function () {
  'use strict';

  var address = document.getElementById('address');
  var screen = document.getElementById('screen');
  var canvas = document.getElementById('frame');
  var context = canvas.getContext('2d');
  var typing = document.getElementById('typing');
  var keyboard = document.getElementById('keyboard');
  var reconnect = document.getElementById('reconnect');
  var welcome = document.getElementById('welcome');
  var status = document.getElementById('status');
  var tabsButton = document.getElementById('tabs-button');
  var tabList = document.getElementById('tab-list');
  var bookmarkToggle = document.getElementById('bookmark-toggle');
  var bookmarksButton = document.getElementById('bookmarks-button');
  var bookmarksPanel = document.getElementById('bookmarks-panel');
  var bookmarksEmpty = document.getElementById('bookmarks-empty');
  var bookmarkList = document.getElementById('bookmark-list');
  var bookmarks = [], currentUrl = '';
  var activeTab;
  var socket, ready, dpr, frameWidth, frameHeight, pendingFrame, decoding, generation = 0;
  var request, retryTimer, connectTimer, pingTimer, retryDelay = 500, authRequired = false;
  var restoring, latestTabs, latestState, savedTabs;
  var storageKey = 'retrobrowse.tabs';
  var resizeTimer, gesture, pressTimer, composing = false, editable = false, lastTouch = 0;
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
    var source = !msg.origin || msg.origin === 'null' ? '表示元不明' : msg.origin;
    var message = '[' + source + '] のメッセージ:\n' + msg.message;
    var accepted = true;
    if (msg.kind === 'alert') window.alert(message);
    else if (msg.kind === 'confirm') accepted = window.confirm(message);
    else if (msg.kind === 'prompt') {
      var value = window.prompt(message, msg.defaultValue);
      accepted = value !== null;
      if (accepted) eachTextChunk(value, function (part) {
        send('dialog-answer', { id: msg.id, value: part });
      });
    }
    send('dialog-answer', { id: msg.id, accepted: accepted });
  }

  function resize() {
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
    currentUrl = state.url;
    updateBookmarkToggle();
    if (showWelcome && bookmarks.length && latestTabs && latestTabs.tabs.some(function (tab) {
      return tab.id === activeTab && tab.url === 'about:blank';
    })) showBookmarks(true);
    if (document.activeElement !== address) {
      address.value = state.url === 'about:blank' ? '' : state.url;
    }
    if (editable !== state.editable) {
      editable = state.editable;
      keyboard.setAttribute('aria-pressed', String(editable));
      if (editable && document.activeElement !== address) openKeyboard();
      if (!editable && document.activeElement === typing) typing.blur();
      status.textContent = editable ? '入力欄を選択中 — キーボードが出ない場合は「入力」をタップ' : '接続済み';
    }
  }

  function showTabs(open) {
    if (open) showBookmarks(false);
    tabList.hidden = !open;
    tabsButton.setAttribute('aria-expanded', String(open));
  }

  function showBookmarks(open) {
    if (open) showTabs(false);
    bookmarksPanel.hidden = !open;
    bookmarksButton.setAttribute('aria-expanded', String(open));
  }

  function updateBookmarkToggle() {
    var saved = bookmarks.some(function (bookmark) { return bookmark.url === currentUrl; });
    bookmarkToggle.disabled = !ready || restoring || !/^https?:\/\//i.test(currentUrl) || currentUrl.length > 4096;
    bookmarkToggle.textContent = saved ? '★' : '☆';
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
      newTab.setAttribute('aria-label', label + ' を新しいタブで開く');
      var remove = bookmarkButton('×', function () { queueInput('bookmark-remove', { url: bookmark.url }); });
      remove.setAttribute('aria-label', label + ' をブックマークから削除');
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
      currentUrl = '';
      updateBookmarkToggle();
      generation++;
      pendingFrame = null;
      frameWidth = 0;
      stopGesture();
      welcome.hidden = true;
      context.clearRect(0, 0, canvas.width, canvas.height);
      if (document.activeElement !== address) address.value = '';
      if (document.activeElement === typing) typing.blur();
      editable = false;
      keyboard.setAttribute('aria-pressed', 'false');
      if (ready && !restoring) status.textContent = '接続済み';
    }
    tabsButton.disabled = restoring || !message.tabs.length;
    tabsButton.textContent = 'タブ ' + message.tabs.length;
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
      close.setAttribute('aria-label', tab.title + ' を閉じる');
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
    var image = new Image();
    var url = URL.createObjectURL(pendingFrame);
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
    showTabs(false);
    status.textContent = '再接続中…' + (message ? ' ' + message : '');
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
    currentUrl = '';
    updateBookmarkToggle();
    tabsButton.disabled = true;
    tabsButton.textContent = 'タブ 0';
    tabList.textContent = '';
    showTabs(false);
    editable = false;
    pendingFrame = null;
    frameWidth = 0;
    context.clearRect(0, 0, canvas.width, canvas.height);
    welcome.hidden = true;
    keyboard.setAttribute('aria-pressed', 'false');
    reconnect.hidden = true;
    status.textContent = retryDelay === 500 ? '接続中…' : '再接続中…';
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
    socket = channel;
    connectTimer = setTimeout(function () { disconnect(channel, lastError); }, 30000);
    channel.binaryType = 'blob';
    channel.onmessage = function (event) {
      if (channel !== socket) return;
      if (typeof event.data !== 'string') {
        if (restoring && restore) return;
        pendingFrame = event.data;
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
        status.textContent = '接続済み';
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
    var bounds = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - bounds.left) * frameWidth / bounds.width,
      y: (event.clientY - bounds.top) * frameHeight / bounds.height
    };
  }

  function stopGesture() {
    clearTimeout(pressTimer);
    gesture = null;
  }

  canvas.addEventListener('touchstart', function (event) {
    // iOS 12 does not support touch-action: none for drag gestures.
    event.preventDefault();
    lastTouch = Date.now();
    if (event.touches.length !== 1 || !frameWidth) return stopGesture();
    stopGesture();
    var pos = point(event.touches[0]);
    gesture = { start: pos, last: pos, dragged: false };
    pressTimer = setTimeout(function () {
      queueInput('longpress', pos);
      gesture.pressed = true;
    }, 550);
  }, { passive: false });

  canvas.addEventListener('touchmove', function (event) {
    event.preventDefault();
    lastTouch = Date.now();
    if (!gesture || gesture.pressed || event.touches.length !== 1) return;
    var next = point(event.touches[0]);
    if (!gesture.dragged && Math.abs(gesture.start.x - next.x) + Math.abs(gesture.start.y - next.y) < 8) return;
    clearTimeout(pressTimer);
    gesture.dragged = true;
    send('scroll', { tab: activeTab, x: next.x, y: next.y, dx: gesture.last.x - next.x, dy: gesture.last.y - next.y });
    gesture.last = next;
  }, { passive: false });

  canvas.addEventListener('touchend', function (event) {
    event.preventDefault();
    lastTouch = Date.now();
    if (gesture && !gesture.dragged && !gesture.pressed) queueInput('tap', gesture.start);
    stopGesture();
  }, { passive: false });
  canvas.addEventListener('touchcancel', stopGesture);
  canvas.addEventListener('mousedown', function (event) { event.preventDefault(); });
  canvas.addEventListener('click', function (event) {
    if (!frameWidth || Date.now() - lastTouch <= 500) return;
    var pos = point(event);
    pos.newTab = event.ctrlKey || event.metaKey;
    queueInput('tap', pos);
  });
  canvas.addEventListener('auxclick', function (event) {
    if (event.button !== 1 || !frameWidth) return;
    event.preventDefault();
    var pos = point(event);
    pos.button = 'middle';
    queueInput('tap', pos);
  });
  canvas.addEventListener('contextmenu', function (event) {
    event.preventDefault();
    if (frameWidth && Date.now() - lastTouch > 500) queueInput('longpress', point(event));
  });
  canvas.addEventListener('wheel', function (event) {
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
    if (event.target === document.body) forwardKey(event);
  });
  keyboard.addEventListener('click', function () {
    if (!ready) return;
    if (document.activeElement === typing) typing.blur();
    openKeyboard();
  });
  tabsButton.addEventListener('click', function () { showTabs(tabList.hidden); });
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
  ['back', 'forward', 'reload'].forEach(function (action) {
    document.getElementById(action).addEventListener('click', function () { queueInput(action); });
  });
  reconnect.addEventListener('click', connect);
  window.addEventListener('resize', scheduleResize);
  window.addEventListener('orientationchange', scheduleResize);
  window.addEventListener('pageshow', resume);
  window.addEventListener('online', resume);
  document.addEventListener('visibilitychange', resume);
  connect();
}());
