/**
 * Google Apps Script — защищённый бэкенд для встроенных комментариев (стиль Confluence)
 * к статическому документу index.html на GitHub Pages.
 *
 * Встроенная защита от атак и флуда:
 * - Rate-limit на создание комментариев: не более 1 в секунду и 10 в минуту.
 * - Rate-limit на изменение статуса/удаление: не более 20 в минуту.
 * - Защита от переполнения: при превышении порога объёма данных (MAX_DATA_BYTES)
 *   или числа строк (MAX_ROWS_BEFORE_PRUNE) таблица автоматически очищается
 *   с сохранением первых KEEP_FIRST_ROWS (1000) строк комментариев.
 *   (Примечание: технический лимит самого Google Sheets — 10 млн ячеек и ~50 МБ
 *   памяти Apps Script, поэтому порог по умолчанию задан безопасно ниже лимита Google.)
 * - Защита от Formula Injection: текстовый формат '@' + обезвреживание формул (=, +, @).
 * - Мягкое удаление (soft-delete): удалённые через UI записи скрываются с сайта,
 *   но остаются в Google Таблице для восстановления.
 * - Потокобезопасность через LockService.
 */

const SHEET_NAME = 'Comments';
const HEADERS = [
    'id',
    'threadId',
    'sectionId',
    'quote',
    'prefix',
    'suffix',
    'author',
    'text',
    'resolved',
    'createdAt',
    'resolvedAt',
    'resolvedBy',
    'deleted'
];

// Параметры защиты и автоочистки (можно настроить под свою команду)
const RATE_LIMIT_CREATE_INTERVAL_MS = 1000;      // макс. 1 комментарий в секунду
const RATE_LIMIT_CREATE_PER_MIN = 10;            // макс. 10 комментариев в минуту
const RATE_LIMIT_MUTATION_PER_MIN = 20;          // макс. 20 операций resolve/reopen/delete в минуту
const KEEP_FIRST_ROWS = 1000;                    // сколько первых строк комментариев сохранять при очистке
const MAX_ROWS_BEFORE_PRUNE = 10000;             // защитный лимит строк (до таймаута Apps Script)
const MAX_DATA_BYTES = 50 * 1024 * 1024;         // порог объёма текста (50 МБ — безопасный предел для Google Sheets)

const PROP_BYTES_KEY = 'COMMENTS_TOTAL_BYTES';
const CACHE_LAST_CREATE_MS = 'RL_LAST_CREATE_MS';
const CACHE_CREATE_MIN_HITS = 'RL_CREATE_MIN_HITS';
const CACHE_MUTATION_MIN_HITS = 'RL_MUTATION_MIN_HITS';

function getOrInitSheet() {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet) {
        sheet = ss.insertSheet(SHEET_NAME);
    }
    if (sheet.getLastRow() === 0) {
        sheet.appendRow(HEADERS);
        sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
        sheet.setFrozenRows(1);
    } else if (sheet.getLastColumn() < HEADERS.length) {
        // Автомиграция заголовков при обновлении версии скрипта
        const existingCols = sheet.getLastColumn();
        const missing = HEADERS.slice(existingCols);
        const headerRange = sheet.getRange(1, existingCols + 1, 1, missing.length);
        headerRange.setValues([missing]);
        headerRange.setFontWeight('bold');
    }
    return sheet;
}

function jsonResponse(obj) {
    return ContentService
        .createTextOutput(JSON.stringify(obj))
        .setMimeType(ContentService.MimeType.JSON);
}

