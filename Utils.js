/**
 * Utils.gs
 * שכבת עזר: קריאה/כתיבה של קבצי JSON ב-Drive (משמשים כ-"DB" זמני),
 * לוגים, ומנגנון מניעת עיבוד כפול (in-progress lock ברמת קובץ).
 */

// ---------- עזר כללי לקבצי JSON בתיקיית הנתונים ----------

/**
 * מחזיר (ויוצר אם צריך) קובץ JSON בתוך DATA_FOLDER_ID.
 * defaultContent - התוכן הראשוני אם הקובץ לא קיים (אובייקט/מערך JS).
 */
function getOrCreateJsonFile_(filename, defaultContent) {
  const folder = DriveApp.getFolderById(CONFIG.DATA_FOLDER_ID);
  const files = folder.getFilesByName(filename);
  if (files.hasNext()) {
    return files.next();
  }
  const file = folder.createFile(filename, JSON.stringify(defaultContent, null, 2), MimeType.PLAIN_TEXT);
  return file;
}

function readJsonFile_(filename, defaultContent) {
  const file = getOrCreateJsonFile_(filename, defaultContent);
  const text = file.getBlob().getDataAsString('UTF-8');
  try {
    return text.trim() ? JSON.parse(text) : defaultContent;
  } catch (e) {
    logError_('readJsonFile_', 'JSON לא תקין בקובץ ' + filename + ': ' + e.message);
    return defaultContent;
  }
}

function writeJsonFile_(filename, data) {
  const file = getOrCreateJsonFile_(filename, data);
  file.setContent(JSON.stringify(data, null, 2));
}

// ---------- DB המועמדים ----------

/**
 * מוסיף רשומה ליומן הפעילות של מועמד - תיעוד כרונולוגי גלוי בדשבורד של כל שלב
 * (טיוטה נוצרה, נשלחה, מועמד הגיב, HR אישר וכו').
 */
function addActivityLogEntry_(fileId, event, details, extraFields) {
  const db = readJsonFile_(CONFIG.DB_FILENAME, []);
  const record = db.find(function(r) { return r.fileId === fileId; });
  if (!record) return;

  const log = record.activityLog || [];
  const entry = { timestamp: new Date().toISOString(), event: event, details: details || '' };
  if (extraFields) Object.assign(entry, extraFields);
  log.push(entry);
  updateCandidateRecord_(fileId, { activityLog: log });
}

function appendCandidateRecord_(record) {
  const lock = LockService.getScriptLock();
  lock.tryLock(10000);
  try {
    const db = readJsonFile_(CONFIG.DB_FILENAME, []);
    db.push(record);
    writeJsonFile_(CONFIG.DB_FILENAME, db);
    return db.length - 1; // אינדקס הרשומה, לשימוש בעדכון החלטה בהמשך
  } finally {
    lock.releaseLock();
  }
}

function updateCandidateRecord_(fileId, updates) {
  const lock = LockService.getScriptLock();
  lock.tryLock(10000);
  try {
    const db = readJsonFile_(CONFIG.DB_FILENAME, []);
    const idx = db.findIndex(r => r.fileId === fileId);
    if (idx === -1) {
      logError_('updateCandidateRecord_', 'רשומה לא נמצאה עבור fileId=' + fileId);
      return;
    }
    db[idx] = Object.assign({}, db[idx], updates);
    writeJsonFile_(CONFIG.DB_FILENAME, db);
  } finally {
    lock.releaseLock();
  }
}

function isFileAlreadyInDb_(fileId) {
  const db = readJsonFile_(CONFIG.DB_FILENAME, []);
  return db.some(r => r.fileId === fileId);
}

// ---------- קריטריוני סף ----------

