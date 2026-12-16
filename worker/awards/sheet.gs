// Cracked Closers -> Google Sheet sync.
// 1. Paste into the sheet: Extensions > Apps Script.
// 2. Run setup() once. It makes a random token and logs it. Paste that into the worker's SHEET_TOKEN secret.
// 3. Deploy > New deployment > Web app: Execute as "Me", Who has access "Anyone". Copy the /exec URL into SHEET_WEBHOOK_URL.
function setup() {
  const props = PropertiesService.getScriptProperties();
  let t = props.getProperty('TOKEN');
  if (!t) { t = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''); props.setProperty('TOKEN', t); }
  Object.keys(TABS).forEach(k => tab_(TABS[k]));
  Logger.log('SHEET_TOKEN = ' + t);
}

const TABS = {
  nomination: { name: 'Nominations', cols: [['submitted','Submitted'],['status','Status'],['award','Award'],['nominee','Nominee'],['nomineeTitle','Title'],['nomineeCompany','Company'],['nomineeLinkedin','Nominee LinkedIn'],['nomineeX','Nominee X'],['mostCracked','Most cracked thing'],['nominator','Nominator'],['nominatorEmail','Nominator email'],['nominatorLinkedin','Nominator LinkedIn'],['nominatorX','Nominator X'],['showName','Show name'],['flags','Flags'],['page','Nominee page'],['nomineeStatus','Nominee status'],['nomineeEmail','Nominee email'],['id','ID']], key: 'id' },
  back:       { name: 'Backs', cols: [['submitted','Submitted'],['status','Status'],['award','Award'],['nominee','Nominee'],['nomineeLinkedin','Nominee LinkedIn'],['backer','Backer'],['backerEmail','Backer email'],['note','Note'],['flags','Flags'],['nomineeStatus','Nominee status'],['id','ID']], key: 'id' },
  contact:    { name: 'Contacts', key: 'linkedin', cols: [['linkedin','LinkedIn'],['name','Name'],['email','Email'],['x','X'],['nominations','Nominations'],['backs','Backs'],['lastAction','Last action'],['newsletter','Newsletter'],['firstSeen','First seen'],['lastSeen','Last seen']] },
  subscriber: { name: 'Newsletter', key: 'email', cols: [['signedUp','Signed up'],['email','Email'],['name','Name'],['source','Source']] },
};

function tab_(def) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(def.name);
  const heads = def.cols.map(c => c[1]);
  if (!sh) {
    sh = ss.insertSheet(def.name);
    sh.getRange(1, 1, 1, heads.length).setValues([heads]).setFontWeight('bold').setBackground('#ffd400');
    sh.setFrozenRows(1);
    const blank = ss.getSheetByName('Sheet1');
    if (blank && blank.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(blank);
  } else {
    // columns only ever get added at the end, so old rows keep their place
    const cur = sh.getRange(1, 1, 1, heads.length).getValues()[0];
    if (cur.join('|') !== heads.join('|')) sh.getRange(1, 1, 1, heads.length).setValues([heads]).setFontWeight('bold').setBackground('#ffd400');
  }
  return sh;
}

function doPost(e) {
  let d;
  try { d = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'bad json' }); }
  const TOKEN = PropertiesService.getScriptProperties().getProperty('TOKEN');
  if (!TOKEN || !d || d.token !== TOKEN) return out_({ ok: false, error: 'unauthorized' });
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
