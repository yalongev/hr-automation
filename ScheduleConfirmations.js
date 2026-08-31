/**
 * ScheduleConfirmations.gs
 *
 * סורק את תיבת הדואר של המשתמש (אותו חשבון שהריץ את הסקריפט) אחרי תשובות
 * שנוצרו מלחיצה על אחד הכפתורים במייל למועמד (ר' buildConfirmMailtoUrl_ / buildDeclineMailtoUrl_ ב-WebApp.gs).
 *
 * הזיהוי הבסיסי (איזה מועד/האם נדחה) מבוסס על תבנית קבועה בנושא המייל:
 *   "קוד <CODE> [SLOT:YYYY-MM-DDTHH:MM]"  - אישור מועד ספציפי
 *   "קוד <CODE> [SLOT:NONE]"              - אף מועד לא מתאים
 * ולא על פענוח טקסט חופשי - כך שהזיהוי הזה עמיד לחלוטין לניסוח של הנמען.
 *
 * חשוב: הסריקה לא מסתמכת על "נקרא/לא נקרא" (is:unread) - כי אם ה-HR פותח/קורא
 * את המייל ידנית לפני שהאוטומציה מספיקה לרוץ, ה-unread נעלם ותשובה אמיתית הייתה
 * ננטשת לצמיתות. במקום זה שומרים רשימת מזהי הודעות שכבר טופלו (ר' processed_confirmation_messages.json)
 * ובודקים מולה - עמיד לגמרי להתנהגות קריאה של המשתמש.
 *
 * בנוסף, גוף התשובה (שיכול להכיל הערה חופשית שהמועמד הוסיף) נבדק ע"י Gemini כדי לזהות
 * אם יש שם משהו מעבר לתבנית שהטמענו - למשל בקשה, שאלה, או מועד חלופי מוצע.
 */

const SCHEDULE_REPLY_SEARCH_QUERY = 'subject:"אישור מועד ריאיון" in:inbox newer_than:30d';
const SCHEDULE_REPLY_LABEL_NAME = 'HR-Automation/Processed-Confirmations';
const PROCESSED_MESSAGES_FILENAME = 'processed_confirmation_messages.json';
const PROCESSED_MESSAGES_MAX = 1000; // חיתוך רשימה כדי שלא תתנפח לנצח

/**
 * להרצה בטריגר ייעודי משלה (ר' installFunctionTrigger_ ב-Code.gs, ו-setDashboardRefreshEnabled
 * ב-WebApp.gs שמתקינה אותו). לא מחזירה כלום - להשוואה, checkScheduleConfirmationsCore_
 * מחזירה את מזהי המועמדים שהשתנו, לשימוש הדשבורד (ר' checkForScheduleUpdates ב-WebApp.gs)
 * להדגשת שורות שקיבלו עדכון בפועל.
 */
function checkScheduleConfirmations() {
  checkScheduleConfirmationsCore_();
}

/**
 * ליבת הסריקה: תשובות (ב-30 הימים האחרונים, בלי קשר לסטטוס נקרא/לא נקרא), מזהה קוד+מועד,
 * מפעיל בדיקת AI על התוכן, מעדכן DB, מסמן כמטופל לפי מזהה הודעה (לא לפי unread).
 * מחזירה מערך fileId-ים שעודכנו בפועל בהרצה הזו (ריק אם כלום לא השתנה או שדולג עקב נעילה).
 */