const DEFAULT_CRITERIA = {
  "criteria": [
    { "id": 1, "description": "12 שנות לימוד לפחות" },
    { "id": 2, "description": "ידיעת השפה האנגלית ברמה כלשהי" },
    { "id": 3, "description": "ידע כלשהו במחשבים או קורס מחשבים" }
  ],
  "notes": "ערוך קובץ זה כדי לעדכן תנאי סף. השינויים ייכנסו לתוקף בהרצה הבאה."
};

function loadCriteria_() {
  return readJsonFile_(CONFIG.CRITERIA_FILENAME, DEFAULT_CRITERIA);
}

// ---------- השוואת פרטי קשר (למשל: קו"ח שצורף מול מה שכבר קיים) ----------

/**
 * משווה שם/טלפון/מייל בין מה שכבר רשום (existing) למה שחולץ טרי מקובץ (fresh).
 * מחזירה מערך שורות טקסט המתארות הבדלים *משמעותיים* בלבד (לא כל שינוי טריוויאלי
 * כמו רווחים/מקפים) - לשימוש בהערת יומן, לא לעדכון אוטומטי של הנתונים עצמם.
 */
function compareContactFields_(existing, fresh) {
  const diffs = [];
  const normName = function(s) { return String(s || '').trim().replace(/\s+/g, ' '); };
  const normDigits = function(s) { return String(s || '').replace(/\D/g, ''); };
  const normEmail = function(s) { return String(s || '').trim().toLowerCase(); };

  // --- שם: מתריע אם אחד "מכיל" את השני (למשל חסר שם משפחה) או שונה לגמרי ---
  const existingName = normName(existing && existing.fullName);
  const freshName = normName(fresh && fresh.fullName);
  if (existingName && freshName && existingName !== freshName) {
    const existingLower = existingName.toLowerCase();
    const freshLower = freshName.toLowerCase();
    if (freshLower.indexOf(existingLower) !== -1 || existingLower.indexOf(freshLower) !== -1) {
      diffs.push('שם חלקי - אצלנו רשום "' + existingName + '", בקו"ח שצורף מופיע "' + freshName + '"');
    } else {
      diffs.push('שם שונה - אצלנו רשום "' + existingName + '", בקו"ח שצורף מופיע "' + freshName + '"');
    }
  }

  // --- טלפון: מתריע אם מספר הספרות שונה (חשד לספרה חסרה) או שהמספרים שונים לגמרי ---
  const existingPhone = normDigits(existing && existing.phone);
  const freshPhone = normDigits(fresh && fresh.phone);
  if (existingPhone && freshPhone && existingPhone !== freshPhone) {
    if (existingPhone.length !== freshPhone.length) {
      diffs.push('טלפון - מספר הספרות שונה: אצלנו "' + (existing.phone || '') + '", בקו"ח שצורף "' + (fresh.phone || '') + '" (ייתכן חסרה ספרה)');
    } else {
      diffs.push('טלפון שונה - אצלנו "' + (existing.phone || '') + '", בקו"ח שצורף "' + (fresh.phone || '') + '"');
    }
  }

  // --- מייל: השוואה מדויקת (אחרי נורמליזציה קלה) ---
  const existingEmail = normEmail(existing && existing.email);
  const freshEmail = normEmail(fresh && fresh.email);
  if (existingEmail && freshEmail && existingEmail !== freshEmail) {
    diffs.push('מייל שונה - אצלנו "' + (existing.email || '') + '", בקו"ח שצורף "' + (fresh.email || '') + '"');
  }

  return diffs;
}

// ---------- לוגים ----------

function logInfo_(context, message) {
  Logger.log('[INFO][' + context + '] ' + message);
  appendLogEntry_('INFO', context, message);
}

function logError_(context, message) {
  Logger.log('[ERROR][' + context + '] ' + message);
  appendLogEntry_('ERROR', context, message);
}

