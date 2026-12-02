/**
 * Deep Body Camp: покупки из бота → офлайн-конверсии Метрики → Директ видит покупку.
 *
 * Добавить в тот же проект Apps Script отдельным файлом (Файлы → + → Скрипт → «metrika»).
 * Основной файл deepbodycamp.gs почти не трогаем: только одна строка в api(), см. инструкцию.
 *
 * Цепочка:
 * 1. Лендинг добавляет к ссылке на бот «_c<ClientID>», бот хранит параметр в START_PAYLOAD.
 * 2. Страница оплаты в фоне вызывает  …/exec?api=cid&tid=<Telegram ID>&p=<START_PAYLOAD>
 *    → saveCid() пишет пару «Telegram ID — ClientID» на лист «Метрика».
 * 3. Раз в 30 минут uploadPurchases() берет новые оплаты с листа «Lava.top»,
 *    находит по ID оплаты Telegram ID (лист «Счета»), по нему ClientID
 *    и отправляет покупку в Метрику. Отправленное отмечается на листе «Метрика: отправлено».
 */

// Токен OAuth Яндекса с правом metrika:write. Вписывается только здесь, в GitHub не хранить.
const METRIKA_TOKEN = 'ВСТАВЬТЕ_СЮДА_OAUTH_ТОКЕН_МЕТРИКИ';
const METRIKA_COUNTER = 114672811;
// Идентификатор цели «Покупка» в Метрике (тип «JavaScript-событие»)
const METRIKA_GOAL = 'purchase';

const CID_SHEET = 'Метрика';
const CID_HEADER = ['Дата', 'Telegram ID', 'ClientID', 'Параметр старта'];
const SENT_SHEET = 'Метрика: отправлено';
const SENT_HEADER = ['Отправлено', 'ID оплаты', 'Telegram ID', 'ClientID', 'Сумма', 'Валюта', 'Ответ Метрики', 'Почта', 'Telegram'];

/** Вызов из api(): сохраняет ClientID, пришедший в параметре старта бота. */
function saveCid(p) {
  const tid = String(p.tid || '').trim();
  const payload = String(p.p || '').trim();
  const m = payload.match(/_c(\d{5,30})$/);
  if (!/^\d{3,15}$/.test(tid) || !m) return { ok: false, error: 'no cid' };
  const cid = m[1];
  const sheet = sheetWithHeader(CID_SHEET, CID_HEADER);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const last = sheet.getLastRow();
    if (last > 1) {
      const rows = sheet.getRange(2, 2, last - 1, 2).getValues();
      for (let i = rows.length - 1; i >= 0; i--) {
        if (String(rows[i][0]) === tid && String(rows[i][1]) === cid) return { ok: true, status: 'known' };
      }
    }
    // Храним все пары: у человека могут быть разные устройства. Для выгрузки берется последняя.
    sheet.appendRow([new Date(), "'" + tid, "'" + cid, payload]);
  } finally {
    lock.releaseLock();
  }
  return { ok: true, status: 'saved' };
}

