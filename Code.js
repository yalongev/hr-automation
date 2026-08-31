/**
 * Code.gs
 * הפונקציה הראשית שרצה בטריגר.
 *
 * הגנה מפני עיבוד כפול - שתי שכבות:
 *  א. מוטקס עצמאי (tryAcquireProcessMutex_) - מונע הרצה מקבילה של הפונקציה כולה
 *     (למקרה שהרצה קודמת התארכה והטריגר הבא כבר זינק). *לא* חוסם פונקציות אחרות
 *     (כמו checkScheduleConfirmations) - זו הייתה בעיה עם LockService המשותף הישן:
 *     עיבוד קורות חיים איטי (Gemini) היה חוסם לגמרי בדיקת תשובות מועמדים לדקות ארוכות.
 *  ב. סימון per-file ב-in-progress.json + בדיקה מול ה-DB - מונע מצב שבו קובץ
 *     כבר נכתב ל-DB אך נכשל *לפני* שהוזז מהתיקייה (יעובד רק פעם אחת).
 */

function checkNewCVs() {
  if (!tryAcquireProcessMutex_('checkNewCVs', 6)) {
    logInfo_('checkNewCVs', 'הרצה קודמת עדיין פעילה - מדלגים על ההרצה הזו.');
    return;
  }

  try {
    if (isQuotaPaused_()) {
      logInfo_('checkNewCVs', 'מכסת Gemini היומית עדיין מושהית - מדלגים על ההרצה הזו.');
      return;
    }

    // תיקון עצמי: משלים בדיקות סף שנשארו תקועות (eligibility: null) מהרצות קודמות שנכשלו בשלב 2
    retryPendingEligibility_();

    // המשרות הפעילות כרגע (ר' isJobEffectivelyActive_ ב-Utils.gs) - גם לניתוב לפי
    // תיקייה ייעודית, וגם כרשימת המועמדות לסיווג AI של קבצים לא ממוינים.
    const activeJobs = getEffectivelyActiveJobs_();
    let processedCount = 0;
    let stoppedOnQuota = false;
    const stopOnQuota_ = function() { stoppedOnQuota = true; };

    // שלב א': תיקיית הקליטה הראשית - קבצים לא ממוינים, ה-AI יסווג לכל היותר משרה אחת מתוכם.
    // (תיקיות ייעודיות של משרות שנוצרות דרך "הוסף משרה" נוצרות *בתוך* תיקייה זו, ולכן
    // getFiles() כאן - שאינו רקורסיבי - לא "רואה" אותן ולא כופל עיבוד.)
    processedCount += processFolderForCVs_(DriveApp.getFolderById(CONFIG.SOURCE_FOLDER_ID), null, activeJobs, stopOnQuota_);

    // שלב ב': תיקייה ייעודית לכל משרה פעילה עם folderId - כבר ידוע לאיזו משרה, בלי סיווג.
    if (!stoppedOnQuota) {
      activeJobs.forEach(function(job) {
        if (stoppedOnQuota || !job.folderId) return;
        try {
          const jobFolder = DriveApp.getFolderById(job.folderId);
          processedCount += processFolderForCVs_(jobFolder, job.id, activeJobs, stopOnQuota_);
        } catch (err) {
          logError_('checkNewCVs', 'כשל בגישה לתיקיית המשרה "' + job.name + '" (folderId=' + job.folderId + '): ' + err.message);
        }
      });
    }

    logInfo_('checkNewCVs', 'ההרצה הסתיימה. קבצים שעובדו בהצלחה: ' + processedCount);
  } finally {
    releaseProcessMutex_('checkNewCVs');
  }
}

/**
 * סורקת תיקייה בודדת ומעבדת קבצים חדשים שבה - הלוגיקה המשותפת שהייתה בעבר בגוף
 * checkNewCVs עצמה, מופרדת כדי לתמוך גם בתיקיית הקליטה הראשית וגם בתיקיות ייעודיות
 * של משרות באותה הרצה. knownJobId - null אם התיקייה היא תיקיית הקליטה הראשית (יסווג
 * ה-AI), או מזהה משרה אם זו תיקייה ייעודית שכבר ידועה מראש. מחזירה כמה קבצים עובדו.
 */
