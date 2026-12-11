/**
 * 09_sync.gs — the run that happens while you are asleep.
 *
 * Orchestration only. Fetching is 02_api's job, shaping a row is 07's,
 * identity is 08's, and anything to do with an account or a consent is 06's.
 * What is left here is the part that has to be decided rather than computed:
 * what to ask for, in what order, and what to do when one bank fails and the
 * others are fine.
 *
 * Three properties this file exists to hold:
 *
 *   **One bank failing must not stop the others.** Every account is fetched
 *   inside its own try/catch, the failure is written to that connection's
 *   `_status.last_error`, and the run is marked PARTIAL rather than FAIL. A
 *   sync that aborts on the first error is a sync that stops working the week
 *   one bank has an outage.
 *
 *   **`transactions` is append-only.** Nothing here rewrites or reorders an
 *   existing row, ever. Rows arrive at the bottom in the order they were
 *   inserted and stay there — which is what keeps every formula reference and
 *   every note you have written attached to the row it belongs to.
 *
 *   **A 429 is not retried.** Most ASPSPs cap unattended fetching at around
 *   four calls per account per day and answer an overrun with a penalty
 *   measured in hours. Retrying inside the run turns a delay into a lockout,
 *   so the account is left for tomorrow and said so out loud.
 */

/** Menu → Sync now. */
function syncNow() {
  requireInteractive_();
  var summary = syncAll_({ trigger: RUN_TRIGGER.MANUAL });
  SpreadsheetApp.getActiveSpreadsheet().toast(summary.message, 'Sync ' + summary.result, 15);
  return summary;
}

/** Time-driven trigger entry point. `e` is the trigger's event — see `requireScheduled_`. */
function syncScheduled(e) {
  requireScheduled_(e);
  return syncAll_({ trigger: RUN_TRIGGER.SCHEDULED });
}

/**
 * A whole sync, under a lock.
 *
 * The lock matters because the nightly trigger and an impatient "Sync now"
 * can genuinely overlap, and two runs appending to the same tab at once is
 * how you get duplicates that no dedup can prevent — both read the same
 * "already seen" set before either has written.
 */
function syncAll_(options) {
  options = options || {};
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) {
    throw new Error('A sync is already running. Wait for it to finish.');
  }
  try {
    return runSync_(options);
  } finally {
    lock.releaseLock();
  }
}

