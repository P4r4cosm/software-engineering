// ==========================================================================
// 1. Логика переключения тем (Светлая / Тёмная) и подсветки навигации
// 2. Встроенные комментарии к выделенному тексту (стиль Confluence)
//    с хранилищем в Google Sheets (Apps Script) + фолбэк в localStorage
// ==========================================================================

const COMMENTS_CONFIG = {
    // Вставьте сюда URL веб-приложения Google Apps Script после деплоя apps-script/Code.gs:
    // Пример: 'https://script.google.com/macros/s/AKfycb.../exec'
    // Пока строка пуста — комментарии сохраняются локально в localStorage браузера.
    apiUrl: '',
    storageKey: 'supp-doc-comments-v1',
    authorKey: 'supp-doc-comment-author'
};

document.addEventListener('DOMContentLoaded', () => {
    initThemeAndNav();
    initInlineComments();
});

// ==========================================================================
// Тема и навигация
// ==========================================================================
function initThemeAndNav() {
    const themeToggleBtn = document.getElementById('theme-toggle');
    const themeText = document.getElementById('theme-toggle-text');

    function getInitialTheme() {
        const savedTheme = localStorage.getItem('app-theme');
        if (savedTheme) return savedTheme;
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }

    function applyTheme(theme) {
        if (theme === 'dark') {
            document.documentElement.setAttribute('data-theme', 'dark');
            document.body.classList.add('dark-theme');
            if (themeText) themeText.textContent = 'Светлая тема';
        } else {
            document.documentElement.removeAttribute('data-theme');
            document.body.classList.remove('dark-theme');
            if (themeText) themeText.textContent = 'Тёмная тема';
        }
        localStorage.setItem('app-theme', theme);
    }

    applyTheme(getInitialTheme());

    if (themeToggleBtn) {
        themeToggleBtn.addEventListener('click', () => {
            const isDark = document.documentElement.getAttribute('data-theme') === 'dark' ||
                document.body.classList.contains('dark-theme');
            applyTheme(isDark ? 'light' : 'dark');
        });
    }

    const navLinks = document.querySelectorAll('.sidebar nav a');
    const sections = Array.from(navLinks)
        .map(link => document.getElementById(link.getAttribute('href').substring(1)))
        .filter(Boolean);

    window.addEventListener('scroll', () => {
        const scrollPosition = window.scrollY + 120;
        let activeSectionId = '';
        for (let i = sections.length - 1; i >= 0; i--) {
            if (sections[i].offsetTop <= scrollPosition) {
                activeSectionId = sections[i].id;
                break;
            }
        }
        navLinks.forEach(link => {
            link.classList.toggle('active', link.getAttribute('href') === '#' + activeSectionId);
        });
    });
}