function processFolderForCVs_(folder, knownJobId, activeJobs, onQuotaStop) {
  const files = folder.getFiles();
  let processedCount = 0;

  while (files.hasNext()) {
    const file = files.next();
    const fileId = file.getId();

    // דילוג על קובץ שכבר נמצא ב-DB (כבר טופל בעבר, ומסיבה כלשהי עוד לא הוזז)
    if (isFileAlreadyInDb_(fileId)) {
      logInfo_('checkNewCVs', 'קובץ ' + file.getName() + ' כבר קיים ב-DB - מדלגים.');
      continue;
    }

    // דילוג על קובץ שנמצא כרגע "בעיבוד" (הרצה מקבילה/קודמת שלא הסתיימה)
    if (!tryMarkInProgress_(fileId)) {
      logInfo_('checkNewCVs', 'קובץ ' + file.getName() + ' מסומן כ-in-progress - מדלגים.');
      continue;
    }

    try {
      processCV_(file, knownJobId, activeJobs);
      processedCount++;
    } catch (err) {
      handleFileError_(file, err);
      // אם זו שגיאת quota יומי - אין טעם להמשיך לשאר הקבצים (בתיקייה הזו ובאלה שאחריה)
      if (String(err.message).indexOf('QUOTA_EXCEEDED_DAILY') === 0 ||
          String(err.message).indexOf('QUOTA_PAUSED') === 0) {
        logError_('checkNewCVs', 'עצירת ההרצה עקב חריגת מכסה יומית.');
        clearInProgress_(fileId);
        if (onQuotaStop) onQuotaStop();
        break;
      }
    } finally {
      clearInProgress_(fileId);
    }
  }
  return processedCount;
}

function buildEligibilityInstruction_(extracted, criteria) {
  return 'להלן פרטי מועמד שחולצו מקורות חיים, ורשימת תנאי סף. עבור כל תנאי סף, קבע האם המועמד עומד בו. ' +
    'אל תסתפק בחיפוש מילולי מדויק בלבד - אם יש בנתונים אינדיקציה עקיפה אך סבירה וחזקה לכך שהתנאי מתקיים ' +
    '(למשל: השכלה מתמטית/טכנית מתקדמת (יחידות לימוד גבוהות במתמטיקה, פיזיקה וכד\') כאינדיקציה סבירה ליכולת ' +
    'וסביר להניח שגם ידע/יכולת מחשבים בסיסית, גם אם "מחשבים" לא הוזכר במפורש בקורות החיים) - ניתן לסמן ' +
    'שהתנאי עובר על בסיס ההיגיון הזה, אך ורק אם ההיגיון באמת סביר וישיר, לא ניחוש רחוק. ' +
    'אם אין שום אינדיקציה קשורה בכלל - סמן כלא עובר עם הסבר "מידע חסר". ' +
    'לכל תנאי, ציין גם "basis": "explicit" (נאמר במפורש בקורות החיים), "inferred" (הוסק בהיגיון סביר מנתונים קשורים), ' +
    'או "missing" (אין מידע קשור). היה שקוף - תמיד ציין ב-reason מה בדיוק הבסיס להחלטה, ' +
    'כדי ש-HR אנושי יוכל לבדוק את ההיגיון בעצמו ולא יסתמך על "קופסה שחורה". ' +
    'החזר אך ורק אובייקט JSON תקני (ללא markdown fences) בפורמט: ' +
    '{ "eligible": true/false, "perCriterion": [{"id":1,"pass":true/false,"basis":"explicit/inferred/missing","reason":"..."}], "overallReason": "..." }. ' +
    '"eligible" הוא true רק אם כל תנאי הסף עוברים.\n\n' +
    'פרטי מועמד: ' + JSON.stringify(extracted) + '\n\n' +
    'תנאי סף: ' + JSON.stringify(criteria.criteria);
}

