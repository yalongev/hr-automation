/**
 * Config.gs
 * כל ההגדרות הקבועות של הפרויקט במקום אחד.
 * את ה-API KEY לא רושמים כאן! ראה הסבר בסוף ה-README.
 *
 * הגדרות ש-HR (למשל דנה) עשוי לרצות לשנות בלי לגעת בקוד - נשמרות ב-Script Properties
 * ונחשפות דרך פאנל "⚙ הגדרות" בדשבורד (ר' getSettings/saveSettings ב-WebApp.gs).
 * לכל אחת יש ברירת מחדל קבועה כאן, שמשמשת רק כל עוד לא נשמר ערך שונה ב-Properties.
 */

const CONFIG = {
  // ---- תיקיות Drive ----
  // הערכים בפועל לא חיים כאן בקוד! הם נשמרים ב-Script Properties (ר' setupFolderIds בסוף הקובץ),
  // כך שעדכון עתידי של הקובץ הזה לעולם לא ידרוס אותם. את ה-getters האלה לא צריך לגעת בהם.
  get SOURCE_FOLDER_ID()    { return getFolderProp_('SOURCE_FOLDER_ID'); },
  get PROCESSED_FOLDER_ID() { return getFolderProp_('PROCESSED_FOLDER_ID'); },
  get ERROR_FOLDER_ID()     { return getFolderProp_('ERROR_FOLDER_ID'); },
  get DATA_FOLDER_ID()      { return getFolderProp_('DATA_FOLDER_ID'); },

  // ---- שמות קבצים בתוך DATA_FOLDER_ID (ייווצרו אוטומטית אם לא קיימים) ----
  DB_FILENAME:         'candidates_db.json',
  CRITERIA_FILENAME:   'eligibility_criteria.json',
  LOG_FILENAME:        'process_log.json',
  INPROGRESS_FILENAME: 'inprogress.json', // מנגנון הגנה מפני עיבוד כפול

  // ---- Gemini (הגדרות טכניות פנימיות - לא בפאנל ההגדרות) ----
  GEMINI_MODEL_FALLBACK: 'gemini-3.6-flash',
  GEMINI_MAX_RETRIES:  3,
  GEMINI_BASE_DELAY_MS: 2000,
  GEMINI_MAX_OUTPUT_TOKENS: 8192,

  // ---- הגנת עיבוד כפול (טכני - לא בפאנל ההגדרות) ----
  STALE_LOCK_MINUTES:  15,

  // ---- הגדרות תפעוליות - חשופות בפאנל ההגדרות, ניתנות לעריכה ע"י HR בלי לגעת בקוד ----
  get CALL_DURATION_MINUTES() { return Number(getSettingProp_('CALL_DURATION_MINUTES', '5')); },
  get MIN_PROPOSED_SLOTS()    { return Number(getSettingProp_('MIN_PROPOSED_SLOTS', '2')); },
  get SENDER_NAME()           { return getSettingProp_('SENDER_NAME', 'צוות משאבי אנוש'); },
  get DEFAULT_CALLER_NAME()   { return getSettingProp_('DEFAULT_CALLER_NAME', 'ילון'); },
  get DEFAULT_CALLER_EMAIL()  { return getSettingProp_('DEFAULT_CALLER_EMAIL', ''); },
  get DEFAULT_CALLER_PHONE()  { return getSettingProp_('DEFAULT_CALLER_PHONE', ''); },

  // ---- מיתוג החברה - מוצג בדשבורד, ומוכן לשימוש עתידי בתבניות מייל ----
  get COMPANY_NAME()  { return getSettingProp_('COMPANY_NAME', ''); },
  get COMPANY_LOGO_URL() { return getSettingProp_('COMPANY_LOGO_URL', ''); },
  get COMPANY_FAVICON_URL() { return getSettingProp_('COMPANY_FAVICON_URL', ''); },
  get IMAGES_BASE_FOLDER_ID() { return getSettingProp_('IMAGES_BASE_FOLDER_ID', '1BHzvshf618CIUlg0IkZqFkYOeJulmyuj'); },
  get COMPANY_EMAIL() { return getSettingProp_('COMPANY_EMAIL', ''); },

  // ---- שני מתגי אוטומציה עצמאיים - כל אחד עם טריגר נפרד משלו (ר' Code.gs:
  // installFunctionTrigger_/removeFunctionTrigger_, וב-WebApp.gs: setCvIntakeEnabled/
  // setDashboardRefreshEnabled) - לא חוסמים זה את זה, כל אחד עם תדירות עצמאית ----
  get DASHBOARD_REFRESH_ENABLED() { return getSettingProp_('DASHBOARD_REFRESH_ENABLED', 'true') !== 'false'; },
  get DASHBOARD_REFRESH_MINUTES() { return Number(getSettingProp_('DASHBOARD_REFRESH_MINUTES', '5')) || 5; },
  get CV_INTAKE_ENABLED() { return getSettingProp_('CV_INTAKE_ENABLED', 'true') !== 'false'; },
  get CV_INTAKE_MINUTES() { return Number(getSettingProp_('CV_INTAKE_MINUTES', '5')) || 5; },

  // ---- מי מורשה לצפות בדשבורד (ר' isAllowedHrUser_ ב-Utils.gs) - מיילים מופרדים בפסיק.
  // הבעלים תמיד מורשה אוטומטית גם אם ריק. קריטי לבדוק ברגע שהפריסה (Deploy) עוברת
  // מ-"Only myself" ל-"Anyone" (נדרש כדי שדף אישור המועד הציבורי יעבוד למועמדים). ----
  get ALLOWED_HR_EMAILS() { return getSettingProp_('ALLOWED_HR_EMAILS', ''); },

  // ---- שלבי תהליך (pipeline) - משך כל סוג פגישה, כתובת ברירת מחדל לפגישה פרונטלית,
  // וטווח סריקת יומן לשיבוץ אוטומטי (ר' פייפליין המשרה ב-Utils.gs). ----
  get MEETING_DURATION_MINUTES() { return Number(getSettingProp_('MEETING_DURATION_MINUTES', '30')); },
  get COMPANY_ADDRESS_CITY()     { return getSettingProp_('COMPANY_ADDRESS_CITY', ''); },
  get COMPANY_ADDRESS_STREET()   { return getSettingProp_('COMPANY_ADDRESS_STREET', ''); },
  get CALENDAR_SCAN_DAYS()       { return Number(getSettingProp_('CALENDAR_SCAN_DAYS', '10')); },

  // ---- מצב מערכת - 'dev'|'test'|'prod'. ב-dev/test כל שליחה (מייל/SMS/וואטסאפ) מופנית
  // לכתובות הבדיקה במקום למועמד האמיתי - ר' חיווי בדשבורד (renderSystemBanners_). ----
  get SYSTEM_MODE()  { return getSettingProp_('SYSTEM_MODE', 'prod'); },
  get TEST_EMAIL()   { return getSettingProp_('TEST_EMAIL', ''); },
  get TEST_PHONE()   { return getSettingProp_('TEST_PHONE', ''); },

  // ---- סוגי קבצים נתמכים ----
  SUPPORTED_MIME_TYPES: [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // docx
    'application/msword', // doc ישן
    'text/plain',
    'application/vnd.google-apps.document', // Google Doc
    'image/jpeg',
    'image/png'
  ]
};

