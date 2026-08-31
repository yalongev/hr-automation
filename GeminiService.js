/**
 * GeminiService.gs
 *
 * למה זה לא "יתקע" בלי בקרה:
 * 1. UrlFetchApp נקרא עם muteHttpExceptions:true - כלומר שגיאת HTTP (429/500) חוזרת כתשובה
 *    רגילה ולא זורקת exception לא צפוי - אנחנו מחליטים מה לעשות איתה.
 * 2. מספר הניסיונות החוזרים מוגבל ל-GEMINI_MAX_RETRIES (ברירת מחדל 3) עם backoff אקספוננציאלי.
 *    אחרי המספר הזה - זורקים שגיאה מבוקרת (throw) שהקוד הקורא תופס, מתעד ומדלג לקובץ הבא.
 * 3. אם מתקבלת שגיאת quota יומי (RESOURCE_EXHAUSTED מסוג PerDay) - לא ממשיכים לנסות בכלל
 *    (אין טעם), אלא שומרים "quota exhausted until" ב-Script Properties, וכל ההרצה
 *    הנוכחית עוצרת מיד בלי לבזבז עוד קריאות על שאר הקבצים. ההרצה הבאה (טריגר הבא)
 *    תבדוק את הדגל הזה ותדלג מיידית עד שהזמן עובר.
 * 4. גם ב"תקיעה" מוחלטת - ל-Apps Script יש הגבלת זמן ריצה קשיחה של 6 דקות לכל הרצה,
 *    כך שגם תרחיש קצה לא יכול לרוץ לנצח.
 */

const QUOTA_PROP_KEY = 'GEMINI_QUOTA_EXHAUSTED_UNTIL';
const EXHAUSTED_MODELS_KEY = 'GEMINI_EXHAUSTED_MODELS_TODAY';

const MODEL_CACHE_KEY = 'GEMINI_WORKING_MODEL';
const MODEL_CACHE_TIMESTAMP_KEY = 'GEMINI_WORKING_MODEL_CACHED_AT';
const MODEL_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // רענון יזום אחת לשבוע גם אם לא נשבר כלום

/**
 * מחזיר שם מודל Gemini עובד. משתמש ב-cache (Script Properties) כדי לא לקרוא
 * ל-ListModels בכל הרצה. אם ה-cache ישן/לא קיים/נפסל/נמצא ברשימת ה"נגמרה להם מכסה היום" -
 * שואל את גוגל בפועל מה זמין עכשיו ובוחר את המודל המתאים ביותר מבין אלו שעוד לא מוצו היום.
 */
function resolveWorkingModel_(forceRefresh) {
  const props = PropertiesService.getScriptProperties();
  const exhaustedToday = getExhaustedModelsToday_();

  if (!forceRefresh) {
    const cached = props.getProperty(MODEL_CACHE_KEY);
    const cachedAt = Number(props.getProperty(MODEL_CACHE_TIMESTAMP_KEY) || 0);
    if (cached && (Date.now() - cachedAt) < MODEL_CACHE_MAX_AGE_MS && exhaustedToday.indexOf(cached) === -1) {
      return cached;
    }
  }

  const candidates = discoverFlashModelCandidates_();
  const available = candidates.filter(function(m) { return exhaustedToday.indexOf(m) === -1; });
  const chosen = (available.length ? available[0] : candidates[0]) || CONFIG.GEMINI_MODEL_FALLBACK;

  props.setProperty(MODEL_CACHE_KEY, chosen);
  props.setProperty(MODEL_CACHE_TIMESTAMP_KEY, String(Date.now()));
  logInfo_('resolveWorkingModel_', 'נבחר מודל Gemini: ' + chosen + (forceRefresh ? ' (רענון כפוי)' : ' (רענון תקופתי/ראשוני)'));
  return chosen;
}