/**
 * מבקשת מה-AI לבחור לאיזו משרה פתוחה (מתוך activeJobs) המועמד הכי מתאים, על בסיס
 * הפרטים שחולצו מקורות החיים מול שם+תיאור כל משרה. משמשת רק לקבצים שלא הגיעו מתיקייה
 * ייעודית של משרה ספציפית (שם השיוך כבר ידוע מראש, בלי צורך בסיווג).
 */
function buildJobClassificationInstruction_(extracted, activeJobs) {
  const jobsSummary = activeJobs.map(function(j) {
    return { id: j.id, name: j.name, description: j.description || '' };
  });
  return 'להלן פרטי מועמד שחולצו מקורות חיים, ורשימת משרות פתוחות. קבע לאיזו משרה המועמד הכי מתאים, ' +
    'על סמך תיאור המשרה מול הניסיון/השכלה/כישורי המועמד. אם אין שום התאמה סבירה לאף משרה - ' +
    'החזר jobId: null. אם כמה משרות מתאימות - בחר את המתאימה ביותר בלבד, לא כמה. ' +
    'החזר אך ורק אובייקט JSON תקני (ללא markdown fences) בפורמט: ' +
    '{ "jobId": "..." או null, "reason": "הסבר קצר לבחירה" }.\n\n' +
    'פרטי מועמד: ' + JSON.stringify(extracted) + '\n\n' +
    'משרות פתוחות: ' + JSON.stringify(jobsSummary);
}

function classifyJobForCandidate_(extracted, activeJobs) {
  const raw = callGemini_([{ text: buildJobClassificationInstruction_(extracted, activeJobs) }]);
  const parsed = safeParseJson_(raw, 'job-classification');
  // ולידציה - jobId חייב להיות אחת מהמשרות שהוצגו בפועל ל-AI, כדי למנוע "המצאת" מזהה
  if (parsed.jobId && !activeJobs.some(function(j) { return j.id === parsed.jobId; })) {
    logError_('classifyJobForCandidate_', 'ה-AI החזיר jobId לא מוכר (' + parsed.jobId + ') - מתעלמים, נשאר ללא שיוך.');
    parsed.jobId = null;
  }
  return parsed;
}

/**
 * עובר על כל הרשומות ב-DB שהחילוץ שלהן הצליח אך בדיקת הסף נכשלה (eligibility === null),
 * ומנסה להשלים רק את שלב הסף - בלי לגעת שוב בקובץ המקורי או לחלץ מחדש.
 * מזיז את הקובץ לתיקיית "טופל" לפי fileId ברגע שההשלמה מצליחה, בלי קשר לאיפה הוא נמצא כרגע
 * (יכול להיות עדיין בתיקיית השגיאות מהכישלון המקורי).
 */
function retryPendingEligibility_() {
  const db = getAllCandidates_();
  const pending = db.filter(r => !r.eligibility);
  if (!pending.length) return;

  logInfo_('retryPendingEligibility_', 'נמצאו ' + pending.length + ' רשומות עם בדיקת סף לא שלמה - מנסים להשלים.');

  for (let i = 0; i < pending.length; i++) {
    const record = pending[i];
    try {
      // תנאי הסף לפי המשרה המשויכת לרשומה (record.jobId) - לא גלובלי קבוע יותר
      const criteria = getJobCriteria_(record.jobId);
      const eligibilityRaw = callGemini_([{ text: buildEligibilityInstruction_(record.extracted, criteria) }]);
      const eligibility = safeParseJson_(eligibilityRaw, 'eligibility-retry');
      updateCandidateRecord_(record.fileId, { eligibility: eligibility });

      moveFileToProcessedIfNeeded_(record.fileId);
      logInfo_('retryPendingEligibility_', 'הושלמה בדיקת סף עבור fileId=' + record.fileId + ' -> ' + eligibility.eligible);

    } catch (err) {
      logError_('retryPendingEligibility_', 'עדיין נכשל בהשלמת בדיקת סף עבור fileId=' + record.fileId + ': ' + err.message);
      if (String(err.message).indexOf('QUOTA_EXCEEDED_DAILY') === 0 || String(err.message).indexOf('QUOTA_PAUSED') === 0) {
        break; // אין טעם להמשיך לרשומות נוספות באותה הרצה
      }
    }
  }
}

