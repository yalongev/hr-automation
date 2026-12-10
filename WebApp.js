/**
 * WebApp.gs
 * מגיש את הדשבורד כדף HTML רגיל (Web App) שמושך נתונים מקבצי ה-JSON.
 *
 * פריסה: Deploy -> New deployment -> Type: Web app
 *   Execute as: Me
 *   Who has access: Only myself (או "Anyone within [הארגון]" אם רוצים לשתף)
 * אחרי הפריסה מקבלים URL קבוע - זה כתובת הדשבורד.
 * בכל שינוי קוד צריך "Manage deployments" -> עריכה -> גרסה חדשה כדי שהעדכון ייכנס לתוקף ב-URL הקיים.
 *
 * חשוב לייחוס פעולות (ר' getActingUserEmail_ ב-Utils.gs, ומופיע ביומן הפעילות ובכותרת הדשבורד):
 * כל עוד "Who has access" מוגדר ל-"Only myself" - Session.getActiveUser().getEmail() תמיד ריק
 * למי שאינו הבעלים, וכל פעולה תירשם בתור "אוטומציה". כדי שכל משתמש/ת יזוהו לפי חשבון ה-Gmail
 * האמיתי שלהם - יש לשנות ל-"Anyone within [הארגון]" (או "Anyone") ולשתף להם את ה-URL.
 */

/**
 * שני נתיבים שונים לגמרי מאותה נקודת כניסה:
 * 1) fid+code בפרמטרים - דף אישור מועד ציבורי למועמד (ר' renderCandidateConfirmPage_
 *    למטה) - בלי שום דרישת התחברות/הרשאה, מאובטח רק ע"י קוד האישור עצמו.
 * 2) אחרת - הדשבורד הפנימי, שדורש הרשאה מפורשת (ר' isAllowedHrUser_ ב-Utils.gs).
 *    ההרשאה הזו קריטית ברגע שהפריסה (Deploy) עוברת מ-"Only myself" ל-"Anyone" (נדרש
 *    כדי שנתיב 1 יהיה נגיש למועמדים בלי חשבון גוגל בארגון) - כי אז גוגל כבר לא מסננת
 *    כלום ברמת הפריסה, וההגנה חייבת להיות כאן בקוד.
 */
function doGet(e) {
  const params = (e && e.parameter) || {};

  if (params.fid && params.code) {
    return renderCandidateConfirmPage_(params);
  }

  const viewerEmail = Session.getActiveUser().getEmail();
  if (!isAllowedHrUser_(viewerEmail)) {
    return HtmlService.createHtmlOutput(buildPublicPageHtml_('אין הרשאה',
      '<p>לחשבון הזה אין הרשאה לצפות בדשבורד.' +
      (viewerEmail ? ' (' + escapeHtml_(viewerEmail) + ')' : ' יש להתחבר לחשבון Google המורשה.') +
      ' אם זו טעות - יש לפנות למי שמנהל/ת את המערכת כדי להוסיף את החשבון לרשימת המורשים (⚙ הגדרות).</p>'));
  }

  return HtmlService.createHtmlOutputFromFile('Dashboard')
    .setTitle('דשבורד מועמדים')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
/**
 * נקרא מהקליינט (google.script.run). מחזיר את כל מה שהדשבורד צריך במכה אחת.
 */
/**
 * נקרא מהדשבורד ברקע אחרי הצגה מיידית של המידע הקיים (ר' getDashboardData).
 * מריץ את סריקת התשובות/טיוטות בפועל, ומחזיר אילו מועמדים (fileId) התעדכנו בפועל -
 * כדי שהדשבורד יוכל להדגיש רק את השורות הרלוונטיות, בלי לרנדר הכל מחדש בעיוורון.
 */
function checkForScheduleUpdates() {
  const updatedFileIds = checkScheduleConfirmationsCore_();
  return { updatedFileIds: updatedFileIds };
}

function getDashboardData() {
  const db = getAllCandidates_();
  const log = readJsonFile_(CONFIG.LOG_FILENAME, []);

  const errorFolder = DriveApp.getFolderById(CONFIG.ERROR_FOLDER_ID);
  const errorFiles = [];
  const ef = errorFolder.getFiles();
  while (ef.hasNext()) {
    const f = ef.next();
    errorFiles.push({ name: f.getName(), id: f.getId(), lastUpdated: f.getLastUpdated().toISOString() });
  }

  const pendingFolder = DriveApp.getFolderById(CONFIG.SOURCE_FOLDER_ID);
  let pendingCount = 0;
  const pf = pendingFolder.getFiles();
  while (pf.hasNext()) { pf.next(); pendingCount++; }

  const eligibleCount = db.filter(r => r.eligibility && r.eligibility.eligible === true).length;
  const rejectedCount = db.filter(r => r.eligibility && r.eligibility.eligible === false).length;

  // בדיקה חד-פעמית של כל הטיוטות הקיימות כרגע ב-Gmail (יעיל יותר מקריאה בודדת לכל מועמד),
  // כדי לזהות מועמדים עם טיוטה שעדיין לא נשלחה בפועל - "תקוע אצל HR" ולא "ממתין למועמד".
  let pendingDraftIds = {};
  try {
    GmailApp.getDrafts().forEach(function(d) { pendingDraftIds[d.getId()] = true; });
  } catch (err) {
    logError_('getDashboardData', 'כשל בשליפת רשימת טיוטות Gmail: ' + err.message);
  }

  db.forEach(function(record) {
    if (record.scheduling && record.scheduling.draftId &&
        !record.scheduling.confirmedSlot && !record.scheduling.declinedAllSlots) {
      record.scheduling.draftStillPending = !!pendingDraftIds[record.scheduling.draftId];
    }
  });

  // מצב מערכת - כדי ש-HR יראה אם האוטומציה בכלל פעילה, לא רק סטטוס פר-מועמד
  const quotaUntilRaw = PropertiesService.getScriptProperties().getProperty('GEMINI_QUOTA_EXHAUSTED_UNTIL');
  const quotaPausedUntil = (quotaUntilRaw && Number(quotaUntilRaw) > Date.now()) ? new Date(Number(quotaUntilRaw)).toISOString() : null;
  const triggerInstalled = ScriptApp.getProjectTriggers().some(function(t) {
    return t.getHandlerFunction() === 'checkNewCVs' || t.getHandlerFunction() === 'checkScheduleConfirmations';
  });
  const lastRunAt = log.length ? log[log.length - 1].timestamp : null;

  // 10 שורות הלוג האחרונות בלבד - למסך "פעילות אחרונה"
  const recentLog = log.slice(-15).reverse();

  // מי בפועל צופה בדשבורד עכשיו - ר' getActingUserEmail_ (Utils.gs). "אוטומציה" (בלי הרשאה
  // אמיתית לזהות, למשל בפריסה "Only myself") מוצג כריק - לא רלוונטי להצגה למשתמש אנושי.
  const actingEmail = getActingUserEmail_();

  return {
    candidates: db.slice().reverse(), // חדש למעלה
    jobs: getAllJobs_(),
    currentUser: { email: actingEmail === 'אוטומציה' ? '' : actingEmail },
    stats: {
      total: db.length,
      eligible: eligibleCount,
      rejected: rejectedCount,
      errors: errorFiles.length,
      pending: pendingCount
    },
    systemStatus: {
      quotaPausedUntil: quotaPausedUntil,
      triggerInstalled: triggerInstalled,
      lastRunAt: lastRunAt,
      systemMode: CONFIG.SYSTEM_MODE
    },
    callerDefaults: {
      name: CONFIG.DEFAULT_CALLER_NAME,
      email: (CONFIG.DEFAULT_CALLER_EMAIL && CONFIG.DEFAULT_CALLER_EMAIL.trim()) || Session.getEffectiveUser().getEmail()
    },
    minProposedSlots: CONFIG.MIN_PROPOSED_SLOTS,
    branding: {
      companyName: CONFIG.COMPANY_NAME,
      companyLogoUrl: CONFIG.COMPANY_LOGO_URL,
      companyFaviconUrl: CONFIG.COMPANY_FAVICON_URL
    },
    refreshSettings: {
      dashboardRefreshEnabled: CONFIG.DASHBOARD_REFRESH_ENABLED,
      dashboardRefreshMinutes: CONFIG.DASHBOARD_REFRESH_MINUTES,
      cvIntakeEnabled: CONFIG.CV_INTAKE_ENABLED,
      cvIntakeMinutes: CONFIG.CV_INTAKE_MINUTES
    },
    errorFiles: errorFiles,
    recentLog: recentLog,
    dbModified: getCandidatesSheetLastUpdated_(),
    logModified: getOrCreateJsonFile_(CONFIG.LOG_FILENAME, []).getLastUpdated().getTime(),
    generatedAt: new Date().toISOString()
  };
}

/**
 * נקרא בלחיצה על "המשך תהליך" בדשבורד.
 * slots: מערך אובייקטים { date: 'YYYY-MM-DD', time: 'HH:MM' } - חייב לפחות MIN_PROPOSED_SLOTS.
 * יוצר טיוטת מייל ב-Gmail (לא שולח!) עם כפתור לחיצה לכל מועד - לחיצה פותחת תשובה
 * מוכנה מראש (mailto) עם קוד אישור + המועד מוטמעים בנושא, כדי שהמערכת תזהה אותה אוטומטית.
 */
function continueProcess(fileId, slots) {
  if (!slots || slots.length < CONFIG.MIN_PROPOSED_SLOTS) {
    throw new Error('יש לבחור לפחות ' + CONFIG.MIN_PROPOSED_SLOTS + ' מועדים מוצעים לפני יצירת הטיוטה.');
  }

  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }

  const email = record.extracted && record.extracted.email;
  if (!email) {
    throw new Error('לא נמצאה כתובת מייל למועמד - לא ניתן ליצור טיוטה. אפשר לערוך ידנית ב-candidates_db.json.');
  }

  const fullName = (record.extracted && record.extracted.fullName) || 'מועמד/ת יקר/ה';
  const interviewerEmail = Session.getEffectiveUser().getEmail();
  const confirmCode = generateConfirmCode_();
  const isResend = !!(record.scheduling && record.scheduling.confirmCode);
  const wasFinalized = !!(record.scheduling && record.scheduling.finalizedByHR);
  const isOverrideOfRejection = !!(record.eligibility && record.eligibility.eligible === false && !record.scheduling);

  if (isOverrideOfRejection) {
    addActivityLogEntry_(fileId, 'hr_override_rejection',
      'HR בחר להמשיך תהליך גיוס למרות שהמועמד/ת סומן/ה כלא עומד/ת בתנאי הסף.');
  }
  if (wasFinalized) {
    addActivityLogEntry_(fileId, 'schedule_overwritten',
      'הצעת מועדים חדשה נשלחה על גבי תיאום שכבר היה מתואם סופית (' +
      formatSlotHebrew_(record.scheduling.confirmedSlot.date, record.scheduling.confirmedSlot.time) + ') - התיאום הקודם בוטל.');
  }

  const sortedSlots = slots.slice().sort(function(a, b) {
    return (a.date + a.time).localeCompare(b.date + b.time);
  });

  const subject = 'הזמנה לתיאום שיחת טלפון - המשך תהליך קליטה' + (isResend ? ' (עדכון מועדים)' : '');

  // גוף טקסט פשוט - fallback לקוראי מייל שלא מציגים HTML
  const plainSlotsList = sortedSlots.map(function(s) {
    return '  •  ' + formatSlotHebrew_(s.date, s.time);
  }).join('\n');
  const plainBody =
    'שלום ' + fullName + ',\n\n' +
    (isResend
      ? 'להלן מועדים מעודכנים לשיחת הטלפון שלנו:\n\n'
      : 'שמחים לעדכן שקורות החיים שלך עברו בהצלחה את שלב הסינון הראשוני.\n' +
        'נשמח לקבוע שיחת טלפון קצרה (כ-' + CONFIG.CALL_DURATION_MINUTES + ' דקות) להמשך התהליך.\n\n' +
        'ריכזנו עבורך כמה מועדים אפשריים:\n\n') +
    plainSlotsList + '\n\n' +
    'לאישור מועד - הכי פשוט ללחוץ על הכפתור המתאים בגרסת ה-HTML של המייל הזה.\n' +
    'אם אינך רואה כפתורים, אפשר להשיב למייל זה עם המועד הרצוי מתוך הרשימה.\n\n' +
    'אם אף אחד מהמועדים אינו מתאים, נשמח שתציע/י חלופה ונתאם יחד.\n\n' +
    'בברכה,\n' + CONFIG.SENDER_NAME;

  // גוף HTML - עם כפתור לחיצה אמיתי לכל מועד
  const htmlButtons = sortedSlots.map(function(s) {
    const mailtoUrl = buildConfirmMailtoUrl_(interviewerEmail, confirmCode, s, fullName);
    return '<div style="margin:10px 0;">' +
      '<a href="' + mailtoUrl + '" style="display:inline-block;background:#4f46e5;color:#ffffff;' +
      'padding:12px 20px;border-radius:8px;text-decoration:none;font-family:Arial,sans-serif;font-size:14px;">' +
      escapeHtml_(formatSlotHebrew_(s.date, s.time)) + ' &nbsp;→&nbsp; אני בוחר/ת מועד זה</a></div>';
  }).join('');

  const declineUrl = buildDeclineMailtoUrl_(interviewerEmail, confirmCode, fullName);
  const declineButton =
    '<div style="margin:16px 0 4px;">' +
    '<a href="' + declineUrl + '" style="display:inline-block;background:#f3f4f6;color:#374151;' +
    'padding:10px 18px;border-radius:8px;text-decoration:none;font-family:Arial,sans-serif;font-size:13.5px;border:1px solid #d1d5db;">' +
    'אף אחד מהמועדים לא מתאים לי</a></div>';

  const htmlBody =
    '<div dir="rtl" style="font-family:Arial,sans-serif;font-size:14px;color:#1c1f26;line-height:1.6;">' +
    '<p>שלום ' + escapeHtml_(fullName) + ',</p>' +
    (isResend
      ? '<p>להלן מועדים מעודכנים לשיחת הטלפון שלנו:</p>'
      : '<p>שמחים לעדכן שקורות החיים שלך עברו בהצלחה את שלב הסינון הראשוני.<br>' +
        'נשמח לקבוע שיחת טלפון קצרה (כ-' + CONFIG.CALL_DURATION_MINUTES + ' דקות) להמשך התהליך.</p>' +
        '<p>ריכזנו עבורך כמה מועדים אפשריים - פשוט לוחצים על הכפתור של המועד המתאים, ונפתחת עבורך תשובה מוכנה לשליחה:</p>') +
    htmlButtons +
    declineButton +
    '<p style="color:#6b7280;font-size:12.5px;">לאחר הלחיצה ייפתח חלון מייל חדש עם תשובה מוכנה מראש - מספיק ללחוץ "שלח". אפשר גם להוסיף הערה או מועד חלופי בגוף התשובה לפני השליחה.</p>' +
    '<p>בברכה,<br>' + escapeHtml_(CONFIG.SENDER_NAME) + '</p>' +
    '</div>';

  const draft = GmailApp.createDraft(email, subject, plainBody, { htmlBody: htmlBody });

  // אם כבר הייתה הצעה קודמת - שומרים אותה בהיסטוריה במקום לדרוס, כדי שיהיה תיעוד מלא של כל מה שהוצע אי-פעם
  const history = (record.scheduling && record.scheduling.history) || [];
  if (record.scheduling && record.scheduling.confirmCode) {
    history.push({
      proposedSlots: record.scheduling.proposedSlots,
      confirmCode: record.scheduling.confirmCode,
      draftId: record.scheduling.draftId,
      draftCreatedAt: record.scheduling.draftCreatedAt,
      supersededAt: new Date().toISOString()
    });
  }

  updateCandidateRecord_(fileId, {
    scheduling: {
      proposedSlots: sortedSlots,
      draftCreatedAt: new Date().toISOString(),
      draftId: draft.getId(),
      confirmCode: confirmCode,
      confirmedSlot: null,
      confirmedAt: null,
      declinedAllSlots: false,
      candidateNote: null,
      needsReview: false,
      manualOverride: null,
      finalizedByHR: false,
      finalizedAt: null,
      history: history
    }
  });

  logInfo_('continueProcess', (isResend ? 'נשלחה הצעת מועדים חוזרת' : 'נוצרה טיוטת מייל תיאום שיחה') +
    ' עבור ' + fullName + ' (' + email + '), קוד אישור: ' + confirmCode + ', ' + sortedSlots.length + ' מועדים.');

  addActivityLogEntry_(fileId, 'draft_created',
    (isResend ? 'נוצרה טיוטת מייל מעודכנת עם מועדים: ' : 'נוצרה טיוטת מייל למועמד/ת עם מועדים מוצעים: ') +
    sortedSlots.map(function(s) { return formatSlotHebrew_(s.date, s.time); }).join(' | '));

  return { ok: true, message: (isResend ? 'טיוטת מועדים מעודכנת נוצרה' : 'טיוטה נוצרה') + ' ב-Gmail עבור ' + fullName + '. אפשר לבדוק ולשלוח ידנית.' };
}