/**
 * בוחר מודל חלופי שעוד לא מוצתה לו המכסה היום ועדיין לא נוסה בקריאה הנוכחית.
 * משמש כשמתקבלת חריגת מכסה יומית על המודל הפעיל - כדי לנסות מודל flash אחר
 * (בעל מכסה נפרדת משלו) במקום להשהות את כל התהליך עד מחר.
 */
function pickNextAvailableModel_(excludeModel) {
  const exhaustedToday = getExhaustedModelsToday_();
  const candidates = discoverFlashModelCandidates_();
  const next = candidates.find(function(m) {
    return m !== excludeModel && exhaustedToday.indexOf(m) === -1;
  });
  return next || null;
}

function getExhaustedModelsToday_() {
  const raw = PropertiesService.getScriptProperties().getProperty(EXHAUSTED_MODELS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const today = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
    return parsed.date === today ? parsed.models : [];
  } catch (e) {
    return [];
  }
}

function markModelExhaustedToday_(modelName) {
  const today = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  const current = getExhaustedModelsToday_();
  if (current.indexOf(modelName) === -1) current.push(modelName);
  PropertiesService.getScriptProperties().setProperty(EXHAUSTED_MODELS_KEY, JSON.stringify({ date: today, models: current }));
  logError_('markModelExhaustedToday_', 'מודל ' + modelName + ' סומן כמוצה להיום.');
}

/**
 * שואל את גוגל אילו מודלים זמינים בפועל, ומחזיר רשימה ממוינת של כל מועמדי ה-flash
 * (מהמתאים ביותר לפחות) - יציבים קודם, ואז לפי מספר גרסה גבוה יותר.
 * מאפשר לנסות כמה מודלים ברצף (כל אחד עם מכסה יומית נפרדת) לפני שנכנעים.
 */