/**
 * מזיז קובץ לתיקיית "טופל" לפי fileId, רק אם הוא לא כבר שם.
 * עובד בלי קשר לאיפה הקובץ נמצא עכשיו (קליטה/שגיאות) - שולף אותו ישירות לפי ID.
 */
function moveFileToProcessedIfNeeded_(fileId) {
  try {
    const file = DriveApp.getFileById(fileId);
    const parents = file.getParents();
    let alreadyInProcessed = false;
    while (parents.hasNext()) {
      if (parents.next().getId() === CONFIG.PROCESSED_FOLDER_ID) alreadyInProcessed = true;
    }
    if (!alreadyInProcessed) {
      file.moveTo(DriveApp.getFolderById(CONFIG.PROCESSED_FOLDER_ID));
    }
  } catch (err) {
    logError_('moveFileToProcessedIfNeeded_', 'כשל בהעברת fileId=' + fileId + ' לתיקיית הטיפול: ' + err.message);
  }
}

/**
 * עיבוד קובץ בודד: חילוץ פרטים -> שמירה ב-DB -> בדיקת תנאי סף -> עדכון החלטה -> העברת קובץ.
 */
/**
 * חילוץ פרטים בלבד (בלי בדיקת סף) - פונקציית עזר משותפת. משמשת גם את processCV_
 * (התהליך המלא) וגם את attachCvFile (WebApp.gs, לצירוף קובץ בלי AI מלא - רק
 * חילוץ קליל לצורך השוואה מול פרטים שכבר קיימים).
 */
function extractCvFields_(file) {
  const fileContent = extractFileContent_(file);
  const extractionInstruction =
    'אתה עוזר משאבי אנוש. חלץ מקורות החיים המצורפים את הפרטים הבאים בעברית, ' +
    'והחזר אך ורק אובייקט JSON תקני, ללא טקסט נוסף וללא markdown fences. ' +
    'שדות נדרשים: fullName, phone, email, ' +
    'phone2 (מספר טלפון נוסף/משני אם מופיע בבירור בקו"ח כמספר שונה מה-phone הראשי, אחרת null), ' +
    'email2 (כתובת מייל נוספת/משנית אם מופיעה בבירור כשונה מה-email הראשי, אחרת null), ' +
    'age (מספר - גיל המועמד, אם מצוין במפורש או ניתן לחשב בבירור מתאריך לידה, אחרת null), ' +
    'city (עיר מגורים אם מצוינת בקו"ח, אחרת null), ' +
    'linkedinUrl (קישור לפרופיל לינקדאין או לאתר/פורטפוליו אישי אם מופיע, אחרת null), ' +
    'yearsOfEducation (מספר, אם ניתן לזהות), ' +
    'languages (מערך שפות שהמועמד ציין שהוא דובר, כולל רמה אם צוינה), ' +
    'computerSkills (מחרוzת המתארת ידע/קורסים במחשבים אם קיימים, אחרת מחרוזת ריקה), ' +
    'education (תיאור קצר של ההשכלה), yearsExperience (מספר, הערכה אם לא מפורש), ' +
    'lastRole (תפקיד אחרון). אם שדה לא ידוע - החזר null.';

  const extractionParts = buildContentParts_(extractionInstruction, fileContent);
  const extractionRaw = callGemini_(extractionParts);
  return safeParseJson_(extractionRaw, 'extraction');
}