// שמות המפתחות ב-Script Properties עבור ההגדרות התפעוליות - משמש גם ב-getSettings/saveSettings
const SETTINGS_KEYS = [
  'CALL_DURATION_MINUTES', 'MIN_PROPOSED_SLOTS', 'SENDER_NAME',
  'DEFAULT_CALLER_NAME', 'DEFAULT_CALLER_EMAIL', 'DEFAULT_CALLER_PHONE',
  'COMPANY_NAME', 'COMPANY_LOGO_URL', 'COMPANY_FAVICON_URL', 'COMPANY_EMAIL', 'IMAGES_BASE_FOLDER_ID',
  'DASHBOARD_REFRESH_ENABLED', 'DASHBOARD_REFRESH_MINUTES', 'CV_INTAKE_ENABLED', 'CV_INTAKE_MINUTES',
  'ALLOWED_HR_EMAILS',
  'MEETING_DURATION_MINUTES', 'COMPANY_ADDRESS_CITY', 'COMPANY_ADDRESS_STREET', 'CALENDAR_SCAN_DAYS',
  'SYSTEM_MODE', 'TEST_EMAIL', 'TEST_PHONE'
];

function getSettingProp_(key, fallbackDefault) {
  const value = PropertiesService.getScriptProperties().getProperty(key);
  return (value === null || value === undefined || value === '') ? fallbackDefault : value;
}

function getFolderProp_(key) {
  const value = PropertiesService.getScriptProperties().getProperty(key);
  if (!value) {
    throw new Error(key + ' לא מוגדר. הרץ פעם אחת את setupFolderIds(...) עם 4 ה-IDs שלך (ראה הערה בראש הפונקציה).');
  }
  return value;
}

function getApiKey_() {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) {
    throw new Error('GEMINI_API_KEY לא מוגדר ב-Script Properties. ראה הוראות ב-README.');
  }
  return key;
}

/**
 * הרצה חד-פעמית מהעורך (Run -> setupFolderIds), כדי לשמור את 4 ה-IDs ב-Script Properties
 * במקום בקוד עצמו. אחרי ריצה אחת מוצלחת אפשר למחוק/להתעלם מהפונקציה - הערכים כבר שמורים
 * ולא יימחקו גם אם Config.gs יוחלף בעתיד.
 *
 * למלא כאן פעם אחת ולהריץ (Run), ואז אפשר גם למחוק את השורות מטה:
 */
function setupFolderIds() {
  const props = PropertiesService.getScriptProperties();
  props.setProperties({
    'SOURCE_FOLDER_ID':    'PASTE_SOURCE_FOLDER_ID_HERE',
    'PROCESSED_FOLDER_ID': 'PASTE_PROCESSED_FOLDER_ID_HERE',
    'ERROR_FOLDER_ID':     'PASTE_ERROR_FOLDER_ID_HERE',
    'DATA_FOLDER_ID':      'PASTE_DATA_FOLDER_ID_HERE'
  });
  Logger.log('4 ה-IDs נשמרו ב-Script Properties בהצלחה.');
}
