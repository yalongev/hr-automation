/**
 * FileConversion.gs
 * הכנת תוכן הקובץ לשליחה ל-Gemini, לפי סוג הקובץ.
 *
 * גישה: קודם מנסים המרה לטקסט "בלי AI" - Drive API מבצע OCR מובנה (חינם, לא Gemini)
 * כשממירים PDF/תמונה/DOCX ל-Google Doc. אם ההמרה מצליחה ומניבה טקסט סביר - שולחים
 * ל-Gemini רק את הטקסט (פחות טוקנים, פחות עומס, לא תלוי במכסת Gemini לשלב הזה בכלל).
 * רק אם ההמרה נכשלת/מניבה מעט מדי טקסט (למשל סריקה גרועה) - נופלים חזרה לשליחת
 * הקובץ הגולמי (PDF/תמונה) ישירות ל-Gemini, שקורא אותו בעצמו (inline_data, base64).
 *
 * הערה: ההמרה משתמשת ב-Drive API המתקדם.
 * יש להפעיל אותו: בעורך Apps Script -> Services (+) -> Drive API -> Add.
 */

const OCR_MIN_TEXT_LENGTH = 30; // מתחת לזה נחשב "המרה נכשלה/לא שימושית" - נופלים חזרה ל-Gemini הישיר

/**
 * מחזיר אובייקט תוכן להזנה ישירה ל-Gemini:
 * { type: 'inline', mimeType, base64 }  - כשה-OCR של Drive נכשל/לא הספיק, Gemini קורא ישירות
 * { type: 'text', text }                - כשההמרה לטקסט (ללא AI) הצליחה
 */
function extractFileContent_(file) {
  const mimeType = file.getMimeType();

  if (!CONFIG.SUPPORTED_MIME_TYPES.includes(mimeType)) {
    throw new Error('סוג קובץ לא נתמך: ' + mimeType);
  }

  // טקסט פשוט - כבר טקסט, אין מה להמיר
  if (mimeType === 'text/plain') {
    return { type: 'text', text: file.getBlob().getDataAsString('UTF-8') };
  }

  // Google Doc קיים - שליפת טקסט ישירה
  if (mimeType === 'application/vnd.google-apps.document') {
    const doc = DocumentApp.openById(file.getId());
    return { type: 'text', text: doc.getBody().getText() };
  }

  // DOC / DOCX - תמיד עובר דרך המרה (אין ל-Gemini דרך לקרוא docx ישירות ממילא)
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      mimeType === 'application/msword') {
    const text = convertViaDriveOcr_(file.getBlob(), file.getId());
    return { type: 'text', text: text };
  }

  // PDF / תמונה - מנסים קודם OCR חינמי דרך Drive (בלי Gemini בכלל), נופלים חזרה ל-Gemini אם נכשל
  if (mimeType === 'application/pdf' || mimeType === 'image/jpeg' || mimeType === 'image/png') {
    try {
      const text = convertViaDriveOcr_(file.getBlob(), file.getId());
      if (text && text.trim().length >= OCR_MIN_TEXT_LENGTH) {
        logInfo_('extractFileContent_', 'OCR של Drive הצליח עבור ' + file.getName() + ' (' + text.length + ' תווים) - לא נשלח ל-Gemini לקריאה ישירה.');
        return { type: 'text', text: text };
      }
      logInfo_('extractFileContent_', 'OCR של Drive הניב טקסט קצר מדי/ריק עבור ' + file.getName() + ' - נופלים חזרה לשליחה ישירה ל-Gemini.');
    } catch (err) {
      logError_('extractFileContent_', 'כשל ב-OCR של Drive עבור ' + file.getName() + ' (לא קריטי, נופלים חזרה ל-Gemini): ' + err.message);
    }

    return {
      type: 'inline',
      mimeType: mimeType,
      base64: Utilities.base64Encode(file.getBlob().getBytes())
    };
  }

  throw new Error('לא נמצאה שיטת המרה עבור: ' + mimeType);
}

/**
 * ממיר כל blob נתמך (PDF/תמונה/DOCX) לטקסט ע"י יצירת Google Doc זמני ב-Drive
 * ומחיקתו מיד אחרי שליפת הטקסט. Drive מבצע OCR אוטומטי בהמרה הזו - בלי Gemini,
 * ובלי לצרוך מהמכסה החינמית שלו בכלל.
 */
function convertViaDriveOcr_(blob, sourceId) {
  const resource = {
    title: 'TEMP_CONVERT_' + sourceId,
    mimeType: MimeType.GOOGLE_DOCS
  };

  // דורש הפעלת שירות "Drive API" מתקדם בפרויקט (ראה הערה בראש הקובץ)
  const tempFile = Drive.Files.create(resource, blob, { fields: 'id' });

  try {
    const doc = DocumentApp.openById(tempFile.id);
    return doc.getBody().getText();
  } finally {
    // מנקים תמיד את הקובץ הזמני, גם אם הייתה שגיאה
    try {
      Drive.Files.remove(tempFile.id);
    } catch (cleanupErr) {
      logError_('convertViaDriveOcr_', 'כשל בניקוי קובץ זמני ' + tempFile.id + ': ' + cleanupErr.message);
    }
  }
}