/**
 * עיבוד קובץ בודד. knownJobId/activeJobs אופציונליים (ר' checkNewCVs/processFolderForCVs_) -
 * אם knownJobId מוגדר (הקובץ הגיע מתיקייה ייעודית של משרה) לא מסווגים מחדש; אחרת, אם יש
 * activeJobs, ה-AI מנסה לשייך לפי הפרטים שחולצו. בלי משרות פעילות בכלל - נשאר ללא שיוך,
 * ותנאי הסף נופלים חזרה לברירת המחדל הגלובלית (ר' getJobCriteria_).
 */
function processCV_(file, knownJobId, activeJobs) {
  const fileId = file.getId();
  const fileName = file.getName();
  logInfo_('processCV_', 'מתחיל עיבוד: ' + fileName);

  // --- שלב 1: חילוץ פרטים ---
  const extracted = extractCvFields_(file);

  // --- שיוך למשרה ---
  let jobId = knownJobId || null;
  let jobMatchReason = knownJobId ? 'שויך ישירות לפי תיקיית ייעוד של המשרה' : '';
  if (!jobId && activeJobs && activeJobs.length) {
    try {
      const classification = classifyJobForCandidate_(extracted, activeJobs);
      jobId = classification.jobId || null;
      jobMatchReason = classification.reason || '';
    } catch (err) {
      logError_('processCV_', 'סיווג AI למשרה נכשל עבור ' + fileName + ' (ממשיכים בלי שיוך): ' + err.message);
    }
  }

  // --- שמירה ראשונית ב-DB ---
  const record = {
    fileId: fileId,
    fileName: fileName,
    processedAt: new Date().toISOString(),
    extracted: extracted,
    jobId: jobId,
    jobMatchReason: jobMatchReason,
    eligibility: null // יתעדכן בשלב הבא
  };
  appendCandidateRecord_(record);
  logInfo_('processCV_', 'נשמרו פרטים ל-DB עבור: ' + fileName + (jobId ? ' (משרה: ' + jobId + ')' : ' (ללא שיוך משרה)'));

  // --- שלב 2: בדיקת תנאי סף (לפי המשרה המשויכת, אם יש) ---
  const criteria = getJobCriteria_(jobId);
  const eligibilityRaw = callGemini_([{ text: buildEligibilityInstruction_(extracted, criteria) }]);
  const eligibility = safeParseJson_(eligibilityRaw, 'eligibility');

  updateCandidateRecord_(fileId, { eligibility: eligibility });
  logInfo_('processCV_', 'עודכנה החלטת סף עבור: ' + fileName + ' -> ' + (eligibility && eligibility.eligible));

  // --- שלב 3: העברת הקובץ לתיקיית "טופל" ---
  const processedFolder = DriveApp.getFolderById(CONFIG.PROCESSED_FOLDER_ID);
  file.moveTo(processedFolder);
  logInfo_('processCV_', 'הקובץ ' + fileName + ' הועבר לתיקיית הטיפול.');
}

/**
 * ניסיון פענוח JSON עם הודעת שגיאה ברורה אם נכשל (במקום קריסה שקטה).
 */
function safeParseJson_(rawText, contextLabel) {
  try {
    return JSON.parse(cleanJsonResponse_(rawText));
  } catch (e) {
    throw new Error('כשל בפענוח JSON מ-Gemini (' + contextLabel + '): ' + e.message + ' | תוכן גולמי: ' + rawText.substring(0, 300));
  }
}

/**
 * טיפול בשגיאה על קובץ ספציפי: תיעוד + העברה לתיקיית שגיאות (כדי לא לחסום הרצות עתידיות).
 */
function handleFileError_(file, err) {
  logError_('handleFileError_', 'כשל בעיבוד ' + file.getName() + ': ' + err.message);
  try {
    // אם כבר הוזז (למשל נכשל אחרי moveTo) - זה יזרוק שגיאה שנתפסת ומתועדת, לא קריטי
    const errorFolder = DriveApp.getFolderById(CONFIG.ERROR_FOLDER_ID);
    file.moveTo(errorFolder);
  } catch (moveErr) {
    logError_('handleFileError_', 'כשל גם בהעברת ' + file.getName() + ' לתיקיית שגיאות: ' + moveErr.message);
  }
}