/**
 * קביעה ידנית של מועד מחוץ למערכת (למשל תואם טלפונית או במייל חופשי) - כדי שהתהליך
 * ימשיך להתקדם במערכת שלנו גם כשהתיאום בפועל קרה מחוצה לה. לא שולח שום מייל בעצמה -
 * אבל כן יוצרת (כטיוטה בלבד!) את שני מיילי הסיום, כמו finalizeScheduling.
 */
function setManualSchedule(fileId, dateStr, timeStr, note, callerName, callerEmail) {
  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }
  if (!dateStr || !timeStr) {
    throw new Error('יש לבחור תאריך ושעה.');
  }

  const existingScheduling = record.scheduling || {};
  const wasFinalized = !!existingScheduling.finalizedByHR;

  const updatedScheduling = Object.assign({}, existingScheduling, {
    confirmedSlot: { date: dateStr, time: timeStr },
    confirmedAt: new Date().toISOString(),
    confirmedFrom: 'נקבע ידנית ע"י HR',
    declinedAllSlots: false,
    needsReview: false,
    manualOverride: { note: note || '', setAt: new Date().toISOString() },
    finalizedByHR: true,
    finalizedAt: new Date().toISOString()
  });
  updateCandidateRecord_(fileId, { scheduling: updatedScheduling });

  logInfo_('setManualSchedule', 'נקבע מועד ידני עבור fileId=' + fileId + ' -> ' + dateStr + ' ' + timeStr +
    (note ? ' | הערה: ' + note : ''));
  addActivityLogEntry_(fileId, 'hr_manual_schedule',
    'HR קבע מועד ידנית: ' + formatSlotHebrew_(dateStr, timeStr) + (note ? ' | הערה: ' + note : ''));
  if (wasFinalized) {
    addActivityLogEntry_(fileId, 'schedule_overwritten',
      'מועד נקבע ידנית על גבי תיאום שכבר היה מתואם סופית (' +
      formatSlotHebrew_(existingScheduling.confirmedSlot.date, existingScheduling.confirmedSlot.time) + ') - התיאום הקודם בוטל.');
  }

  const updatedRecord = getCandidateByFileId(fileId);
  createFinalizationDrafts_(updatedRecord, callerName, callerEmail);

  return { ok: true, message: 'המועד נקבע ידנית, סומן כמתואם סופית, ונוצרו טיוטות מייל להמשך (יומן + חייגן).' };
}

/**
 * HR מסמן בפירוש שמועד שאושר (בד"כ ע"י המועמד במייל) סגור וניתן להמשיך הלאה.
 * יוצר (כטיוטה בלבד!) את שני מיילי הסיום - אחד למועמד עם קישור ליומן, אחד למי שיבצע
 * את השיחה עם קישור ליומן + placeholder לחייגן.
 */