// ==========================================================================
// Встроенные комментарии (выделение + ПКМ -> «Оставить комментарий»)
// ==========================================================================
function initInlineComments() {
    const mainEl = document.querySelector('main.content');
    if (!mainEl) return;

    const drawerToggleBtn = document.getElementById('comments-drawer-toggle');
    const openBadgeEl = document.getElementById('comments-open-badge');

    const isRemote = Boolean(COMMENTS_CONFIG.apiUrl && COMMENTS_CONFIG.apiUrl.trim());
    const state = {
        comments: [],
        anchorInfo: new Map(), // threadId -> { quality: 'exact'|'fuzzy'|'detached', sectionId }
        activeThreadId: null,
        drawerTab: 'open', // 'open' | 'resolved'
        pendingAnchor: null,
        pendingRect: null,
        isSyncing: false
    };

    // Создаём UI-элементы динамически (не загромождая семантику index.html)
    const ui = createCommentUI();

    const BLOCK_TAGS = new Set([
        'P', 'DIV', 'LI', 'TD', 'TH', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
        'PRE', 'BLOCKQUOTE', 'SECTION', 'HEADER', 'ARTICLE', 'BR'
    ]);

    // ----------------------------------------------------------------------
    // Создание DOM-элементов интерфейса комментариев
    // ----------------------------------------------------------------------
    function createCommentUI() {
        // 1. Контекстное меню по ПКМ
        const ctxMenu = document.createElement('div');
        ctxMenu.className = 'comment-context-menu comment-ui';
        ctxMenu.hidden = true;
        ctxMenu.setAttribute('role', 'menu');
        ctxMenu.innerHTML = `
            <button type="button" class="comment-ctx-item" data-action="comment">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
                </svg>
                <span>Оставить комментарий</span>
            </button>
            <div class="comment-ctx-divider"></div>
            <button type="button" class="comment-ctx-item" data-action="copy">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                <span>Копировать текст</span>
            </button>
        `;
        document.body.appendChild(ctxMenu);

        // 2. Всплывающее окно создания / просмотра треда
        const popover = document.createElement('div');
        popover.className = 'comment-popover comment-ui';
        popover.hidden = true;
        popover.setAttribute('role', 'dialog');
        document.body.appendChild(popover);

        // 3. Выдвижная панель всех комментариев (Drawer)
        const drawer = document.createElement('aside');
        drawer.className = 'comments-drawer comment-ui';
        drawer.setAttribute('aria-label', 'Панель комментариев');
        drawer.innerHTML = `
            <div class="comments-drawer-header">
                <div class="comments-drawer-top">
                    <span class="comments-drawer-title">Комментарии к документу</span>
                    <div style="display:flex;gap:4px;align-items:center;">
                        <button type="button" class="comment-icon-btn" data-action="refresh" title="Обновить комментарии">&#x21bb;</button>
                        <button type="button" class="comment-icon-btn" data-action="close-drawer" title="Закрыть">&times;</button>
                    </div>
                </div>
                <div class="comments-tabs">
                    <button type="button" class="comments-tab is-active" data-tab="open">Открытые (0)</button>
                    <button type="button" class="comments-tab" data-tab="resolved">Решённые (0)</button>
                </div>
            </div>
            <div class="comments-drawer-hint">
                Чтобы добавить комментарий: <strong>выделите нужную строку</strong> в тексте и нажмите <strong>правую кнопку мыши (ПКМ)</strong>.
            </div>
            <div class="comments-drawer-list"></div>
            <div class="comments-drawer-footer">
                <span class="comments-mode-label"></span>
                <div class="comments-footer-tools" style="display:flex;gap:6px;">
                    <button type="button" class="comment-btn comment-btn-sm" data-action="export-json" title="Сохранить комментарии в JSON">Экспорт</button>
                    <button type="button" class="comment-btn comment-btn-sm" data-action="import-json" title="Загрузить комментарии из JSON">Импорт</button>
                    <input type="file" accept="application/json" hidden data-role="import-input">
                </div>
            </div>
        `;
        document.body.appendChild(drawer);

        // 4. Тост-уведомление
        const toast = document.createElement('div');
        toast.className = 'comment-toast comment-ui';
        toast.setAttribute('role', 'status');
        document.body.appendChild(toast);

        return {
            ctxMenu,
            popover,
            drawer,
            drawerList: drawer.querySelector('.comments-drawer-list'),
            tabOpen: drawer.querySelector('[data-tab="open"]'),
            tabResolved: drawer.querySelector('[data-tab="resolved"]'),
            modeLabel: drawer.querySelector('.comments-mode-label'),
            importInput: drawer.querySelector('[data-role="import-input"]'),
            toast
        };
    }

    let toastTimer = null;
    function showToast(message) {
        ui.toast.textContent = message;
        ui.toast.classList.add('is-visible');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            ui.toast.classList.remove('is-visible');
        }, 2600);
    }

    // ----------------------------------------------------------------------
    // Устойчивая индексация текста и привязка TextQuoteAnchor
    // ----------------------------------------------------------------------
    function getNearestBlock(node, stopEl) {
        let cur = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        while (cur && cur !== stopEl) {
            if (BLOCK_TAGS.has(cur.tagName)) return cur;
            cur = cur.parentElement;
        }
        return stopEl;
    }

    function buildTextIndex(rootEl) {
        const chars = [];
        const charMap = []; // { node, offset } | null (виртуальный пробел между блоками)
        let lastBlock = null;

        const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
                const parent = node.parentElement;
                if (!parent) return NodeFilter.FILTER_REJECT;
                if (parent.closest('script, style, .comment-ui')) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            }
        });

        let node;
        while ((node = walker.nextNode())) {
            const block = getNearestBlock(node, rootEl);
            if (lastBlock && block !== lastBlock && chars.length > 0 && chars[chars.length - 1] !== ' ') {
                chars.push(' ');
                charMap.push(null);
            }
            lastBlock = block;

            const raw = node.nodeValue;
            for (let i = 0; i < raw.length; i++) {
                const ch = raw[i];
                if (/\s/.test(ch)) {
                    if (chars.length > 0 && chars[chars.length - 1] !== ' ') {
                        chars.push(' ');
                        charMap.push({ node, offset: i });
                    }
                } else {
                    chars.push(ch);
                    charMap.push({ node, offset: i });
                }
            }
        }

        while (chars.length > 0 && chars[chars.length - 1] === ' ') {
            chars.pop();
            charMap.pop();
        }

        return {
            normText: chars.join(''),
            charMap
        };
    }

    function normalizeSpaces(str) {
        return String(str || '').replace(/\s+/g, ' ').trim();
    }

    function getSectionIdForNode(node) {
        const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        const sec = el ? el.closest('section[id]') : null;
        return sec ? sec.id : 'main';
    }

    function getSectionTitle(sectionId) {
        if (!sectionId || sectionId === 'main') return 'Документ';
        const sec = document.getElementById(sectionId);
        if (!sec) return sectionId;
        const heading = sec.querySelector('h2, h1');
        return heading ? heading.textContent.trim() : sectionId;
    }

    function extractAnchorFromRange(range) {
        const sectionId = getSectionIdForNode(range.commonAncestorContainer);
        const scopeEl = (sectionId !== 'main' && document.getElementById(sectionId)) || mainEl;
        const index = buildTextIndex(scopeEl);

        let startIdx = -1;
        let endIdx = -1;

        for (let i = 0; i < index.charMap.length; i++) {
            const entry = index.charMap[i];
            if (!entry) continue;
            let cmp;
            try {
                cmp = range.comparePoint(entry.node, entry.offset);
            } catch (_) {
                continue;
            }
            if (cmp === 0) {
                if (entry.node === range.endContainer && entry.offset >= range.endOffset) {
                    break;
                }
                if (startIdx === -1) startIdx = i;
                endIdx = i + 1;
            } else if (cmp > 0) {
                break;
            }
        }

        let quote = '';
        let prefix = '';
        let suffix = '';

        if (startIdx !== -1 && endIdx > startIdx) {
            quote = index.normText.slice(startIdx, endIdx).trim();
            prefix = index.normText.slice(Math.max(0, startIdx - 36), startIdx);
            suffix = index.normText.slice(endIdx, Math.min(index.normText.length, endIdx + 36));
        } else {
            quote = normalizeSpaces(range.toString());
        }

        if (!quote) return null;
        if (quote.length > 420) {
            quote = quote.slice(0, 420).trim();
        }

        return { sectionId, quote, prefix, suffix };
    }

    function findBestExactOccurrence(haystack, needle, prefix, suffix) {
        if (!needle) return null;
        let positions = [];
        let from = 0;
        while (true) {
            const idx = haystack.indexOf(needle, from);
            if (idx === -1) break;
            positions.push(idx);
            from = idx + 1;
        }

        // Резервный регистронезависимый поиск
        if (positions.length === 0) {
            const lowHay = haystack.toLowerCase();
            const lowNeedle = needle.toLowerCase();
            from = 0;
            while (true) {
                const idx = lowHay.indexOf(lowNeedle, from);
                if (idx === -1) break;
                positions.push(idx);
                from = idx + 1;
            }
        }

        if (positions.length === 0) return null;
        if (positions.length === 1) {
            return { start: positions[0], end: positions[0] + needle.length, quality: 'exact' };
        }

        let bestPos = positions[0];
        let bestScore = -1;
        const pLen = (prefix || '').length;
        const sLen = (suffix || '').length;

        for (const pos of positions) {
            let score = 0;
            // Совпадение контекста слева (от границы к началу)
            for (let k = 1; k <= pLen && pos - k >= 0; k++) {
                if (haystack[pos - k] === prefix[pLen - k]) score += 2;
                else break;
            }
            // Совпадение контекста справа (от границы к концу)
            const after = pos + needle.length;
            for (let k = 0; k < sLen && after + k < haystack.length; k++) {
                if (haystack[after + k] === suffix[k]) score += 2;
                else break;
            }
            if (score > bestScore) {
                bestScore = score;
                bestPos = pos;
            }
        }

        return { start: bestPos, end: bestPos + needle.length, quality: 'exact' };
    }

    function findFuzzyOccurrence(haystack, quote) {
        if (!quote || quote.length < 18) return null;
        const lowHay = haystack.toLowerCase();
        const lowQuote = quote.toLowerCase();
        const chunkLen = Math.min(28, Math.max(14, Math.floor(lowQuote.length * 0.35)));

        const head = lowQuote.slice(0, chunkLen).trim();
        const tail = lowQuote.slice(lowQuote.length - chunkLen).trim();
        const midStart = Math.max(0, Math.floor((lowQuote.length - chunkLen) / 2));
        const mid = lowQuote.slice(midStart, midStart + chunkLen).trim();

        const hIdx = head.length >= 12 ? lowHay.indexOf(head) : -1;
        const tIdx = tail.length >= 12 ? lowHay.indexOf(tail, hIdx >= 0 ? hIdx : 0) : -1;

        if (hIdx !== -1 && tIdx !== -1 && tIdx >= hIdx && (tIdx + tail.length - hIdx) <= lowQuote.length * 1.8) {
            return { start: hIdx, end: tIdx + tail.length, quality: 'fuzzy' };
        }
        if (hIdx !== -1) {
            return { start: hIdx, end: Math.min(haystack.length, hIdx + Math.min(quote.length, head.length + 12)), quality: 'fuzzy' };
        }
        const mIdx = mid.length >= 12 ? lowHay.indexOf(mid) : -1;
        if (mIdx !== -1) {
            return { start: mIdx, end: mIdx + mid.length, quality: 'fuzzy' };
        }
        if (tIdx !== -1) {
            return { start: tIdx, end: tIdx + tail.length, quality: 'fuzzy' };
        }
        return null;
    }

    function wrapRangeInMarks(index, start, end, className, datasetAttrs, titleText) {
        // Группируем символы по текстовым узлам (безопасно пересекает <code>, <strong>, <td> и т.д.)
        const nodeSegments = new Map();
        for (let i = start; i < end && i < index.charMap.length; i++) {
            const entry = index.charMap[i];
            if (!entry || !entry.node || !entry.node.parentNode) continue;
            const prev = nodeSegments.get(entry.node);
            if (!prev) {
                nodeSegments.set(entry.node, { node: entry.node, rawStart: entry.offset, rawEnd: entry.offset + 1 });
            } else {
                if (entry.offset < prev.rawStart) prev.rawStart = entry.offset;
                if (entry.offset + 1 > prev.rawEnd) prev.rawEnd = entry.offset + 1;
            }
        }

        const segments = Array.from(nodeSegments.values());
        const createdMarks = [];

        for (let i = segments.length - 1; i >= 0; i--) {
            const seg = segments[i];
            const nodeLen = seg.node.nodeValue.length;
            const s = Math.max(0, Math.min(seg.rawStart, nodeLen));
            const e = Math.max(s, Math.min(seg.rawEnd, nodeLen));
            if (e <= s) continue;

            let target = seg.node;
            if (e < nodeLen) target.splitText(e);
            if (s > 0) target = target.splitText(s);

            const mark = document.createElement('mark');
            mark.className = className;
            if (datasetAttrs) {
                Object.keys(datasetAttrs).forEach(k => {
                    mark.dataset[k] = datasetAttrs[k];
                });
            }
            if (titleText) mark.title = titleText;

            target.parentNode.insertBefore(mark, target);
            mark.appendChild(target);
            createdMarks.push(mark);
        }

        return createdMarks;
    }

    function unwrapMarks(selector) {
        const marks = mainEl.querySelectorAll(selector);
        marks.forEach(mark => {
            const parent = mark.parentNode;
            if (!parent) return;
            while (mark.firstChild) {
                parent.insertBefore(mark.firstChild, mark);
            }
            parent.removeChild(mark);
        });
        mainEl.normalize();
    }

    function highlightDraftAnchor(anchor) {
        unwrapMarks('mark.inline-comment-draft');
        if (!anchor || !anchor.quote) return;
        const secEl = (anchor.sectionId && anchor.sectionId !== 'main' && document.getElementById(anchor.sectionId)) || mainEl;
        const idx = buildTextIndex(secEl);
        const match = findBestExactOccurrence(idx.normText, anchor.quote, anchor.prefix, anchor.suffix);
        if (match) {
            wrapRangeInMarks(idx, match.start, match.end, 'inline-comment-draft');
        }
    }

    function applyAllHighlights() {
        unwrapMarks('mark.inline-comment-mark');
        state.anchorInfo.clear();

        const threads = getGroupedThreads();
        for (const thread of threads) {
            const root = thread.root;
            if (root.resolved) {
                state.anchorInfo.set(root.threadId, { quality: 'resolved', sectionId: root.sectionId });
                continue;
            }

            const secEl = (root.sectionId && root.sectionId !== 'main' && document.getElementById(root.sectionId)) || null;
            let scopeEl = null;
            let idx = null;
            let match = null;

            // 1-2. Точный поиск внутри исходного раздела
            if (secEl) {
                idx = buildTextIndex(secEl);
                match = findBestExactOccurrence(idx.normText, root.quote, root.prefix, root.suffix);
                if (match) scopeEl = secEl;
            }
            // 3. Точный поиск по всему документу (если абзац переехал в другой раздел)
            if (!match) {
                idx = buildTextIndex(mainEl);
                match = findBestExactOccurrence(idx.normText, root.quote, root.prefix, root.suffix);
                if (match) scopeEl = mainEl;
            }
            // 4. Мягкий (fuzzy) поиск внутри исходного раздела, затем по всему документу
            if (!match && secEl) {
                idx = buildTextIndex(secEl);
                match = findFuzzyOccurrence(idx.normText, root.quote);
                if (match) scopeEl = secEl;
            }
            if (!match) {
                idx = buildTextIndex(mainEl);
                match = findFuzzyOccurrence(idx.normText, root.quote);
                if (match) scopeEl = mainEl;
            }

            if (match && scopeEl) {
                const cls = 'inline-comment-mark' +
                    (match.quality === 'fuzzy' ? ' is-fuzzy' : '') +
                    (state.activeThreadId === root.threadId ? ' is-active' : '');
                const hint = match.quality === 'fuzzy'
                    ? `${root.author}: ${root.text} (фрагмент изменён в новой версии)`
                    : `${root.author}: ${root.text}`;
                wrapRangeInMarks(idx, match.start, match.end, cls, { threadId: root.threadId }, hint);
                state.anchorInfo.set(root.threadId, { quality: match.quality, sectionId: root.sectionId });
            } else {
                state.anchorInfo.set(root.threadId, { quality: 'detached', sectionId: root.sectionId });
            }
        }
    }

    // ----------------------------------------------------------------------
    // Группировка тредов и форматирование
    // ----------------------------------------------------------------------
    function getGroupedThreads() {
        const map = new Map();
        const sorted = [...state.comments].sort((a, b) =>
            String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
        );

        for (const item of sorted) {
            const tid = item.threadId || item.id;
            if (!map.has(tid)) {
                map.set(tid, { root: null, replies: [] });
            }
            const bucket = map.get(tid);
            if (item.id === tid && !bucket.root) {
                bucket.root = item;
            } else {
                bucket.replies.push(item);
            }
        }

        const threads = [];
        map.forEach(bucket => {
            if (!bucket.root && bucket.replies.length > 0) {
                bucket.root = bucket.replies.shift();
            }
            if (bucket.root) threads.push(bucket);
        });

        // Новые сверху в списке
        threads.sort((a, b) =>
            String(b.root.createdAt || '').localeCompare(String(a.root.createdAt || ''))
        );
        return threads;
    }

    function formatDateTime(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return String(iso);
        return d.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
        });
    }

    function getSavedAuthor() {
        return localStorage.getItem(COMMENTS_CONFIG.authorKey) || '';
    }

    function saveAuthor(name) {
        if (name && name.trim()) {
            localStorage.setItem(COMMENTS_CONFIG.authorKey, name.trim());
        }
    }

    function generateId() {
        return 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    }

    // ----------------------------------------------------------------------
    // Хранилище: Google Sheets (Apps Script) + локальный кэш / localStorage
    // ----------------------------------------------------------------------
    function readLocalCache() {
        try {
            const raw = localStorage.getItem(COMMENTS_CONFIG.storageKey);
            const parsed = raw ? JSON.parse(raw) : [];
            return Array.isArray(parsed) ? parsed : [];
        } catch (_) {
            return [];
        }
    }

    function writeLocalCache(list) {
        try {
            localStorage.setItem(COMMENTS_CONFIG.storageKey, JSON.stringify(list));
        } catch (_) {}
    }

    async function loadCommentsInitial() {
        // Сначала мгновенно показываем локальный кэш
        state.comments = readLocalCache();
        renderAll();

        if (!isRemote) return;
        await fetchRemoteComments(false);
    }

    async function fetchRemoteComments(notify) {
        if (!isRemote) {
            if (notify) showToast('Локальный режим: комментарии хранятся в этом браузере');
            return;
        }
        state.isSyncing = true;
        renderModeStatus();
        try {
            const sep = COMMENTS_CONFIG.apiUrl.includes('?') ? '&' : '?';
            const res = await fetch(`${COMMENTS_CONFIG.apiUrl}${sep}action=list&t=${Date.now()}`);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (!data.ok || !Array.isArray(data.comments)) {
                throw new Error(data.error || 'Некорректный ответ сервера');
            }
            state.comments = data.comments;
            writeLocalCache(state.comments);
            renderAll();
            if (notify) showToast('Комментарии обновлены из Google Sheets');
        } catch (err) {
            console.error('Comments sync error:', err);
            if (notify) showToast('Не удалось загрузить из Google Sheets (показан кэш)');
        } finally {
            state.isSyncing = false;
            renderModeStatus();
        }
    }

    async function postRemote(payload) {
        if (!isRemote) return { ok: true, localOnly: true };
        // ВАЖНО: text/plain;charset=utf-8 исключает CORS preflight OPTIONS в Google Apps Script
        const res = await fetch(COMMENTS_CONFIG.apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(payload)
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || 'Ошибка сохранения');
        return data;
    }

    // ----------------------------------------------------------------------
    // Операции: создание, ответ, Resolve / Reopen, удаление
    // ----------------------------------------------------------------------
    async function createComment({ threadId, anchor, author, text }) {
        const cleanAuthor = author.trim();
        const cleanText = text.trim();
        if (!cleanAuthor || !cleanText) return null;

        saveAuthor(cleanAuthor);
        const id = generateId();
        const effectiveThreadId = threadId || id;
        const item = {
            id,
            threadId: effectiveThreadId,
            sectionId: anchor ? anchor.sectionId : '',
            quote: anchor ? anchor.quote : '',
            prefix: anchor ? anchor.prefix : '',
            suffix: anchor ? anchor.suffix : '',
            author: cleanAuthor,
            text: cleanText,
            resolved: false,
            createdAt: new Date().toISOString(),
            resolvedAt: '',
            resolvedBy: ''
        };

        // Оптимистичное обновление UI
        unwrapMarks('mark.inline-comment-draft');
        state.comments.push(item);
        writeLocalCache(state.comments);
        state.activeThreadId = effectiveThreadId;
        renderAll();

        try {
            await postRemote({ action: 'create', ...item });
            showToast(threadId ? 'Ответ добавлен' : 'Комментарий добавлен');
            return item;
        } catch (err) {
            // Откат при ошибке сети
            state.comments = state.comments.filter(c => c.id !== id);
            writeLocalCache(state.comments);
            renderAll();
            showToast('Ошибка сохранения: ' + err.message);
            return null;
        }
    }

    async function setThreadResolved(threadId, shouldResolve) {
        const root = state.comments.find(c => c.id === threadId && (c.threadId || c.id) === threadId);
        if (!root) return;

        const actor = getSavedAuthor() || 'Участник';
        const prev = { resolved: root.resolved, resolvedAt: root.resolvedAt, resolvedBy: root.resolvedBy };

        root.resolved = shouldResolve;
        root.resolvedAt = shouldResolve ? new Date().toISOString() : '';
        root.resolvedBy = shouldResolve ? actor : '';
        writeLocalCache(state.comments);

        if (shouldResolve && state.activeThreadId === threadId) {
            closePopover();
        }
        renderAll();

        try {
            await postRemote({
                action: shouldResolve ? 'resolve' : 'reopen',
                threadId,
                author: actor
            });
            showToast(shouldResolve ? 'Комментарий отмечен как решённый' : 'Комментарий возвращён в открытые');
        } catch (err) {
            Object.assign(root, prev);
            writeLocalCache(state.comments);
            renderAll();
            showToast('Ошибка обновления статуса: ' + err.message);
        }
    }

    async function deleteCommentItem(id, deleteWholeThread) {
        const snapshot = [...state.comments];
        state.comments = state.comments.filter(c => {
            if (c.id === id) return false;
            if (deleteWholeThread && (c.threadId || c.id) === id) return false;
            return true;
        });
        writeLocalCache(state.comments);

        if (deleteWholeThread && state.activeThreadId === id) {
            closePopover();
        }
        renderAll();

        try {
            await postRemote({ action: 'delete', id, deleteThread: Boolean(deleteWholeThread) });
            showToast(deleteWholeThread ? 'Тред удалён' : 'Ответ удалён');
        } catch (err) {
            state.comments = snapshot;
            writeLocalCache(state.comments);
            renderAll();
            showToast('Ошибка удаления: ' + err.message);
        }
    }

    // ----------------------------------------------------------------------
    // Отрисовка UI: подсветки, бейджи, выдвижная панель, поповеры
    // ----------------------------------------------------------------------
    function renderAll() {
        applyAllHighlights();
        renderCountersAndDrawer();
        if (state.activeThreadId && !ui.popover.hidden && ui.popover.dataset.mode === 'thread') {
            const exists = getGroupedThreads().some(t => t.root.threadId === state.activeThreadId);
            if (exists) {
                renderThreadPopoverContent(state.activeThreadId);
            } else {
                closePopover();
            }
        }
    }

    function renderModeStatus() {
        const dotClass = isRemote ? 'comments-mode-dot is-remote' : 'comments-mode-dot';
        const label = state.isSyncing
            ? 'Синхронизация...'
            : (isRemote ? 'Google Sheets подключён' : 'Локальный режим (localStorage)');
        ui.modeLabel.innerHTML = `<span class="${dotClass}"></span>`;
        ui.modeLabel.appendChild(document.createTextNode(label));
    }

    function renderCountersAndDrawer() {
        const threads = getGroupedThreads();
        const openThreads = threads.filter(t => !t.root.resolved);
        const resolvedThreads = threads.filter(t => t.root.resolved);

        if (openBadgeEl) {
            openBadgeEl.textContent = String(openThreads.length);
            openBadgeEl.hidden = openThreads.length === 0;
        }

        ui.tabOpen.textContent = `Открытые (${openThreads.length})`;
        ui.tabResolved.textContent = `Решённые (${resolvedThreads.length})`;
        ui.tabOpen.classList.toggle('is-active', state.drawerTab === 'open');
        ui.tabResolved.classList.toggle('is-active', state.drawerTab === 'resolved');
        renderModeStatus();

        const list = state.drawerTab === 'open' ? openThreads : resolvedThreads;
        ui.drawerList.innerHTML = '';

        if (list.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'comments-empty';
            empty.textContent = state.drawerTab === 'open'
                ? 'Открытых комментариев пока нет. Выделите любой фрагмент текста в документе и нажмите ПКМ → «Оставить комментарий».'
                : 'Решённых комментариев пока нет.';
            ui.drawerList.appendChild(empty);
            return;
        }

        for (const thread of list) {
            const root = thread.root;
            const info = state.anchorInfo.get(root.threadId) || { quality: 'exact' };

            const card = document.createElement('div');
            card.className = 'drawer-thread-card';

            // Верхняя строка: раздел + статус привязки
            const top = document.createElement('div');
            top.className = 'drawer-thread-top';

            const secSpan = document.createElement('span');
            secSpan.className = 'drawer-thread-section';
            secSpan.textContent = getSectionTitle(root.sectionId);
            top.appendChild(secSpan);

            if (root.resolved) {
                const pill = document.createElement('span');
                pill.className = 'comment-status-pill is-resolved';
                pill.textContent = '✓ Решено';
                top.appendChild(pill);
            } else if (info.quality === 'detached') {
                const pill = document.createElement('span');
                pill.className = 'comment-status-pill is-detached';
                pill.textContent = 'Фрагмент изменён';
                top.appendChild(pill);
            } else if (info.quality === 'fuzzy') {
                const pill = document.createElement('span');
                pill.className = 'comment-status-pill is-detached';
                pill.textContent = '≈ Текст обновлён';
                top.appendChild(pill);
            }
            card.appendChild(top);

            // Цитата
            if (root.quote) {
                const q = document.createElement('div');
                q.className = 'comment-quote-preview';
                q.textContent = '«' + (root.quote.length > 140 ? root.quote.slice(0, 140) + '…' : root.quote) + '»';
                card.appendChild(q);
            }

            // Корневой комментарий
            const msg = document.createElement('div');
            msg.className = 'comment-msg';
            const meta = document.createElement('div');
            meta.className = 'comment-msg-meta';
            const auth = document.createElement('span');
            auth.className = 'comment-msg-author';
            auth.textContent = root.author;
            const time = document.createElement('span');
            time.className = 'comment-msg-time';
            time.textContent = formatDateTime(root.createdAt);
            meta.append(auth, time);

            const body = document.createElement('div');
            body.className = 'comment-msg-text';
            body.textContent = root.text;
            msg.append(meta, body);
            card.appendChild(msg);

            // Инфо о количестве ответов / решении
            if (thread.replies.length > 0 || (root.resolved && root.resolvedBy)) {
                const sub = document.createElement('div');
                sub.style.cssText = 'font-size:0.75rem;color:var(--text-muted);display:flex;justify-content:space-between;gap:8px;';
                const rCount = document.createElement('span');
                rCount.textContent = thread.replies.length > 0 ? `Ответов: ${thread.replies.length}` : '';
                const rInfo = document.createElement('span');
                rInfo.textContent = root.resolved && root.resolvedBy
                    ? `Решил(а): ${root.resolvedBy} ${formatDateTime(root.resolvedAt)}`
                    : '';
                sub.append(rCount, rInfo);
                card.appendChild(sub);
            }

            // Кнопки действий
            const actions = document.createElement('div');
            actions.className = 'drawer-thread-actions';

            const leftBtns = document.createElement('div');
            leftBtns.style.cssText = 'display:flex;gap:6px;';

            const gotoBtn = document.createElement('button');
            gotoBtn.type = 'button';
            gotoBtn.className = 'comment-btn comment-btn-sm';
            gotoBtn.textContent = root.resolved || info.quality === 'detached' ? 'К разделу' : 'Показать';
            gotoBtn.addEventListener('click', () => navigateToThread(root.threadId));

            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'comment-btn comment-btn-sm';
            openBtn.textContent = 'Тред';
            openBtn.addEventListener('click', () => {
                const anchorMark = mainEl.querySelector(`mark.inline-comment-mark[data-thread-id="${CSS.escape(root.threadId)}"]`);
                if (anchorMark) {
                    navigateToThread(root.threadId);
                } else {
                    openThreadPopover(root.threadId, null);
                }
            });
            leftBtns.append(gotoBtn, openBtn);

            const rightBtns = document.createElement('div');
            rightBtns.style.cssText = 'display:flex;gap:6px;';

            const resolveBtn = document.createElement('button');
            resolveBtn.type = 'button';
            resolveBtn.className = root.resolved
                ? 'comment-btn comment-btn-sm'
                : 'comment-btn comment-btn-sm comment-btn-resolve';
            resolveBtn.textContent = root.resolved ? 'Вернуть' : '✓ Решить';
            resolveBtn.addEventListener('click', () => setThreadResolved(root.threadId, !root.resolved));
            rightBtns.appendChild(resolveBtn);

            actions.append(leftBtns, rightBtns);
            card.appendChild(actions);

            ui.drawerList.appendChild(card);
        }
    }

    function positionFloatingEl(el, x, y) {
        el.hidden = false;
        const rect = el.getBoundingClientRect();
        const pad = 12;
        const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
        const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
        el.style.left = left + 'px';
        el.style.top = top + 'px';
    }

    function hideContextMenu() {
        ui.ctxMenu.hidden = true;
    }

    function closePopover() {
        ui.popover.hidden = true;
        ui.popover.innerHTML = '';
        ui.popover.dataset.mode = '';
        state.activeThreadId = null;
        state.pendingAnchor = null;
        unwrapMarks('mark.inline-comment-draft');
        mainEl.querySelectorAll('mark.inline-comment-mark.is-active').forEach(m => m.classList.remove('is-active'));
    }

    function openComposerPopover(anchor, rect) {
        hideContextMenu();
        closePopover();
        state.pendingAnchor = anchor;
        highlightDraftAnchor(anchor);

        ui.popover.dataset.mode = 'compose';
        ui.popover.innerHTML = '';

        const header = document.createElement('div');
        header.className = 'comment-popover-header';
        const title = document.createElement('span');
        title.className = 'comment-popover-title';
        title.textContent = 'Новый комментарий';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'comment-icon-btn';
        closeBtn.innerHTML = '&times;';
        closeBtn.title = 'Закрыть';
        closeBtn.addEventListener('click', closePopover);
        header.append(title, closeBtn);

        const body = document.createElement('form');
        body.className = 'comment-popover-body';

        const quoteEl = document.createElement('div');
        quoteEl.className = 'comment-quote-preview';
        quoteEl.textContent = '«' + (anchor.quote.length > 180 ? anchor.quote.slice(0, 180) + '…' : anchor.quote) + '»';

        const nameWrap = document.createElement('div');
        const nameLabel = document.createElement('label');
        nameLabel.className = 'comment-field-label';
        nameLabel.textContent = 'Ваше имя';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'comment-input';
        nameInput.placeholder = 'Например: Иван';
        nameInput.maxLength = 60;
        nameInput.required = true;
        nameInput.value = getSavedAuthor();
        nameWrap.append(nameLabel, nameInput);

        const textWrap = document.createElement('div');
        const textLabel = document.createElement('label');
        textLabel.className = 'comment-field-label';
        textLabel.textContent = 'Комментарий';
        const textArea = document.createElement('textarea');
        textArea.className = 'comment-textarea';
        textArea.placeholder = 'Опишите замечание или предложение... (Ctrl+Enter для отправки)';
        textArea.maxLength = 3000;
        textArea.required = true;
        textWrap.append(textLabel, textArea);

        const actions = document.createElement('div');
        actions.className = 'comment-actions-row';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'comment-btn';
        cancelBtn.textContent = 'Отмена';
        cancelBtn.addEventListener('click', closePopover);
        const submitBtn = document.createElement('button');
        submitBtn.type = 'submit';
        submitBtn.className = 'comment-btn comment-btn-primary';
        submitBtn.textContent = 'Сохранить';
        actions.append(cancelBtn, submitBtn);

        body.append(quoteEl, nameWrap, textWrap, actions);
        ui.popover.append(header, body);

        const submitForm = async () => {
            if (!nameInput.value.trim()) {
                nameInput.focus();
                return;
            }
            if (!textArea.value.trim()) {
                textArea.focus();
                return;
            }
            submitBtn.disabled = true;
            const created = await createComment({
                threadId: null,
                anchor,
                author: nameInput.value,
                text: textArea.value
            });
            if (created) {
                unwrapMarks('mark.inline-comment-draft');
                openThreadPopover(created.threadId, null);
            } else {
                submitBtn.disabled = false;
            }
        };

        body.addEventListener('submit', e => {
            e.preventDefault();
            submitForm();
        });
        textArea.addEventListener('keydown', e => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                submitForm();
            }
        });

        const posX = rect ? rect.left : (window.innerWidth - 370) / 2;
        const posY = rect ? rect.bottom + 10 : 100;
        positionFloatingEl(ui.popover, posX, posY);

        if (nameInput.value.trim()) {
            textArea.focus();
        } else {
            nameInput.focus();
        }
    }

    function openThreadPopover(threadId, anchorRect) {
        hideContextMenu();
        unwrapMarks('mark.inline-comment-draft');
        state.activeThreadId = threadId;

        mainEl.querySelectorAll('mark.inline-comment-mark').forEach(m => {
            m.classList.toggle('is-active', m.dataset.threadId === threadId);
        });

        ui.popover.dataset.mode = 'thread';
        renderThreadPopoverContent(threadId);

        let rect = anchorRect;
        if (!rect) {
            const firstMark = mainEl.querySelector(`mark.inline-comment-mark[data-thread-id="${CSS.escape(threadId)}"]`);
            if (firstMark) rect = firstMark.getBoundingClientRect();
        }
        const posX = rect ? rect.left : Math.max(16, (window.innerWidth - 370) / 2);
        const posY = rect ? rect.bottom + 10 : 88;
        positionFloatingEl(ui.popover, posX, posY);
    }

    function renderThreadPopoverContent(threadId) {
        const thread = getGroupedThreads().find(t => t.root.threadId === threadId);
        if (!thread) {
            closePopover();
            return;
        }
        const root = thread.root;
        const info = state.anchorInfo.get(threadId) || { quality: 'exact' };

        ui.popover.innerHTML = '';

        // Заголовок
        const header = document.createElement('div');
        header.className = 'comment-popover-header';

        const titleWrap = document.createElement('div');
        titleWrap.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
        const title = document.createElement('span');
        title.className = 'comment-popover-title';
        title.textContent = 'Обсуждение';
        titleWrap.appendChild(title);

        if (root.resolved) {
            const pill = document.createElement('span');
            pill.className = 'comment-status-pill is-resolved';
            pill.textContent = '✓ Решено';
            titleWrap.appendChild(pill);
        } else if (info.quality === 'fuzzy' || info.quality === 'detached') {
            const pill = document.createElement('span');
            pill.className = 'comment-status-pill is-detached';
            pill.textContent = info.quality === 'detached' ? 'Фрагмент изменён' : '≈ Текст обновлён';
            titleWrap.appendChild(pill);
        }

        const headerBtns = document.createElement('div');
        headerBtns.style.cssText = 'display:flex;align-items:center;gap:4px;';

        const resolveBtn = document.createElement('button');
        resolveBtn.type = 'button';
        resolveBtn.className = root.resolved
            ? 'comment-btn comment-btn-sm'
            : 'comment-btn comment-btn-sm comment-btn-resolve';
        resolveBtn.textContent = root.resolved ? 'Вернуть' : '✓ Решить';
        resolveBtn.addEventListener('click', () => setThreadResolved(threadId, !root.resolved));

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'comment-icon-btn';
        closeBtn.innerHTML = '&times;';
        closeBtn.title = 'Закрыть';
        closeBtn.addEventListener('click', closePopover);

        headerBtns.append(resolveBtn, closeBtn);
        header.append(titleWrap, headerBtns);

        // Тело
        const body = document.createElement('div');
        body.className = 'comment-popover-body';

        if (root.quote) {
            const q = document.createElement('div');
            q.className = 'comment-quote-preview';
            q.textContent = '«' + (root.quote.length > 160 ? root.quote.slice(0, 160) + '…' : root.quote) + '»';
            body.appendChild(q);
        }

        // Список сообщений (корень + ответы)
        const msgList = document.createElement('div');
        msgList.className = 'comment-msg-list';

        const allMsgs = [root, ...thread.replies];
        for (const m of allMsgs) {
            const isRoot = m.id === root.id;
            const msgEl = document.createElement('div');
            msgEl.className = 'comment-msg';

            const meta = document.createElement('div');
            meta.className = 'comment-msg-meta';
            const auth = document.createElement('span');
            auth.className = 'comment-msg-author';
            auth.textContent = m.author;
            const tm = document.createElement('span');
            tm.className = 'comment-msg-time';
            tm.textContent = formatDateTime(m.createdAt);
            meta.append(auth, tm);

            const txt = document.createElement('div');
            txt.className = 'comment-msg-text';
            txt.textContent = m.text;

            const foot = document.createElement('div');
            foot.className = 'comment-msg-footer';
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'comment-btn comment-btn-sm comment-btn-danger';
            delBtn.textContent = isRoot ? 'Удалить тред' : 'Удалить';
            delBtn.addEventListener('click', () => {
                const msgConfirm = isRoot ? 'Удалить этот комментарий вместе с ответами?' : 'Удалить этот ответ?';
                if (confirm(msgConfirm)) {
                    deleteCommentItem(m.id, isRoot);
                }
            });
            foot.appendChild(delBtn);

            msgEl.append(meta, txt, foot);
            msgList.appendChild(msgEl);
        }
        body.appendChild(msgList);

        // Форма ответа (для открытых тредов)
        if (!root.resolved) {
            const replyForm = document.createElement('form');
            replyForm.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid var(--border-subtle);';

            const rAuthor = document.createElement('input');
            rAuthor.type = 'text';
            rAuthor.className = 'comment-input';
            rAuthor.placeholder = 'Ваше имя';
            rAuthor.maxLength = 60;
            rAuthor.required = true;
            rAuthor.value = getSavedAuthor();

            const rText = document.createElement('textarea');
            rText.className = 'comment-textarea';
            rText.style.minHeight = '56px';
            rText.placeholder = 'Написать ответ... (Ctrl+Enter)';
            rText.maxLength = 3000;
            rText.required = true;

            const rActions = document.createElement('div');
            rActions.className = 'comment-actions-row';
            const rSubmit = document.createElement('button');
            rSubmit.type = 'submit';
            rSubmit.className = 'comment-btn comment-btn-primary comment-btn-sm';
            rSubmit.textContent = 'Ответить';
            rActions.appendChild(rSubmit);

            const sendReply = async () => {
                if (!rAuthor.value.trim()) { rAuthor.focus(); return; }
                if (!rText.value.trim()) { rText.focus(); return; }
                rSubmit.disabled = true;
                const ok = await createComment({
                    threadId,
                    anchor: {
                        sectionId: root.sectionId,
                        quote: root.quote,
                        prefix: root.prefix,
                        suffix: root.suffix
                    },
                    author: rAuthor.value,
                    text: rText.value
                });
                if (!ok) rSubmit.disabled = false;
            };

            replyForm.addEventListener('submit', e => {
                e.preventDefault();
                sendReply();
            });
            rText.addEventListener('keydown', e => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    sendReply();
                }
            });

            replyForm.append(rAuthor, rText, rActions);
            body.appendChild(replyForm);
        }

        ui.popover.append(header, body);
    }

    function navigateToThread(threadId) {
        const mark = mainEl.querySelector(`mark.inline-comment-mark[data-thread-id="${CSS.escape(threadId)}"]`);
        if (mark) {
            mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
            const allMarks = mainEl.querySelectorAll(`mark.inline-comment-mark[data-thread-id="${CSS.escape(threadId)}"]`);
            allMarks.forEach(m => {
                m.classList.remove('is-pulse');
                void m.offsetWidth;
                m.classList.add('is-pulse');
            });
            setTimeout(() => {
                openThreadPopover(threadId, mark.getBoundingClientRect());
            }, 260);
            return;
        }

        const thread = getGroupedThreads().find(t => t.root.threadId === threadId);
        if (thread && thread.root.sectionId && thread.root.sectionId !== 'main') {
            const sec = document.getElementById(thread.root.sectionId);
            if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        openThreadPopover(threadId, null);
    }

    // ----------------------------------------------------------------------
    // Обработчики событий
    // ----------------------------------------------------------------------

    // ПКМ по выделенному тексту в документе -> кастомное меню «Оставить комментарий»
    mainEl.addEventListener('contextmenu', e => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
            hideContextMenu();
            return;
        }
        const range = sel.getRangeAt(0);
        if (!mainEl.contains(range.startContainer) || !mainEl.contains(range.endContainer)) {
            hideContextMenu();
            return;
        }
        const rawSelected = normalizeSpaces(sel.toString());
        if (!rawSelected) {
            hideContextMenu();
            return;
        }

        const anchor = extractAnchorFromRange(range);
        if (!anchor) return;

        e.preventDefault();
        state.pendingAnchor = anchor;
        state.pendingRect = range.getBoundingClientRect();
        positionFloatingEl(ui.ctxMenu, e.clientX, e.clientY);
    });

    // Действия кастомного ПКМ-меню
    ui.ctxMenu.addEventListener('click', e => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const action = btn.dataset.action;

        if (action === 'comment' && state.pendingAnchor) {
            const anchor = state.pendingAnchor;
            const rect = state.pendingRect;
            window.getSelection()?.removeAllRanges();
            openComposerPopover(anchor, rect);
        } else if (action === 'copy' && state.pendingAnchor) {
            const textToCopy = state.pendingAnchor.quote;
            hideContextMenu();
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(textToCopy).then(() => showToast('Текст скопирован'));
            } else {
                const ta = document.createElement('textarea');
                ta.value = textToCopy;
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                document.body.removeChild(ta);
                showToast('Текст скопирован');
            }
        }
    });

    // Клик по подсвеченному фрагменту в тексте -> открыть тред
    mainEl.addEventListener('click', e => {
        const mark = e.target.closest('mark.inline-comment-mark');
        if (!mark) return;
        // Если пользователь выделил текст поверх подсветки — не открываем поповер
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;

        const tid = mark.dataset.threadId;
        if (tid) {
            e.stopPropagation();
            openThreadPopover(tid, mark.getBoundingClientRect());
        }
    });

    // Кнопка открытия панели комментариев в сайдбаре
    if (drawerToggleBtn) {
        drawerToggleBtn.addEventListener('click', () => {
            ui.drawer.classList.toggle('is-open');
        });
    }

    // События внутри панели (Drawer)
    ui.drawer.addEventListener('click', e => {
        const tabBtn = e.target.closest('.comments-tab');
        if (tabBtn) {
            state.drawerTab = tabBtn.dataset.tab;
            renderCountersAndDrawer();
            return;
        }
        const actionBtn = e.target.closest('[data-action]');
        if (!actionBtn) return;
        const act = actionBtn.dataset.action;
        if (act === 'close-drawer') {
            ui.drawer.classList.remove('is-open');
        } else if (act === 'refresh') {
            fetchRemoteComments(true);
        } else if (act === 'export-json') {
            const blob = new Blob([JSON.stringify(state.comments, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'comments.json';
            a.click();
            URL.revokeObjectURL(url);
            showToast('Файл comments.json сохранён');
        } else if (act === 'import-json') {
            ui.importInput.click();
        }
    });

    ui.importInput.addEventListener('change', async () => {
        const file = ui.importInput.files && ui.importInput.files[0];
        if (!file) return;
        try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            if (!Array.isArray(parsed)) throw new Error('Ожидался JSON-массив комментариев');
            const existingIds = new Set(state.comments.map(c => c.id));
            let added = 0;
            for (const item of parsed) {
                if (item && item.id && item.text && !existingIds.has(item.id)) {
                    state.comments.push(item);
                    existingIds.add(item.id);
                    added++;
                }
            }
            writeLocalCache(state.comments);
            renderAll();
            showToast(`Импортировано комментариев: ${added}`);
        } catch (err) {
            showToast('Ошибка импорта JSON: ' + err.message);
        } finally {
            ui.importInput.value = '';
        }
    });

    // Закрытие контекстного меню / поповера по внешнему клику и Escape
    document.addEventListener('mousedown', e => {
        if (!ui.ctxMenu.hidden && !ui.ctxMenu.contains(e.target)) {
            hideContextMenu();
        }
        if (!ui.popover.hidden && !ui.popover.contains(e.target) && !e.target.closest('mark.inline-comment-mark')) {
            if (!ui.drawer.contains(e.target)) {
                closePopover();
            }
        }
    });

    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            if (!ui.ctxMenu.hidden) {
                hideContextMenu();
            } else if (!ui.popover.hidden) {
                closePopover();
            } else if (ui.drawer.classList.contains('is-open')) {
                ui.drawer.classList.remove('is-open');
            }
        }
    });

    // Загружаем сохранённые комментарии после полной инициализации всех констант и обработчиков
    loadCommentsInitial();
}