/**
 * פונקציית עזר חד-פעמית להרצה ידנית מהעורך - יוצרת את קבצי ה-JSON הראשוניים
 * (DB ריק, קריטריונים ברירת מחדל, לוג ריק) בתוך DATA_FOLDER_ID.
 * מומלץ להריץ פעם אחת אחרי מילוי ה-IDs ב-Config.gs.
 */
/**
 * הרצה ידנית מהעורך: מדפיס ל-Logger את שם התיקייה האמיתי מאחורי כל אחד מ-4 ה-IDs
 * שנשמרו ב-Script Properties. שימושי לוודא שאין כפילות/החלפה בין תיקיות (למשל
 * ERROR_FOLDER_ID ו-PROCESSED_FOLDER_ID שמצביעים בטעות על אותה תיקייה).
 */
function printFolderConfig() {
  const keys = ['SOURCE_FOLDER_ID', 'PROCESSED_FOLDER_ID', 'ERROR_FOLDER_ID', 'DATA_FOLDER_ID'];
  const seenIds = {};

  keys.forEach(function(key) {
    try {
      const id = CONFIG[key];
      const name = DriveApp.getFolderById(id).getName();
      Logger.log(key + ' = ' + id + '  ->  "' + name + '"');

      if (seenIds[id]) {
        Logger.log('  ⚠ אזהרה: אותו ID כמו ' + seenIds[id] + '! זו כנראה טעות בקונפיגורציה.');
      }
      seenIds[id] = key;
    } catch (err) {
      Logger.log(key + ' -> שגיאה: ' + err.message);
    }
  });
}

/**
 * הרצה ידנית מהעורך: מאפסת את כל נתוני המעקב (DB מועמדים, לוג, in-progress)
 * חזרה למצב ריק. לא נוגעת בקבצי ה-PDF/DOCX עצמם בתיקיות Drive - רק בקבצי ה-JSON.
 * שימושי כשרוצים "להתחיל נקי" בלי למחוק את הקבצים המקוריים.
 */
function resetAllData() {
  clearAllCandidates_();
  writeJsonFile_(CONFIG.LOG_FILENAME, []);
  writeJsonFile_(CONFIG.INPROGRESS_FILENAME, {});
  Logger.log('אופסו: גיליון המועמדים, process_log.json, inprogress.json (ריקים מחדש).');
}

/**
 * פונקציית חירום להרצה ידנית מהעורך בלבד: מסירה את *כל* הטריגרים על הפרויקט
 * (קליטת קו"ח + בדיקת Gmail יחד), בלי קשר לדגלי ההגדרות. שימושי אם צריך לעצור
 * הכל מיידית. לכיבוי מבוקר של כל אחד בנפרד - משתמשים בהגדרות (setCvIntakeEnabled/
 * setDashboardRefreshEnabled ב-WebApp.gs), לא בפונקציה הזו.
 */
function removeAllTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function(t) {
    ScriptApp.deleteTrigger(t);
  });
  Logger.log('הוסרו ' + triggers.length + ' טריגרים. האוטומציה תרוץ רק בהרצה ידנית מעכשיו.');
}

function setupInitialFiles() {
  getOrCreateCandidatesSheet_();
  getOrCreateJobsSheet_();
  getOrCreateJsonFile_(CONFIG.CRITERIA_FILENAME, DEFAULT_CRITERIA);
  getOrCreateJsonFile_(CONFIG.LOG_FILENAME, []);
  getOrCreateJsonFile_(CONFIG.INPROGRESS_FILENAME, {});
  Logger.log('קבצי JSON ראשוניים נוצרו/אומתו בתיקיית הנתונים.');
}

