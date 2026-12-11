/**
 * 12_monitor.gs — noticing when it stops working.
 *
 * An unattended system you don't check is worth exactly as much as its alarm.
 * There are six ways this one fails and **none of them catches the others**,
 * which is the entire reason this file is a list of separate detectors rather
 * than one health function:
 *
 *   1. the script threw           → Google's own trigger-failure email
 *   2. one bank broke             → per-account catch, run marked PARTIAL
 *   3. a consent is expiring      → `valid_until` against today
 *   4. it ran and fetched nothing → zero rows for N consecutive days
 *   5. it never ran at all        → `selfCheck` on a separate trigger
 *   6. rows disappeared           → the count went down. Alert *and* abort
 *
 * **Failure 4 is the one that quietly ruins these systems.** A green run that
 * fetched nothing looks identical from the outside to a healthy one, and you
 * find out months later when a report reads thin. Nothing but counting rows
 * every single time will catch it.
 *
 * **Failure 5 is why `selfCheck` is its own trigger.** Inside the sync, a
 * crash would take the alarm down with it — precisely the failure where you
 * most need to hear something.
 *
 * The honest limit: nothing in here can report that the *script* is not
 * running. Both triggers being deleted, or the project disabled, is
 * undetectable from inside it. That needs an external dead-man's switch, and
 * it stays out of scope — see docs/MONITORING.md.
 */

var ALERT_PROP = 'MONITOR_ALERTS';
var ROW_COUNT_PROP = 'MONITOR_ROW_COUNT';
var REMOVED_COUNT_PROP = 'MONITOR_REMOVED_COUNT';

var ALERT_KIND = {
  CONSENT: 'consent',
  EMPTY_RUNS: 'empty_runs',
  NEVER_RAN: 'never_ran',
  ROWS_LOST: 'rows_lost',
  ACCOUNT_FAILING: 'account_failing'
};

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/** Menu → Health check. Every detector, reported rather than emailed. */
function healthCheck() {
  requireInteractive_();
  var findings = runChecks_(new Date());
  var message = findings.length
    ? findings.map(function (f) { return '• ' + f.detail; }).join('\n')
    : 'Nothing to report. Sync is current, consents are healthy, no rows lost.';

  SpreadsheetApp.getActiveSpreadsheet().toast(message, 'Health check', 30);
  return findings;
}

/**
 * The separate trigger.
 *
 * Reads `_runs` and `_status` and sends what it finds. Deliberately does not
 * touch the network or the transactions tab: its whole job is to still work
 * on a day when the sync does not.
 */
function selfCheck(e) {
  requireScheduled_(e);
  var findings = runChecks_(new Date());
  findings.forEach(function (finding) {
    sendAlert_(finding.kind, finding.key, finding.subject, finding.detail);
  });
  return findings;
}

/** Every detector, in the order the header lists them. */
function runChecks_(now) {
  var config = readConfig_();
  return []
    .concat(checkStaleness_(config, now))
    .concat(checkEmptyRuns_(config, now))
    .concat(checkConsents_(config, now))
    .concat(checkFailingAccounts_())
    .concat(checkRowLoss_());
}

/**
 * Failure 5 — it never ran.
 *
 * Measured from the last **successful** run rather than the last run of any
 * kind: a sync that has been failing every night for a week is not "current".
 */
function checkStaleness_(config, now) {
  var runs = readRuns_();
  var threshold = configNumber_(config, 'stale_threshold_days');

  var lastGood = runs.filter(function (run) { return run.result !== RUN_RESULT.FAIL; }).pop();
  if (!lastGood) {
    return runs.length
      ? [alert_(ALERT_KIND.NEVER_RAN, '', 'Sync has never succeeded',
          'Every recorded run failed. See _runs and _status.')]
      : [];
  }

  var days = daysBetween_(lastGood.started_at, now);
  if (days <= threshold) return [];

  return [alert_(ALERT_KIND.NEVER_RAN, '', 'Sync has not run for ' + days + ' days',
    'Last successful sync was ' + days + ' days ago (' + dateKey(lastGood.started_at) + '). ' +
    'Check Spendsheet → Show schedule, and the Triggers page in the Apps Script editor.')];
}