function runSync_(options) {
  var started = new Date();

  // Before anything else. Appending to a tab that has silently lost rows
  // writes new history on top of a hole, and every run afterwards makes the
  // restore harder — so this aborts rather than warns.
  if (functionExists_('assertNoRowLoss_')) assertNoRowLoss_();

  var config = readConfig_();
  var accounts = listSyncableAccounts_();

  var txSheet = sheetOrThrow_(TABS.TRANSACTIONS);
  var pendingSheet = sheetOrThrow_(TABS.PENDING);

  var existing = readExistingIndex_(txSheet);
  var totals = {
    fetched: 0, inserted: 0, duplicate: 0, shadowed: 0, ok: 0, skipped: 0, cashPending: 0
  };
  var messages = [];
  var pendingRows = [];
  var refreshed = [];

  accounts.forEach(function (account) {
    var redecodedBefore = EB_TEXT.redecoded;
    var outcome = syncAccount_(account, {
      config: config,
      existing: existing,
      now: new Date(),
      backfill: !existing.accountsSeen[account.uid]
    });
    reportBankText_(account, EB_TEXT.redecoded - redecodedBefore, outcome.fresh);

    totals.fetched += outcome.fetched;
    totals.duplicate += outcome.duplicates;
    totals.shadowed += outcome.shadowed;

    if (outcome.skipped) {
      // Deliberately not counted as a failure: nothing broke, we chose not
      // to call. Marking it FAIL would train you to ignore the alerts.
      totals.skipped++;
      messages.push(account.name + ' skipped — ' + outcome.skipped);
    } else if (outcome.error) {
      messages.push(account.name + ': ' + outcome.error);
      recordConnectionOutcome_(account.connectionId, outcome.error);
    } else {
      totals.ok++;
      recordConnectionOutcome_(account.connectionId, null, started);
    }

    if (outcome.fresh.length) {
      // Written per account rather than once at the end: a run that dies
      // halfway — timeout, quota, an unhandled shape — keeps what it had
      // already fetched instead of throwing all of it away.
      var rows = outcome.fresh.map(function (record) { return toRow_(TX_COLUMNS_CODE, record); });
      appendRows_(txSheet, 1, rows);
      totals.inserted += rows.length;

      // Keep the in-memory index honest, so a second account cannot re-insert
      // a uid the first one just wrote.
      outcome.fresh.forEach(function (record) {
        existing.byUid[record.uid] = { amount: record.amount, booking_date: record.booking_date };
      });
      existing.accountsSeen[account.uid] = true;
    }

    if (outcome.pendingRefreshed) {
      refreshed.push(account.uid);
      pendingRows = pendingRows.concat(
        outcome.pending.map(function (record) { return toRow_(PENDING_COLUMNS, record); }));
    }
  });

  // Cash last, so a bank outage cannot stop the entries you typed yourself
  // from landing — they need nothing from the network.
  var cash = drainCashEntries_(existing.byUid, new Date());
  totals.inserted += cash.inserted;
  totals.cashPending = cash.incomplete;

  rewritePending_(pendingSheet,
    accounts.map(function (account) { return account.uid; }), refreshed, pendingRows);

  // After every append, including cash: transfer detection has to see both legs
  // of a move, and an ATM withdrawal's second leg is the cash entry that was
  // typed rather than fetched. Forward reference through functionExists_ for
  // the same reason assertNoRowLoss_ is — file numbering is load order, and
  // this runs long after everything is defined.
  if (totals.inserted && functionExists_('categorizeAfterSync_')) categorizeAfterSync_(config);

  // The review queue, for the same reason: it is a snapshot of what is
  // unconfirmed, so a night's new transactions belong in it before you go
  // looking. Refilling it is the one part of the review workflow a phone
  // cannot do, which is exactly why it happens unattended instead.
  if (functionExists_('refreshReviewQueueQuietly_')) refreshReviewQueueQuietly_();

  var attempted = accounts.length - totals.skipped;
  var result = !attempted ? RUN_RESULT.OK
    : totals.ok === attempted ? RUN_RESULT.OK
    : totals.ok === 0 ? RUN_RESULT.FAIL
    : RUN_RESULT.PARTIAL;

  var summary = {
    runId: Utilities.getUuid().slice(0, 8),
    started: started,
    durationMs: new Date().getTime() - started.getTime(),
    trigger: options.trigger || RUN_TRIGGER.MANUAL,
    attempted: attempted,
    skipped: totals.skipped,
    ok: totals.ok,
    fetched: totals.fetched,
    inserted: totals.inserted,
    duplicate: totals.duplicate,
    shadowed: totals.shadowed,
    result: result,
    message: describeRun_(attempted, totals, messages)
  };

  recordRun_(summary, config);
  if (functionExists_('rememberRowCount_')) rememberRowCount_();
  return summary;
}

function describeRun_(attempted, totals, messages) {
  if (!attempted && !totals.skipped && !totals.inserted && !totals.cashPending) {
    return 'No bank accounts to sync. Connect a bank, or check `kind` and `active` on the accounts tab.';
  }
  var text = attempted
    ? totals.inserted + ' new, ' + totals.duplicate + ' already held, across ' +
      totals.ok + '/' + attempted + ' accounts.'
    : totals.inserted + ' new from cash entries.';

  if (totals.shadowed) {
    // Said out loud on every run that suppresses anything, because a
    // cross-source match is a judgement rather than an identity — see
    // 08_dedup. A number that climbs when nothing was imported recently, or
    // that dwarfs the overlap you expect, is the tell that it is matching too
    // much, and there is nowhere else it would show.
    text += ' ' + totals.shadowed + ' matched history you imported and ' +
      (totals.shadowed === 1 ? 'was' : 'were') + ' not written again.';
  }

  if (totals.cashPending) {
    // Said out loud rather than left to be discovered: a half-typed row waits
    // forever and looks like a transaction that simply never synced.
    text += ' ' + totals.cashPending + ' cash entr' +
      (totals.cashPending === 1 ? 'y is' : 'ies are') + ' missing an account or amount.';
  }
  return messages.length ? text + ' ' + messages.join(' | ') : text;
}

