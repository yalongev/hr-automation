/**
 * TwilioService.gs
 *
 * שלב 1: בדיקת חיבור בטוחה (לא מבצעת שיחה, לא עולה כלום) - מוודאת ש-Account SID,
 * Auth Token, ומספר הטלפון תקינים ומחוברים לחשבון שלך בפועל.
 *
 * שלב 2 (בהמשך, בכוונה לא מחובר לדשבורד עדיין): שיחת בדיקה מוקלטת אמיתית - שולחת
 * שיחה אמיתית (עולה מעט מהקרדיט) ומוודאת שאפשר לשלוף את קובץ ההקלטה בסוף.
 * מריצים אותה ידנית מהעורך כשמוכנים - לא מהדשבורד, כדי שלא יקרה בטעות.
 */

/**
 * בדיקה 1: מוודאת שה-Account SID וה-Auth Token תקינים (קריאת מידע על החשבון - בטוח,
 * לא עולה כלום), ושמספר הטלפון שהוגדר באמת שייך לחשבון הזה ותומך בשיחות קוליות.
 */
function testTwilioConnection() {
  // קריאה ישירה מ-PropertiesService (לא רק דרך CONFIG) - לשלול בעיה ב-getter של Config.gs
  const rawProps = PropertiesService.getScriptProperties().getProperties();
  const sid = CONFIG.TWILIO_ACCOUNT_SID;
  const token = CONFIG.TWILIO_AUTH_TOKEN;
  const phone = CONFIG.TWILIO_PHONE_NUMBER;

  if (!sid || !token || !phone) {
    const missing = [];
    if (!sid) missing.push('Account SID');
    if (!token) missing.push('Auth Token');
    if (!phone) missing.push('מספר טלפון');
    // DEBUG זמני - מראה מה בדיוק שמור כרגע ב-Script Properties בפועל
    const debugInfo = 'DEBUG - Script Properties בפועל: SID_raw="' + (rawProps.TWILIO_ACCOUNT_SID || '') +
      '" TOKEN_raw_length=' + (rawProps.TWILIO_AUTH_TOKEN ? rawProps.TWILIO_AUTH_TOKEN.length : 0) +
      ' PHONE_raw="' + (rawProps.TWILIO_PHONE_NUMBER || '') + '"';
    return { ok: false, message: 'חסר/ים: ' + missing.join(', ') + '. מלא/י ולחץ שוב על "בדוק חיבור" (זה שומר אוטומטית).\n' + debugInfo };
  }

  const authHeader = 'Basic ' + Utilities.base64Encode(sid + ':' + token);

  // בדיקה א: האם ה-SID/Token תקינים בכלל
  const accountUrl = 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '.json';
  const accountResponse = UrlFetchApp.fetch(accountUrl, {
    headers: { Authorization: authHeader },
    muteHttpExceptions: true
  });

  if (accountResponse.getResponseCode() !== 200) {
    return {
      ok: false,
      message: 'Account SID / Auth Token לא תקינים (קוד ' + accountResponse.getResponseCode() + '). בדוק שהעתקת נכון מהקונסולה.'
    };
  }

  const accountData = JSON.parse(accountResponse.getContentText());

  // בדיקה ב: האם המספר שהוגדר באמת שייך לחשבון הזה
  const numbersUrl = 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/IncomingPhoneNumbers.json?PhoneNumber=' + encodeURIComponent(phone);
  const numbersResponse = UrlFetchApp.fetch(numbersUrl, {
    headers: { Authorization: authHeader },
    muteHttpExceptions: true
  });

  let phoneOwned = false;
  let phoneSupportsVoice = false;
  let actualNumbersFound = [];
  if (numbersResponse.getResponseCode() === 200) {
    const numbersData = JSON.parse(numbersResponse.getContentText());
    if (numbersData.incoming_phone_numbers && numbersData.incoming_phone_numbers.length > 0) {
      phoneOwned = true;
      const capabilities = numbersData.incoming_phone_numbers[0].capabilities;
      phoneSupportsVoice = !!(capabilities && capabilities.voice);
    }
  }

  // אם החיפוש הממוקד לא מצא כלום - שולפים את כל המספרים בחשבון בלי סינון, כדי להשוות בדיוק
  if (!phoneOwned) {
    const allNumbersUrl = 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/IncomingPhoneNumbers.json';
    const allNumbersResponse = UrlFetchApp.fetch(allNumbersUrl, {
      headers: { Authorization: authHeader },
      muteHttpExceptions: true
    });
    if (allNumbersResponse.getResponseCode() === 200) {
      const allData = JSON.parse(allNumbersResponse.getContentText());
      actualNumbersFound = (allData.incoming_phone_numbers || []).map(function(n) { return n.phone_number; });
    }
  }

  const summary =
    'חשבון: ' + accountData.friendly_name + ' (סטטוס: ' + accountData.status + ', סוג: ' + accountData.type + ')\n' +
    'מספר טלפון (' + phone + '): ' + (phoneOwned ? 'שייך לחשבון ✓' : 'לא נמצא בחשבון ✗') +
    (phoneOwned ? (phoneSupportsVoice ? ' | תומך בשיחות קוליות ✓' : ' | לא תומך בשיחות קוליות ✗') : '') +
    (!phoneOwned ? '\nהמספרים שבאמת רשומים בחשבון: ' + (actualNumbersFound.length ? actualNumbersFound.join(', ') : '(אין אף מספר בחשבון בכלל!)') : '');

  logInfo_('testTwilioConnection', summary.replace(/\n/g, ' | '));

  return {
    ok: phoneOwned && phoneSupportsVoice,
    message: summary,
    accountStatus: accountData.status,
    accountType: accountData.type, // "Trial" או "Full"
    phoneOwned: phoneOwned,
    phoneSupportsVoice: phoneSupportsVoice
  };
}