/**
 * Failure 4 — it ran fine and fetched nothing.
 *
 * The quiet one. Only fires after several consecutive days, because a single
 * empty day is completely normal — most people have days with no
 * transactions, and alerting on that would train you to ignore the alerts.
 */
function checkEmptyRuns_(config, now) {
  var threshold = configNumber_(config, 'empty_run_threshold_days');
  var runs = readRuns_().filter(function (run) { return run.accounts_attempted > 0; });
  if (!runs.length) return [];

  var days = {};
  runs.forEach(function (run) {
    var day = dateKey(run.started_at);
    if (!day) return;
    days[day] = (days[day] || 0) + Number(run.rows_fetched || 0);
  });

  var recent = Object.keys(days).sort().reverse().slice(0, threshold);
  if (recent.length < threshold) return [];

  var allEmpty = recent.every(function (day) { return days[day] === 0; });
  if (!allEmpty) return [];

  return [alert_(ALERT_KIND.EMPTY_RUNS, '',
    'Sync has fetched nothing for ' + threshold + ' days',
    'The last ' + threshold + ' days of syncs all ran and returned zero transactions. ' +
    'That is normal over a quiet weekend and not over ' + threshold + ' days — check ' +
    '_status for a consent that has expired.')];
}

/**
 * Failure 3 — a consent is expiring.
 *
 * Read from `valid_until` against today rather than from the `days_left`
 * formula, so this is truthful on a morning when the sheet has not
 * recalculated and on a run that has nothing else to say.
 */
function checkConsents_(config, now) {
  var warn = configNumber_(config, 'consent_warning_days');
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.STATUS);
  if (!sheet) return [];

  return readRecords_(sheet, STATUS_COLUMNS)
    .filter(function (row) { return row.connection_id && row.valid_until; })
    .map(function (row) {
      var days = daysBetween_(now, row.valid_until);
      if (days > warn) return null;

      var expired = days < 0;
      return alert_(ALERT_KIND.CONSENT, String(row.connection_id),
        expired
          ? row.provider + ': bank consent has expired'
          : row.provider + ': bank consent expires in ' + days + ' days',
        (expired
          ? 'The consent for ' + row.provider + ' expired on ' + dateKey(row.valid_until) + '.'
          : 'The consent for ' + row.provider + ' expires on ' + dateKey(row.valid_until) + '.') +
        ' Reconnect with Spendsheet → Connect a bank. Nothing is lost by waiting — history ' +
        'already fetched stays — but no new transactions arrive until you do.');
    })
    .filter(Boolean);
}

/**
 * Failure 2 — one bank is broken while the others are fine.
 *
 * A dead consent is separated out because it is not an incident, it is a
 * state: every run from here fails identically until somebody redoes SCA.
 * Reporting it as "last sync failed" invites you to wait and see, which is
 * the one response that cannot work — and filing it under CONSENT rather
 * than ACCOUNT_FAILING also stops it arriving twice, since the expiry
 * detector is about to notice the same connection.
 *
 * Other failures are grouped by bank and error before they become alerts.
 * Two connections to one bank failing the same way are one outage, and as
 * two alerts they read identically — the bank's name is all a reader has to
 * tell them apart by. A dead consent is not grouped: it shares its key with
 * the expiry detector's alert, and its text names the account anyway.
 *
 * The group's key is the bank. Not the connection ids, which change as a
 * second connection starts failing and would send the same outage twice in
 * a day; not the error, which the never-pruned sent map would have to hold
 * in full. So a bank failing two different ways in one day emails once.
 */
function checkFailingAccounts_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.STATUS);
  if (!sheet) return [];

  var findings = [];
  var byFailure = {};
  readRecords_(sheet, STATUS_COLUMNS)
    .filter(function (row) { return row.connection_id && row.last_error; })
    .forEach(function (row) {
      var provider = String(row.provider);
      var error = String(row.last_error);

      if (error.indexOf('consent expired') !== -1) {
        findings.push(alert_(ALERT_KIND.CONSENT, String(row.connection_id),
          provider + ': reconnect needed',
          error + '\n\nNothing else is affected — the other banks keep syncing, ' +
          'and this one resumes from where it stopped once you reconnect.'));
        return;
      }

      var failure = provider + '\n' + error;
      if (byFailure[failure]) {
        byFailure[failure].connections++;
        return;
      }
      byFailure[failure] = { provider: provider, error: error, connections: 1 };
      findings.push(byFailure[failure]);
    });

  return findings.map(function (finding) {
    if (finding.kind) return finding;
    var spread = finding.connections > 1 ? ' (on ' + finding.connections + ' connections)' : '';
    return alert_(ALERT_KIND.ACCOUNT_FAILING, finding.provider,
      finding.provider + ': last sync failed',
      finding.provider + ' reported: ' + finding.error + spread);
  });
}