// ---------------------------------------------------------------------------
// One account
// ---------------------------------------------------------------------------

/**
 * Balances, booked transactions, and pending — in that order, because the
 * balance is the cheapest call and the one most likely to still work when
 * something else about the connection is broken.
 *
 * Returns rather than throws. The caller decides what a single account's
 * failure means for the run as a whole, which is the only place that decision
 * can be made correctly.
 */
function syncAccount_(account, context) {
  var outcome = {
    fetched: 0, duplicates: 0, shadowed: 0, fresh: [], pending: [],
    pendingRefreshed: false, error: null, skipped: null, calls: 0
  };

  var allowance = accountCallAllowance_(context.config);
  var used = callsUsedToday_(account.uid);
  var remaining = allowance - used;

  if (remaining <= 0) {
    outcome.skipped = used + ' of ' + allowance + ' daily calls already used';
    return outcome;
  }

  // Spent in order of what is worth having: transactions first, since they
  // are the thing that cannot be recovered later — a balance missed today is
  // simply tomorrow's balance, but a day's transactions falling out of the
  // rolling window are gone. So the balance call is only made when there is
  // room for it *and* for the fetch, and its call is reserved up front.
  //
  // It is also *made* last, in its own try. A balance that fails then costs
  // nothing already fetched, and still lands in `last_error` like any other
  // failure — while a bank that is down fails on the first call, which is
  // the transaction fetch, and is not asked twice more.
  var wantBalance = remaining > 1;
  if (wantBalance) remaining--;

  try {
    var booked = fetchTransactions_(account, context, TX_STATUS.BOOKED);
    outcome.calls += booked.pages;
    remaining -= booked.pages;

    var mapped = mapTransactions(booked.transactions, account, context.now);
    reportMappingProblems_(account, mapped);

    var bookedRecords = mapped.records.filter(isBooked);
    outcome.fetched = bookedRecords.length;

    var partitioned = partitionByUid(assignUids(bookedRecords), context.existing.byUid);
    reportConflicts_(account, partitioned.conflicts);

    // Second pass, against history that came in from a CSV. Nothing in the uid
    // can see it — an imported row's key is `csv:<preset>:<batch>#<row>` — so
    // without this every transaction the import and the sync window both cover
    // lands twice. See 08_dedup for why the key drops the description.
    var separated = partitionByImport(partitioned.fresh, context.existing.imported);
    outcome.fresh = separated.fresh;
    outcome.shadowed = separated.shadowed.length;
    outcome.duplicates = partitioned.duplicates.length;

    // Anything non-booked that arrived in the booked response is a pending
    // row the provider ignored the filter on. Free, so it is used rather than
    // discarded — and it is what makes `fetch_pending: no` cost nothing on
    // providers that do not filter.
    var strays = mapped.records.filter(function (record) { return !isBooked(record); });

    if (configFlag_(context.config, 'fetch_pending') && remaining > 0) {
      var pending = fetchTransactions_(account, context, TX_STATUS.PENDING);
      outcome.calls += pending.pages;
      strays = mapTransactions(pending.transactions, account, context.now).records
        .filter(function (record) { return !isBooked(record); });
    }

    // Reached the account, so whatever we now hold for it is the current
    // picture — including "nothing", when pending is switched off. Leaving
    // yesterday's holds on screen would be worse than showing none.
    outcome.pendingRefreshed = true;
    outcome.pending = assignUids(strays);
  } catch (err) {
    outcome.error = describeSyncError_(account, err);
  }

  if (wantBalance && !outcome.error) {
    outcome.calls++;
    try {
      updateAccountBalance_(account.row, ebGetAccountBalances_(account.providerUid));
    } catch (err) {
      outcome.error = 'balance not updated, transactions fetched — ' + describeSyncError_(account, err);
    }
  }

  recordCalls_(account.uid, outcome.calls);
  return outcome;
}