function finalizeScheduling(fileId, callerName, callerEmail) {
  const record = getCandidateByFileId(fileId);
  if (!record || !record.scheduling) {
    throw new Error('לא נמצאה רשומת תיאום עבור fileId=' + fileId + '.');
  }
  if (!record.scheduling.confirmedSlot) {
    throw new Error('אין עדיין מועד מאושר לסמן כסופי.');
  }

  updateCandidateRecord_(fileId, {
    scheduling: Object.assign({}, record.scheduling, {
      finalizedByHR: true,
      finalizedAt: new Date().toISOString()
    })
  });

  logInfo_('finalizeScheduling', 'HR סימן תיאום כסופי עבור fileId=' + fileId + '.');
  addActivityLogEntry_(fileId, 'hr_finalized',
    'HR אישר את התיאום כסופי: ' + formatSlotHebrew_(record.scheduling.confirmedSlot.date, record.scheduling.confirmedSlot.time));

  const updatedRecord = getCandidateByFileId(fileId);
  createFinalizationDrafts_(updatedRecord, callerName, callerEmail);

  return { ok: true, message: 'סומן כמתואם סופית, ונוצרו טיוטות מייל להמשך (יומן + חייגן).' };
}

/**
 * נקראת מ-finalizeScheduling ו-setManualSchedule כאחד. יוצרת (כטיוטות בלבד - לא שולחת!)
 * שני מיילים נפרדים - ר' createCandidateCalendarDraft_ ו-createCallerDraft_ למטה.
 */
function createFinalizationDrafts_(record, callerName, callerEmail) {
  const isUpdate = !!(record.scheduling && record.scheduling.finalizationDrafts);
  const effectiveCallerEmail = (callerEmail && callerEmail.trim()) ||
    (CONFIG.DEFAULT_CALLER_EMAIL && CONFIG.DEFAULT_CALLER_EMAIL.trim()) || Session.getEffectiveUser().getEmail();
  const effectiveCallerName = (callerName && callerName.trim()) || CONFIG.DEFAULT_CALLER_NAME;

  const candidateDraftId = createCandidateCalendarDraft_(record, effectiveCallerName, isUpdate);
  const callerDraftId = createCallerDraft_(record, effectiveCallerName, effectiveCallerEmail, isUpdate);

  updateCandidateRecord_(record.fileId, {
    scheduling: Object.assign({}, record.scheduling, {
      finalizationDrafts: {
        createdAt: new Date().toISOString(),
        candidateDraftId: candidateDraftId,
        callerDraftId: callerDraftId,
        callerName: effectiveCallerName,
        callerEmail: effectiveCallerEmail
      }
    })
  });
}

/**
 * מייל למועמד/ת - קישור "הוסף אירוע ליומן" (Google Calendar) שהוא/היא לוחצים עליו בעצמם.
 * מחזירה draftId, או null אם אין כתובת מייל למועמד.
 */
function createCandidateCalendarDraft_(record, callerName, isUpdate) {
  const scheduling = record.scheduling;
  const slot = scheduling.confirmedSlot;
  const fullName = (record.extracted && record.extracted.fullName) || 'מועמד/ת';
  const candidateEmail = record.extracted && record.extracted.email;
  if (!candidateEmail) return null;

  const eventTitle = 'שיחת ראיון טלפוני - ' + fullName;
  const calendarUrl = buildAddToCalendarUrl_(eventTitle,
    'שיחת ראיון טלפוני במסגרת תהליך קליטה.', '', slot.date, slot.time, CONFIG.CALL_DURATION_MINUTES);

  const subject = (isUpdate ? 'עדכון מועד שיחת טלפון - ' : 'אישור שיחת טלפון - ') + formatSlotHebrew_(slot.date, slot.time);
  const openingLine = isUpdate
    ? 'רצינו לעדכן אותך שמועד השיחה שלנו השתנה - המועד המעודכן הוא: '
    : 'השיחה שלנו נקבעה ל: ';
  const plainBody =
    'שלום ' + fullName + ',\n\n' +
    openingLine + formatSlotHebrew_(slot.date, slot.time) + ' (כ-' + CONFIG.CALL_DURATION_MINUTES + ' דקות).\n\n' +
    'להוספת האירוע ליומן שלך: ' + calendarUrl + '\n\n' +
    'בברכה,\n' + callerName;
  const htmlBody =
    '<div dir="rtl" style="font-family:Arial,sans-serif;font-size:14px;color:#1c1f26;line-height:1.6;">' +
    '<p>שלום ' + escapeHtml_(fullName) + ',</p>' +
    '<p>' + escapeHtml_(openingLine) + '<b>' + escapeHtml_(formatSlotHebrew_(slot.date, slot.time)) + '</b> (כ-' + CONFIG.CALL_DURATION_MINUTES + ' דקות).</p>' +
    '<div style="margin:16px 0;"><a href="' + calendarUrl + '" target="_blank" style="display:inline-block;background:#4f46e5;color:#fff;' +
    'padding:12px 20px;border-radius:8px;text-decoration:none;font-size:14px;">📅 הוסף אירוע ליומן' + (isUpdate ? ' (מעודכן)' : '') + '</a></div>' +
    '<p>בברכה,<br>' + escapeHtml_(callerName) + '</p>' +
    '</div>';

  const draft = GmailApp.createDraft(candidateEmail, subject, plainBody, { htmlBody: htmlBody });
  addActivityLogEntry_(record.fileId, 'calendar_draft_candidate',
    (isUpdate ? 'נוצרה טיוטת מייל עדכון מועד למועמד/ת' : 'נוצרה טיוטת מייל למועמד/ת עם קישור להוספת אירוע ליומן') + '.');
  return draft.getId();
}

/**
 * מייל למי שיבצע את השיחה - אירוע ליומן + placeholder לחייגן (עוד לא מחובר בפועל).
 * ניתנת לקריאה גם בנפרד (ר' resendCallerLink) - לא תלויה ביצירת מייל המועמד.
 */
function createCallerDraft_(record, callerName, callerEmail, isUpdate) {
  const scheduling = record.scheduling;
  const slot = scheduling.confirmedSlot;
  const fullName = (record.extracted && record.extracted.fullName) || 'מועמד/ת';
  const phone = (record.extracted && record.extracted.phone) || '—';

  const eventTitle = 'שיחת ראיון טלפוני - ' + fullName;
  const calendarUrl = buildAddToCalendarUrl_(eventTitle,
    'שיחת ראיון טלפוני במסגרת תהליך קליטה.', '', slot.date, slot.time, CONFIG.CALL_DURATION_MINUTES);

  const subject = (isUpdate ? 'עדכון מועד - שיחה מתוזמנת: ' : 'שיחה מתוזמנת: ') + fullName + ' - ' + formatSlotHebrew_(slot.date, slot.time);
  const updateNote = isUpdate ? ' (המועד עודכן)' : '';
  const plainBody =
    'שיחה מתוזמנת' + updateNote + ' עם ' + fullName + ' (טלפון: ' + phone + ') ב-' + formatSlotHebrew_(slot.date, slot.time) + '.\n\n' +
    'להוספת האירוע ליומן שלך: ' + calendarUrl + '\n\n' +
    'יש לבצע את השיחה ידנית מהטלפון שלך במועד שנקבע.\n' +
    'טיפ: כדי שהשיחה תצא כ"מספר חסוי" (לא לחשוף את המספר האישי שלך למועמד), ניתן לחייג #43* ואז את מספר המועמד: #43*' + phone + '\n\n' +
    'אחרי השיחה - יש לחזור לדשבורד וללחוץ "עדכן תוצאת שיחה" כדי להמשיך את התהליך.';
  const htmlBody =
    '<div dir="rtl" style="font-family:Arial,sans-serif;font-size:14px;color:#1c1f26;line-height:1.6;">' +
    '<p>שיחה מתוזמנת' + updateNote + ' עם <b>' + escapeHtml_(fullName) + '</b> (טלפון: ' + escapeHtml_(phone) + ')</p>' +
    '<p>מועד: <b>' + escapeHtml_(formatSlotHebrew_(slot.date, slot.time)) + '</b></p>' +
    '<div style="margin:16px 0;">' +
    '<a href="' + calendarUrl + '" target="_blank" style="display:inline-block;background:#4f46e5;color:#fff;' +
    'padding:12px 20px;border-radius:8px;text-decoration:none;font-size:14px;">📅 הוסף אירוע ליומן' + (isUpdate ? ' (מעודכן)' : '') + '</a>' +
    '</div>' +
    '<p style="color:#6b7280;font-size:12.5px;">יש לבצע את השיחה ידנית מהטלפון שלך במועד שנקבע.<br>' +
    'טיפ: כדי לחייג כ"מספר חסוי" - ניתן לצרף <b>#43*</b> לפני מספר המועמד: <b dir="ltr">#43*' + escapeHtml_(phone) + '</b></p>' +
    '<p><b>אחרי השיחה - חזרו לדשבורד ולחצו "עדכן תוצאת שיחה" כדי להמשיך את התהליך.</b></p>' +
    '</div>';

  const draft = GmailApp.createDraft(callerEmail, subject, plainBody, { htmlBody: htmlBody });
  addActivityLogEntry_(record.fileId, 'calendar_draft_caller',
    'נוצרה טיוטת מייל ל-' + callerName + ' (' + callerEmail + ') עם אירוע + placeholder לחייגן.');
  return draft.getId();
}

/**
 * שולח (כטיוטה!) מחדש רק את מייל מבצע השיחה, לכתובת/שם אחרים - בלי לגעת בתיאום עצמו
 * או במייל המועמד. שימושי כשמבצע השיחה בפועל משתנה ברגע האחרון.
 */