/**
 * Failure 6 — rows disappeared.
 *
 * `transactions` is append-only, so its count going down is never legitimate:
 * it means a sort, a deleted range, or an undo that took more than it looked
 * like. Detected by remembering the count rather than by inspecting the rows,
 * because the rows that would tell you are the ones that are gone.
 *
 * `knownCount` skips the scan for a caller that has already read the ledger —
 * see `runChecks_`. Two things about it are deliberate:
 *
 * **`undefined` is the only thing that means "I don't know".** A count of zero
 * is a real answer about an empty tab, and `knownCount || currentRowCount_()`
 * would quietly rescan for it — the same shape as every blank-cell bug in this
 * project, where the obvious guard passes and the wrong branch is taken.
 *
 * **The count may be as old as the app's ledger cache**, which is six hours.
 * So the phone's banner can be that late to notice a hole — though the ways
 * rows actually go missing are a sort, a deleted range or an undo, and all
 * three fire `onEdit` on `transactions`, which bumps the version and drops the
 * cache. The thing that must not be late is the sync, and it is not:
 * `assertNoRowLoss_` calls this with no argument and scans the tab.
 *
 * **A drop is excused only by rows archived to `_removed` since the count was
 * remembered, and only by those whose uid is gone from `transactions`.** A
 * deletion that goes through the proper door copies the row there first, and
 * a writer that cannot reach script properties — so cannot re-baseline — is
 * still accounted for by the copy it left. A sort, a deleted range or a bad
 * undo writes nothing to `_removed`, so this excuses none of the things the
 * detector exists for. Each half of the rule closes a hole: counting only rows
 * *added* since the remember stops an old copy from excusing a new loss, and
 * requiring the uid to be *gone* stops a copy left behind by a delete that
 * then failed from excusing some other row's disappearance. Distinct uids,
 * because the same row copied twice is still one row.
 *
 * Only a drop pays for this: the archive and the ledger's uids are read when
 * the count has gone down, never on the ordinary path.
 */
function checkRowLoss_() {
  var current = currentRowCount_();
  var props = PropertiesService.getScriptProperties();
  var recorded = Number(props.getProperty(ROW_COUNT_PROP) || 0);

  if (!recorded || current >= recorded) return [];

  var archived = archivedSinceRemembered_(props.getProperty(REMOVED_COUNT_PROP));
  if (current + archived >= recorded) return [];

  return [alert_(ALERT_KIND.ROWS_LOST, '',
    'Rows have disappeared from transactions',
    'transactions held ' + recorded + ' rows and now holds ' + current + '. That tab is ' +
    'append-only, so this is never legitimate — a sort, a deleted range, or an undo that ' +
    'took more than it appeared to.' +
    (archived ? ' ' + archived + ' of the missing rows have a copy in ' + TABS.REMOVED +
      ', which does not account for the rest.' : '') +
    ' Syncing is blocked until it is resolved: File → Version ' +
    'history to restore, then Spendsheet → Accept row count.')];
}

/**
 * How many rows archived to `_removed` since `rememberedCount` are gone from
 * `transactions` — the part of a drop that a deletion accounted for.
 *
 * `rememberedCount` is the property as stored. **Absent means excuse nothing**,
 * not zero: a book whose count was remembered before `_removed`'s was would
 * otherwise treat every row it has ever archived as new, and one old copy
 * would excuse one real loss. `Number(null)` is `0`, which is exactly that.
 * An archive that has shrunk since excuses nothing either.
 */
