/* ChatKeeper - ChatGPT 原生侧边栏增强
 *
 * 在 ChatGPT 自带的对话列表上叠加：文件夹色条、悬浮复选框、
 * 底部批量操作栏、右键菜单。尽量不改动 React 管理的节点，
 * 只追加自己的元素和属性，并支持随时关闭与清理。
 */
(() => {
  'use strict';

  const GPTM = (window.GPTM = window.GPTM || {});
  const api = GPTM.api;
  const store = GPTM.store;
  const t = (source, params) => GPTM.i18n.t(source, params);

  let started = false;
  let observer = null;
  let rootEl = null;
  let reconcileTimer = null;
  let bulkPoll = null;
  let selection = new Set();
  const titles = new Map();

  const CHECK_SIZE = 16;
  const CHECK_GAP = 8;
  const CHECK_MIN_LEFT = 6;
  const CHECK_MAX_LEFT = 56;
  const CHAT_LINK = 'a[href*="/c/"]';

  function isEnabledSetting() {
    return store.getSettings().nativeSidebar !== false;
  }

  function detectRoot() {
    const selectors = ['#history', '[data-testid="history"]', 'nav', 'aside'];
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      if (node && node.querySelector('a[href*="/c/"]')) return node;
    }
    const anchors = Array.from(document.querySelectorAll('a[href*="/c/"]'))
      .filter((anchor) => !anchor.closest('main, [role="main"]'));
    if (!anchors.length) return null;
    let node = anchors[0].parentElement;
    let guard = 0;
    while (node && node !== document.body && guard < 8) {
      if (node.querySelectorAll('a[href*="/c/"]').length >= 2) return node;
      node = node.parentElement;
      guard += 1;
    }
    return anchors[0].parentElement;
  }

  function getLinks(root) {
    if (!root) return [];
    return Array.from(root.querySelectorAll('a[href*="/c/"]'));
  }

  function findItemContainer(anchor, root) {
    const nearest = anchor.parentElement;
    if (!nearest || nearest === root || nearest.querySelectorAll(CHAT_LINK).length !== 1) return null;
    const anchorRect = anchor.getBoundingClientRect();
    const maxHeight = anchorRect.height
      ? Math.max(anchorRect.height + 24, anchorRect.height * 1.4)
      : 0;
    // Even an entire one-item list can be exactly one row tall.
    // Move beyond the nearest wrapper only for a list item or its native actions.
    for (let node = nearest, i = 0; node && node !== root && i < 8; node = node.parentElement, i++) {
      if (node.matches('ol, ul, [role="list"]') || node.querySelectorAll(CHAT_LINK).length !== 1) break;
      if (maxHeight && node.getBoundingClientRect().height > maxHeight) break;
      if (node.matches('li, [role="listitem"]') ||
          node.querySelector('button:not(.gptm-native-check), [role="button"]')) return node;
    }
    return nearest;
  }

  /* 分组标题（文件夹 / 分区）图标的文档坐标，按分组缓存，避免逐行重复查找。
   * 找不到时返回 null，由调用方退回“文字前的留白”。 */
  let groupIconCache = null;

  function findGroupIconX(group) {
    const first = group.querySelector(CHAT_LINK);
    if (!first) return null;
    const top = first.getBoundingClientRect().top;
    const headers = [group.firstElementChild, group !== rootEl && group.previousElementSibling];
    for (const header of headers) {
      if (!header || header.matches(CHAT_LINK) || header.querySelector(CHAT_LINK)) continue;
      const icon = header.querySelector('svg, img');
      if (!icon) continue;
      const rect = header.getBoundingClientRect();
      const bounds = icon.getBoundingClientRect();
      if (rect.height >= 14 && rect.height <= 72 && rect.bottom <= top + 6 &&
          top - rect.bottom <= 200 && bounds.width >= 8 && bounds.height >= 8) return bounds.left;
    }
    return null;
  }

  function measureFolderIconLeft(item) {
    if (!item || !item.getBoundingClientRect || !groupIconCache) return null;
    const itemRect = item.getBoundingClientRect();
    if (!itemRect.width) return null;
    for (let group = item.parentElement, i = 0; group && i < 8; group = group.parentElement, i++) {
      if (!groupIconCache.has(group)) groupIconCache.set(group, findGroupIconX(group));
      const x = groupIconCache.get(group);
      if (x != null && x - itemRect.left > -12 && x - itemRect.left < 96) return x - itemRect.left;
      if (group === rootEl) break;
    }
    return null;
  }

  function applyCheckLayout(item, box) {
    if (!item || !box) return;
    if (item.dataset.gptmBasePad === undefined) {
      const pad = parseFloat(getComputedStyle(item).paddingLeft);
      item.dataset.gptmBasePad = String(Number.isFinite(pad) ? pad : 0);
      item.dataset.gptmBasePadInline = item.style.paddingLeft || '';
    }
    const basePad = parseFloat(item.dataset.gptmBasePad) || 0;
    const iconLeft = measureFolderIconLeft(item);
    // 有文件夹标题图标时对齐图标；否则把勾选框放进文字前已有的留白里
    const left = iconLeft == null
      ? Math.max(CHECK_MIN_LEFT, basePad - CHECK_SIZE - CHECK_GAP)
      : Math.max(CHECK_MIN_LEFT, Math.min(CHECK_MAX_LEFT, iconLeft));
    const leftPx = `${Math.round(left)}px`;
    if (box.style.left !== leftPx) box.style.left = leftPx;
    const padLeft = `${Math.max(basePad, left + CHECK_SIZE + CHECK_GAP)}px`;
    if (item.style.paddingLeft !== padLeft) item.style.paddingLeft = padLeft;
    item.dataset.gptmCheckLeft = String(Math.round(left));
  }

  function restoreCheckLayout(item) {
    if (!item) return;
    if (item.dataset.gptmBasePad !== undefined) {
      item.style.paddingLeft = item.dataset.gptmBasePadInline || '';
    }
    delete item.dataset.gptmBasePad;
    delete item.dataset.gptmBasePadInline;
    delete item.dataset.gptmCheckLeft;
  }

  function titleForAnchor(anchor) {
    const text = (anchor.getAttribute('aria-label') || anchor.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    return text.slice(0, 300) || t('无标题对话');
  }

  function stopEvent(event) {
    event.preventDefault();
    event.stopPropagation();
  }

  function ensureCheckbox(item, id) {
    let box = item.querySelector(':scope > .gptm-native-check');
    if (!box) {
      box = document.createElement('button');
      box.type = 'button';
      box.className = 'gptm-native-check';
      box.setAttribute('role', 'checkbox');
      box.setAttribute('aria-label', t('选择对话'));
      box.addEventListener('mousedown', stopEvent, true);
      box.addEventListener('pointerdown', stopEvent, true);
      const selectCurrent = (event) => {
        stopEvent(event);
        const links = item.querySelectorAll(CHAT_LINK);
        if (links.length !== 1) return;
        const current = api.conversationIdFromHref(links[0].getAttribute('href') || '');
        if (!current) return;
        if (item.dataset.gptmItem !== current) reconcile();
        if (item.dataset.gptmItem === current) toggleSelection(current);
      };
      box.addEventListener('click', selectCurrent);
      box.addEventListener('keydown', (event) => {
        if (event.key === ' ' || event.key === 'Enter') selectCurrent(event);
      });
      item.appendChild(box);
    }
    box.dataset.gptmId = id;
    box.setAttribute('aria-label', t('选择对话'));
    applyCheckLayout(item, box);
    return box;
  }

  function decorate(anchor, item, id) {
    if (!item) return;
    item.setAttribute('data-gptm-item', id);
    const folder = store.getAssignedFolder(id);
    if (folder) {
      item.setAttribute('data-gptm-folder-color', folder.color);
      item.style.setProperty('--gptm-native-color', folder.color);
    } else {
      item.removeAttribute('data-gptm-folder-color');
      item.style.removeProperty('--gptm-native-color');
    }
    ensureCheckbox(item, id);
  }

  function cleanupItem(item) {
    item.querySelector(':scope > .gptm-native-check')?.remove();
    restoreCheckLayout(item);
    item.removeAttribute('data-gptm-item');
    item.removeAttribute('data-gptm-selected');
    item.removeAttribute('data-gptm-folder-color');
    item.style.removeProperty('--gptm-native-color');
  }

  function syncSelectionUI() {
    if (!rootEl) return;
    rootEl.querySelectorAll('[data-gptm-item]').forEach((item) => {
      const id = item.dataset.gptmItem;
      const selected = selection.has(id);
      item.setAttribute('data-gptm-selected', selected ? 'true' : 'false');
      const box = item.querySelector('.gptm-native-check');
      if (box) {
        box.setAttribute('aria-checked', selected ? 'true' : 'false');
        box.setAttribute('aria-label', t('选择对话'));
      }
    });
    updateBar();
  }

  function updateBar(working, text) {
    if (!GPTM.panel || typeof GPTM.panel.updateNativeBar !== 'function') return;
    GPTM.panel.updateNativeBar({
      count: selection.size,
      working: Boolean(working || GPTM.panel.isBusy()),
      text: text || '',
    });
  }

  function refreshBarText() {
    if (bulkPoll) return;
    updateBar(false, '');
  }

  function toggleSelection(id) {
    if (selection.has(id)) selection.delete(id);
    else selection.add(id);
    syncSelectionUI();
  }

  function clearSelection() {
    selection = new Set();
    syncSelectionUI();
  }

  function reconcile() {
    if (!started) return;
    if (rootEl && !rootEl.isConnected) rootEl = null;
    const root = rootEl || detectRoot();
    rootEl = root;
    if (!root) {
      updateBar(false, '');
      return;
    }

    const anchors = getLinks(root);
    const seenItems = new Set();
    titles.clear();
    groupIconCache = new WeakMap();

    for (const anchor of anchors) {
      const id = api.conversationIdFromHref(anchor.getAttribute('href') || '');
      if (!id) continue;
      titles.set(id, titleForAnchor(anchor));
      const item = findItemContainer(anchor, root);
      if (!item) continue;
      seenItems.add(item);
      decorate(anchor, item, id);
    }

    root.querySelectorAll('[data-gptm-item]').forEach((item) => {
      if (!seenItems.has(item)) cleanupItem(item);
    });

    syncSelectionUI();
  }

  function scheduleReconcile(delay) {
    if (!started) return;
    if (reconcileTimer) clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      reconcile();
    }, typeof delay === 'number' ? delay : 180);
  }

  function watchBulk() {
    if (bulkPoll) return;
    const startedAt = Date.now();
    let sawBusy = false;
    bulkPoll = setInterval(() => {
      if (!started) {
        clearInterval(bulkPoll);
        bulkPoll = null;
        return;
      }
      if (GPTM.panel.isBusy()) {
        sawBusy = true;
        const progress = GPTM.panel.getBulkProgress();
        if (progress) {
          updateBar(true, t(progress.kind === 'delete'
            ? '删除中 {done}/{total} · 成功 {ok} · 失败 {failed}'
            : '归档中 {done}/{total} · 成功 {ok} · 失败 {failed}', progress));
        }
        return;
      }
      if (sawBusy || Date.now() - startedAt > 60000) {
        clearInterval(bulkPoll);
        bulkPoll = null;
        if (sawBusy) {
          clearSelection();
          scheduleReconcile(120);
        }
      }
    }, 500);
  }

  function panelShadow() {
    const host = document.getElementById('gptm-root');
    return host && host.shadowRoot ? host.shadowRoot : null;
  }

  function barAnchor() {
    const shadow = panelShadow();
    return (shadow && shadow.getElementById('gptm-native-move')) || null;
  }

  function onCommand(event) {
    if (!started || !event || !event.detail) return;
    const command = event.detail.command;
    const ids = Array.from(selection);
    if (!ids.length) return;

    if (command === 'clear') {
      clearSelection();
      return;
    }

    if (command === 'move') {
      const moving = ids.slice();
      const anchor = barAnchor();
      GPTM.panel.openFolderPickerFor(moving, anchor || { x: window.innerWidth / 2 - 90, y: window.innerHeight - 150 }, () => {
        moving.forEach((id) => selection.delete(id));
        syncSelectionUI();
      });
      return;
    }

    if (command === 'archive' || command === 'delete') {
      GPTM.panel.confirmBulk(command, ids, titles);
      watchBulk();
    }
  }

  function onContextMenu(event) {
    if (!started) return;
    if (GPTM.panel && GPTM.panel.isOpen()) return;
    const root = rootEl && rootEl.isConnected ? rootEl : detectRoot();
    if (!root) return;
    const anchor = event.target && event.target.closest ? event.target.closest('a[href*="/c/"]') : null;
    if (!anchor || !root.contains(anchor)) return;
    const id = api.conversationIdFromHref(anchor.getAttribute('href') || '');
    if (!id) return;

    event.preventDefault();
    event.stopPropagation();

    const isSelected = selection.has(id);
    const ids = isSelected ? Array.from(selection) : [id];
    titles.set(id, titleForAnchor(anchor));
    const titleMap = new Map();
    ids.forEach((itemId) => titleMap.set(itemId, titles.get(itemId) || itemId));

    const folder = store.getAssignedFolder(id);
    const items = [
      { label: t('打开对话'), onClick: () => window.open(`/c/${encodeURIComponent(id)}`, '_blank', 'noopener') },
      {
        label: isSelected ? t('取消选择') : t('选择/取消选择'),
        onClick: () => toggleSelection(id),
      },
      { sep: true },
      {
        label: t('移动到文件夹…'),
        onClick: () => {
          const moving = ids.slice();
          GPTM.panel.openFolderPickerFor(moving, { x: event.clientX, y: event.clientY }, () => {
            moving.forEach((itemId) => selection.delete(itemId));
            syncSelectionUI();
          });
        },
      },
    ];

    if (folder) {
      items.push({
        label: t('移出文件夹'),
        onClick: () => {
          store.assign(ids, null);
          GPTM.panel.refreshView();
          scheduleReconcile(60);
        },
      });
    }

    items.push(
      { sep: true },
      {
        label: t('归档'),
        onClick: () => {
          GPTM.panel.confirmBulk('archive', ids, titleMap);
          watchBulk();
        },
      },
      {
        label: t('删除'),
        danger: true,
        onClick: () => {
          GPTM.panel.confirmBulk('delete', ids, titleMap);
          watchBulk();
        },
      }
    );

    GPTM.panel.showMenuAtPoint({ x: event.clientX, y: event.clientY }, items);
  }

  function onKeyDown(event) {
    if (!started || event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
    if (!selection.size) return;
    if (GPTM.panel && GPTM.panel.isOpen()) return;
    const shadow = panelShadow();
    if (shadow) {
      const modal = shadow.getElementById('gptm-modal');
      const menu = shadow.getElementById('gptm-menu');
      if ((modal && !modal.hidden) || (menu && !menu.hidden)) return;
    }
    event.preventDefault();
    event.stopPropagation();
    clearSelection();
  }

  function onStoreChanged(event) {
    if (!started) return;
    const reason = event && event.detail ? event.detail.reason : '';
    if (reason === 'settings') {
      if (!isEnabledSetting()) {
        stop();
        return;
      }
    }
    // 对话被删除/归档后，从原生选择中移除已不存在的 ID
    if (selection.size && (reason === 'cache' || reason === 'forget')) {
      const cacheItems = store.getCache().items;
      if (cacheItems.length) {
        const alive = new Set(cacheItems.map((item) => item.id));
        let changed = false;
        for (const id of Array.from(selection)) {
          if (!alive.has(id)) {
            selection.delete(id);
            changed = true;
          }
        }
        if (changed) syncSelectionUI();
      }
    }
    scheduleReconcile(80);
  }

  function onLanguageChanged() {
    if (started) {
      syncSelectionUI();
      scheduleReconcile(80);
    }
  }

  function onResize() {
    if (started) scheduleReconcile(150);
  }

  function isRelevantNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.matches && node.matches('.gptm-native-check')) return false;
    if (node.matches && node.matches('a[href*="/c/"]')) return true;
    if (node.querySelectorAll && node.querySelectorAll('a[href*="/c/"]').length) return true;
    return false;
  }

  function start() {
    if (started) return;
    started = true;
    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes' && mutation.target.matches('a') && rootEl?.contains(mutation.target)) {
          scheduleReconcile(220);
          return;
        }
        for (const node of mutation.addedNodes) {
          if (isRelevantNode(node)) {
            scheduleReconcile(220);
            return;
          }
        }
        for (const node of mutation.removedNodes) {
          if (isRelevantNode(node)) {
            scheduleReconcile(220);
            return;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
    document.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('gptm:native-command', onCommand);
    window.addEventListener('gptm:store-changed', onStoreChanged);
    window.addEventListener('gptm:language', onLanguageChanged);
    scheduleReconcile(60);
  }

  function stop() {
    if (!started) return;
    started = false;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (reconcileTimer) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
    if (bulkPoll) {
      clearInterval(bulkPoll);
      bulkPoll = null;
    }
    document.removeEventListener('contextmenu', onContextMenu, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('gptm:native-command', onCommand);
    window.removeEventListener('gptm:store-changed', onStoreChanged);
    window.removeEventListener('gptm:language', onLanguageChanged);

    if (rootEl) {
      rootEl.querySelectorAll('[data-gptm-item]').forEach(cleanupItem);
    }
    selection = new Set();
    if (GPTM.panel && typeof GPTM.panel.updateNativeBar === 'function') {
      GPTM.panel.updateNativeBar({ count: 0, working: false });
    }
    rootEl = null;
  }

  function setEnabled(on) {
    if (on) start();
    else stop();
  }

  function refresh() {
    if (!isEnabledSetting()) return;
    if (!started) start();
    rootEl = null;
    scheduleReconcile(50);
  }

  function init() {
    if (isEnabledSetting()) start();
  }

  function getStatus() {
    const root = rootEl && rootEl.isConnected ? rootEl : detectRoot();
    const links = getLinks(root).length;
    let detail = '';
    if (!started) detail = '';
    else if (root) detail = t('原生侧边栏已检测到 {count} 个对话', { count: links });
    else detail = t('未检测到原生侧边栏，可在设置中重新检测');
    return { enabled: started, root: Boolean(root), links, detail };
  }

  GPTM.native = {
    init,
    start,
    stop,
    setEnabled,
    refresh,
    getStatus,
    isEnabled: () => started,
  };
})();
