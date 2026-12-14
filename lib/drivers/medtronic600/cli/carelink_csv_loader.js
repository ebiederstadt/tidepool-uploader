#!/usr/bin/env node

/*
 * Upload a Medtronic CareLink CSV export (e.g. MiniMed 780G + Guardian 4) to
 * Tidepool.
 *
 * Usage:
 *   node -r @babel/register lib/drivers/medtronic600/cli/carelink_csv_loader.js \
 *     -f export.csv -t America/Edmonton --dry-run records.json
 *
 *   TIDEPOOL_PASSWORD=... node -r @babel/register \
 *     lib/drivers/medtronic600/cli/carelink_csv_loader.js \
 *     -f export.csv -t America/Edmonton -u me@example.com
 *
 * Instead of a username and password, an existing Tidepool session token can
 * be passed in TIDEPOOL_SESSION_TOKEN, with the user id in TIDEPOOL_USER_ID.
 * See carelink_upload.py in the repository root, which does this.
 *
 * Set API_HOST/UPLOAD_URL/DATA_URL to target a non-production environment.
 */

import program from 'commander';
import fs from 'fs';

import driverManager from '../../../driverManager';
import carelinkCsvDriver, { parseCsv, buildRecords, summarize } from '../carelinkCsvDriver';
import api from '../../../core/api';
import config from '../../../../.config';
import pkg from '../../../../package.json';
import builder from '../../../objectBuilder';

const intro = 'CareLink CSV CLI:';

function printReport(result) {
  console.log(intro, `Device: ${result.deviceInfo.deviceName} (${result.deviceInfo.deviceId})`);
  console.log(intro, 'Records:', JSON.stringify(summarize(result.records), null, 2));
  if (Object.keys(result.stats.skipped).length > 0) {
    console.log(intro, 'Not uploaded:', JSON.stringify(result.stats.skipped, null, 2));
  }
  if (result.stats.autoInsulinDailyTotals.length > 0) {
    console.log(intro, 'Note: SmartGuard auto basal is only available as daily totals in the CSV and is not uploaded:');
    result.stats.autoInsulinDailyTotals.forEach(({ date, units }) => console.log(`    ${date}: ${units} U`));
  }
  result.stats.warnings.forEach((w) => console.log(intro, 'WARNING:', w));
}

function dryRun(text, opts) {
  const result = buildRecords(parseCsv(text), {
    builder: builder(),
    timezone: opts.timezone,
    skipBasal: opts.skipBasal,
  });
  printReport(result);
  if (typeof opts.dryRun === 'string') {
    fs.writeFileSync(opts.dryRun, JSON.stringify(result.records, null, 2));
    console.log(intro, `Wrote ${result.records.length} records to ${opts.dryRun}`);
  }
}

function upload(text, opts, userid) {
  const drivers = { CareLinkCSV: carelinkCsvDriver };
  const cfg = {
    CareLinkCSV: {
      filename: opts.file,
      filedata: text,
      timezone: opts.timezone,
      skipBasal: opts.skipBasal,
      version: `${pkg.name} ${pkg.version}`,
      groupId: userid,
      builder: builder(),
      api,
    },
  };

  driverManager(drivers, cfg).process('CareLinkCSV', (err, result) => {
    if (err) {
      console.log(intro, 'Error uploading CareLink data:', err);
      process.exit(1);
    }
    printReport(result);
    console.log(intro, `All good! Uploaded ${result.post_records.length} records - check in Tidepool :)`);
    process.exit(0);
  });
}

function createApi(cb) {
  api.create({
    apiUrl: config.API_HOST,
    uploadUrl: config.UPLOAD_URL,
    dataUrl: config.DATA_URL,
    version: 'uploader node CLI tool - CareLink CSV',
  });
  api.init(cb);
}

function login(username, password, cb) {
  createApi(() => api.user.login({ username, password }, cb));
}

// Use an existing session token (the Uploader app does the same with the
// token from its Keycloak login)
function loginWithToken(userid, token, cb) {
  createApi(() => api.user.saveSession(userid, token, { noRefresh: true }, (err) => {
    cb(err, { userid });
  }));
}

program
  .version('0.0.1')
  .option('-f, --file <path>', 'CareLink CSV export')
  .option('-t, --timezone <tz>', 'named timezone the pump clock was set to, e.g. Europe/Amsterdam',
    Intl.DateTimeFormat().resolvedOptions().timeZone)
  .option('-u, --username <user>', 'Tidepool username (email)')
  .option('-p, --password <pw>', 'Tidepool password (or set TIDEPOOL_PASSWORD)')
  .option('--skip-basal', 'do not upload the programmed basal pattern')
  .option('--dry-run [output]', 'only convert, optionally writing the records as JSON to [output]')
  .parse(process.argv);

if (!program.file) {
  program.help();
}
if (!fs.existsSync(program.file)) {
  console.log(`${intro} CSV file at ${program.file} not found`);
  process.exit(1);
}

const text = fs.readFileSync(program.file, 'utf8');
console.log(intro, 'Using timezone', program.timezone, `(API: ${config.API_HOST})`);

if (program.dryRun) {
  try {
    dryRun(text, program);
  } catch (err) {
    console.log(intro, 'Error:', err.message);
    process.exit(1);
  }
  process.exit(0);
}

const onLogin = (err, data) => {
  if (err) {
    console.log(intro, 'Failed authentication!', err);
    process.exit(1);
  }
  console.log(intro, 'Uploading for user', data.userid);
  upload(text, program, data.userid);
};

const token = process.env.TIDEPOOL_SESSION_TOKEN;
const password = program.password || process.env.TIDEPOOL_PASSWORD;
if (token) {
  if (!process.env.TIDEPOOL_USER_ID) {
    console.log(intro, 'TIDEPOOL_USER_ID is required with TIDEPOOL_SESSION_TOKEN');
    process.exit(1);
  }
  loginWithToken(process.env.TIDEPOOL_USER_ID, token, onLogin);
} else if (program.username && password) {
  login(program.username, password, onLogin);
} else {
  console.log(intro, 'Username and password (-p or TIDEPOOL_PASSWORD), or TIDEPOOL_SESSION_TOKEN, are required to upload; use --dry-run to only convert');
  process.exit(1);
}