function archivedSinceRemembered_(rememberedCount) {
  if (isBlankCell_(rememberedCount)) return 0;
  var remembered = Number(rememberedCount);
  if (!isFinite(remembered)) return 0;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var removed = ss.getSheetByName(TABS.REMOVED);
  var tx = ss.getSheetByName(TABS.TRANSACTIONS);
  if (!removed || !tx) return 0;

  var uidColumn = colIndex_(TX_COLUMNS, 'uid');
  var archive = readColumn_(removed, uidColumn);
  if (archive.length <= remembered) return 0;

  var present = {};
  readColumn_(tx, uidColumn).forEach(function (uid) { present[String(uid)] = true; });

  var gone = {};
  archive.slice(remembered).forEach(function (uid) {
    if (isBlankCell_(uid) || present[String(uid)]) return;
    gone[String(uid)] = true;
  });
  return Object.keys(gone).length;
}

/**
 * Give a book that has never remembered `_removed`'s count a baseline now.
 *
 * Called from `setup()`. Without it, the first hand deletion on an existing
 * book — copied to `_removed` exactly as the docs say — would still block the
 * sync: the baseline is absent, so nothing is excused, and the aborted sync
 * never reaches the `rememberRowCount_` that would record one. Today's count
 * is safe to adopt at any moment, because it excuses only rows archived after
 * it. An existing baseline is left alone; moving it would forgive a copy.
 */
function seedRemovedBaseline_() {
  var props = PropertiesService.getScriptProperties();
  if (!isBlankCell_(props.getProperty(REMOVED_COUNT_PROP))) return;
  props.setProperty(REMOVED_COUNT_PROP, String(currentRemovedCount_()));
}

function currentRemovedCount_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.REMOVED);
  return sheet ? lastRecordRow_(sheet, colIndex_(TX_COLUMNS, 'uid')) - 1 : 0;
}

function currentRowCount_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.TRANSACTIONS);
  return sheet ? lastRecordRow_(sheet, colIndex_(TX_COLUMNS, 'uid')) - 1 : 0;
}

/**
 * The guard the sync calls before it does anything.
 *
 * Aborts rather than warns. Appending to a tab that has silently lost rows
 * writes new history on top of a hole, and every day it runs afterwards makes
 * the restore harder.
 */
function assertNoRowLoss_() {
  var loss = checkRowLoss_();
  if (!loss.length) return;

  sendAlert_(loss[0].kind, '', loss[0].subject, loss[0].detail);
  throw new Error(loss[0].detail);
}

/**
 * Record the count as legitimate. Called after every successful append.
 *
 * `_removed`'s count is remembered beside it, in the same write, because it is
 * the baseline `checkRowLoss_` measures new archive rows from. Both are also
 * mirrored into `_monitor`, because script properties are reachable only from
 * Apps Script and the phone's health check has to reach the same numbers. The
 * properties stay the record; the tab is a copy, and a book whose `_monitor`
 * does not exist yet simply has no copy until setup() is run again.
 */
function rememberRowCount_() {
  var rows = currentRowCount_();
  var removed = currentRemovedCount_();
  var counts = {};
  counts[ROW_COUNT_PROP] = String(rows);
  counts[REMOVED_COUNT_PROP] = String(removed);
  PropertiesService.getScriptProperties().setProperties(counts);

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.MONITOR);
  if (!sheet) return;
  var record = {};
  record.transactions_rows = rows;
  record.removed_rows = removed;
  sheet.getRange(2, 1, 1, MONITOR_COLUMNS.length).setValues([toRow_(MONITOR_COLUMNS, record)]);
}

/**
 * Menu → Accept row count.
 *
 * The way out of an abort once you have decided the smaller sheet is correct —
 * you deliberately deleted test rows, say. Manual on purpose: an automatic
 * reset would make the detector unable to detect anything.
 */
function acceptRowCount() {
  requireInteractive_();
  var before = PropertiesService.getScriptProperties().getProperty(ROW_COUNT_PROP);
  rememberRowCount_();

  SpreadsheetApp.getActiveSpreadsheet().toast(
    'Row count accepted: ' + before + ' → ' + currentRowCount_() + '. Syncing is unblocked.',
    'Accepted', 15);
  return currentRowCount_();
}

// ---------------------------------------------------------------------------
// Alerting
// ---------------------------------------------------------------------------

function alert_(kind, key, subject, detail) {
  return { kind: kind, key: key || '', subject: subject, detail: detail };
}