/**
 * הרצה ידנית וחד-פעמית מהעורך: מעבירה מועמדים שעדיין רק ב-candidates_db.json הישן
 * (מהגרסה שלפני המעבר ל-Sheets) לתוך גיליון "מועמדים" החדש. לא דורסת רשומות שכבר
 * קיימות ב-Sheet (בודקת לפי fileId), אז אפשר להריץ כמה פעמים בלי סיכון. הקובץ הישן
 * *לא* נמחק - נשאר כגיבוי, פשוט אין אף פונקציה שקוראת ממנו יותר.
 */
function migrateJsonDbToSheet() {
  const oldData = readJsonFile_(CONFIG.DB_FILENAME, []);
  if (!oldData.length) {
    Logger.log('אין רשומות ב-candidates_db.json הישן להעביר - הגיליון החדש כבר מוכן לשימוש כרגיל.');
    return;
  }

  const sheet = getOrCreateCandidatesSheet_();
  let migrated = 0;
  let skipped = 0;
  oldData.forEach(function(record) {
    if (findCandidateRowIndex_(sheet, record.fileId) !== -1) {
      skipped++;
      return; // כבר קיים ב-Sheet - לא כופלים
    }
    sheet.appendRow(recordToRowValues_(record));
    migrated++;
  });

  Logger.log('מיגרציה הושלמה: ' + migrated + ' רשומות הועברו, ' + skipped + ' כבר היו קיימות ודולגו. ' +
    'candidates_db.json הישן נשאר במקומו כגיבוי - לא נמחק.');
}

/**
 * הרצה ידנית מהעורך: מאלצת רענון של בחירת מודל Gemini (מתעלמת מה-cache הקיים)
 * ומדפיסה ל-Logger איזה מודל נבחר. שימושי לבדיקה בלי לחכות לכשל אמיתי.
 */
function refreshGeminiModel() {
  const model = resolveWorkingModel_(true);
  Logger.log('מודל Gemini פעיל כרגע: ' + model);
}

/**
 * פונקציית חירום להרצה ידנית: מנקה את כל הרשומות ב-in-progress.json.
 * להשתמש רק אם משוכנעים שאין באמת ריצה מקבילה פעילה (למשל אחרי קריסה שתוקנה).
 * לא נוגעת ב-LockService עצמו - זה משתחרר לבד תוך זמן קצר.
 */
function clearAllInProgress_emergency() {
  writeJsonFile_(CONFIG.INPROGRESS_FILENAME, {});
  Logger.log('inprogress.json נוקה במלואו.');
}

/**
 * מתקינה/מעדכנת טריגר עבור פונקציה ספציפית, בתדירות נתונה (בדקות). מסירה קודם
 * טריגר קיים לאותה פונקציה (אם יש) כדי לא ליצור כפילות בעדכון תדירות.
 * Apps Script תומך רק בערכים ספציפיים ל-everyMinutes (1/5/10/15/30) - מתעגל לקרוב.
 */
function installFunctionTrigger_(fnName, minutes) {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === fnName) ScriptApp.deleteTrigger(t);
  });

  const builder = ScriptApp.newTrigger(fnName).timeBased();
  if (minutes >= 60) {
    builder.everyHours(Math.max(1, Math.round(minutes / 60))).create();
  } else {
    const validValues = [1, 5, 10, 15, 30];
    const snapped = validValues.reduce(function(prev, curr) {
      return Math.abs(curr - minutes) < Math.abs(prev - minutes) ? curr : prev;
    });
    builder.everyMinutes(snapped).create();
  }
  Logger.log('טריגר הותקן: ' + fnName + ' (בערך כל ' + minutes + ' דק\').');
}

/** מסירה את הטריגר של פונקציה ספציפית בלבד - לא נוגעת בטריגרים של פונקציות אחרות. */
function removeFunctionTrigger_(fnName) {
  const triggers = ScriptApp.getProjectTriggers().filter(function(t) { return t.getHandlerFunction() === fnName; });
  triggers.forEach(function(t) { ScriptApp.deleteTrigger(t); });
  Logger.log('טריגר הוסר: ' + fnName + ' (' + triggers.length + ' נמצאו).');
}