function resendCallerLink(fileId, callerName, callerEmail) {
  const record = getCandidateByFileId(fileId);
  if (!record || !record.scheduling || !record.scheduling.confirmedSlot) {
    throw new Error('אין מועד מאושר לשליחה - צריך תיאום סופי קודם.');
  }

  const effectiveCallerEmail = (callerEmail && callerEmail.trim()) ||
    (CONFIG.DEFAULT_CALLER_EMAIL && CONFIG.DEFAULT_CALLER_EMAIL.trim()) || Session.getEffectiveUser().getEmail();
  const effectiveCallerName = (callerName && callerName.trim()) || CONFIG.DEFAULT_CALLER_NAME;

  createCallerDraft_(record, effectiveCallerName, effectiveCallerEmail, true);
  addActivityLogEntry_(fileId, 'caller_draft_resent', 'נשלחה טיוטת קישור שיחה חדשה ל-' + effectiveCallerName + ' (' + effectiveCallerEmail + ').');

  return { ok: true, message: 'טיוטה חדשה נוצרה ב-Gmail עבור ' + effectiveCallerEmail + '.' };
}

/**
 * יוצרת (כטיוטה בלבד!) מייל דחייה מקצועי ומנומס למועמד שלא עבר את תנאי הסף.
 */
function sendRejectionDraft(fileId) {
  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }
  const email = record.extracted && record.extracted.email;
  if (!email) {
    throw new Error('לא נמצאה כתובת מייל למועמד.');
  }
  const fullName = (record.extracted && record.extracted.fullName) || 'מועמד/ת יקר/ה';

  const subject = 'עדכון לגבי מועמדותך';
  const body =
    'שלום ' + fullName + ',\n\n' +
    'תודה על פנייתך ועל הזמן שהשקעת בהגשת מועמדותך.\n' +
    'לאחר בחינת קורות החיים, החלטנו שלא להמשיך בתהליך הקליטה בשלב זה.\n' +
    'נשמח לשקול את מועמדותך להזדמנויות עתידיות שיתאימו יותר לפרופיל שלך.\n\n' +
    'בהצלחה ובברכה,\n' + CONFIG.SENDER_NAME;

  const draft = GmailApp.createDraft(email, subject, body);
  addActivityLogEntry_(fileId, 'rejection_draft_created', 'נוצרה טיוטת מייל דחייה למועמד/ת.');
  logInfo_('sendRejectionDraft', 'טיוטת דחייה נוצרה עבור ' + fullName + ' (' + email + ').');

  return { ok: true, message: 'טיוטת דחייה נוצרה ב-Gmail עבור ' + fullName + '. אפשר לבדוק ולשלוח ידנית.' };
}

/**
 * בונה קישור "הוסף אירוע" סטנדרטי ל-Google Calendar (משתמש לוחץ בעצמו - לא יוצר כלום אוטומטית אצלנו).
 */
function buildAddToCalendarUrl_(title, description, location, dateStr, timeStr, durationMinutes) {
  const tz = Session.getScriptTimeZone();
  const start = new Date(dateStr + 'T' + timeStr + ':00');
  const end = new Date(start.getTime() + durationMinutes * 60000);
  const fmt = function(d) { return Utilities.formatDate(d, tz, "yyyyMMdd'T'HHmmss"); };

  const params = [
    'action=TEMPLATE',
    'text=' + encodeURIComponent(title),
    'dates=' + fmt(start) + '/' + fmt(end),
    'details=' + encodeURIComponent(description || ''),
    'location=' + encodeURIComponent(location || ''),
    'ctz=' + encodeURIComponent(tz)
  ];
  return 'https://calendar.google.com/calendar/render?' + params.join('&');
}

function generateConfirmCode_() {
  // קוד קצר, קריא לעין, לא רגיש - רק לזיהוי איזו רשומה מאושרת, לא לאבטחה
  return Utilities.getUuid().replace(/-/g, '').substring(0, 8).toUpperCase();
}

/**
 * בונה קישור mailto ללחיצה: פותח תשובה מוכנה מראש עם נושא שמכיל את קוד האישור
 * ואת המועד בפורמט הניתן לפענוח אוטומטי (checkScheduleConfirmations_ ב-Code.gs).
 */
function buildConfirmMailtoUrl_(toEmail, confirmCode, slot, candidateName) {
  const machineTag = '[SLOT:' + slot.date + 'T' + slot.time + ']';
  const subject = 'אישור מועד ריאיון - ' + candidateName + ' - קוד ' + confirmCode + ' ' + machineTag;
  const body = 'מאשר/ת את המועד: ' + formatSlotHebrew_(slot.date, slot.time) + '.\n(אין צורך לשנות את הנושא של המייל)';
  return 'mailto:' + encodeURIComponent(toEmail) +
    '?subject=' + encodeURIComponent(subject) +
    '&body=' + encodeURIComponent(body);
}

/**
 * קישור mailto לתשובה "אף אחד מהמועדים לא מתאים" - אותו קוד אישור, תג מיוחד SLOT:NONE.
 * גוף התשובה מזמין את המועמד להציע מועד חלופי בטקסט חופשי - זה ייקלט כהערה ע"י בדיקת ה-AI
 * ב-checkScheduleConfirmations (ר' ScheduleConfirmations.gs), לא כמועד מפוענח אוטומטית.
 */
function buildDeclineMailtoUrl_(toEmail, confirmCode, candidateName) {
  const subject = 'אישור מועד ריאיון - ' + candidateName + ' - קוד ' + confirmCode + ' [SLOT:NONE]';
  const body =
    'אף אחד מהמועדים המוצעים לא מתאים לי.\n' +
    'מועד/ים חלופיים שיתאימו לי:\n' +
    '(אפשר לכתוב כאן בחופשיות)\n\n' +
    '(אין צורך לשנות את הנושא של המייל)';
  return 'mailto:' + encodeURIComponent(toEmail) +
    '?subject=' + encodeURIComponent(subject) +
    '&body=' + encodeURIComponent(body);
}

/**
 * בונה את הקישור הציבורי לדף אישור מועד (ר' renderCandidateConfirmPage_) - אותו confirmCode
 * שכבר קיים לכל הצעת מועדים (ר' generateConfirmCode_), רק שבמקום להסתמך על תשובת מייל
 * שנסרקת (checkScheduleConfirmations), כאן המועמד לוחץ ומגיע ישר לשרת - מעקב מיידי ומדויק,
 * וזה גם עובד באותה צורה בדיוק מכל ערוץ (SMS/וואטסאפ/מייל).
 */
function buildPublicConfirmUrl_(fileId, confirmCode) {
  return ScriptApp.getService().getUrl() + '?fid=' + encodeURIComponent(fileId) + '&code=' + encodeURIComponent(confirmCode);
}

/**
 * דף ה-doGet הציבורי שהמועמד רואה בפועל בלחיצה על הקישור. משתמש ב-applyConfirmation_
 * (ScheduleConfirmations.gs) בדיוק כמו הזרימה הקיימת של תשובת מייל - אותה לוגיקת אימות/עדכון,
 * רק שהמקור (repliedFrom) הוא "קישור ציבורי" במקום כתובת מייל.
 */
function renderCandidateConfirmPage_(params) {
  const fileId = params.fid;
  const confirmCode = String(params.code || '').toUpperCase();
  const match = findScheduleMatch_(confirmCode);

  if (!match || match.record.fileId !== fileId) {
    return HtmlService.createHtmlOutput(buildPublicPageHtml_('קישור לא תקין',
      '<p>הקישור שגוי, ישן, או שהתהליך כבר לא פעיל. יש ליצור קשר עם מי ששלח/ה לך את ההודעה.</p>'));
  }

  const record = match.record;
  const fullName = (record.extracted && record.extracted.fullName) || 'מועמד/ת יקר/ה';

  if (params.decline === '1') {
    applyConfirmation_({ confirmCode: confirmCode, declined: true, slotDate: null, slotTime: null },
      'קישור ציבורי (SMS/וואטסאפ)', { hasNote: false, note: '' });
    return HtmlService.createHtmlOutput(buildPublicPageHtml_('התקבל, תודה',
      '<p>שלום ' + escapeHtml_(fullName) + ', עדכנו שאף אחד מהמועדים שהוצעו לא מתאים. ניצור איתך קשר לתיאום מועד חלופי.</p>'));
  }

  if (params.d && params.h) {
    const isValid = slotExistsInList_(params.d, params.h, match.proposedSlots);
    if (!isValid) {
      return HtmlService.createHtmlOutput(buildPublicPageHtml_('מועד לא נמצא',
        '<p>המועד שנבחר לא ברשימת המועדים שהוצעו. נסה/י שוב מהקישור המקורי שקיבלת.</p>'));
    }
    applyConfirmation_({ confirmCode: confirmCode, declined: false, slotDate: params.d, slotTime: params.h },
      'קישור ציבורי (SMS/וואטסאפ)', { hasNote: false, note: '' });
    return HtmlService.createHtmlOutput(buildPublicPageHtml_('המועד אושר ✓',
      '<p>שלום ' + escapeHtml_(fullName) + ', המועד נקבע ל-' + escapeHtml_(formatSlotHebrew_(params.d, params.h)) + '. ניצור איתך קשר בהתאם. תודה!</p>'));
  }

  // ברירת מחדל - מציגים את המועדים לבחירה כקישורים ללחיצה (כל קישור הוא GET חוזר לאותו doGet, עם d+h)
  const base = buildPublicConfirmUrl_(fileId, confirmCode);
  const slotsHtml = match.proposedSlots.map(function(s){
    const url = base + '&d=' + encodeURIComponent(s.date) + '&h=' + encodeURIComponent(s.time);
    return '<a class="slot-btn" href="' + url + '">' + escapeHtml_(formatSlotHebrew_(s.date, s.time)) + '</a>';
  }).join('');
  const declineUrl = base + '&decline=1';

  const body =
    '<p>שלום ' + escapeHtml_(fullName) + ', אנא בחר/י מועד לריאיון טלפוני:</p>' +
    '<div class="slots-list">' + slotsHtml + '</div>' +
    '<p style="margin-top:22px;"><a class="decline-link" href="' + declineUrl + '">אף מועד לא מתאים לי</a></p>';

  return HtmlService.createHtmlOutput(buildPublicPageHtml_('בחירת מועד לריאיון', body));
}