/**
 * Send at most one of each alert per day.
 *
 * A free Google account allows 100 emails a day. A persistent failure checked
 * hourly would burn that in an afternoon and then go silent — and an alarm
 * system that exhausts its own quota is worse than no alarm at all, because
 * you have learned to expect it.
 */
function sendAlert_(kind, key, subject, body) {
  var id = kind + '|' + (key || '');
  var sent = safeJsonParse(
    PropertiesService.getScriptProperties().getProperty(ALERT_PROP) || '{}') || {};

  var today = dateKey(new Date());
  if (sent[id] === today) return false;

  // Built outside the try on purpose. The catch is here to tolerate the mail
  // quota running out — not to swallow a mistake in the lines that assemble
  // the message, which is exactly what it did until a test caught it: no
  // email, no error, no way to tell the difference from "nothing was wrong".
  var to = alertRecipient_();
  var title = 'spendsheet: ' + subject;
  var text = body + '\n\n— ' + SpreadsheetApp.getActiveSpreadsheet().getUrl();

  try {
    MailApp.sendEmail(to, title, text);
  } catch (e) {
    Logger.log('sendAlert_ could not send: ' + e.message);
    return false;
  }

  sent[id] = today;
  PropertiesService.getScriptProperties().setProperty(ALERT_PROP, JSON.stringify(sent));
  return true;
}

function alertRecipient_() {
  var configured = String(readConfig_().alert_email || '').trim();
  return configured || Session.getEffectiveUser().getEmail();
}

// ---------------------------------------------------------------------------
// _runs
// ---------------------------------------------------------------------------

/** Oldest first, which is the order the checks above assume. */
function readRuns_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.RUNS);
  return sheet ? readRecords_(sheet, RUN_COLUMNS) : [];
}

/**
 * Whole days between two dates, positive when `to` is later.
 *
 * **Rounded, not floored.** Two local midnights are a whole number of days
 * apart on the calendar and not in milliseconds: across the spring clock change
 * the gap is 23 hours, which floors to zero. So a consent expiring the Monday
 * after read as one day nearer than it was, and a sync last seen on Friday was
 * a day fresher on Tuesday than on the Tuesday before. The gap is always within
 * an hour of a whole number of days, so rounding is exact.
 */
function daysBetween_(from, to) {
  var a = from instanceof Date ? from : new Date(from);
  var b = to instanceof Date ? to : new Date(to);
  if (isNaN(a.getTime()) || isNaN(b.getTime())) return 0;

  var day = 24 * 60 * 60 * 1000;
  return Math.round((startOfDay_(b) - startOfDay_(a)) / day);
}