function sanitizeText(val, maxLen) {
    let str = String(val == null ? '' : val).trim();
    if (str.length > maxLen) {
        str = str.slice(0, maxLen);
    }
    // Защита от CSV / Excel Formula Injection (оставляем обычные списки вида "- пункт")
    if (/^[=+@\t\r]/.test(str) || /^-[A-Za-zА-Яа-я0-9(]/.test(str)) {
        str = ' ' + str;
    }
    return str;
}

function estimateRowBytes(rowArr) {
    let total = 0;
    for (let i = 0; i < rowArr.length; i++) {
        // Приблизительный размер UTF-8 в байтах (кириллица ~2 байта)
        total += Utilities.newBlob(String(rowArr[i] || '')).getBytes().length;
    }
    return total;
}

function recalculateTotalBytes(sheet) {
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return 0;
    const values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
    let total = 0;
    for (let i = 0; i < values.length; i++) {
        total += estimateRowBytes(values[i]);
    }
    PropertiesService.getScriptProperties().setProperty(PROP_BYTES_KEY, String(total));
    return total;
}

function checkRateLimit(kind) {
    const cache = CacheService.getScriptCache();
    const now = Date.now();

    if (kind === 'create') {
        const lastMs = Number(cache.get(CACHE_LAST_CREATE_MS) || '0');
        if (lastMs && (now - lastMs) < RATE_LIMIT_CREATE_INTERVAL_MS) {
            return { ok: false, error: 'Слишком часто: не более 1 комментария в секунду' };
        }

        let hits = [];
        try {
            hits = JSON.parse(cache.get(CACHE_CREATE_MIN_HITS) || '[]');
            if (!Array.isArray(hits)) hits = [];
        } catch (_) {
            hits = [];
        }
        hits = hits.filter(ts => (now - ts) < 60000);
        if (hits.length >= RATE_LIMIT_CREATE_PER_MIN) {
            return { ok: false, error: 'Превышен лимит: не более 10 комментариев в минуту. Подождите немного.' };
        }

        hits.push(now);
        cache.put(CACHE_LAST_CREATE_MS, String(now), 10);
        cache.put(CACHE_CREATE_MIN_HITS, JSON.stringify(hits), 70);
        return { ok: true };
    }

    let mHits = [];
    try {
        mHits = JSON.parse(cache.get(CACHE_MUTATION_MIN_HITS) || '[]');
        if (!Array.isArray(mHits)) mHits = [];
    } catch (_) {
        mHits = [];
    }
    mHits = mHits.filter(ts => (now - ts) < 60000);
    if (mHits.length >= RATE_LIMIT_MUTATION_PER_MIN) {
        return { ok: false, error: 'Слишком много операций за минуту. Подождите немного.' };
    }
    mHits.push(now);
    cache.put(CACHE_MUTATION_MIN_HITS, JSON.stringify(mHits), 70);
    return { ok: true };
}

function pruneIfNeeded(sheet, addedBytes) {
    const props = PropertiesService.getScriptProperties();
    let currentBytes = Number(props.getProperty(PROP_BYTES_KEY));
    if (!Number.isFinite(currentBytes) || currentBytes < 0) {
        currentBytes = recalculateTotalBytes(sheet);
    }
    currentBytes += addedBytes;

    const dataRows = Math.max(0, sheet.getLastRow() - 1);
    const shouldPrune = (currentBytes >= MAX_DATA_BYTES) || (dataRows > MAX_ROWS_BEFORE_PRUNE);

    if (shouldPrune && dataRows > KEEP_FIRST_ROWS) {
        // Сохраняем строку заголовка (1) и первые KEEP_FIRST_ROWS (2..1001),
        // все последующие строки удаляем одним вызовом
        const startDeleteRow = KEEP_FIRST_ROWS + 2;
        const numToDelete = sheet.getLastRow() - (KEEP_FIRST_ROWS + 1);
        if (numToDelete > 0) {
            sheet.deleteRows(startDeleteRow, numToDelete);
        }
        recalculateTotalBytes(sheet);
        return true;
    }

    props.setProperty(PROP_BYTES_KEY, String(currentBytes));
    return false;
}

function readAllComments(sheet) {
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return [];
    const colCount = Math.min(sheet.getLastColumn(), HEADERS.length);
    const values = sheet.getRange(2, 1, lastRow - 1, colCount).getValues();
    const result = [];
    for (let i = 0; i < values.length; i++) {
        const row = values[i];
        if (!row[0]) continue;
        const isDeleted = row[12] === true || String(row[12] || '').toUpperCase() === 'TRUE';
        if (isDeleted) continue;

        result.push({
            id: String(row[0]),
            threadId: String(row[1] || row[0]),
            sectionId: String(row[2] || ''),
            quote: String(row[3] || ''),
            prefix: String(row[4] || ''),
            suffix: String(row[5] || ''),
            author: String(row[6] || 'Аноним'),
            text: String(row[7] || ''),
            resolved: row[8] === true || String(row[8] || '').toUpperCase() === 'TRUE',
            createdAt: String(row[9] || ''),
            resolvedAt: String(row[10] || ''),
            resolvedBy: String(row[11] || '')
        });
    }
    return result;
}

function doGet(e) {
    try {
        const action = (e && e.parameter && e.parameter.action) ? e.parameter.action : 'list';
        const sheet = getOrInitSheet();
        if (action === 'ping') {
            return jsonResponse({ ok: true, status: 'ready' });
        }
        return jsonResponse({ ok: true, comments: readAllComments(sheet) });
    } catch (err) {
        return jsonResponse({ ok: false, error: String(err) });
    }
}

function doPost(e) {
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(10000)) {
        return jsonResponse({ ok: false, error: 'Сервер занят, повторите попытку' });
    }

    try {
        const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
        if (raw.length > 16000) {
            return jsonResponse({ ok: false, error: 'Слишком большой размер запроса' });
        }
        const payload = JSON.parse(raw);
        const action = String(payload.action || '');
        const sheet = getOrInitSheet();

        if (action === 'create') {
            const rl = checkRateLimit('create');
            if (!rl.ok) return jsonResponse(rl);

            const id = sanitizeText(payload.id, 64) || ('c_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
            const threadId = sanitizeText(payload.threadId, 64) || id;
            const author = sanitizeText(payload.author, 60);
            const text = sanitizeText(payload.text, 3000);
            if (!author || !text) {
                return jsonResponse({ ok: false, error: 'Не указаны имя или текст комментария' });
            }

            const item = {
                id: id,
                threadId: threadId,
                sectionId: sanitizeText(payload.sectionId, 64),
                quote: sanitizeText(payload.quote, 500),
                prefix: sanitizeText(payload.prefix, 80),
                suffix: sanitizeText(payload.suffix, 80),
                author: author,
                text: text,
                resolved: false,
                createdAt: sanitizeText(payload.createdAt, 40) || new Date().toISOString(),
                resolvedAt: '',
                resolvedBy: ''
            };

            const rowValues = [
                item.id,
                item.threadId,
                item.sectionId,
                item.quote,
                item.prefix,
                item.suffix,
                item.author,
                item.text,
                'FALSE',
                item.createdAt,
                '',
                '',
                'FALSE'
            ];

            const nextRow = sheet.getLastRow() + 1;
            const rowRange = sheet.getRange(nextRow, 1, 1, HEADERS.length);
            rowRange.setNumberFormat('@');
            rowRange.setValues([rowValues]);

            const pruned = pruneIfNeeded(sheet, estimateRowBytes(rowValues));
            return jsonResponse({ ok: true, comment: item, pruned: pruned });
        }

        if (action === 'resolve' || action === 'reopen') {
            const rl = checkRateLimit('mutation');
            if (!rl.ok) return jsonResponse(rl);

            const targetThreadId = sanitizeText(payload.threadId, 64);
            const actor = sanitizeText(payload.author, 60) || 'Участник';
            const lastRow = sheet.getLastRow();
            if (lastRow <= 1 || !targetThreadId) {
                return jsonResponse({ ok: false, error: 'Тред не найден' });
            }

            const ids = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
            let updated = false;
            const isResolve = action === 'resolve';
            const nowIso = isResolve ? new Date().toISOString() : '';

            for (let i = 0; i < ids.length; i++) {
                const rowId = String(ids[i][0]);
                const rowThreadId = String(ids[i][1] || rowId);
                if (rowId === targetThreadId && rowThreadId === targetThreadId) {
                    const r = i + 2;
                    const resolvedCell = sheet.getRange(r, 9, 1, 1);
                    resolvedCell.setNumberFormat('@');
                    resolvedCell.setValue(isResolve ? 'TRUE' : 'FALSE');
                    const metaRange = sheet.getRange(r, 11, 1, 2);
                    metaRange.setNumberFormat('@');
                    metaRange.setValues([[nowIso, isResolve ? actor : '']]);
                    updated = true;
                    break;
                }
            }
            return jsonResponse({ ok: updated, resolved: isResolve, resolvedAt: nowIso, resolvedBy: isResolve ? actor : '' });
        }

        if (action === 'delete') {
            const rl = checkRateLimit('mutation');
            if (!rl.ok) return jsonResponse(rl);

            const targetId = sanitizeText(payload.id, 64);
            const deleteWholeThread = Boolean(payload.deleteThread);
            const lastRow = sheet.getLastRow();
            if (lastRow <= 1 || !targetId) {
                return jsonResponse({ ok: false, error: 'Комментарий не найден' });
            }

            const ids = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
            let deleted = 0;
            // Мягкое удаление (soft-delete): запись скрывается с сайта, но остаётся в таблице
            for (let i = 0; i < ids.length; i++) {
                const rowId = String(ids[i][0]);
                const rowThreadId = String(ids[i][1] || rowId);
                if (rowId === targetId || (deleteWholeThread && rowThreadId === targetId)) {
                    const delCell = sheet.getRange(i + 2, 13, 1, 1);
                    delCell.setNumberFormat('@');
                    delCell.setValue('TRUE');
                    deleted++;
                }
            }
            return jsonResponse({ ok: deleted > 0, deleted: deleted });
        }

        return jsonResponse({ ok: false, error: 'Неизвестное действие: ' + action });
    } catch (err) {
        return jsonResponse({ ok: false, error: String(err) });
    } finally {
        lock.releaseLock();
    }
}