/**
 * Say so when a bank's text did not arrive as UTF-8, or arrived already broken.
 *
 * `responseText_` corrects the first case on the way in, silently — and a
 * correction nobody hears about is a bank sending the wrong encoding for ever,
 * with this book the only thing that knows. It is said **once per account**,
 * though, not once per run: a bank that sends Latin-1 sends it every night,
 * and a note repeated daily is `_anomalies` filling with nothing new. The
 * accounts already reported live in a script property, and a reconnected
 * account has a new uid and is told about afresh.
 *
 * The second case cannot be corrected here at all: the character was replaced
 * before the bank sent it. It is reported from the rows **inserted** this run
 * rather than from the response, because each sync re-fetches the whole
 * window — one broken description would otherwise be announced every night
 * until it aged out, long after the row it names was written.
 */
function reportBankText_(account, redecoded, fresh) {
  if (redecoded) {
    var props = PropertiesService.getScriptProperties();
    var told = safeJsonParse(props.getProperty(SYNC_PROP.TEXT_REDECODED)) || [];
    if (told.indexOf(account.uid) === -1) {
      logAnomaly_(ANOMALY_KIND.TEXT_REDECODED, account.uid, account.name + ' sends text that is ' +
        'not UTF-8. It is read as Windows-1252, so accented letters land correctly — this is a ' +
        'note about the bank, not a problem in the book, and it is not repeated.', '');
      props.setProperty(SYNC_PROP.TEXT_REDECODED, JSON.stringify(told.concat([account.uid])));
    }
  }

  var broken = (fresh || []).filter(function (record) {
    return String(record.description || '').indexOf('\uFFFD') !== -1 ||
      String(record.counterparty || '').indexOf('\uFFFD') !== -1;
  }).length;
  if (broken) {
    logAnomaly_(ANOMALY_KIND.TEXT_LOST, account.uid, account.name + ': ' + broken + ' new row(s) ' +
      'arrived with characters the bank itself had already replaced. They show a diamond where a ' +
      'letter was, and nothing on this side can recover it.', '');
  }
}

/**
 * One fetch of one status.
 *
 * `strategy: 'longest'` goes out only when this account has no history in the
 * sheet at all. Full history is reachable for roughly an hour after
 * authorisation and drops to a rolling ~90 days afterwards, so this is the one
 * chance to backfill — and asking for it costs exactly the same call as not
 * asking, which is why it needs no state to track and no decision from you.
 */
function fetchTransactions_(account, context, status) {
  var windowDays = configNumber_(context.config, 'sync_window_days');
  var result = ebGetAllTransactions_(account.providerUid, {
    dateFrom: context.backfill ? undefined : isoDay_(context.now, -windowDays),
    status: status,
    strategy: context.backfill ? 'longest' : undefined
  });

  if (result.truncated) {
    logAnomaly_(ANOMALY_KIND.TRUNCATED, account.uid,
      'Stopped after ' + result.pages + ' pages of ' + status + ' transactions — there are more. ' +
      'Run Sync now again to continue.', '');
  }
  return result;
}

/**
 * Whether the consent outlived what the bank promised.
 *
 * A session that dies well before its `valid_until` is a fact about the bank
 * rather than about this run, and it is the difference between "consents last
 * 180 days here" and "consents *claim* 180 days here" — only the second of
 * which is true of some providers. Worth saying at the moment it happens,
 * because by the time you reconnect the old expiry is overwritten.
 *
 * Deliberately does not call `daysBetween_`: that lives in 12_monitor and
 * nothing in this file may depend on anything numbered higher.
 */