function startOfDay_(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

/**
 * A weekly CSV of `transactions` into Drive.
 *
 * Version history is not a backup here. A free account keeps **30 days or 100
 * revisions, whichever comes first**, and a daily sync burns 100 revisions in
 * roughly three months — so discovering in June that something broke in March
 * means it is genuinely gone.
 *
 * CSV rather than a copy of the spreadsheet, because the point is that the
 * data outlives the tooling. A CSV opens in anything, forever.
 *
 * And the honest caveat, which belongs in the code and not only in the docs:
 * Drive is still Google. If the account is lost these go with it. An
 * occasional File → Download → xlsx kept somewhere else is the off-Google
 * backup, and it stays a manual step.
 *
 * Both a menu item and a trigger, so one gate that admits either: `e` is the
 * trigger's event, and a menu click passes none and is let through as a Sheet
 * call.
 */
function snapshotToDrive(e) {
  requireScheduled_(e);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = sheetOrThrow_(TABS.TRANSACTIONS);

  var rows = lastRecordRow_(sheet, colIndex_(TX_COLUMNS, 'uid'));
  var values = sheet.getRange(1, 1, Math.max(rows, 1), TX_COLUMNS.length).getValues();

  var name = 'transactions-' + dateKey(new Date()) + '.csv';
  var where = writeSnapshot_(name, toCsv_(values), snapshotFolderName_());

  ss.toast(name + ' — ' + (rows - 1) + ' rows, in ' + where, 'Snapshot saved', 15);
  return { file: name, rows: rows - 1, where: where };
}

/**
 * The file, in a folder if we are allowed one and in My Drive if not.
 *
 * **`DriveApp` is not used here, and cannot be.** The service is documented
 * against the full `drive` scope — the whole Drive, a *restricted* scope this
 * project refuses for the reasons under `snapshotFolderId_`. `createFolder`
 * was the first casualty, and the fix at the time was to fall back to
 * `DriveApp.createFile` on the belief that `drive.file` covered at least that.
 * It does not. The fallback was never reachable ground: the weekly trigger
 * died with *"Specified permissions are not sufficient to call
 * DriveApp.createFile"* on every run from the day it shipped, so a backup that
 * had never once been written went on reporting nothing wrong. Two separate
 * fixes, both aimed at the folder, because the error named the folder.
 *
 * The Drive **API** is what `drive.file` was defined for — per-file access to
 * files the app itself created. `files.create` is permitted under it, for a
 * folder exactly as much as for a CSV, so the transport changes and every
 * decision below it survives.
 *
 * Reached through the **advanced service** rather than `UrlFetchApp` against
 * the same endpoints, which is a distinction with one consequence and it is
 * not style. A scope is permission to use an API; it does not switch that API
 * on, and the Drive API is off by default in the Cloud project behind a
 * script. Both gates fail with messages that read alike, so the second one
 * cost another round: the REST version passed every test, shipped, and came
 * back *"Google Drive API has not been used in project 000000000000 before or
 * it is disabled"*. Google's own error links to the Cloud console, which is a
 * dead end here — this script uses a **default** Cloud project, and the
 * console will not open one. Declaring the dependency in `appsscript.json` is
 * what opens that gate, because Apps Script enables the API in a default
 * project for a script that depends on it.
 *
 * The folder is still an improvement rather than a requirement. Losing it
 * costs tidiness; refusing to write the backup costs the backup.
 */
function writeSnapshot_(name, content, folderName) {
  var folderId = null;
  try {
    folderId = snapshotFolderId_(folderName);
  } catch (e) {
    // Tidiness, not the backup. Fall through and write it to My Drive.
  }

  // Left to throw. If no file can be written then there is no backup, and
  // saying so beats a toast claiming there is one.
  driveCreateFile_(name, content, MimeType.CSV, folderId);
  return folderId ? folderName : 'My Drive';
}

/**
 * The backup folder, remembered rather than searched for.
 *
 * Searching Drive by name needs `drive` or `drive.readonly` — both
 * **restricted** scopes. An unverified app asking for one is hard-blocked on
 * some account types with no way through, and verifying one requires a paid
 * annual security assessment. Neither is a reasonable price for finding a
 * folder we made ourselves. That reasoning is unchanged by the move to REST:
 * `files.list` with a name query reads files this script did not create, so
 * `drive.file` will not answer it either.
 *
 * So it is created once and its id kept in Script Properties. `drive.file`
 * grants access to exactly what this script created, which a `files.get` by
 * id is happy with and a search never will be.
 *
 * Deleting the folder is not an error: the id stops resolving, or resolves to
 * something in the bin, and the next snapshot makes a new one.
 */
var SNAPSHOT_FOLDER_PROPERTY = 'EB_SNAPSHOT_FOLDER_ID';

var DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

function snapshotFolderId_(name) {
  var properties = PropertiesService.getScriptProperties();
  var id = properties.getProperty(SNAPSHOT_FOLDER_PROPERTY);

  if (id) {
    try {
      if (!driveFile_(id).trashed) return id;
    } catch (e) {
      // Gone, or made by another account. Making a new one is the recovery.
    }
  }

  var created = drive_(function () {
    return Drive.Files.create({ name: name, mimeType: DRIVE_FOLDER_MIME });
  });

  properties.setProperty(SNAPSHOT_FOLDER_PROPERTY, created.id);
  return created.id;
}

/** One file's metadata, by the id we stored when we created it. */
function driveFile_(id) {
  return drive_(function () {
    return Drive.Files.get(id, { fields: 'id,trashed' });
  });
}

/**
 * A file with its content.
 *
 * `parents` is omitted rather than sent empty when there is no folder: Drive
 * reads an absent parent as My Drive, and an empty array as an error.
 *
 * The blob carries the name too, and it is the *resource* that decides what
 * the file is called — a blob named differently is not an error and not
 * visible anywhere, which is a backup filed under the wrong name.
 */
function driveCreateFile_(name, content, mime, folderId) {
  var metadata = { name: name, mimeType: mime };
  if (folderId) metadata.parents = [folderId];

  return drive_(function () {
    return Drive.Files.create(metadata, Utilities.newBlob(content, mime, name));
  });
}

/** Permanently, not to the bin. See `checkSnapshotPermitted_`. */
function driveDeleteFile_(id) {
  return drive_(function () { return Drive.Files.remove(id); });
}

/**
 * A Drive call, with the one failure that is not about this code translated.
 *
 * **The Drive API has to be switched on in the Cloud project behind the
 * script, and asking for the scope does not switch it on.** Those are two
 * independent gates and they fail with messages that read alike: a 403 saying
 * "has not been used in project 000000000000 before or it is disabled" is not
 * a permissions problem, and the whole scope list is a red herring for it.
 *
 * Declaring the advanced service in `appsscript.json` is what opens that gate
 * — Apps Script enables the API in a *default* Cloud project when a script
 * depends on it, and a default project is one nobody can open in the Cloud
 * console, so the link in Google's own error message goes nowhere here. That
 * is the whole reason this is `Drive.Files` rather than `UrlFetchApp` against
 * the same REST endpoints: the two are equivalent at the call, and only one
 * of them arranges to be allowed to make it.
 *
 * So the message says the thing that actually works, and says it in terms of
 * the editor rather than a console this project has no project in.
 */
function drive_(call) {
  try {
    return call();
  } catch (e) {
    var message = String(e && e.message || e);
    if (message.indexOf('has not been used in project') !== -1 ||
        message.indexOf('accessNotConfigured') !== -1) {
      throw new Error('The Drive API is switched off in the Cloud project behind this ' +
        'script, which is not a scope problem and cannot be fixed in the Cloud console — ' +
        'this script uses a default project, which the console will not open. In the Apps ' +
        'Script editor: Services (+) → Drive API → v3 → Add. That enables it. (' +
        message.slice(0, 200) + ')');
    }
    throw e;
  }
}

/**
 * Can this book write a backup at all? Proven by writing one and deleting it.
 *
 * The weekly snapshot is the one piece of this project that a unit test can
 * never speak for: whether Google permits the write is a fact about the
 * consent this book was granted, and a fake has no scopes to be short of. It
 * went unwritten for months — the trigger failed, the failure mail went to the
 * same address as every other alert, and nothing in the book disagreed.
 *
 * A probe rather than a real snapshot, because a check that costs a full CSV
 * of `transactions` is a check nobody runs. It goes in the backup folder so it
 * proves the folder too, and it is deleted rather than trashed: a file this
 * script created is one `drive.file` may remove, and a bin filling with probes
 * is its own small mess.
 */
function checkSnapshotPermitted_() {
  var name = 'spendsheet-permission-check-' + dateKey(new Date()) + '.txt';
  var folderId = null;
  var where = 'My Drive';

  try {
    folderId = snapshotFolderId_(snapshotFolderName_());
    where = 'the backup folder';
  } catch (e) {
    // The folder is tidiness. Keep going and prove the file, which is not.
  }

  var created = driveCreateFile_(name, 'Written by Spendsheet to check it may ' +
    'write backups. Safe to delete.', MimeType.PLAIN_TEXT, folderId);

  driveDeleteFile_(created.id);

  return 'wrote and removed a file in ' + where;
}

/**
 * Where the snapshots go, read in one place so the weekly file and the check
 * that the weekly file is permitted cannot disagree about the folder.
 */
function snapshotFolderName_() {
  return String(readConfig_().snapshot_folder || 'spendsheet-backups');
}

/**
 * RFC 4180 CSV.
 *
 * Quoting every field rather than only the ones that need it: the rule for
 * when a field needs quoting is exactly the rule that is easy to get subtly
 * wrong, and a restore that silently shifts columns is the worst possible
 * outcome for a backup. Dates go out ISO so they survive any locale.
 */
function toCsv_(rows) {
  return rows.map(function (row) {
    return row.map(function (cell) {
      var text = cell instanceof Date ? dateKey(cell)
        : (cell === null || cell === undefined ? '' : String(cell));
      return '"' + text.replace(/"/g, '""') + '"';
    }).join(',');
  }).join('\n');
}