/**
 * שלב 2 - להרצה ידנית מהעורך בלבד (לא מהדשבורד), כשמוכנים לבדוק בפועל.
 * מבצעת שיחת בדיקה אמיתית (עולה מעט מהקרדיט!) ל-toPhoneNumber, עם הקלטה מופעלת.
 * לדוגמה: makeTestRecordedCall('+972501234567')
 */
function makeTestRecordedCall(toPhoneNumber) {
  const sid = CONFIG.TWILIO_ACCOUNT_SID;
  const token = CONFIG.TWILIO_AUTH_TOKEN;
  const fromPhone = CONFIG.TWILIO_PHONE_NUMBER;

  if (!sid || !token || !fromPhone) {
    throw new Error('חסרים פרטי Twilio בהגדרות.');
  }

  const authHeader = 'Basic ' + Utilities.base64Encode(sid + ':' + token);
  const twiml = '<Response><Say language="he-IL">שלום, זוהי שיחת בדיקה להקלטה. השיחה מוקלטת כעת.</Say><Pause length="3"/></Response>';

  const url = 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Calls.json';
  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    headers: { Authorization: authHeader },
    payload: {
      To: toPhoneNumber,
      From: fromPhone,
      Twiml: twiml,
      Record: 'true'
    },
    muteHttpExceptions: true
  });

  const code = response.getResponseCode();
  const body = JSON.parse(response.getContentText());

  if (code >= 300) {
    Logger.log('שגיאה ביצירת שיחת בדיקה: ' + JSON.stringify(body));
    throw new Error('שגיאת Twilio: ' + (body.message || response.getContentText()));
  }

  Logger.log('שיחת בדיקה נוצרה. CallSid: ' + body.sid + ' | סטטוס: ' + body.status);
  Logger.log('כדי לבדוק שההקלטה נוצרה (אחרי שהשיחה הסתיימה בפועל), הרץ: checkTestRecording("' + body.sid + '")');
  return body.sid;
}

/**
 * שלב 2 (המשך) - להרצה ידנית אחרי שהשיחה מ-makeTestRecordedCall הסתיימה בפועל
 * (חכה כ-30-60 שניות אחרי שהשיחה נענתה ונסגרה). בודקת שההקלטה נוצרה ומורידה אותה.
 */
function checkTestRecording(callSid) {
  const sid = CONFIG.TWILIO_ACCOUNT_SID;
  const token = CONFIG.TWILIO_AUTH_TOKEN;
  const authHeader = 'Basic ' + Utilities.base64Encode(sid + ':' + token);

  const url = 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Calls/' + callSid + '/Recordings.json';
  const response = UrlFetchApp.fetch(url, {
    headers: { Authorization: authHeader },
    muteHttpExceptions: true
  });

  const data = JSON.parse(response.getContentText());
  if (!data.recordings || !data.recordings.length) {
    Logger.log('עדיין אין הקלטה עבור השיחה הזו - ייתכן שהשיחה עוד לא הסתיימה, או שהיא לא נענתה. נסה שוב בעוד דקה.');
    return null;
  }

  const recording = data.recordings[0];
  const mediaUrl = 'https://api.twilio.com' + recording.uri.replace('.json', '.mp3');

  Logger.log('נמצאה הקלטה! משך: ' + recording.duration + ' שניות. מוריד קובץ...');

  const fileResponse = UrlFetchApp.fetch(mediaUrl, {
    headers: { Authorization: authHeader },
    muteHttpExceptions: true
  });

  if (fileResponse.getResponseCode() !== 200) {
    Logger.log('כשל בהורדת קובץ ההקלטה: קוד ' + fileResponse.getResponseCode());
    return null;
  }

  const blob = fileResponse.getBlob().setName('test_recording_' + callSid + '.mp3');
  const dataFolder = DriveApp.getFolderById(CONFIG.DATA_FOLDER_ID);
  const savedFile = dataFolder.createFile(blob);

  Logger.log('הקלטת הבדיקה נשמרה ב-Drive: ' + savedFile.getUrl());
  Logger.log('גודל קובץ: ' + Math.round(blob.getBytes().length / 1024) + ' KB');

  return savedFile.getUrl();
}