/** Отправляет в Метрику новые оплаты, для которых известен ClientID. */
function uploadPurchases() {
  if (METRIKA_TOKEN.indexOf('ВСТАВЬТЕ') === 0) return;
  const ss = SpreadsheetApp.getActive();
  const lava = ss.getSheetByName(LAVA_SHEET);
  const pay = ss.getSheetByName(PAY_SHEET);
  const cidSheet = ss.getSheetByName(CID_SHEET);
  if (!lava || !pay || !cidSheet || lava.getLastRow() < 2 || cidSheet.getLastRow() < 2) return;
  const sent = sheetWithHeader(SENT_SHEET, SENT_HEADER);

  // ID оплаты → Telegram ID (лист «Счета»: 7-я колонка — ID счета, P_TID — числовой Telegram ID)
  const tidByInvoice = {};
  if (pay.getLastRow() > 1) {
    pay.getRange(2, 1, pay.getLastRow() - 1, Math.max(P_TID, 7)).getValues().forEach(function (r) {
      if (r[6] && r[P_TID - 1]) tidByInvoice[String(r[6])] = String(r[P_TID - 1]);
    });
  }
  // Telegram ID → последний ClientID
  const cidByTid = {};
  cidSheet.getRange(2, 2, cidSheet.getLastRow() - 1, 2).getValues().forEach(function (r) {
    if (r[0] && r[1]) cidByTid[String(r[0])] = String(r[1]);
  });
  // Уже отправленные ID оплат
  const done = {};
  if (sent.getLastRow() > 1) {
    sent.getRange(2, 2, sent.getLastRow() - 1, 1).getValues().forEach(function (r) { done[String(r[0])] = true; });
  }

  const rows = lava.getRange(2, 1, lava.getLastRow() - 1, LAVA_HEADER.length).getValues();
  const batch = [];
  rows.forEach(function (r) {
    const payId = String(r[L_ID - 1] || '');
    if (!payId || done[payId] || r[L_STATUS - 1] !== PAID) return;
    const tid = tidByInvoice[payId];
    const cid = tid ? cidByTid[tid] : '';
    if (!cid) return;
    const date = r[0] instanceof Date ? r[0] : new Date(r[0]);
    batch.push({ payId: payId, tid: tid, cid: cid, ts: Math.floor(date.getTime() / 1000),
                 amount: Number(r[2]) || 0, currency: String(r[3] || 'RUB').toUpperCase(),
                 email: String(r[1] || ''), tg: String(r[L_TG - 1] || '') });
  });
  if (!batch.length) return;

  const csv = ['ClientId,Target,DateTime,Price,Currency'].concat(batch.map(function (b) {
    return [b.cid, METRIKA_GOAL, b.ts, b.amount, b.currency].join(',');
  })).join('\n');
  const url = 'https://api-metrika.yandex.net/management/v1/counter/' + METRIKA_COUNTER +
              '/offline_conversions/upload?client_id_type=CLIENT_ID';
  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    headers: { Authorization: 'OAuth ' + METRIKA_TOKEN },
    payload: { file: Utilities.newBlob(csv, 'text/csv', 'purchases.csv') },
    muteHttpExceptions: true,
  });
  const code = resp.getResponseCode();
  const note = code + ' ' + resp.getContentText().slice(0, 300);
  if (code === 200) {
    const now = new Date();
    batch.forEach(function (b) {
      sent.appendRow([now, b.payId, "'" + b.tid, "'" + b.cid, b.amount, b.currency, note, b.email, b.tg]);
    });
  }
  writeLog(null, 'METRIKA', { status: code === 200 ? 'uploaded' : 'error', count: batch.length, answer: note });
}

/** Меню / запуск вручную один раз: автоотправка раз в 30 минут. */
function installMetrikaTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'uploadPurchases') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('uploadPurchases').timeBased().everyMinutes(30).create();
}

function sheetWithHeader(name, header) {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(header);
    sheet.setFrozenRows(1);
  } else if (sheet.getRange(1, header.length).getValue() !== header[header.length - 1]) {
    // Лист создан прошлой версией — дописываем новые колонки в шапку
    sheet.getRange(1, 1, 1, header.length).setValues([header]);
  }
  return sheet;
}

/** Диагностика: статусы загрузок офлайн-конверсий и список целей счётчика → лист «Лог». Ничего не отправляет. */
function checkMetrika() {
  const opt = { headers: { Authorization: 'OAuth ' + METRIKA_TOKEN }, muteHttpExceptions: true };
  const base = 'https://api-metrika.yandex.net/management/v1/counter/' + METRIKA_COUNTER;
  const up = UrlFetchApp.fetch(base + '/offline_conversions/uploadings', opt);
  const goals = UrlFetchApp.fetch(base + '/goals', opt);
  writeLog(null, 'METRIKA_CHECK', {
    uploadings: up.getResponseCode() + ' ' + up.getContentText().slice(0, 3000),
    goals: goals.getResponseCode() + ' ' + goals.getContentText().slice(0, 3000),
  });
}