function consentExpiryNote_(account) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.STATUS);
  if (!sheet || !account.connectionId) return '';

  var row = findRowByValue_(sheet, colIndex_(STATUS_COLUMNS, 'connection_id'), account.connectionId);
  if (!row) return '';

  var until = readCell_(sheet, row, STATUS_COLUMNS, 'valid_until');
  if (isBlankCell_(until) || !(until instanceof Date)) return '';

  var days = Math.round((until.getTime() - new Date().getTime()) / (24 * 60 * 60 * 1000));
  if (days <= 0) return ' It was due to expire on ' + dateKey(until) + ' anyway.';

  return ' The bank had promised ' + dateKey(until) + ', so it died ' + days +
    ' days early — worth noting in docs/PROVIDERS.md.';
}

/** `YYYY-MM-DD`, offset by whole days. */
function isoDay_(now, offsetDays) {
  var date = new Date(now.getTime());
  date.setDate(date.getDate() + offsetDays);
  return dateKey(date);
}

/**
 * One account's failure, in words, and recorded.
 *
 * The two coded cases are separated because they need opposite things from
 * you. A rate limit resolves itself overnight and wants no action at all. An
 * expired consent resolves never: every subsequent run fails identically
 * until somebody redoes SCA, so a message reading "last sync failed" would
 * be describing a permanent state as though it were an incident.
 */
function describeSyncError_(account, err) {
  if (err && err.code === EB_ERROR.ASPSP_RATE_LIMIT_EXCEEDED) {
    logAnomaly_(ANOMALY_KIND.RATE_LIMITED, account.uid,
      'Rate limited by the bank. Not retried — see 09_sync.', err.body || '');
    return 'rate limited by the bank, left for the next run';
  }

  if (err && err.code === EB_ERROR.EXPIRED_SESSION) {
    var expiry = consentExpiryNote_(account);
    logAnomaly_(ANOMALY_KIND.CONSENT_DIED, account.uid,
      'Consent for ' + account.name + ' is dead' + expiry +
      ' Reconnect from the menu; no retry can fix this.', err.body || '');

    return 'consent expired — reconnect ' + account.name +
      ' (Spendsheet → Connect a bank).' + expiry +
      ' Nothing is lost: history already fetched stays, and no retry will help.';
  }
  if (err && err.code) {
    logAnomaly_(ANOMALY_KIND.FETCH_FAILED, account.uid,
      err.code + ': ' + err.message, err.body || '');
    return describeEbError_(err.code);
  }
  logAnomaly_(ANOMALY_KIND.FETCH_FAILED, account.uid, String(err && err.message), '');
  return String(err && err.message);
}

// ---------------------------------------------------------------------------
// What we already hold
// ---------------------------------------------------------------------------

/**
 * What the sheet already holds, in the three shapes the run needs.
 *
 * `byUid` is identity. `accountsSeen` decides whether an account gets the
 * one-shot backfill. `imported` is the multiset 08's `partitionByImport`
 * consumes — built once here and handed to every account, because rebuilding
 * it per account would let a single imported row shadow one fetched row in
 * each of them.
 *
 * Reads only as far as `source`, which is the last column any of the three
 * needs. The alternative — asking the sheet per row — is a network round-trip
 * each time and would put a nightly sync into the six-minute limit somewhere
 * around the second year.
 */
function readExistingIndex_(sheet) {
  var index = { byUid: {}, accountsSeen: {}, imported: {} };
  var last = lastRecordRow_(sheet, 1);
  if (last < 2) return index;

  var width = colIndex_(TX_COLUMNS_CODE, 'source');
  var rows = sheet.getRange(2, 1, last - 1, width).getValues();
  var uidAt = colIndex_(TX_COLUMNS_CODE, 'uid') - 1;
  var accountAt = colIndex_(TX_COLUMNS_CODE, 'account_id') - 1;
  var dateAt = colIndex_(TX_COLUMNS_CODE, 'booking_date') - 1;
  var amountAt = colIndex_(TX_COLUMNS_CODE, 'amount') - 1;
  var sourceAt = width - 1;

  var imported = [];

  rows.forEach(function (row) {
    if (!row[uidAt]) return;
    index.byUid[String(row[uidAt])] = { amount: row[amountAt], booking_date: row[dateAt] };
    if (row[accountAt]) index.accountsSeen[String(row[accountAt])] = true;

    if (isImportedSource_(row[sourceAt])) {
      imported.push({
        account_id: row[accountAt],
        booking_date: row[dateAt],
        amount: row[amountAt]
      });
    }
  });

  index.imported = indexImportedRows(imported);
  return index;
}

