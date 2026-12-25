/**
 * Google Apps Script — бэкенд для встроенных комментариев (стиль Confluence)
 * к статическому документу index.html на GitHub Pages.
 *
 * Как подключить (2 минуты):
 * 1. Создайте пустую Google Таблицу (https://sheets.new).
 * 2. В меню таблицы: Расширения -> Apps Script.
 * 3. Удалите шаблонный код и вставьте весь этот файл целиком, сохраните (Ctrl+S).
 * 4. Нажмите «Начать развёртывание» (Deploy) -> «Новое развёртывание» (New deployment).
 * 5. Тип: «Веб-приложение» (Web app).
 *    - Запуск от имени: «От моего имени» (Me).
 *    - У кого есть доступ: «Все» (Anyone).
 * 6. Нажмите «Начать развёртывание», выдайте доступ своему Google-аккаунту и скопируйте URL вида:
 *    https://script.google.com/macros/s/AKfycb.../exec
 * 7. Вставьте этот URL в поле `apiUrl` в начале файла `script.js` и запушьте в репозиторий.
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
    'resolvedBy'
];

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
    }
    return sheet;
}

function jsonResponse(obj) {
    return ContentService
        .createTextOutput(JSON.stringify(obj))
        .setMimeType(ContentService.MimeType.JSON);
}

function readAllComments(sheet) {
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return [];
    const values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
    const result = [];
    for (let i = 0; i < values.length; i++) {
        const row = values[i];
        if (!row[0]) continue;
        result.push({
            id: String(row[0]),
            threadId: String(row[1] || row[0]),
            sectionId: String(row[2] || ''),
            quote: String(row[3] || ''),
            prefix: String(row[4] || ''),
            suffix: String(row[5] || ''),
            author: String(row[6] || 'Аноним'),
            text: String(row[7] || ''),
            resolved: row[8] === true || String(row[8]).toUpperCase() === 'TRUE',
            createdAt: String(row[9] || ''),
            resolvedAt: String(row[10] || ''),
            resolvedBy: String(row[11] || '')
        });
    }
    return result;
}

function sanitizeText(val, maxLen) {
    const str = String(val == null ? '' : val).trim();
    return str.length > maxLen ? str.slice(0, maxLen) : str;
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
        const payload = JSON.parse(raw);
        const action = String(payload.action || '');
        const sheet = getOrInitSheet();

        if (action === 'create') {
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

            const nextRow = sheet.getLastRow() + 1;
            const rowRange = sheet.getRange(nextRow, 1, 1, HEADERS.length);
            rowRange.setNumberFormat('@');
            rowRange.setValues([[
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
                ''
            ]]);

            return jsonResponse({ ok: true, comment: item });
        }

        if (action === 'resolve' || action === 'reopen') {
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
            const targetId = sanitizeText(payload.id, 64);
            const deleteWholeThread = Boolean(payload.deleteThread);
            const lastRow = sheet.getLastRow();
            if (lastRow <= 1 || !targetId) {
                return jsonResponse({ ok: false, error: 'Комментарий не найден' });
            }

            const ids = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
            let deleted = 0;
            for (let i = ids.length - 1; i >= 0; i--) {
                const rowId = String(ids[i][0]);
                const rowThreadId = String(ids[i][1] || rowId);
                if (rowId === targetId || (deleteWholeThread && rowThreadId === targetId)) {
                    sheet.deleteRow(i + 2);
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