/**
 * עמוד HTML עצמאי ומינימלי (לא תלוי ב-Dashboard.html/CSS שלו בכלל) - למועמד שמגיע בלי
 * חשבון גוגל, בלי הרשאות, ובלי שום ידע על שאר המערכת. גם משמש לדף "אין הרשאה" של HR.
 */
function buildPublicPageHtml_(title, bodyHtml) {
  return '<!DOCTYPE html><html dir="rtl" lang="he"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + escapeHtml_(title) + '</title><style>' +
    'body{font-family:Arial,Helvetica,sans-serif;background:#f4f5f7;margin:0;padding:24px;display:flex;justify-content:center;}' +
    '.card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px 24px;max-width:420px;width:100%;box-shadow:0 2px 10px rgba(0,0,0,.05);}' +
    'h1{font-size:18px;margin:0 0 14px;color:#111827;}' +
    'p{font-size:14.5px;line-height:1.6;color:#374151;}' +
    '.slots-list{display:flex;flex-direction:column;gap:10px;margin-top:14px;}' +
    '.slot-btn{display:block;text-align:center;background:#4f46e5;color:#fff;text-decoration:none;padding:12px;border-radius:10px;font-size:14.5px;font-weight:600;}' +
    '.decline-link{color:#6b7280;font-size:13px;text-decoration:underline;}' +
    '</style></head><body><div class="card"><h1>' + escapeHtml_(title) + '</h1>' + bodyHtml + '</div></body></html>';
}

/**
 * נקרא מהדשבורד כשה-HR לוחצ/ת "שלח קישור בוואטסאפ/SMS" - מכינה טקסט הודעה קצר ואישי
 * (ניסוח ע"י Gemini, בלי הקישור עצמו - זה נוסף בקוד בסוף כדי שלעולם לא ישתבש/יתקצר ע"י ה-AI)
 * + את הקישור הציבורי עצמו + מספר הטלפון, כדי שהלקוח יבנה קישורי wa.me/sms: וייפתח ידנית.
 */
function getOutreachMessage(fileId) {
  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }
  if (!record.scheduling || !record.scheduling.proposedSlots || !record.scheduling.proposedSlots.length || !record.scheduling.confirmCode) {
    throw new Error('אין הצעת מועדים פעילה למועמד/ת זה.');
  }

  const publicUrl = buildPublicConfirmUrl_(fileId, record.scheduling.confirmCode);
  const fullName = (record.extracted && record.extracted.fullName) || 'מועמד/ת יקר/ה';

  let text;
  try {
    text = buildOutreachMessageText_(fullName, record.scheduling.proposedSlots) + '\n\n' + publicUrl;
  } catch (err) {
    logError_('getOutreachMessage', 'כשל בניסוח הודעה ע"י AI - נופל לתבנית קבועה: ' + err.message);
    text = 'שלום ' + fullName + ', מוזמנ/ת לבחור מועד לריאיון בקישור:\n' + publicUrl;
  }

  addActivityLogEntry_(fileId, 'outreach_link_prepared', 'הוכנה הודעת קישור אישור מועד (SMS/וואטסאפ) - טרם ידוע אם נשלחה בפועל.');

  return { text: text, publicUrl: publicUrl, phone: (record.extracted && record.extracted.phone) || '' };
}

/**
 * הניסוח האישי בלבד (ע"י Gemini) - *בלי* הקישור, כדי שלעולם לא ייפגם/יתקצר ע"י ה-AI.
 * הקישור עצמו מתווסף תמיד בקוד (getOutreachMessage), בדיוק כמו שהתקבל מ-buildPublicConfirmUrl_.
 */
function buildOutreachMessageText_(fullName, proposedSlots) {
  const slotsText = proposedSlots.map(function(s){ return formatSlotHebrew_(s.date, s.time); }).join(', ');
  const instruction =
    'כתוב פנייה קצרה, מקצועית וידידותית בעברית למועמד/ת לתפקיד, שמזמינה אותו/ה לבחור מועד לריאיון טלפוני ' +
    'מבין המועדים המוצעים, בלחיצה על קישור. אל תכלול שום קישור בתשובה - הוא יתווסף בנפרד אחר כך. ' +
    'פנה/י בשם הפרטי של המועמד/ת. קצר - עד 2-3 משפטים. בלי חתימה בסוף. החזר אך ורק את טקסט ההודעה עצמו, ' +
    'בלי גרשיים ובלי הסברים נוספים.\n\n' +
    'שם המועמד/ת: ' + fullName + '\n' +
    'מועדים מוצעים: ' + slotsText;

  const raw = callGemini_([{ text: instruction }]);
  return raw.trim();
}