/**
 * The same identity, for a caller that needs identity and nothing else.
 *
 * `readExistingIndex_` builds three things out of thirteen columns of the whole
 * ledger, and `drainCashEntries_` consults exactly one of them, to ask whether
 * a uid is already there. On the sync that read is shared by every account and
 * pays for itself many times over. On the immediate cash path it is one entry
 * typed on a phone with somebody watching the button, and the widest read in
 * the request is being taken for a question one column answers.
 *
 * `getLastRow()` rather than `lastRecordRow_`, which is a second round trip
 * over the very column being fetched. It overstates the end of any tab carrying
 * an ARRAYFORMULA, and overstating it is harmless *here* — a scan for what is
 * present skips the blanks. It would not be harmless as an append position,
 * which is the rule written down elsewhere in this project and is not bending.
 *
 * Worth being plain about what this guard is worth on that path, because it is
 * not what stops a double add. A drained row carries a `processed` stamp and
 * the drain skips it; and `computeCashUid` draws a fresh sequence every time,
 * so an entry drained twice would not match itself here in any case. This is
 * the net under a *lost* sequence counter — see `computeCashUid` — and it costs
 * two round trips rather than three plus twelve columns nobody reads.
 */
function readUidIndex_(sheet) {
  var byUid = {};
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return byUid;

  var uids = sheet.getRange(2, colIndex_(TX_COLUMNS_CODE, 'uid'), lastRow - 1, 1).getValues();
  uids.forEach(function (row) {
    if (row[0] !== '' && row[0] !== null) byUid[String(row[0])] = true;
  });
  return byUid;
}

// ---------------------------------------------------------------------------
// pending
// ---------------------------------------------------------------------------

/**
 * `pending` is rewritten, not merged.
 *
 * A pending authorisation has no stable identity — its amount, date and
 * description can all change on the way to settling, and `entry_reference` is
 * booked-only, so at most banks there is literally nothing to match it
 * against. Trying to track one through settlement means guessing; rewriting
 * the tab means the sheet always shows exactly what the bank currently says
 * is outstanding, and nothing more.
 *
 * Rows belonging to an account we tried and did *not* reach this run are kept.
 * Dropping them would make a bank outage look like a bank clearing your holds.
 *
 * Rows belonging to an account the sync no longer covers are dropped. Nothing
 * will ever refresh them, so keeping them shows holds that a bank which has
 * since migrated, or an account you closed and unticked, will never settle.
 */
