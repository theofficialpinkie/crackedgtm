// Cracked Closers -> Google Sheet sync.
// Paste into the sheet: Extensions > Apps Script. Set TOKEN to the same value as the worker's SHEET_TOKEN.
// Deploy > New deployment > Web app: Execute as "Me", Who has access "Anyone". Copy the /exec URL into SHEET_WEBHOOK_URL.
const TOKEN = 'PASTE_SHEET_TOKEN_HERE';

const TABS = {
  nomination: { name: 'Nominations', cols: [['submitted','Submitted'],['status','Status'],['award','Award'],['nominee','Nominee'],['nomineeLinkedin','Nominee LinkedIn'],['nomineeX','Nominee X'],['mostCracked','Most cracked thing'],['nominator','Nominator'],['nominatorEmail','Nominator email'],['nominatorLinkedin','Nominator LinkedIn'],['nominatorX','Nominator X'],['showName','Show name'],['flags','Flags'],['page','Nominee page']] },
  back:       { name: 'Backs', cols: [['submitted','Submitted'],['status','Status'],['award','Award'],['nominee','Nominee'],['nomineeLinkedin','Nominee LinkedIn'],['backer','Backer'],['backerEmail','Backer email'],['note','Note'],['flags','Flags']] },
  contact:    { name: 'Contacts', key: 'email', cols: [['email','Email'],['name','Name'],['linkedin','LinkedIn'],['x','X'],['nominations','Nominations'],['backs','Backs'],['lastAction','Last action'],['newsletter','Newsletter'],['firstSeen','First seen'],['lastSeen','Last seen']] },
  subscriber: { name: 'Newsletter', key: 'email', cols: [['signedUp','Signed up'],['email','Email'],['name','Name'],['source','Source']] },
};

function tab_(def) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(def.name);
  if (!sh) {
    sh = ss.insertSheet(def.name);
    sh.getRange(1, 1, 1, def.cols.length).setValues([def.cols.map(c => c[1])]).setFontWeight('bold').setBackground('#ffd400');
    sh.setFrozenRows(1);
    const blank = ss.getSheetByName('Sheet1');
    if (blank && blank.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(blank);
  }
  return sh;
}

function doPost(e) {
  let d;
  try { d = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'bad json' }); }
  if (!d || d.token !== TOKEN) return out_({ ok: false, error: 'unauthorized' });
  const def = TABS[d.type];
  if (!def) return out_({ ok: false, error: 'unknown type' });
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = tab_(def);
    const keyCol = def.key ? def.cols.findIndex(c => c[0] === def.key) + 1 : 0;
    const append = [];
    (d.rows || []).forEach(r => {
      const vals = def.cols.map(c => (r[c[0]] === undefined || r[c[0]] === null) ? '' : String(r[c[0]]).replace(/^([=+\-@])/, "'$1"));
      if (keyCol && r[def.key]) {
        const hit = sh.getRange(2, keyCol, Math.max(sh.getLastRow() - 1, 1), 1).createTextFinder(String(r[def.key])).matchEntireCell(true).findNext();
        if (hit) { sh.getRange(hit.getRow(), 1, 1, vals.length).setValues([vals]); return; }
      }
      append.push(vals);
    });
    if (append.length) sh.getRange(sh.getLastRow() + 1, 1, append.length, def.cols.length).setValues(append);
    return out_({ ok: true, rows: (d.rows || []).length });
  } finally { lock.releaseLock(); }
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
