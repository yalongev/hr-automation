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

// ---------- DB המועמדים (Google Sheets - לא JSON) ----------
/**
 * מעבר מ-candidates_db.json ל-Sheet בשם "מועמדים": פותר בעיות race condition/נעילה
 * שהיו עם קובץ JSON שנדרס במלואו בכל שמירה. הממשק כלפי שאר הקוד (Code.js/WebApp.js/
 * ScheduleConfirmations.js) לא השתנה - appendCandidateRecord_/updateCandidateRecord_/
 * getCandidateByFileId/isFileAlreadyInDb_/getAllCandidates_ עובדים על אותו מבנה
 * אובייקטים בדיוק כמו קודם. עמודות "מראה" (fileId/שם/טלפון/מייל/סטטוס) קיימות
 * לנוחות עיון ישיר ב-Sheet, אבל הקוד עצמו קורא/כותב תמיד דרך עמודת recordJson -
 * שהיא מקור האמת המלא (כולל אותם שם/טלפון/מייל, בתוך extracted).
 */
const CANDIDATES_SHEET_TAB_NAME = 'מועמדים';
const CANDIDATES_SHEET_PROP_KEY = 'CANDIDATES_SHEET_ID';
const CANDIDATES_SHEET_HEADERS = ['fileId', 'fullName', 'phone', 'email', 'סטטוס', 'processedAt', 'recordJson'];