function escapeHtml_(str) {
  return String(str).replace(/[&<>"']/g, function(c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/**
 * מפיק תיאור עברי קריא למועד: "יום שלישי, 25.08.2026 בשעה 10:00"
 */
function formatSlotHebrew_(dateStr, timeStr) {
  const dayNames = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
  const d = new Date(dateStr + 'T' + timeStr + ':00');
  const dayName = dayNames[d.getDay()];
  const dd = ('0' + d.getDate()).slice(-2);
  const mm = ('0' + (d.getMonth() + 1)).slice(-2);
  return 'יום ' + dayName + ', ' + dd + '.' + mm + '.' + d.getFullYear() + ' בשעה ' + timeStr;
}

/**
 * מחזיר מועמד בודד לפי fileId - שימושי אם נרצה מסך פרטים מורחב בעתיד.
 */
/**
 * שומר/מעדכן הערה חופשית של HR למועמד (תזכורת, מי המליץ/העביר, מידע שלא בקו"ח וכו').
 */
/**
 * עדכון ידני של פרטי קשר שחולצו (שם/טלפון/מייל) - למקרה שה-AI טעה בחילוץ.
 * מתעד ביומן הפעילות בדיוק מה השתנה, לשקיפות מלאה.
 */
function updateCandidateContactInfo(fileId, fullName, phone, email, phone2, email2, age, city, linkedinUrl) {
  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }

  const before = record.extracted || {};
  const changes = [];
  if ((before.fullName || '') !== (fullName || '')) changes.push('שם: "' + (before.fullName || '—') + '" -> "' + (fullName || '—') + '"');
  if ((before.phone || '') !== (phone || '')) changes.push('טלפון: "' + (before.phone || '—') + '" -> "' + (phone || '—') + '"');
  if ((before.email || '') !== (email || '')) changes.push('מייל: "' + (before.email || '—') + '" -> "' + (email || '—') + '"');
  if ((before.phone2 || '') !== (phone2 || '')) changes.push('טלפון משני: "' + (before.phone2 || '—') + '" -> "' + (phone2 || '—') + '"');
  if ((before.email2 || '') !== (email2 || '')) changes.push('מייל משני: "' + (before.email2 || '—') + '" -> "' + (email2 || '—') + '"');
  if ((before.age != null ? String(before.age) : '') !== (age != null && age !== '' ? String(age) : '')) changes.push('גיל: "' + (before.age != null ? before.age : '—') + '" -> "' + (age || '—') + '"');
  if ((before.city || '') !== (city || '')) changes.push('עיר מגורים: "' + (before.city || '—') + '" -> "' + (city || '—') + '"');
  if ((before.linkedinUrl || '') !== (linkedinUrl || '')) changes.push('לינקדאין/קישור אישי: "' + (before.linkedinUrl || '—') + '" -> "' + (linkedinUrl || '—') + '"');

  if (!changes.length) {
    return { ok: true, message: 'לא בוצע שינוי.' };
  }

  const updatedExtracted = Object.assign({}, before, {
    fullName: fullName, phone: phone, email: email, phone2: phone2 || null, email2: email2 || null,
    age: (age !== undefined && age !== null && age !== '') ? Number(age) : null,
    city: city || null,
    linkedinUrl: linkedinUrl || null
  });
  updateCandidateRecord_(fileId, { extracted: updatedExtracted });
  addActivityLogEntry_(fileId, 'contact_info_edited', 'HR עדכן/ה פרטי קשר: ' + changes.join(' | '));
  logInfo_('updateCandidateContactInfo', 'עודכנו פרטי קשר עבור fileId=' + fileId + ': ' + changes.join(' | '));

  return { ok: true, message: 'פרטי הקשר עודכנו.' };
}

function updateCandidateNote(fileId, noteText) {
  updateCandidateRecord_(fileId, {
    hrNote: { text: noteText || '', updatedAt: new Date().toISOString() }
  });
  logInfo_('updateCandidateNote', 'עודכנה הערת HR עבור fileId=' + fileId + '.');
  return { ok: true, message: 'ההערה נשמרה.' };
}

const HR_JOURNAL_TYPE_LABELS = {
  general: 'כללי',
  call: 'שיחה',
  email: 'מייל',
  reminder: 'תזכורת'
};

/**
 * הוספת רשומת יומן HR - זו בעצמה שורה ביומן הפעילות (לא שדה נפרד שדורס את עצמו).
 * אם type='reminder' ויש followUpAt - נשמר כשדה מובנה על הרשומה (לא קבור בטקסט),
 * כבסיס לאוטומציה עתידית שתסרוק תזכורות שעברו.
 */
function addHrJournalEntry(fileId, type, text, followUpAt) {
  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }
  if (!text || !text.trim()) {
    throw new Error('יש להזין טקסט.');
  }

  const typeLabel = HR_JOURNAL_TYPE_LABELS[type] || HR_JOURNAL_TYPE_LABELS.general;
  const extraFields = {};
  if (type === 'reminder' && followUpAt) {
    extraFields.followUpAt = followUpAt;
  }

  addActivityLogEntry_(fileId, 'hr_journal', '[' + typeLabel + '] ' + text.trim(), extraFields);
  logInfo_('addHrJournalEntry', 'נוספה רשומת יומן (' + typeLabel + ') עבור fileId=' + fileId + '.');

  return { ok: true, message: 'נוסף ליומן הפעילות.' };
}

// ================= פאנל הגדרות (לדנה / כל HR שלא נכנס לעורך הקוד) =================

/**
 * מחזיר את כל ההגדרות התפעוליות הנוכחיות + קריטריוני הסף + מצב מפתח ה-API (בלי לחשוף אותו).
 */
/**
 * שני מתגים עצמאיים מהדשבורד - כל אחד מנהל טריגר משלו (זמנים נפרדים, לא משותפים):
 * setCvIntakeEnabled -> טריגר על checkNewCVs. setDashboardRefreshEnabled -> טריגר
 * על checkScheduleConfirmations (וגם קובע את תדירות הרענון האוטומטי בדשבורד עצמו).
 */
function setCvIntakeEnabled(enabled, minutes) {
  const props = PropertiesService.getScriptProperties();
  props.setProperty('CV_INTAKE_ENABLED', String(!!enabled));
  if (minutes) props.setProperty('CV_INTAKE_MINUTES', String(minutes));

  if (enabled) {
    installFunctionTrigger_('checkNewCVs', CONFIG.CV_INTAKE_MINUTES);
  } else {
    removeFunctionTrigger_('checkNewCVs');
  }
  logInfo_('setCvIntakeEnabled', 'קליטת קו"ח אוטומטית ' + (enabled ? ('הופעלה, כל ' + CONFIG.CV_INTAKE_MINUTES + ' דק\'') : 'כובתה') + ' דרך פאנל ההגדרות.');
  return { ok: true, message: 'קליטת קו"ח אוטומטית ' + (enabled ? 'הופעלה' : 'כובתה') + '.' };
}

function setDashboardRefreshEnabled(enabled, minutes) {
  const props = PropertiesService.getScriptProperties();
  props.setProperty('DASHBOARD_REFRESH_ENABLED', String(!!enabled));
  if (minutes) props.setProperty('DASHBOARD_REFRESH_MINUTES', String(minutes));

  if (enabled) {
    installFunctionTrigger_('checkScheduleConfirmations', CONFIG.DASHBOARD_REFRESH_MINUTES);
  } else {
    removeFunctionTrigger_('checkScheduleConfirmations');
  }
  logInfo_('setDashboardRefreshEnabled', 'בדיקת Gmail+רענון דשבורד ' + (enabled ? ('הופעלה, כל ' + CONFIG.DASHBOARD_REFRESH_MINUTES + ' דק\'') : 'כובתה') + ' דרך פאנל ההגדרות.');
  return { ok: true, message: 'בדיקת Gmail + רענון דשבורד ' + (enabled ? 'הופעלה' : 'כובתה') + '.' };
}

/**
 * שיוך/שינוי שיוך ידני של מועמד למשרה, ומיד בדיקת סף מחדש לפי תנאי המשרה שנבחרה (או
 * תנאי הסף הכלליים אם jobId ריק) - כך שהתג "עבר סף/נדחה" תמיד עקבי עם השיוך בפועל,
 * ולא נשאר לפי בדיקה קודמת/ברירת מחדל. מדלגת על הבדיקה מחדש עבור מועמד "ללא קו״ח"
 * (noCv) - שם ההחלטה נשארת ביד HR בכוונה, בלי AI (ר' addManualCandidate).
 */
function setCandidateJob(fileId, jobId) {
  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }

  const normalizedJobId = jobId || null;
  const newJob = normalizedJobId ? getJobById_(normalizedJobId) : null;
  const prevJob = record.jobId ? getJobById_(record.jobId) : null;
  const newLabel = newJob ? newJob.name : (normalizedJobId ? 'משרה שנמחקה' : 'ללא שיוך');
  const prevLabel = prevJob ? prevJob.name : (record.jobId ? 'משרה שנמחקה' : 'ללא שיוך');

  updateCandidateRecord_(fileId, { jobId: normalizedJobId, jobMatchReason: 'שויך/שונה ידנית ע"י HR' });

  let eligibility = record.eligibility;
  let recheckedNote = '';
  if (!record.noCv) {
    try {
      const criteria = getJobCriteria_(normalizedJobId);
      const eligibilityRaw = callGemini_([{ text: buildEligibilityInstruction_(record.extracted, criteria) }]);
      eligibility = safeParseJson_(eligibilityRaw, 'eligibility-manual-job-change');
      updateCandidateRecord_(fileId, { eligibility: eligibility });
      recheckedNote = ' (בדיקת סף עודכנה בהתאם)';
    } catch (err) {
      logError_('setCandidateJob', 'כשל בבדיקת סף מחדש עבור fileId=' + fileId + ' אחרי שינוי שיוך: ' + err.message);
      recheckedNote = ' (בדיקת סף לא עודכנה - שגיאה, ר\' לוג)';
    }
  }

  addActivityLogEntry_(fileId, 'job_reassigned', 'שיוך למשרה שונה ידנית: "' + prevLabel + '" -> "' + newLabel + '"' + recheckedNote);
  logInfo_('setCandidateJob', 'שיוך משרה שונה ידנית עבור fileId=' + fileId + ': ' + prevLabel + ' -> ' + newLabel);

  return { ok: true, jobId: normalizedJobId, eligibility: eligibility, message: 'השיוך עודכן ל"' + newLabel + '".' + recheckedNote };
}

// ================= משרות (Positions) =================

/** מחזירה את כל המשרות (פעילות ולא פעילות) - לשימוש פאנל "💼 משרות" בדשבורד. */
function getJobs() {
  return getAllJobs_();
}

/**
 * יוצרת משרה חדשה. jobData: { name, description, published, publishedWhere, publishedText,
 * active, startDate, endDate, criteria: [{id,description}], createFolder (bool), folderId (רשות) }.
 * createFolder=true יוצר תיקיית Drive ייעודית *בתוך* תיקיית הקליטה הראשית (SOURCE_FOLDER_ID) -
 * כך checkNewCVs (שלא סורק תת-תיקיות בתיקיית הקליטה) לא מכפיל עיבוד של קבצים שבתוכה,
 * וקו"ח שיגיעו לשם ינותבו ישירות למשרה הזו בלי צורך בסיווג AI.
 */
function createJob(jobData) {
  if (!jobData || !jobData.name || !jobData.name.trim()) {
    throw new Error('יש להזין שם משרה.');
  }

  const job = {
    id: 'job_' + Utilities.getUuid(),
    name: jobData.name.trim(),
    description: jobData.description || '',
    published: !!jobData.published,
    publishedWhere: jobData.publishedWhere || '',
    publishedText: jobData.publishedText || '',
    active: jobData.active !== false,
    startDate: jobData.startDate || '',
    endDate: jobData.endDate || '',
    criteria: Array.isArray(jobData.criteria) ? jobData.criteria : [],
    pipeline: sanitizeJobPipeline_(jobData.pipeline),
    folderId: '',
    createdAt: new Date().toISOString(),
    createdBy: getActingUserEmail_()
  };

  if (jobData.createFolder) {
    try {
      const folder = DriveApp.getFolderById(CONFIG.SOURCE_FOLDER_ID).createFolder('קו״ח - ' + job.name);
      job.folderId = folder.getId();
    } catch (err) {
      logError_('createJob', 'כשל ביצירת תיקייה ייעודית למשרה "' + job.name + '": ' + err.message);
    }
  } else if (jobData.folderId) {
    job.folderId = String(jobData.folderId).trim();
  }

  appendJobRecord_(job);
  logInfo_('createJob', 'משרה חדשה נוצרה: "' + job.name + '".');
  return { ok: true, job: job };
}

/** מעדכנת משרה קיימת - updates הוא אובייקט חלקי (רק השדות שהשתנו). */
function updateJob(jobId, updates) {
  if (!jobId) throw new Error('חסר מזהה משרה.');
  const safeUpdates = Object.assign({}, updates || {});
  if (safeUpdates.pipeline !== undefined) {
    safeUpdates.pipeline = sanitizeJobPipeline_(safeUpdates.pipeline);
  }
  const updated = updateJobRecord_(jobId, safeUpdates);
  if (!updated) throw new Error('משרה לא נמצאה.');
  logInfo_('updateJob', 'משרה עודכנה: "' + updated.name + '".');
  return { ok: true, job: updated };
}

/** הפעלה/כיבוי מהיר של משרה (הכפתור בפאנל הרשימה, בלי לפתוח את טופס העריכה המלא). */
function setJobActive(jobId, active) {
  return updateJob(jobId, { active: !!active });
}

/** מחיקת משרה לחלוטין. מועמדים שכבר שויכו אליה שומרים jobId שיצביע ל"משרה שנמחקה" בתצוגה. */
function deleteJob(jobId) {
  const job = getJobById_(jobId);
  const removed = deleteJobRecord_(jobId);
  if (!removed) throw new Error('משרה לא נמצאה.');
  logInfo_('deleteJob', 'משרה נמחקה: "' + (job ? job.name : jobId) + '".');
  return { ok: true };
}