function checkScheduleConfirmationsCore_() {
  if (!tryAcquireProcessMutex_('checkScheduleConfirmations', 4)) {
    logInfo_('checkScheduleConfirmations', 'הרצה קודמת עדיין פעילה - מדלגים.');
    return [];
  }

  const updatedFileIds = [];

  try {
    updatedFileIds.push.apply(updatedFileIds, checkDraftsSentStatus_());

    const threads = GmailApp.search(SCHEDULE_REPLY_SEARCH_QUERY, 0, 50);
    if (!threads.length) return updatedFileIds;

    const label = getOrCreateGmailLabel_(SCHEDULE_REPLY_LABEL_NAME);
    const processedIds = readJsonFile_(PROCESSED_MESSAGES_FILENAME, []);
    const processedSet = {};
    processedIds.forEach(function(id) { processedSet[id] = true; });
    let handledCount = 0;
    let newlyProcessed = [];

    for (let t = 0; t < threads.length; t++) {
      const thread = threads[t];
      const messages = thread.getMessages();

      for (let m = 0; m < messages.length; m++) {
        const message = messages[m];
        const msgId = message.getId();
        if (processedSet[msgId]) continue; // כבר טופל בעבר - בלי קשר לנקרא/לא נקרא

        try {
          const parsed = parseConfirmationSubject_(message.getSubject());
          if (!parsed) {
            logError_('checkScheduleConfirmations', 'לא הצלחתי לפענח נושא מייל תשואב: ' + message.getSubject());
            newlyProcessed.push(msgId);
            continue;
          }

          const noteResult = checkForCandidateNote_(message.getPlainBody());
          const updatedFileId = applyConfirmation_(parsed, message.getFrom(), noteResult);

          if (updatedFileId) {
            handledCount++;
            updatedFileIds.push(updatedFileId);
            const summary = parsed.declined ? 'ביקש/ה מועד חלופי' : (parsed.slotDate + ' ' + parsed.slotTime);
            logInfo_('checkScheduleConfirmations', 'עודכן מועמד: קוד ' + parsed.confirmCode + ' -> ' + summary +
              (noteResult.hasNote ? ' | נמצאה הערה: ' + noteResult.note : ''));
          } else {
            logError_('checkScheduleConfirmations', 'קוד אישור לא נמצא ב-DB: ' + parsed.confirmCode);
          }

          newlyProcessed.push(msgId);
        } catch (err) {
          logError_('checkScheduleConfirmations', 'כשל בטיפול בהודעה: ' + err.message);
          if (String(err.message).indexOf('QUOTA_EXCEEDED_DAILY') === 0 || String(err.message).indexOf('QUOTA_PAUSED') === 0) {
            // לא מסמנים כמטופל - ננסה שוב בהרצה הבאה
            if (newlyProcessed.length) {
              const merged = processedIds.concat(newlyProcessed);
              writeJsonFile_(PROCESSED_MESSAGES_FILENAME, merged.slice(-PROCESSED_MESSAGES_MAX));
            }
            return updatedFileIds;
          }
        }
      }
      thread.addLabel(label); // רק לסימון ויזואלי ב-Gmail, לא משמש עוד לוגיקת סינון
    }

    if (newlyProcessed.length) {
      const merged = processedIds.concat(newlyProcessed);
      writeJsonFile_(PROCESSED_MESSAGES_FILENAME, merged.slice(-PROCESSED_MESSAGES_MAX));
    }

    if (handledCount > 0) {
      logInfo_('checkScheduleConfirmations', 'עודכנו ' + handledCount + ' תשובות מועמדים.');
    }

    return updatedFileIds;
  } finally {
    releaseProcessMutex_('checkScheduleConfirmations');
  }
}

/**
 * מפענח נושא מייל בפורמט:
 *   "אישור מועד ריאיון - קוד ABC123 [SLOT:2026-08-25T10:00]"  -> מועד ספציפי
 *   "אישור מועד ריאיון - קוד ABC123 [SLOT:NONE]"              -> נדחו כל המועדים
 * מחזיר { confirmCode, declined, slotDate, slotTime } או null אם לא תואם לתבנית בכלל.
 */