function rewritePending_(sheet, syncedAccountIds, refreshedAccountIds, rows) {
  var kept = readRecords_(sheet, PENDING_COLUMNS)
    .filter(function (record) {
      var id = String(record.account_id || '');
      return id && syncedAccountIds.indexOf(id) !== -1 && refreshedAccountIds.indexOf(id) === -1;
    })
    .map(function (record) { return toRow_(PENDING_COLUMNS, record); });

  clearDataRows_(sheet, 1, PENDING_COLUMNS.length);
  appendRows_(sheet, 1, kept.concat(rows));
  return kept.length + rows.length;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function reportMappingProblems_(account, mapped) {
  if (mapped.skipped.length) {
    logAnomaly_(ANOMALY_KIND.UNPARSEABLE_AMOUNT, account.uid,
      mapped.skipped.length + ' transaction(s) had no readable amount and were not written.',
      mapped.skipped.slice(0, 20));
  }
  if (mapped.missingIndicator) {
    // Worth knowing per provider: without an indicator we are trusting the
    // sign the amount arrived with, which the spec does not promise.
    logAnomaly_(ANOMALY_KIND.UNMAPPED_COLUMN, account.uid,
      mapped.missingIndicator + ' transaction(s) had no credit_debit_indicator; ' +
      'the sign of the amount was used as-is.', '');
  }
}

function reportConflicts_(account, conflicts) {
  conflicts.forEach(function (conflict) {
    logAnomaly_(ANOMALY_KIND.DUP_ENTRY_REF, account.uid,
      'entry_reference "' + conflict.record.entry_reference + '" came back with a different ' +
      'amount or date. Held row: ' + amountKey(conflict.previous.amount) + ' on ' +
      dateKey(conflict.previous.booking_date) + '; now: ' + amountKey(conflict.record.amount) +
      ' on ' + dateKey(conflict.record.booking_date) + '. Not written — history is append-only.',
      conflict.record);
  });
}

/**
 * One row per run in `_runs`.
 *
 * This is the tab phase 8's monitoring reads, and the reason it exists is
 * failure mode four: a run that completes, reports success, and fetched
 * nothing. That is invisible unless the count of what it fetched is written
 * down somewhere every single time.
 */
function recordRun_(summary, config) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.RUNS);
  if (!sheet) return;

  appendRows_(sheet, 1, [toRow_(RUN_COLUMNS, {
    run_id: summary.runId,
    started_at: summary.started,
    duration_ms: summary.durationMs,
    trigger: summary.trigger,
    accounts_attempted: summary.attempted,
    accounts_ok: summary.ok,
    rows_fetched: summary.fetched,
    rows_inserted: summary.inserted,
    rows_duplicate: summary.duplicate,
    result: summary.result,
    message: String(summary.message).slice(0, 1000)
  })]);

  trimToLastRows_(sheet, 1, RUN_COLUMNS.length, configNumber_(config, 'runs_to_keep'));
}

// ---------------------------------------------------------------------------
// The daily call budget
// ---------------------------------------------------------------------------

/**
 * How many API calls this account has cost today.
 *
 * A full sync of one account is three calls — balances, booked, pending —
 * against a typical cap of four. That leaves exactly one spare, so a single
 * "Sync now" after the nightly run is enough to trip a limit whose penalty is
 * measured in hours. Counting is cheaper than explaining why the sheet stopped
 * updating until tomorrow afternoon.
 *
 * Kept in Script Properties rather than a tab: it is machinery with a one-day
 * lifespan, and nothing about it is worth a row you would have to look at.
 */
/**
 * How many calls an account gets today.
 *
 * The cap exists to avoid a *real bank's* rate-limit penalty, which is
 * measured in hours. Sandbox is a simulator: there is no ASPSP behind it to
 * offend and nothing to be locked out of, so applying the same budget there
 * throttles the one environment where you are deliberately syncing over and
 * over to see whether something works. That is friction bought with no safety.
 */
function accountCallAllowance_(config) {
  if (ebEnvironment_() === EB_ENV.SANDBOX) return Infinity;
  return configNumber_(config, 'max_calls_per_account_per_day');
}

function callsUsedToday_(accountUid) {
  var budget = readCallBudget_();
  return budget.counts[accountUid] || 0;
}

function recordCalls_(accountUid, calls) {
  if (!calls) return;
  var budget = readCallBudget_();
  budget.counts[accountUid] = (budget.counts[accountUid] || 0) + calls;
  PropertiesService.getScriptProperties()
    .setProperty(SYNC_PROP.CALL_BUDGET, JSON.stringify(budget));
}

function readCallBudget_() {
  var today = dateKey(new Date());
  var raw = PropertiesService.getScriptProperties().getProperty(SYNC_PROP.CALL_BUDGET);
  var parsed = raw ? safeJsonParse(raw) : null;

  if (!parsed || parsed.date !== today) return { date: today, counts: {} };
  return { date: parsed.date, counts: parsed.counts || {} };
}