function getSettings() {
  const criteria = loadCriteria_();
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');

  return {
    callDurationMinutes: CONFIG.CALL_DURATION_MINUTES,
    minProposedSlots: CONFIG.MIN_PROPOSED_SLOTS,
    senderName: CONFIG.SENDER_NAME,
    callerName: CONFIG.DEFAULT_CALLER_NAME,
    callerEmail: CONFIG.DEFAULT_CALLER_EMAIL,
    callerPhone: CONFIG.DEFAULT_CALLER_PHONE,
    companyName: CONFIG.COMPANY_NAME,
    companyLogoUrl: CONFIG.COMPANY_LOGO_URL,
    companyFaviconUrl: CONFIG.COMPANY_FAVICON_URL,
    companyEmail: CONFIG.COMPANY_EMAIL,
    dashboardRefreshEnabled: CONFIG.DASHBOARD_REFRESH_ENABLED,
    dashboardRefreshMinutes: CONFIG.DASHBOARD_REFRESH_MINUTES,
    cvIntakeEnabled: CONFIG.CV_INTAKE_ENABLED,
    cvIntakeMinutes: CONFIG.CV_INTAKE_MINUTES,
    criteria: criteria.criteria,
    apiKeyConfigured: !!apiKey,
    apiKeyMasked: apiKey ? ('•'.repeat(Math.max(0, apiKey.length - 4)) + apiKey.slice(-4)) : '',
    allowedHrEmails: CONFIG.ALLOWED_HR_EMAILS,
    ownerEmail: Session.getEffectiveUser().getEmail(),
    meetingDurationMinutes: CONFIG.MEETING_DURATION_MINUTES,
    companyAddressCity: CONFIG.COMPANY_ADDRESS_CITY,
    companyAddressStreet: CONFIG.COMPANY_ADDRESS_STREET,
    calendarScanDays: CONFIG.CALENDAR_SCAN_DAYS,
    systemMode: CONFIG.SYSTEM_MODE,
    testEmail: CONFIG.TEST_EMAIL,
    testPhone: CONFIG.TEST_PHONE
  };
}

/**
 * שומר הגדרות תפעוליות חדשות ל-Script Properties. newApiKey אופציונלי - אם ריק, המפתח הקיים נשאר.
 * criteriaList - מערך { id, description } - נשמר לקובץ הקריטריונים ב-Drive.
 */
function saveSettings(settings, criteriaList, newApiKey) {
  const props = PropertiesService.getScriptProperties();

  if (settings) {
    const toSave = {};
    if (settings.callDurationMinutes) toSave.CALL_DURATION_MINUTES = String(settings.callDurationMinutes);
    if (settings.minProposedSlots) toSave.MIN_PROPOSED_SLOTS = String(settings.minProposedSlots);
    if (settings.senderName !== undefined) toSave.SENDER_NAME = settings.senderName;
    if (settings.callerName !== undefined) toSave.DEFAULT_CALLER_NAME = settings.callerName;
    if (settings.callerEmail !== undefined) toSave.DEFAULT_CALLER_EMAIL = settings.callerEmail;
    if (settings.callerPhone !== undefined) toSave.DEFAULT_CALLER_PHONE = settings.callerPhone;
    if (settings.companyName !== undefined) toSave.COMPANY_NAME = settings.companyName;
    if (settings.companyEmail !== undefined) toSave.COMPANY_EMAIL = settings.companyEmail;
    if (settings.allowedHrEmails !== undefined) toSave.ALLOWED_HR_EMAILS = settings.allowedHrEmails;
    if (settings.meetingDurationMinutes) toSave.MEETING_DURATION_MINUTES = String(settings.meetingDurationMinutes);
    if (settings.companyAddressCity !== undefined) toSave.COMPANY_ADDRESS_CITY = settings.companyAddressCity;
    if (settings.companyAddressStreet !== undefined) toSave.COMPANY_ADDRESS_STREET = settings.companyAddressStreet;
    if (settings.calendarScanDays) toSave.CALENDAR_SCAN_DAYS = String(settings.calendarScanDays);
    if (settings.systemMode) toSave.SYSTEM_MODE = settings.systemMode;
    if (settings.testEmail !== undefined) toSave.TEST_EMAIL = settings.testEmail;
    if (settings.testPhone !== undefined) toSave.TEST_PHONE = settings.testPhone;
    props.setProperties(toSave);
  }

  if (criteriaList && criteriaList.length) {
    const criteria = loadCriteria_();
    criteria.criteria = criteriaList;
    writeJsonFile_(CONFIG.CRITERIA_FILENAME, criteria);
  }

  if (newApiKey && newApiKey.trim()) {
    props.setProperty('GEMINI_API_KEY', newApiKey.trim());
  }

  logInfo_('saveSettings', 'הגדרות עודכנו דרך פאנל ההגדרות.');
  return { ok: true, message: 'ההגדרות נשמרו בהצלחה.' };
}

// ================= הוספת מועמד ידנית (העלאת קובץ / בלי קובץ בכלל) =================

/**
 * מעלה קובץ קו"ח מהדשבורד ישירות (במקום גרירה ל-Drive). מכניס אותו לתיקיית הקליטה
 * ומריץ מיד checkNewCVs כדי לא לחכות לטריגר הבא.
 */
/**
 * מעלה קובץ בלבד - מהיר, לא כולל עיבוד AI. לעיבוד מיידי (בלי לחכות לטריגר) יש
 * לקרוא בנפרד ל-triggerImmediateProcessing() (ר' למטה) - זה מפריד "העלאה" מ"עיבוד",
 * כך שהלקוח לא נתקע ממתין לתשובת Gemini (שיכולה לקחת 30-90 שניות) על כל קובץ.
 */
function uploadCandidateFile(base64Data, mimeType, fileName) {
  if (!base64Data || !fileName) {
    throw new Error('חסר קובץ או שם קובץ.');
  }
  const bytes = Utilities.base64Decode(base64Data);
  const blob = Utilities.newBlob(bytes, mimeType, fileName);

  const sourceFolder = DriveApp.getFolderById(CONFIG.SOURCE_FOLDER_ID);
  sourceFolder.createFile(blob);

  logInfo_('uploadCandidateFile', 'קובץ הועלה דרך הדשבורד: ' + fileName);
  return { ok: true, message: 'הקובץ הועלה.' };
}

/**
 * מפעיל עיבוד מיידי (checkNewCVs) - נקרא בנפרד מהדשבורד אחרי שכל הקבצים כבר הועלו,
 * בלי שהלקוח מחכה לתשובה (fire-and-forget) - כך ההעלאה עצמה מרגישה מיידית,
 * והעיבוד קורה ברקע בלי לחסום את ה-UI.
 */
function triggerImmediateProcessing() {
  try {
    checkNewCVs();
  } catch (err) {
    logError_('triggerImmediateProcessing', 'עיבוד מיידי נכשל (ינסה שוב בטריגר הבא): ' + err.message);
  }
  return { ok: true };
}

/**
 * פותח תהליך קליטה בלי קובץ קו"ח בכלל - למקרה שאין קובץ, או שהתמלול/הקובץ הגיע פגום.
 * יוצר רשומת "קובץ" קטנה (טקסט) ב-Drive לצורך עקביות (fileId, קישור פתיחה) ורשומת DB
 * עם eligible=true אוטומטית - כי HR הכניס את הפרטים ידנית, זו כבר בחירה מודעת.
 */
function addManualCandidate(fullName, phone, email, phone2, email2, age, city, linkedinUrl) {
  if (!fullName || !fullName.trim()) {
    throw new Error('יש להזין שם מלא.');
  }

  const phoneDigits = (phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 9) {
    throw new Error('טלפון לא תקין - נדרשות לפחות 9 ספרות.');
  }

  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!email || !emailPattern.test(email)) {
    throw new Error('כתובת מייל לא תקינה.');
  }

  const content = 'מועמד/ת נוסף/ה ידנית ע"י HR (ללא קובץ קו"ח)\n\n' +
    'שם מלא: ' + fullName + '\nטלפון: ' + (phone || '—') + '\nמייל: ' + (email || '—') +
    '\nנוצר: ' + new Date().toISOString();

  const processedFolder = DriveApp.getFolderById(CONFIG.PROCESSED_FOLDER_ID);
  const safeFileName = 'ידני - ' + fullName + '.txt';
  const file = processedFolder.createFile(safeFileName, content, MimeType.PLAIN_TEXT);

  const record = {
    fileId: file.getId(),
    fileName: safeFileName,
    processedAt: new Date().toISOString(),
    noCv: true, // אין עדיין קובץ קו"ח אמיתי - ר' attachCvFile_ להוספה מאוחרת בלי AI
    extracted: {
      fullName: fullName,
      phone: phone || null,
      email: email || null,
      phone2: phone2 || null,
      email2: email2 || null,
      age: (age !== undefined && age !== null && age !== '') ? Number(age) : null,
      city: city || null,
      linkedinUrl: linkedinUrl || null,
      yearsOfEducation: null,
      languages: [],
      computerSkills: '',
      education: null,
      yearsExperience: null,
      lastRole: null
    },
    // eligible=null (לא true!) - "ללא קו״ח" הוא מצב נפרד מ"עבר סף", לא מוענק אוטומטית.
    // HR יכול עדיין לבחור "בכל זאת להמשך גיוס" (אותו כפתור שכבר קיים למועמד שנדחה).
    eligibility: {
      eligible: null,
      perCriterion: [],
      overallReason: 'מועמד/ת נוסף/ה ידנית ע"י HR - אין קובץ קו"ח, לא בוצעה בדיקת סף.'
    }
  };

  appendCandidateRecord_(record);
  logInfo_('addManualCandidate', 'מועמד/ת נוסף/ה ידנית (ללא קו"ח): ' + fullName);

  return { ok: true, message: fullName + ' נוסף/ה בהצלחה - מסומן/ת "ללא קו״ח". אפשר לצרף קובץ בהמשך, או להחליט ידנית.' };
}

/**
 * מצרפת קובץ קו"ח למועמד שנוסף בעבר בלי קובץ (noCv=true). *לא* מריצה בדיקת סף
 * (eligibility) - זו נשארת ביד HR (כפתור "בכל זאת להמשך גיוס", או החלטה נפרדת).
 * כן מריצה חילוץ AI *קליל* (שם/טלפון/מייל בלבד) כדי להשוות מול מה שכבר קיים -
 * אם יש הבדל משמעותי (למשל שם משפחה חסר, ספרה חסרה בטלפון) - מוסיפה הערת יומן,
 * *בלי* לדרוס את הפרטים הקיימים. אם ה-AI נכשל (מכסה וכו') - הצירוף עצמו עדיין מצליח.
 */