function discoverFlashModelCandidates_() {
  const apiKey = getApiKey_();
  const url = 'https://generativelanguage.googleapis.com/v1beta/models?key=' + apiKey;
  const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });

  if (response.getResponseCode() !== 200) {
    logError_('discoverFlashModelCandidates_', 'כשל בקבלת רשימת מודלים (' + response.getResponseCode() + '), נופלים חזרה לברירת מחדל: ' + CONFIG.GEMINI_MODEL_FALLBACK);
    return [CONFIG.GEMINI_MODEL_FALLBACK];
  }

  const data = JSON.parse(response.getContentText());
  const models = (data.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .filter(m => /flash/i.test(m.name))
    .filter(m => !/embedding|vision-only/i.test(m.name))
    .map(m => m.name.replace(/^models\//, ''));

  if (!models.length) {
    logError_('discoverFlashModelCandidates_', 'לא נמצאו מודלי flash זמינים, נופלים חזרה לברירת מחדל: ' + CONFIG.GEMINI_MODEL_FALLBACK);
    return [CONFIG.GEMINI_MODEL_FALLBACK];
  }

  const stable = models.filter(m => !/preview|exp|experimental/i.test(m));
  const pool = stable.length ? stable : models;

  pool.sort(function(a, b) { return extractVersionNumber_(b) - extractVersionNumber_(a); });
  return pool;
}

function extractVersionNumber_(modelName) {
  const match = modelName.match(/(\d+(\.\d+)?)/);
  return match ? parseFloat(match[1]) : 0;
}

function isQuotaPaused_() {
  const until = PropertiesService.getScriptProperties().getProperty(QUOTA_PROP_KEY);
  if (!until) return false;
  return Date.now() < Number(until);
}

function pauseQuotaUntilTomorrow_() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(1, 0, 0, 0); // מרווח ביטחון קטן אחרי חצות UTC/PT לאיפוס המכסה
  PropertiesService.getScriptProperties().setProperty(QUOTA_PROP_KEY, String(tomorrow.getTime()));
  logError_('pauseQuotaUntilTomorrow_', 'מכסת Gemini היומית נגמרה - מושהה עד ' + tomorrow.toISOString());
}

/**
 * קריאה גנרית ל-Gemini.
 * parts: מערך חלקי תוכן בפורמט Gemini, למשל:
 *   [{ text: "..." }]
 *   [{ text: "..." }, { inline_data: { mime_type: 'application/pdf', data: base64 } }]
 * מחזירה מחרוזת טקסט (התשובה של המודל).
 */
function callGemini_(parts) {
  if (isQuotaPaused_()) {
    throw new Error('QUOTA_PAUSED: מכסת Gemini היומית נגמרה, ממתינים לאיפוס.');
  }

  const apiKey = getApiKey_();
  let modelName = resolveWorkingModel_(false);
  let url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    modelName + ':generateContent?key=' + apiKey;

  const payload = {
    contents: [{ role: 'user', parts: parts }],
    generationConfig: {
      maxOutputTokens: CONFIG.GEMINI_MAX_OUTPUT_TOKENS,
      temperature: 0.1
    }
  };

  let lastError = null;
  let alreadyRefreshedModel = false;

  for (let attempt = 1; attempt <= CONFIG.GEMINI_MAX_RETRIES; attempt++) {
    const response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    const code = response.getResponseCode();
    const bodyText = response.getContentText();

    if (code === 200) {
      const json = JSON.parse(bodyText);
      const text = extractTextFromGeminiResponse_(json);
      if (!text) {
        throw new Error('Gemini החזיר תשובה ריקה/לא צפויה: ' + bodyText.substring(0, 300));
      }
      return text;
    }

    // המודל השמור הפסיק להיות זמין (בדיוק המצב שקרה לך פעמיים) - מרעננים פעם אחת ומנסים שוב באותה קריאה
    const isModelGone = code === 404 && /is no longer available|not found|NOT_FOUND/i.test(bodyText);
    if (isModelGone && !alreadyRefreshedModel) {
      alreadyRefreshedModel = true;
      logError_('callGemini_', 'מודל ' + modelName + ' לא זמין יותר - מרעננים אוטומטית ומנסים שוב.');
      modelName = resolveWorkingModel_(true);
      url = 'https://generativelanguage.googleapis.com/v1beta/models/' + modelName + ':generateContent?key=' + apiKey;
      continue; // לא סופרים ניסיון זה במכסת ה-retries הרגילה של תקלות רשת
    }
    if (isModelGone) {
      // כבר ניסינו לרענן ועדיין נכשל - זו כבר לא בעיית זמינות רגעית
      throw new Error('שגיאת Gemini 404 גם אחרי רענון מודל אוטומטי: ' + bodyText.substring(0, 500));
    }

    // 429 = חריגת מכסה - נבדוק אם זו מכסה יומית (אין טעם לנסות שוב עם אותו מודל) או רגעית (אפשר backoff)
    if (code === 429) {
      const isDailyQuota = /PerDay|daily/i.test(bodyText);
      if (isDailyQuota) {
        markModelExhaustedToday_(modelName);

        if (!alreadyRefreshedModel) {
          const nextModel = pickNextAvailableModel_(modelName);
          if (nextModel) {
            alreadyRefreshedModel = true;
            logError_('callGemini_', 'מכסה יומית נגמרה למודל ' + modelName + ' - עוברים למודל חלופי: ' + nextModel);
            modelName = nextModel;
            PropertiesService.getScriptProperties().setProperty(MODEL_CACHE_KEY, modelName);
            PropertiesService.getScriptProperties().setProperty(MODEL_CACHE_TIMESTAMP_KEY, String(Date.now()));
            url = 'https://generativelanguage.googleapis.com/v1beta/models/' + modelName + ':generateContent?key=' + apiKey;
            continue; // לא נספר בתוך מכסת ה-retries הרגילה
          }
        }

        // אין עוד מודל flash זמין שלא מוצתה לו המכסה היום - אין ברירה, ממתינים למחר
        pauseQuotaUntilTomorrow_();
        throw new Error('QUOTA_EXCEEDED_DAILY: ' + bodyText.substring(0, 300));
      }
      lastError = new Error('QUOTA_EXCEEDED_MINUTE (ניסיון ' + attempt + '/' + CONFIG.GEMINI_MAX_RETRIES + '): ' + bodyText.substring(0, 300));
      logError_('callGemini_', lastError.message);
      if (attempt < CONFIG.GEMINI_MAX_RETRIES) {
        Utilities.sleep(CONFIG.GEMINI_BASE_DELAY_MS * Math.pow(2, attempt - 1));
        continue;
      }
      throw lastError;
    }

    // שגיאות שרת זמניות (5xx) - שווה backoff מוגבל, ואם כל הניסיונות נכשלו - שווה לנסות מודל אחר
    // (עומס גבוה על שרת הוא לרוב ספציפי למודל מסוים, לא לכל Gemini בבת אחת)
    if (code >= 500) {
      lastError = new Error('שגיאת שרת Gemini ' + code + ' (ניסיון ' + attempt + '/' + CONFIG.GEMINI_MAX_RETRIES + '): ' + bodyText.substring(0, 300));
      logError_('callGemini_', lastError.message);

      if (attempt < CONFIG.GEMINI_MAX_RETRIES) {
        Utilities.sleep(CONFIG.GEMINI_BASE_DELAY_MS * Math.pow(2, attempt - 1));
        continue;
      }

      // כל הניסיונות על המודל הנוכחי נכשלו - ניסיון אחרון: לעבור למודל flash אחר ולנסות שוב מאפס
      if (!alreadyRefreshedModel) {
        const nextModel = pickNextAvailableModel_(modelName);
        if (nextModel) {
          alreadyRefreshedModel = true;
          logError_('callGemini_', 'מודל ' + modelName + ' בעומס גבוה (503) לאורך כל הניסיונות - עוברים למודל חלופי: ' + nextModel);
          modelName = nextModel;
          PropertiesService.getScriptProperties().setProperty(MODEL_CACHE_KEY, modelName);
          PropertiesService.getScriptProperties().setProperty(MODEL_CACHE_TIMESTAMP_KEY, String(Date.now()));
          url = 'https://generativelanguage.googleapis.com/v1beta/models/' + modelName + ':generateContent?key=' + apiKey;
          attempt = 0; // מאפסים - הלולאה תגדיל ל-1 בסיבוב הבא
          continue;
        }
      }

      throw lastError;
    }

    // שגיאות 4xx אחרות (400/401/403 וכו') - לא זמניות, אין טעם לנסות שוב
    throw new Error('שגיאת Gemini ' + code + ' (לא ניתנת לתיקון בניסיון חוזר): ' + bodyText.substring(0, 500));
  }

  throw lastError || new Error('כשל לא ידוע בקריאה ל-Gemini');
}

function extractTextFromGeminiResponse_(json) {
  try {
    const candidate = json.candidates && json.candidates[0];
    if (!candidate) return null;

    if (candidate.finishReason === 'MAX_TOKENS') {
      throw new Error('TRUNCATED_RESPONSE: התשובה נקטעה עקב חריגה מ-maxOutputTokens. הגדל את GEMINI_MAX_OUTPUT_TOKENS ב-Config.gs.');
    }

    const parts = candidate.content && candidate.content.parts;
    if (!parts || !parts.length) return null;
    return parts.map(p => p.text || '').join('').trim();
  } catch (e) {
    if (String(e.message).indexOf('TRUNCATED_RESPONSE') === 0) throw e;
    return null;
  }
}

/**
 * בונה את מערך ה-parts עבור Gemini מתוך תוצאת extractFileContent_ + הנחיה טקסטואלית.
 */
function buildContentParts_(instructionText, fileContent) {
  const parts = [{ text: instructionText }];
  if (fileContent.type === 'inline') {
    parts.push({ inline_data: { mime_type: fileContent.mimeType, data: fileContent.base64 } });
  } else {
    parts.push({ text: '\n\n--- תוכן הקובץ ---\n' + fileContent.text });
  }
  return parts;
}