function parseConfirmationSubject_(subject) {
  const codeMatch = subject.match(/קוד\s+([A-Za-z0-9]+)/);
  const slotMatch = subject.match(/\[SLOT:(NONE|\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\]/);
  if (!codeMatch || !slotMatch) return null;

  const confirmCode = codeMatch[1].toUpperCase();
  const raw = slotMatch[1];

  if (raw === 'NONE') {
    return { confirmCode: confirmCode, declined: true, slotDate: null, slotTime: null };
  }
  const parts = raw.split('T');
  return { confirmCode: confirmCode, declined: false, slotDate: parts[0], slotTime: parts[1] };
}

/**
 * שולח את גוף התשובה ל-Gemini כדי לזהות אם המועמד הוסיף תוכן משמעותי מעבר לתבנית
 * הקבועה שהטמענו בקישור ה-mailto (למשל בקשה, שאלה, או מועד חלופי מוצע בטקסט חופשי).
 * לא קריטי לתפקוד הבסיסי - אם הבדיקה נכשלת (כולל מכסת Gemini), פשוט מסמנים hasNote:false
 * ולא חוסמים את עדכון האישור עצמו.
 */
function checkForCandidateNote_(bodyText) {
  const instruction =
    'זו תשובת מייל של מועמד לגבי תיאום ראיון טלפוני. חלק מהטקסט הוא תבנית קבועה שהוטמעה מראש ' +
    '(משפט כמו "מאשר/ת את המועד..." או "אף אחד מהמועדים המוצעים לא מתאים לי... מועדים חלופיים...אפשר לכתוב כאן בחופשיות"). ' +
    'בדוק אם המועמד כתב בפועל תוכן משמעותי מעבר לתבנית עצמה - הערה אישית, שאלה, בקשה, או הצעת מועד חלופי בטקסט חופשי. ' +
    'התעלם משורות ריקות/הנחיות שהוטמעו מראש. החזר אך ורק JSON תקני, ללא markdown fences, בפורמט: ' +
    '{ "hasNote": true/false, "note": "התוכן הרלוונטי בעברית, תמציתי, או מחרוזת ריקה אם אין" }.\n\n' +
    'תוכן ההודעה:\n' + bodyText;

  try {
    const raw = callGemini_([{ text: instruction }]);
    const result = safeParseJson_(raw, 'candidate-note-check');
    result.checkedAt = new Date().toISOString();
    return result;
  } catch (err) {
    logError_('checkForCandidateNote_', 'כשל בבדיקת AI להערה בתשובת מועמד (לא חוסם): ' + err.message);
    return { hasNote: false, note: '', checkFailed: true, checkedAt: new Date().toISOString() };
  }
}

/**
 * מאתר את הרשומה ואת "המנה" (batch) הרלוונטית של המועדים שהוצעו - בין אם הקוד שייך
 * להצעה הנוכחית (scheduling.confirmCode) או להצעה ישנה יותר שהוחלפה (scheduling.history).
 * חשוב כדי לדעת מול איזו רשימת מועדים בדיוק לאמת את התשובה שחזרה.
 */
function findScheduleMatch_(confirmCode) {
  const db = readJsonFile_(CONFIG.DB_FILENAME, []);

  for (let i = 0; i < db.length; i++) {
    const record = db[i];
    if (!record.scheduling) continue;

    if (record.scheduling.confirmCode === confirmCode) {
      return { record: record, proposedSlots: record.scheduling.proposedSlots || [], isCurrentBatch: true };
    }

    const history = record.scheduling.history || [];
    for (let h = 0; h < history.length; h++) {
      if (history[h].confirmCode === confirmCode) {
        return { record: record, proposedSlots: history[h].proposedSlots || [], isCurrentBatch: false };
      }
    }
  }
  return null;
}

function slotExistsInList_(slotDate, slotTime, list) {
  return list.some(function(s) { return s.date === slotDate && s.time === slotTime; });
}

/**
 * מעדכן את רשומת המועמד לפי תשובה שחזרה. מבצע אימות קריטי: אם המועד שחזר בנושא המייל
 * אינו אחד מהמועדים שבאמת הוצעו לאותו קוד אישור - לא מאשרים בעיוורון, אלא מסמנים
 * needsReview כדי שאדם יבדוק ידנית (ייתכן עריכה ידנית של הנושא, מקרה קצה, וכו').
 * אם המועמד כבר אישר בעבר ועכשיו שולח תשובה נוספת (שינה דעה) - התשובה הקודמת נשמרת
 * ב-confirmationHistory במקום להיעלם בלי עקבות.
 */
function applyConfirmation_(parsed, repliedFrom, noteResult) {
  const match = findScheduleMatch_(parsed.confirmCode);
  if (!match) return null;

  const record = match.record;
  const prevScheduling = record.scheduling;
  const confirmationHistory = prevScheduling.confirmationHistory || [];

  // אם כבר הייתה החלטה קודמת (אישור/דחייה) - נשמרת בהיסטוריה לפני שדורסים אותה
  if (prevScheduling.confirmedAt) {
    confirmationHistory.push({
      confirmedSlot: prevScheduling.confirmedSlot,
      declinedAllSlots: prevScheduling.declinedAllSlots,
      confirmedAt: prevScheduling.confirmedAt,
      confirmedFrom: prevScheduling.confirmedFrom,
      supersededAt: new Date().toISOString()
    });
  }

  const updatedScheduling = Object.assign({}, prevScheduling, {
    confirmedAt: new Date().toISOString(),
    confirmedFrom: repliedFrom,
    candidateNote: noteResult,
    confirmationHistory: confirmationHistory
  });

  if (parsed.declined) {
    updatedScheduling.declinedAllSlots = true;
    updatedScheduling.confirmedSlot = null;
    updatedScheduling.needsReview = false;
    updateCandidateRecord_(record.fileId, { scheduling: updatedScheduling });
    addActivityLogEntry_(record.fileId, 'candidate_declined',
      'מועמד/ת ביקש/ה מועד חלופי' + (noteResult && noteResult.hasNote ? ' | הערה: ' + noteResult.note : ''));
    return record.fileId;
  }

  const isValid = slotExistsInList_(parsed.slotDate, parsed.slotTime, match.proposedSlots);
  if (isValid) {
    updatedScheduling.declinedAllSlots = false;
    updatedScheduling.confirmedSlot = { date: parsed.slotDate, time: parsed.slotTime };
    updatedScheduling.needsReview = false;
    // חשוב: אישור שהתקבל אוטומטית ממייל אינו סופי - HR חייב לאשר בפירוש בדשבורד (finalizeScheduling)
    updatedScheduling.finalizedByHR = false;
    updatedScheduling.finalizedAt = null;
    updateCandidateRecord_(record.fileId, { scheduling: updatedScheduling });
    addActivityLogEntry_(record.fileId, 'candidate_confirmed',
      'מועמד/ת אישר/ה מועד: ' + parsed.slotDate + ' ' + parsed.slotTime +
      (noteResult && noteResult.hasNote ? ' | הערה: ' + noteResult.note : ''));
  } else {
    // המועד שחזר לא תואם לאף מועד שבאמת הוצע - לא נאשר אוטומטית, מסמנים לבדיקה ידנית
    updatedScheduling.needsReview = true;
    updatedScheduling.reviewReason = 'התקבל מועד (' + parsed.slotDate + ' ' + parsed.slotTime +
      ') שאינו תואם לאף אחד מהמועדים שהוצעו במקור לקוד ' + parsed.confirmCode + '.';
    updatedScheduling.claimedSlot = { date: parsed.slotDate, time: parsed.slotTime };
    logError_('applyConfirmation_', updatedScheduling.reviewReason);
    updateCandidateRecord_(record.fileId, { scheduling: updatedScheduling });
    addActivityLogEntry_(record.fileId, 'needs_review', updatedScheduling.reviewReason);
  }

  return record.fileId;
}

/**
 * בדיקה תקופתית: בודקת מול Gmail אם טיוטות שנוצרו כבר נשלחו (לא נמצאות יותר ברשימת
 * הטיוטות), ומתעדת "draft_sent" ביומן הפעילות בפעם הראשונה שמזוהה כנשלחה. מכסה שלושה
 * סוגי טיוטות: הצעת המועדים הראשונית, מייל היומן למועמד, ומייל היומן/חייגן למבצע השיחה.
 * מחזירה מערך fileId-ים שעודכנו. לא קריטית לתפקוד - עוטפת בטיפול שגיאות בנפרד.
 */
function checkDraftsSentStatus_() {
  const updated = [];
  try {
    const db = readJsonFile_(CONFIG.DB_FILENAME, []);
    const pendingDraftIds = {};
    GmailApp.getDrafts().forEach(function(d) { pendingDraftIds[d.getId()] = true; });

    db.forEach(function(r) {
      if (!r.scheduling) return;
      const loggedEvents = (r.activityLog || []).map(function(a) { return a.event + '|' + (a.details || ''); });
      let changedThisRecord = false;

      // טיוטת הצעת המועדים הראשונית
      if (r.scheduling.draftId && !r.scheduling.confirmedSlot && !r.scheduling.declinedAllSlots &&
          !loggedEvents.some(function(e) { return e.indexOf('draft_sent|') === 0; }) &&
          !pendingDraftIds[r.scheduling.draftId]) {
        addActivityLogEntry_(r.fileId, 'draft_sent', 'הטיוטה זוהתה כנשלחה (כבר לא ברשימת הטיוטות).');
        changedThisRecord = true;
      }

      // שתי טיוטות הסיום (יומן למועמד + יומן/חייגן למבצע השיחה)
      const fd = r.scheduling.finalizationDrafts;
      if (fd) {
        if (fd.candidateDraftId && !loggedEvents.some(function(e) { return e === 'draft_sent|טיוטת יומן למועמד/ת זוהתה כנשלחה.'; }) &&
            !pendingDraftIds[fd.candidateDraftId]) {
          addActivityLogEntry_(r.fileId, 'draft_sent', 'טיוטת יומן למועמד/ת זוהתה כנשלחה.');
          changedThisRecord = true;
        }
        if (fd.callerDraftId && !loggedEvents.some(function(e) { return e === 'draft_sent|טיוטת יומן/חייגן למבצע השיחה זוהתה כנשלחה.'; }) &&
            !pendingDraftIds[fd.callerDraftId]) {
          addActivityLogEntry_(r.fileId, 'draft_sent', 'טיוטת יומן/חייגן למבצע השיחה זוהתה כנשלחה.');
          changedThisRecord = true;
        }
      }

      if (changedThisRecord) updated.push(r.fileId);
    });
  } catch (err) {
    logError_('checkDraftsSentStatus_', 'כשל לא קריטי בבדיקת סטטוס טיוטות: ' + err.message);
  }
  return updated;
}

function getOrCreateGmailLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}