function appendLogEntry_(level, context, message) {
  const lock = LockService.getScriptLock();
  lock.tryLock(10000);
  try {
    const log = readJsonFile_(CONFIG.LOG_FILENAME, []);
    log.push({
      timestamp: new Date().toISOString(),
      level: level,
      context: context,
      message: String(message)
    });
    // שומרים רק 500 רשומות אחרונות כדי שהקובץ לא יתנפח לנצח
    const trimmed = log.length > 500 ? log.slice(log.length - 500) : log;
    writeJsonFile_(CONFIG.LOG_FILENAME, trimmed);
  } catch (e) {
    // אם גם הלוג נכשל - לפחות ל-Logger הרגיל של Apps Script
    Logger.log('[FATAL] כשל בכתיבת לוג: ' + e.message);
  } finally {
    lock.releaseLock();
  }
}

// ---------- מניעת עיבוד כפול (in-progress) ----------

/**
 * מסמן קובץ כ"בעיבוד". מחזיר false אם הוא כבר מסומן (ולא stale) - כלומר יש לדלג עליו.
 */
function tryMarkInProgress_(fileId) {
  const inProgress = readJsonFile_(CONFIG.INPROGRESS_FILENAME, {});
  const now = Date.now();
  const existing = inProgress[fileId];

  if (existing) {
    const ageMinutes = (now - existing) / 60000;
    if (ageMinutes < CONFIG.STALE_LOCK_MINUTES) {
      return false; // עדיין "חי" - כנראה מעובד עכשיו (או ריצה תקועה) - דלג
    }
    // stale - נחשב תקוע, נאפשר טיפול מחדש
    logError_('tryMarkInProgress_', 'lock ישן נמצא עבור ' + fileId + ' (' + ageMinutes.toFixed(1) + ' דק) - מטפלים מחדש');
  }

  inProgress[fileId] = now;
  writeJsonFile_(CONFIG.INPROGRESS_FILENAME, inProgress);
  return true;
}

function clearInProgress_(fileId) {
  const inProgress = readJsonFile_(CONFIG.INPROGRESS_FILENAME, {});
  delete inProgress[fileId];
  writeJsonFile_(CONFIG.INPROGRESS_FILENAME, inProgress);
}

// ---------- מוטקס עצמאי per-function (לא LockService המשותף) ----------

/**
 * מוטקס עצמאי לכל פונקציה בנפרד - למשל checkNewCVs לא חוסם את checkScheduleConfirmations
 * ולהיפך, בניגוד ל-LockService.getScriptLock() המשותף שהיה בעבר גורם לפונקציה איטית אחת
 * (למשל checkNewCVs שמעבד כמה קבצים עם Gemini) לחסום לגמרי פונקציה מהירה אחרת (כמו
 * checkScheduleConfirmations) לדקות ארוכות. ההגנה על הכתיבה המשותפת עצמה (candidates_db.json)
 * עברה לנעילה קצרה וממוקדת ב-appendCandidateRecord_/updateCandidateRecord_ עצמם.
 * maxAgeMinutes - אחרי כמה זמן "לא ננעל" נחשב תקוע (הרצה שקרסה בלי לשחרר) ומתאפשר מחדש.
 */
function tryAcquireProcessMutex_(name, maxAgeMinutes) {
  const props = PropertiesService.getScriptProperties();
  const key = 'MUTEX_' + name;
  const now = Date.now();
  const existing = props.getProperty(key);

  if (existing) {
    const ageMinutes = (now - Number(existing)) / 60000;
    if (ageMinutes < maxAgeMinutes) {
      return false; // עדיין "חי" - הרצה קודמת של *אותה* פונקציה פעילה
    }
  }

  props.setProperty(key, String(now));
  return true;
}

function releaseProcessMutex_(name) {
  PropertiesService.getScriptProperties().deleteProperty('MUTEX_' + name);
}

// ---------- ניקוי JSON שחוזר מה-AI (לפעמים עטוף ב-```json) ----------

function cleanJsonResponse_(text) {
  return text.replace(/```json/gi, '').replace(/```/g, '').trim();
}