function getOrCreateCandidatesSheet_() {
  const props = PropertiesService.getScriptProperties();
  let sheetId = props.getProperty(CANDIDATES_SHEET_PROP_KEY);
  let ss = null;

  if (sheetId) {
    try {
      ss = SpreadsheetApp.openById(sheetId);
    } catch (e) {
      sheetId = null; // הקובץ נמחק/לא נגיש - ניצור מחדש במקום לקרוס
    }
  }

  if (!ss) {
    ss = SpreadsheetApp.create('candidates_db');
    const file = DriveApp.getFileById(ss.getId());
    DriveApp.getFolderById(CONFIG.DATA_FOLDER_ID).addFile(file);
    DriveApp.getRootFolder().removeFile(file); // מוציאים מ-My Drive הראשי - נשאר רק בתיקיית הנתונים
    props.setProperty(CANDIDATES_SHEET_PROP_KEY, ss.getId());
    logInfo_('getOrCreateCandidatesSheet_', 'נוצר גיליון מועמדים חדש: ' + ss.getId());
  }

  let sheet = ss.getSheetByName(CANDIDATES_SHEET_TAB_NAME);
  if (!sheet) {
    sheet = ss.getSheets()[0];
    sheet.setName(CANDIDATES_SHEET_TAB_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(CANDIDATES_SHEET_HEADERS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/**
 * מחזיר את מזהה השורה (1-based, כולל כותרת) של מועמד לפי fileId, או 1- אם לא נמצא.
 * סורק רק את עמודת fileId (לא קורא JSON) - זול גם עם הרבה מועמדים.
 */
function findCandidateRowIndex_(sheet, fileId) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  const idColIndex = CANDIDATES_SHEET_HEADERS.indexOf('fileId') + 1;
  const ids = sheet.getRange(2, idColIndex, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (ids[i][0] === fileId) return i + 2;
  }
  return -1;
}

/**
 * בונה שורת Sheet מרשומת מועמד: עמודות "מראה" לנוחות עיון + recordJson מלא (מקור האמת).
 */
function recordToRowValues_(record) {
  const extracted = record.extracted || {};
  const eligible = record.eligibility ? record.eligibility.eligible : null;
  const statusMirror = record.noCv ? 'ללא קו״ח' : (eligible === true ? 'עבר סף' : eligible === false ? 'נדחה' : 'ממתין');
  return [
    record.fileId,
    extracted.fullName || '',
    extracted.phone || '',
    extracted.email || '',
    statusMirror,
    record.processedAt || '',
    JSON.stringify(record)
  ];
}

/**
 * מוסיף רשומה ליומן הפעילות של מועמד - תיעוד כרונולוגי גלוי בדשבורד של כל שלב
 * (טיוטה נוצרה, נשלחה, מועמד הגיב, HR אישר וכו').
 */
function addActivityLogEntry_(fileId, event, details, extraFields) {
  const record = getCandidateByFileId(fileId);
  if (!record) return;

  const log = record.activityLog || [];
  // actor - מי בפועל ביצע את הפעולה (ר' getActingUserEmail_ למטה). מתויג אוטומטית על
  // כל רשומה חדשה כאן, כך שכל קריאה קיימת ל-addActivityLogEntry_ בכל הקבצים מקבלת
  // ייחוס אמיתי בלי לגעת בכל אחת מהן בנפרד.
  const entry = { timestamp: new Date().toISOString(), event: event, details: details || '', actor: getActingUserEmail_() };
  if (extraFields) Object.assign(entry, extraFields);
  log.push(entry);
  updateCandidateRecord_(fileId, { activityLog: log });
}

function appendCandidateRecord_(record) {
  const lock = LockService.getScriptLock();
  lock.tryLock(10000);
  try {
    const sheet = getOrCreateCandidatesSheet_();
    sheet.appendRow(recordToRowValues_(record));
    return sheet.getLastRow() - 2; // שומר על התנהגות דומה לגרסה הקודמת (אינדקס 0-based, לא כולל כותרת)
  } finally {
    lock.releaseLock();
  }
}

function updateCandidateRecord_(fileId, updates) {
  const lock = LockService.getScriptLock();
  lock.tryLock(10000);
  try {
    const sheet = getOrCreateCandidatesSheet_();
    const rowIndex = findCandidateRowIndex_(sheet, fileId);
    if (rowIndex === -1) {
      logError_('updateCandidateRecord_', 'רשומה לא נמצאה עבור fileId=' + fileId);
      return;
    }
    const jsonColIndex = CANDIDATES_SHEET_HEADERS.indexOf('recordJson') + 1;
    const currentRaw = sheet.getRange(rowIndex, jsonColIndex).getValue();
    const current = JSON.parse(currentRaw);
    const updated = Object.assign({}, current, updates);
    sheet.getRange(rowIndex, 1, 1, CANDIDATES_SHEET_HEADERS.length).setValues([recordToRowValues_(updated)]);
  } finally {
    lock.releaseLock();
  }
}

function isFileAlreadyInDb_(fileId) {
  const sheet = getOrCreateCandidatesSheet_();
  return findCandidateRowIndex_(sheet, fileId) !== -1;
}

/**
 * מחזיר את כל המועמדים כמערך אובייקטים - מחליף את readJsonFile_(CONFIG.DB_FILENAME, [])
 * הישן. קורא רק את עמודת recordJson (לא את כל הגיליון).
 */
function getAllCandidates_() {
  const sheet = getOrCreateCandidatesSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const jsonColIndex = CANDIDATES_SHEET_HEADERS.indexOf('recordJson') + 1;
  const values = sheet.getRange(2, jsonColIndex, lastRow - 1, 1).getValues();
  const records = [];
  for (let i = 0; i < values.length; i++) {
    const raw = values[i][0];
    if (!raw) continue;
    try {
      records.push(JSON.parse(raw));
    } catch (e) {
      logError_('getAllCandidates_', 'רשומה פגומה בשורה ' + (i + 2) + ' - דילוג: ' + e.message);
    }
  }
  return records;
}

/**
 * מוחקת את כל שורות הנתונים (משאירה כותרת) - משמשת את resetAllData ב-Code.gs.
 */
function clearAllCandidates_() {
  const sheet = getOrCreateCandidatesSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).clearContent();
}

/**
 * זמן העדכון האחרון (ms) של קובץ ה-Sheet - שימושי ל-long polling זול (ר' waitForDashboardChanges
 * ב-WebApp.gs) בלי לקרוא את כל התוכן בכל בדיקה.
 */
function getCandidatesSheetLastUpdated_() {
  const sheet = getOrCreateCandidatesSheet_();
  return DriveApp.getFileById(sheet.getParent().getId()).getLastUpdated().getTime();
}

// ---------- זהות המשתמש הפעיל ----------

/**
 * מזהה מי בפועל מפעיל את הקוד כרגע, לצורך ייחוס פעולות (יומן פעילות, יצירת/עדכון משרה וכו').
 * Session.getActiveUser().getEmail() מחזיר את המייל האמיתי רק כאשר יש הרשאה לכך - בפועל:
 * כשמישהו פותח את ה-Web App בעצמו (ולא ב-"Only myself"). בהרצה דרך טריגר מתוזמן (checkNewCVs
 * וכו') או כשההרשאה לא מספיקה - מוחזר מחרוזת ריקה, ואז מחזירים "אוטומציה" במקום.
 */
function getActingUserEmail_() {
  try {
    const email = Session.getActiveUser().getEmail();
    return (email && email.trim()) ? email.trim() : 'אוטומציה';
  } catch (e) {
    return 'אוטומציה';
  }
}

/**
 * בודקת האם המייל הנתון מורשה לצפות בדשבורד. הבעלים (מי שפרס את הפרויקט, ר'
 * Session.getEffectiveUser) תמיד מורשה אוטומטית; מעבר לזה - צריך להיות ברשימת
 * CONFIG.ALLOWED_HR_EMAILS (⚙ הגדרות). קריטית כשהרשאת הפריסה עוברת ל-"Anyone" -
 * שם גוגל כבר לא מסננת כלום ברמת הפריסה עצמה, וההגנה חייבת להיות כאן בקוד (ר' doGet ב-WebApp.gs).
 */
function isAllowedHrUser_(email) {
  if (!email) return false;
  try {
    const owner = Session.getEffectiveUser().getEmail();
    if (owner && email.toLowerCase() === owner.toLowerCase()) return true;
  } catch (e) { /* ignore */ }

  const csv = CONFIG.ALLOWED_HR_EMAILS || '';
  const list = csv.split(',').map(function(s) { return s.trim().toLowerCase(); }).filter(Boolean);
  return list.indexOf(email.toLowerCase()) !== -1;
}

// ---------- DB המשרות (Google Sheets, אותו קובץ Spreadsheet כמו "מועמדים") ----------
/**
 * כל משרה פתוחה: שם/תיאור/פרסום/תנאי סף ייעודיים/פעיל-לא פעיל עם תאריכי התחלה-סיום/
 * תיקיית Drive ייעודית (רשות) לניתוב ישיר של קו"ח. אותו דפוס בדיוק כמו "מועמדים" -
 * עמודות "מראה" לנוחות עיון + recordJson מלא כמקור אמת.
 */
const JOBS_SHEET_TAB_NAME = 'משרות';
const JOBS_SHEET_HEADERS = ['id', 'name', 'active', 'startDate', 'endDate', 'recordJson'];

function getOrCreateJobsSheet_() {
  const ss = getOrCreateCandidatesSheet_().getParent(); // אותו Spreadsheet כמו גיליון המועמדים
  let sheet = ss.getSheetByName(JOBS_SHEET_TAB_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(JOBS_SHEET_TAB_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(JOBS_SHEET_HEADERS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function findJobRowIndex_(sheet, jobId) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  const idColIndex = JOBS_SHEET_HEADERS.indexOf('id') + 1;
  const ids = sheet.getRange(2, idColIndex, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (ids[i][0] === jobId) return i + 2;
  }
  return -1;
}

function jobRecordToRowValues_(job) {
  return [
    job.id,
    job.name || '',
    job.active === true,
    job.startDate || '',
    job.endDate || '',
    JSON.stringify(job)
  ];
}

function appendJobRecord_(job) {
  const lock = LockService.getScriptLock();
  lock.tryLock(10000);
  try {
    const sheet = getOrCreateJobsSheet_();
    sheet.appendRow(jobRecordToRowValues_(job));
  } finally {
    lock.releaseLock();
  }
}

function updateJobRecord_(jobId, updates) {
  const lock = LockService.getScriptLock();
  lock.tryLock(10000);
  try {
    const sheet = getOrCreateJobsSheet_();
    const rowIndex = findJobRowIndex_(sheet, jobId);
    if (rowIndex === -1) {
      logError_('updateJobRecord_', 'משרה לא נמצאה עבור id=' + jobId);
      return null;
    }
    const jsonColIndex = JOBS_SHEET_HEADERS.indexOf('recordJson') + 1;
    const current = JSON.parse(sheet.getRange(rowIndex, jsonColIndex).getValue());
    const updated = Object.assign({}, current, updates);
    sheet.getRange(rowIndex, 1, 1, JOBS_SHEET_HEADERS.length).setValues([jobRecordToRowValues_(updated)]);
    return updated;
  } finally {
    lock.releaseLock();
  }
}

function deleteJobRecord_(jobId) {
  const lock = LockService.getScriptLock();
  lock.tryLock(10000);
  try {
    const sheet = getOrCreateJobsSheet_();
    const rowIndex = findJobRowIndex_(sheet, jobId);
    if (rowIndex === -1) return false;
    sheet.deleteRow(rowIndex);
    return true;
  } finally {
    lock.releaseLock();
  }
}

function getAllJobs_() {
  const sheet = getOrCreateJobsSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const jsonColIndex = JOBS_SHEET_HEADERS.indexOf('recordJson') + 1;
  const values = sheet.getRange(2, jsonColIndex, lastRow - 1, 1).getValues();
  const jobs = [];
  for (let i = 0; i < values.length; i++) {
    const raw = values[i][0];
    if (!raw) continue;
    try {
      jobs.push(JSON.parse(raw));
    } catch (e) {
      logError_('getAllJobs_', 'רשומת משרה פגומה בשורה ' + (i + 2) + ' - דילוג: ' + e.message);
    }
  }
  return jobs;
}

function getJobById_(jobId) {
  if (!jobId) return null;
  return getAllJobs_().find(function(j) { return j.id === jobId; }) || null;
}

/**
 * "פעיל בפועל" - לא רק דגל active, גם בטווח תאריכי התחלה/סיום (אם הוגדרו). endDate
 * כולל את כל היום שנבחר (עד 23:59:59) כדי שמשרה לא "תיסגר" כבר בבוקר של יום הסיום עצמו.
 * זו הפונקציה שקובעת אילו משרות בכלל נכנסות לניתוב קו"ח/סיווג AI/רשימת המשרות בדשבורד
 * כ"פתוחות עכשיו" - ה-active הגולמי נשאר בשליטת HR, אבל לא היחיד שקובע.
 */
function isJobEffectivelyActive_(job) {
  if (!job || !job.active) return false;
  const now = new Date();
  if (job.startDate) {
    const sd = new Date(job.startDate);
    if (!isNaN(sd) && sd > now) return false;
  }
  if (job.endDate) {
    const ed = new Date(job.endDate);
    if (!isNaN(ed)) {
      ed.setHours(23, 59, 59, 999);
      if (ed < now) return false;
    }
  }
  return true;
}

function getEffectivelyActiveJobs_() {
  return getAllJobs_().filter(isJobEffectivelyActive_);
}

/**
 * ברירת מחדל לשלב בתהליך משרה (טלפון/פגישה) - autoTrigger=false ו-slotMode="manual" כברירת
 * מחדל, כדי שמשרה חדשה תתנהג בדיוק כמו התהליך הישן (HR יוזם הכל ידנית) עד שמישהו יפעיל
 * אחרת. location רלוונטי רק לשלב הפגישה (isMeeting=true).
 */
function defaultPipelineStage_(isMeeting) {
  const stage = {
    enabled: false,
    autoTrigger: false,
    performerName: '',
    performerPhone: '',
    performerEmail: '',
    slotMode: 'manual', // 'manual' | 'calendar'
    retryCount: 2
  };
  if (isMeeting) stage.location = '';
  return stage;
}

function defaultJobPipeline_() {
  return {
    phoneStage: defaultPipelineStage_(false),
    meetingStage: defaultPipelineStage_(true)
  };
}

/**
 * מנקה/מוודא קלט שלב פייפליין שהגיע מהדשבורד - לא סומכים על קלט גולמי מהלקוח בכתיבה
 * ל-Sheet. שדות חסרים/לא תקינים נופלים לברירת המחדל של defaultPipelineStage_.
 */
function sanitizePipelineStage_(input, isMeeting) {
  const base = defaultPipelineStage_(isMeeting);
  if (!input || typeof input !== 'object') return base;

  let retryCount = Number(input.retryCount);
  if (!Number.isFinite(retryCount)) retryCount = base.retryCount;
  retryCount = Math.max(0, Math.min(10, retryCount));

  const out = {
    enabled: !!input.enabled,
    autoTrigger: !!input.autoTrigger,
    performerName: String(input.performerName || '').trim(),
    performerPhone: String(input.performerPhone || '').trim(),
    performerEmail: String(input.performerEmail || '').trim(),
    slotMode: input.slotMode === 'calendar' ? 'calendar' : 'manual',
    retryCount: retryCount
  };
  if (isMeeting) out.location = String(input.location || '').trim();
  return out;
}

function sanitizeJobPipeline_(input) {
  input = input || {};
  return {
    phoneStage: sanitizePipelineStage_(input.phoneStage, false),
    meetingStage: sanitizePipelineStage_(input.meetingStage, true)
  };
}

/**
 * תנאי הסף לבדיקת מועמד: לפי המשרה המשויכת (jobId) אם יש לה תנאי סף מוגדרים,
 * אחרת נופל חזרה לתנאי הסף הגלובליים/ברירת המחדל הישנים (loadCriteria_) - שימושי
 * למועמד שלא שויך לאף משרה (למשל אין משרות פעילות כלל, או ה-AI לא מצא התאמה).
 */
function getJobCriteria_(jobId) {
  const job = getJobById_(jobId);
  if (job && job.criteria && job.criteria.length) return { criteria: job.criteria };
  return loadCriteria_();
}

// ---------- קריטריוני סף (ברירת מחדל/גלובלית - fallback כשאין משרה משויכת) ----------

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
      message: String(message),
      actor: getActingUserEmail_() // מי בפועל הפעיל את הקוד - "אוטומציה" בהרצת טריגר מתוזמן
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