/**
 * מחזירה את תיקיית IMAGES ליעד קבוע להעלאת לוגו/פביקון - ה-ID מצביע *ישירות*
 * על התיקייה (לא תיקיית-בסיס לנווט לתוכה), אין ניווט/יצירת תת-תיקיות בכלל.
 */
function getOrCreateImagesFolder_() {
  return DriveApp.getFolderById(CONFIG.IMAGES_BASE_FOLDER_ID);
}

/**
 * מעלה תמונת לוגו/פביקון לחברה - שומרת ב-PROJ_CV/DATA_BASE/IMAGES, משתפת לצפייה
 * ציבורית (נדרש כדי שהתמונה תוצג ב-<img>/favicon בדפדפן), ושומרת את ה-URL בהגדרות.
 * imageType: 'logo' או 'favicon'.
 */
function uploadCompanyImage(base64Data, mimeType, fileName, imageType) {
  if (!base64Data || !fileName) {
    throw new Error('חסרה תמונה או שם קובץ.');
  }
  if (imageType !== 'logo' && imageType !== 'favicon') {
    throw new Error('סוג תמונה לא מוכר: ' + imageType);
  }

  const bytes = Utilities.base64Decode(base64Data);
  const blob = Utilities.newBlob(bytes, mimeType, fileName);
  const folder = getOrCreateImagesFolder_();
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  const url = 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w' + (imageType === 'favicon' ? '128' : '500');
  const propKey = imageType === 'logo' ? 'COMPANY_LOGO_URL' : 'COMPANY_FAVICON_URL';
  PropertiesService.getScriptProperties().setProperty(propKey, url);

  logInfo_('uploadCompanyImage', (imageType === 'logo' ? 'לוגו' : 'פביקון') + ' חברה הועלה: ' + fileName);
  return { ok: true, url: url, message: (imageType === 'logo' ? 'הלוגו' : 'הפביקון') + ' הועלה ונשמר.' };
}

function attachCvFile(fileId, base64Data, mimeType, fileName) {
  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }
  if (!base64Data || !fileName) {
    throw new Error('חסר קובץ או שם קובץ.');
  }

  const bytes = Utilities.base64Decode(base64Data);
  const blob = Utilities.newBlob(bytes, mimeType, fileName);
  const processedFolder = DriveApp.getFolderById(CONFIG.PROCESSED_FOLDER_ID);
  const cvFile = processedFolder.createFile(blob);

  updateCandidateRecord_(fileId, {
    noCv: false,
    cvFileId: cvFile.getId(),
    cvFileName: fileName
  });
  addActivityLogEntry_(fileId, 'cv_attached', 'צורף קובץ קו"ח (' + fileName + ').');
  logInfo_('attachCvFile', 'קובץ קו"ח צורף עבור fileId=' + fileId + ': ' + fileName);

  let comparisonMessage = '';
  try {
    const fresh = extractCvFields_(cvFile);
    logInfo_('attachCvFile', 'חילוץ AI מהקובץ שצורף הסתיים - שם: "' + (fresh.fullName || '—') +
      '", טלפון: "' + (fresh.phone || '—') + '", מייל: "' + (fresh.email || '—') + '"');

    const diffs = compareContactFields_(record.extracted, fresh);
    if (diffs.length) {
      addActivityLogEntry_(fileId, 'hr_journal', '⚠️ [בדיקת קו״ח] נמצאו הבדלים מול הפרטים הקיימים (לא עודכנו אוטומטית): ' + diffs.join(' | '));
      comparisonMessage = ' נמצאו הבדלים מול הקו״ח - ר\' יומן פעילות.';
      logInfo_('attachCvFile', 'נמצאו ' + diffs.length + ' הבדלים - נוספה הערת יומן.');
    } else {
      logInfo_('attachCvFile', 'ההשוואה הסתיימה - לא נמצאו הבדלים משמעותיים מול הפרטים הקיימים.');
    }

    // ---- מילוי שדות פרטי קורות חיים - אלה תמיד ריקים אצל מועמד שנוסף ידנית, אז
    // אין "ערך קיים" שעלול להידרס. שם/טלפון/מייל *לא* נוגעים בהם כאן - נשארים
    // מוגנים (רק השוואה+הערה למעלה). טלפון2/מייל2 ממולאים רק אם היו ריקים. ----
    const before = record.extracted || {};
    const mergedExtracted = Object.assign({}, before, {
      education: fresh.education,
      yearsExperience: fresh.yearsExperience,
      lastRole: fresh.lastRole,
      languages: fresh.languages,
      computerSkills: fresh.computerSkills,
      yearsOfEducation: fresh.yearsOfEducation,
      phone2: before.phone2 || fresh.phone2 || null,
      email2: before.email2 || fresh.email2 || null,
      age: before.age != null ? before.age : (fresh.age != null ? Number(fresh.age) : null),
      city: before.city || fresh.city || null,
      linkedinUrl: before.linkedinUrl || fresh.linkedinUrl || null
    });
    updateCandidateRecord_(fileId, { extracted: mergedExtracted });
    logInfo_('attachCvFile', 'שדות פרטי קורות חיים מולאו מהקובץ שצורף (שם/טלפון/מייל ראשיים לא נגעו בהם).');

    // ---- עדכון הודעת תנאי הסף - הייתה אומרת "אין קובץ קו״ח", וזה כבר לא נכון ----
    if (record.eligibility && record.eligibility.eligible == null) {
      updateCandidateRecord_(fileId, {
        eligibility: Object.assign({}, record.eligibility, {
          overallReason: 'קובץ קו"ח צורף ידנית - עדיין לא בוצעה בדיקת סף אוטומטית. יש לקבוע ידנית.'
        })
      });
    }
  } catch (err) {
    logError_('attachCvFile', 'כשל בהשוואת פרטי הקו"ח שצורף (הצירוף עצמו הצליח): ' + err.message);
  }

  return { ok: true, message: 'הקובץ צורף, פרטי קורות החיים מולאו.' + comparisonMessage + ' תנאי הסף עדיין דורשים החלטה ידנית.' };
}

/**
 * עדכון תוצאת שיחה ידנית - נקרא אחרי שהמבצע כבר התקשר בפועל (לא דרך המערכת).
 * decision: 'continue' | 'refer_office' | 'refer_institute' | 'refer_medical' | 'freeze'
 */
function updateCallOutcome(fileId, decision, note) {
  const record = getCandidateByFileId(fileId);
  if (!record) {
    throw new Error('מועמד לא נמצא (fileId=' + fileId + ').');
  }
  if (!decision) {
    throw new Error('יש לבחור החלטה.');
  }

  const decisionLabels = {
    continue: 'המשך תהליך קליטה',
    refer_office: 'הפניה לגורם נוסף במשרד',
    refer_institute: 'הפניה למכון בדיקה',
    refer_medical: 'הפניה לבדיקות רפואיות',
    freeze: 'הקפאת קליטה'
  };

  const callOutcome = {
    completed: true,
    calledAt: new Date().toISOString(),
    decision: decision,
    decisionLabel: decisionLabels[decision] || decision,
    note: note || ''
  };

  updateCandidateRecord_(fileId, { callOutcome: callOutcome });
  addActivityLogEntry_(fileId, 'call_outcome_updated',
    'עודכנה תוצאת שיחה: ' + callOutcome.decisionLabel + (note ? ' | הערה: ' + note : ''));

  logInfo_('updateCallOutcome', 'תוצאת שיחה עודכנה עבור fileId=' + fileId + ': ' + callOutcome.decisionLabel);
  return { ok: true, message: 'תוצאת השיחה נשמרה: ' + callOutcome.decisionLabel };
}

/**
 * Long polling: השרת "מחכה" (עד ~4 דקות, בטוח מתחת למגבלת 6 הדקות של Apps Script)
 * ומחזיר תשובה מיד כשמשהו באמת השתנה (DB או לוג) - לא לפי מרווח קבוע. הלקוח קורא
 * לזה שוב ברגע שמקבל תשובה, ויוצר לולאה שמרגישה "מיידית" בלי לבזבז בקשות כשאין שינוי.
 * בודק רק metadata (זמן עדכון קובץ) - זול, לא קורא/מפרסר את כל ה-JSON בכל בדיקה.
 */
function waitForDashboardChanges(knownDbModifiedMs, knownLogModifiedMs) {
  const dbFile = DriveApp.getFileById(getOrCreateCandidatesSheet_().getParent().getId());
  const logFile = getOrCreateJsonFile_(CONFIG.LOG_FILENAME, []);

  const maxWaitMs = 4 * 60 * 1000; // 4 דקות - שולי ביטחון מתחת למגבלת 6 הדקות
  const pollIntervalMs = 2000;
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    const currentDbModified = dbFile.getLastUpdated().getTime();
    const currentLogModified = logFile.getLastUpdated().getTime();

    if (currentDbModified !== Number(knownDbModifiedMs) || currentLogModified !== Number(knownLogModifiedMs)) {
      return { changed: true, dbModified: currentDbModified, logModified: currentLogModified };
    }
    Utilities.sleep(pollIntervalMs);
  }

  // לא השתנה כלום תוך 4 דקות - חוזרים "ריקים" כדי שהלקוח יתחיל סבב המתנה חדש
  return { changed: false, dbModified: Number(knownDbModifiedMs), logModified: Number(knownLogModifiedMs) };
}

function getCandidateByFileId(fileId) {
  const sheet = getOrCreateCandidatesSheet_();
  const rowIndex = findCandidateRowIndex_(sheet, fileId);
  if (rowIndex === -1) return null;
  const jsonColIndex = CANDIDATES_SHEET_HEADERS.indexOf('recordJson') + 1;
  const raw = sheet.getRange(rowIndex, jsonColIndex).getValue();
  try {
    return JSON.parse(raw);
  } catch (e) {
    logError_('getCandidateByFileId', 'רשומה פגומה עבור fileId=' + fileId + ': ' + e.message);
    return null;
  }
}
