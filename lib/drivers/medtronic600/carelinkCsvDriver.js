/*
 * == BSD2 LICENSE ==
 * Copyright (c) 2026, Tidepool Project
 *
 * This program is free software; you can redistribute it and/or modify it under
 * the terms of the associated License, which is identical to the BSD 2-Clause
 * License as published by the Open Source Initiative at opensource.org.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the License for more details.
 *
 * You should have received a copy of the License along with this program; if
 * not, you can obtain one from Tidepool Project at tidepool.org.
 * == BSD2 LICENSE ==
 */

/*
 * Driver for CSV exports from Medtronic CareLink (MiniMed 7xx pumps with a
 * Guardian sensor, e.g. the MiniMed 780G).
 *
 * The export consists of a short preamble followed by one or more sections.
 * Each section starts with a line like
 *
 *   -------,MiniMed 780G MMT-1885,Pump,NG1234567H,-------
 *
 * followed by a header line (starting with "Index") and the data rows, newest
 * first. Sections seen so far are "Pump", "Pump ... Aggregated Auto Insulin
 * Data" and "Sensor".
 *
 * Note that the export does not contain the SmartGuard auto basal (micro bolus)
 * deliveries, only a daily total ("Aggregated Auto Insulin Data"). The
 * "Basal Rate" rows are the programmed (manual mode) basal pattern.
 */

import _ from 'lodash';
import csv from 'babyparse';
import sundial from 'sundial';

import TZOUtil from '../../TimezoneOffsetUtil.js';
import annotate from '../../eventAnnotations.js';

const isBrowser = typeof window !== 'undefined';
// eslint-disable-next-line no-console
const debug = isBrowser ? require('bows')('CareLinkCsvDriver') : console.log;

const DATE_FORMATS = ['YYYY/MM/DD HH:mm:ss', 'YYYY-MM-DD HH:mm:ss'];

// Guardian sensor display range
const SG_LIMITS = {
  'mg/dL': { low: 40, high: 400, below: 39, above: 401 },
  'mmol/L': { low: 2.2, high: 22.2, below: 2.1, above: 22.3 },
};

const MAX_BASAL_DURATION = 7 * sundial.DAY_TO_MSEC; // platform limit
const WIZARD_BOLUS_WINDOW = 5 * sundial.MIN_TO_MSEC;
const SMBG_DEDUP_WINDOW = 5 * sundial.MIN_TO_MSEC;

// Pump alerts that map onto Tidepool alarm types. Alerts that are not listed
// (sensor/CGM alerts, reminders, ...) are not uploaded.
const ALARM_TYPES = [
  [/INSULIN FLOW BLOCKED|OCCLUSION/, 'occlusion'],
  [/RESERVOIR ESTIMATE 0|EMPTY RESERVOIR/, 'no_insulin'],
  [/^(LOW )?RESERVOIR$/, 'low_insulin'],
  [/DELIVERY STOPPED|INSERT BATTERY|BATTERY FAILED|BATTERY DEPLETED/, 'no_power'],
  [/LOW BATTERY PUMP|REPLACE BATTERY/, 'low_power'],
  [/SMARTGUARD EXIT/, 'auto_off'],
];

const RESUME_VALUES = /NORMAL_PUMPING|RESUME/;

/*
 * Turn a header like "BG Reading (mmol/L)" into "BG Reading" and remember the
 * unit separately.
 */
function splitHeader(header) {
  const match = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(header.trim());
  if (match) {
    return { name: match[1], unit: match[2] };
  }
  return { name: header.trim(), unit: null };
}

function toNumber(value) {
  if (value == null) {
    return null;
  }
  const str = String(value).trim();
  if (str === '') {
    return null;
  }
  const num = Number(str.replace(',', '.'));
  if (Number.isNaN(num)) {
    throw new Error(`Could not parse number "${value}"`);
  }
  return num;
}

function toDuration(value) {
  // h:mm:ss
  if (value == null || String(value).trim() === '') {
    return null;
  }
  const parts = String(value).trim().split(':').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`Could not parse duration "${value}"`);
  }
  return ((parts[0] * 3600) + (parts[1] * 60) + parts[2]) * sundial.SEC_TO_MSEC;
}

function parseDate(date, time) {
  const str = `${date} ${time}`;
  const format = _.find(DATE_FORMATS, (fmt) => sundial.isValidDateForMask(str, fmt));
  if (!format) {
    throw new Error(`Unsupported date/time format "${str}", expected YYYY/MM/DD HH:mm:ss`);
  }
  return sundial.parseFromFormat(str, format);
}

function deviceModelFromName(name) {
  const match = /MMT-\d+/.exec(name || '');
  return match ? match[0] : (name || 'unknown').replace(/\s+/g, '');
}

/*
 * Parse the CSV text into sections of rows. Each row is an object keyed by
 * header name without units, plus `jsDate` and `index`.
 */
export function parseCsv(text) {
  const parsed = csv.parse(text.replace(/^﻿/, ''), {});
  const result = {
    preamble: [],
    sections: [],
    bgUnits: null,
    timeChanges: 0,
  };

  let section = null;
  let headers = null;

  parsed.data.forEach((line) => {
    const first = (line[0] || '').trim();

    if (first.startsWith('-------')) {
      section = {
        deviceName: (line[1] || '').trim(),
        kind: (line[2] || '').trim(),
        serialNumber: (line[3] || '').trim(),
        label: (line[4] || '').replace(/-/g, '').trim(),
        rows: [],
      };
      result.sections.push(section);
      headers = null;
      return;
    }

    if (section == null) {
      result.preamble.push(line);
      return;
    }

    if (first === 'Index') {
      headers = line.map(splitHeader);
      headers.forEach(({ name, unit }) => {
        if ((name === 'Sensor Glucose' || name === 'BG Reading') && unit) {
          if (result.bgUnits && result.bgUnits !== unit) {
            throw new Error(`Inconsistent glucose units: ${result.bgUnits} and ${unit}`);
          }
          result.bgUnits = unit;
        }
      });
      return;
    }

    if (headers == null || first === '' || line.length < 3) {
      return;
    }

    const row = {};
    headers.forEach(({ name }, i) => {
      const value = line[i] == null ? '' : String(line[i]).trim();
      if (value !== '') {
        row[name] = value;
      }
    });
    row.index = Math.round(toNumber(row.Index));
    row.jsDate = parseDate(row.Date, row.Time);
    if (row['New Device Time']) {
      result.timeChanges += 1;
    }
    section.rows.push(row);
  });

  if (result.bgUnits == null) {
    throw new Error('Could not determine glucose units from the CSV headers');
  }
  if (result.bgUnits !== 'mmol/L' && result.bgUnits !== 'mg/dL') {
    throw new Error(`Unsupported glucose units "${result.bgUnits}"`);
  }

  return result;
}

// rows are listed newest first; sort chronologically, keeping the original
// order (by index) for rows with the same timestamp
function chronological(rows) {
  return _.sortBy(rows, [(row) => row.jsDate.valueOf(), (row) => -row.index]);
}

/*
 * Build Tidepool records from a parsed CSV.
 *
 * options:
 *   builder   - objectBuilder instance
 *   timezone  - named timezone the pump clock was set to
 *   skipBasal - don't upload the programmed basal pattern
 */
export function buildRecords(parsed, options) {
  const { builder, timezone } = options;
  const units = parsed.bgUnits;
  const stats = {
    warnings: [],
    skipped: {},
    autoInsulinDailyTotals: [],
  };
  const skip = (what) => { stats.skipped[what] = (stats.skipped[what] || 0) + 1; };
  const warn = (msg) => stats.warnings.push(msg);

  const pumpSection = _.find(parsed.sections, (s) => s.kind === 'Pump' && s.label === '');
  const aggregateSection = _.find(parsed.sections, (s) => s.kind === 'Pump' && /Aggregated/i.test(s.label));
  const sensorSection = _.find(parsed.sections, (s) => s.kind === 'Sensor');

  if (pumpSection == null && sensorSection == null) {
    throw new Error('No Pump or Sensor section found in CSV. Is this a CareLink export?');
  }

  const anySection = pumpSection || sensorSection;
  const deviceInfo = {
    deviceName: anySection.deviceName,
    model: deviceModelFromName(anySection.deviceName),
    serialNumber: anySection.serialNumber,
  };
  deviceInfo.deviceId = `${deviceInfo.model}:${deviceInfo.serialNumber}`;

  _.each(parsed.sections, (s) => {
    if (s.serialNumber !== deviceInfo.serialNumber) {
      throw new Error(`CSV contains data from more than one device (${deviceInfo.serialNumber}, ${s.serialNumber}); not supported`);
    }
  });

  if (parsed.timeChanges > 0) {
    warn(`${parsed.timeChanges} pump clock change(s) found; all times are interpreted in ${timezone} and records around the change may be offset`);
  }

  const pumpRows = chronological(pumpSection ? pumpSection.rows : []);
  const sensorRows = chronological(sensorSection ? sensorSection.rows : []);
  const allRows = pumpRows.concat(sensorRows);

  if (allRows.length === 0) {
    throw new Error('No data rows found in CSV');
  }

  const dataEnd = _.maxBy(allRows, (row) => row.jsDate.valueOf()).jsDate;
  const records = [];

  const tzoUtil = new TZOUtil(timezone, sundial.applyTimezone(dataEnd, timezone).toISOString(), []);
  builder.setDefaults({ deviceId: deviceInfo.deviceId });

  const addTime = (rec, row) => {
    rec.with_deviceTime(sundial.formatDeviceTime(row.jsDate)).set('index', row.index);
    tzoUtil.fillInUTCInfo(rec, row.jsDate);
    return rec;
  };

  // ----- CGM -----
  const limits = SG_LIMITS[units];
  sensorRows.forEach((row) => {
    let value = toNumber(row['Sensor Glucose']);
    if (value == null) {
      return;
    }
    let annotation = null;
    if (value < limits.low) {
      value = limits.below;
      annotation = { code: 'bg/out-of-range', value: 'low', threshold: limits.low };
    } else if (value > limits.high) {
      value = limits.above;
      annotation = { code: 'bg/out-of-range', value: 'high', threshold: limits.high };
    }
    const cbg = builder.makeCBG()
      .with_value(value)
      .with_units(units)
      .with_sampleInterval(5 * sundial.MIN_TO_MSEC);
    if (annotation) {
      annotate.annotateEvent(cbg, annotation);
    }
    records.push(addTime(cbg, row).done());
  });

  // ----- Fingerstick BGs and calibrations -----
  const smbgs = [];
  pumpRows.forEach((row) => {
    const value = toNumber(row['BG Reading']);
    if (value == null) {
      return;
    }
    const duplicate = _.find(smbgs, (other) => other.value === value &&
      Math.abs(other.jsDate - row.jsDate) <= SMBG_DEDUP_WINDOW);
    if (duplicate) {
      skip('duplicate BG reading');
      return;
    }
    smbgs.push({ value, jsDate: row.jsDate });

    const smbg = builder.makeSMBG()
      .with_value(value)
      .with_units(units)
      .with_payload({ bgSource: row['BG Source'] });
    if (/ENTERED|CALIB|MANUAL/.test(row['BG Source'] || '')) {
      smbg.with_subType('manual');
    }
    records.push(addTime(smbg, row).done());
  });

  pumpRows.forEach((row) => {
    const value = toNumber(row['Sensor Calibration BG']);
    if (value == null) {
      return;
    }
    const calibration = builder.makeDeviceEventCalibration()
      .with_value(value)
      .with_units(units);
    records.push(addTime(calibration, row).done());
  });

  // ----- Boluses and bolus wizard -----
  // Each bolus appears twice: once when programmed (no delivered amount yet)
  // and once when completed. The Tidepool record is timestamped at the start.
  // A cancelled bolus has an extra row with only the cancellation reason.
  const pending = {};
  const cancellations = {};
  const boluses = [];
  pumpRows.forEach((row) => {
    if (!row['Bolus Type']) {
      return;
    }
    const key = `${row['Bolus Number'] || ''}|${row['Bolus Type']}`;
    const delivered = toNumber(row['Bolus Volume Delivered']);
    if (delivered == null && row['Bolus Volume Selected'] == null) {
      cancellations[key] = row['Bolus Cancellation Reason'];
      return;
    }
    if (delivered == null) {
      pending[key] = row;
      delete cancellations[key];
      return;
    }
    const start = pending[key] || row;
    delete pending[key];
    boluses.push({
      type: row['Bolus Type'],
      number: row['Bolus Number'],
      source: row['Bolus Source'] || start['Bolus Source'],
      start,
      programmed: toNumber(row['Bolus Volume Selected']),
      delivered,
      duration: toDuration(row['Bolus Duration']),
      programmedDuration: toDuration(start['Bolus Duration']),
      cancellationReason: row['Bolus Cancellation Reason'] || cancellations[key],
    });
    delete cancellations[key];
  });
  _.each(pending, (row) => {
    warn(`Bolus #${row['Bolus Number']} at ${row.Date} ${row.Time} was programmed but has no delivery record; skipped`);
    skip('bolus without delivery record');
  });

  // Combine the two halves of dual wave boluses
  const bolusGroups = [];
  boluses.forEach((bolus) => {
    if (/^Dual/i.test(bolus.type)) {
      const other = _.find(bolusGroups, (g) => g.dual && g.number === bolus.number &&
        Math.abs(g.start.jsDate - bolus.start.jsDate) <= WIZARD_BOLUS_WINDOW &&
        !g.parts[/normal/i.test(bolus.type) ? 'normal' : 'square']);
      if (other) {
        other.parts[/normal/i.test(bolus.type) ? 'normal' : 'square'] = bolus;
        if (bolus.start.jsDate < other.start.jsDate) {
          other.start = bolus.start;
        }
        return;
      }
      bolusGroups.push({
        dual: true,
        number: bolus.number,
        start: bolus.start,
        source: bolus.source,
        cancellationReason: bolus.cancellationReason,
        parts: { [/normal/i.test(bolus.type) ? 'normal' : 'square']: bolus },
      });
      return;
    }
    bolusGroups.push({
      dual: false,
      number: bolus.number,
      start: bolus.start,
      source: bolus.source,
      cancellationReason: bolus.cancellationReason,
      bolus,
    });
  });

  const makeBolus = (group) => {
    let rec;
    if (group.dual) {
      const { normal, square } = group.parts;
      if (normal && square) {
        rec = builder.makeDualBolus()
          .with_normal(normal.delivered)
          .with_extended(square.delivered)
          .with_duration(square.duration || 0);
        if (normal.programmed !== normal.delivered) {
          rec.with_expectedNormal(normal.programmed);
        }
        if (square.programmed !== square.delivered) {
          rec.with_expectedExtended(square.programmed);
          if (square.programmedDuration != null) {
            rec.with_expectedDuration(square.programmedDuration);
          }
        }
      } else if (normal) {
        warn(`Dual bolus #${group.number} has no square part; uploaded as normal bolus`);
        rec = builder.makeNormalBolus().with_normal(normal.delivered);
        if (normal.programmed !== normal.delivered) {
          rec.with_expectedNormal(normal.programmed);
        }
      } else {
        warn(`Dual bolus #${group.number} has no normal part; uploaded as square bolus`);
        rec = builder.makeSquareBolus()
          .with_extended(square.delivered)
          .with_duration(square.duration || 0);
      }
    } else if (/^Square/i.test(group.bolus.type)) {
      const { bolus } = group;
      rec = builder.makeSquareBolus()
        .with_extended(bolus.delivered)
        .with_duration(bolus.duration || 0);
      if (bolus.programmed !== bolus.delivered) {
        rec.with_expectedExtended(bolus.programmed);
        if (bolus.programmedDuration != null) {
          rec.with_expectedDuration(bolus.programmedDuration);
        }
      }
    } else if (/^Normal/i.test(group.bolus.type)) {
      const { bolus } = group;
      rec = /AUTO|MICRO/.test(bolus.source || '') ?
        builder.makeAutomatedBolus() : builder.makeNormalBolus();
      rec.with_normal(bolus.delivered);
      if (bolus.programmed !== bolus.delivered) {
        rec.with_expectedNormal(bolus.programmed);
      }
    } else {
      warn(`Unknown bolus type "${group.bolus.type}" at ${group.start.Date} ${group.start.Time}; skipped`);
      skip('unknown bolus type');
      return null;
    }
    rec.with_payload(_.pickBy({
      bolusNumber: group.number,
      bolusSource: group.source,
      cancellationReason: group.cancellationReason,
    }));
    return addTime(rec, group.start);
  };

  const wizardRows = pumpRows.filter((row) => row['BWZ Estimate'] != null);
  const linked = new Set();
  const wizardForGroup = new Map();
  wizardRows.forEach((row) => {
    if (row['BWZ Status'] && row['BWZ Status'] !== 'Delivered') {
      skip(`bolus wizard "${row['BWZ Status']}"`);
      return;
    }
    const candidates = bolusGroups.filter((g) => !linked.has(g) &&
      g.start.jsDate - row.jsDate >= -5000 &&
      g.start.jsDate - row.jsDate <= WIZARD_BOLUS_WINDOW);
    const group = _.minBy(candidates, (g) => Math.abs(g.start.jsDate - row.jsDate));
    if (!group) {
      skip('bolus wizard without bolus');
      return;
    }
    linked.add(group);
    wizardForGroup.set(group, row);
  });

  bolusGroups.forEach((group) => {
    const bolusBuilder = makeBolus(group);
    if (bolusBuilder == null) {
      return;
    }
    const bolus = bolusBuilder.done();
    const row = wizardForGroup.get(group);
    if (!row) {
      records.push(bolus);
      return;
    }

    const wizardBolus = _.omit(bolus, 'index');
    const wizard = builder.makeWizard()
      .with_recommended(_.pickBy({
        carb: toNumber(row['BWZ Food Estimate']),
        correction: toNumber(row['BWZ Correction Estimate']),
        net: toNumber(row['BWZ Estimate']),
      }, (v) => v != null))
      .with_bolus(wizardBolus)
      .with_units(units)
      .with_carbUnits('grams');

    const carbInput = toNumber(row['BWZ Carb Input']);
    if (carbInput != null) {
      wizard.with_carbInput(carbInput);
    }
    const bgInput = toNumber(row['BWZ BG/SG Input']);
    if (bgInput != null && bgInput > 0) {
      wizard.with_bgInput(bgInput);
    }
    const iob = toNumber(row['BWZ Active Insulin']);
    if (iob != null) {
      wizard.with_insulinOnBoard(iob);
    }
    const carbRatio = toNumber(row['BWZ Carb Ratio']);
    if (carbRatio != null) {
      wizard.with_insulinCarbRatio(carbRatio);
    }
    const isf = toNumber(row['BWZ Insulin Sensitivity']);
    if (isf != null) {
      wizard.with_insulinSensitivity(isf);
    }
    const low = toNumber(row['BWZ Target Low BG']);
    const high = toNumber(row['BWZ Target High BG']);
    if (low != null && high != null) {
      wizard.with_bgTarget({ low, high });
    } else {
      // SmartGuard uses its own target
      annotate.annotateEvent(wizard, 'wizard/target-automated');
    }
    records.push(addTime(wizard, row).done());
  });

  // ----- Reservoir changes and primes -----
  pumpRows.forEach((row) => {
    if (row.Rewind) {
      records.push(addTime(builder.makeDeviceEventReservoirChange(), row).done());
    }
    if (row['Prime Type']) {
      const volume = toNumber(row['Prime Volume Delivered']);
      if (!volume) {
        // the pump logs a zero fill when the user skips the prime
        skip('zero volume prime');
        return;
      }
      const prime = builder.makeDeviceEventPrime()
        .with_primeTarget(/tubing/i.test(row['Prime Type']) ? 'tubing' : 'cannula')
        .with_volume(volume);
      records.push(addTime(prime, row).done());
    }
  });

  // ----- Alarms -----
  pumpRows.forEach((row) => {
    if (!row.Alert) {
      return;
    }
    const [name, sound] = row.Alert.split(/:\s*/);
    const match = _.find(ALARM_TYPES, ([regex]) => regex.test(name));
    if (!match) {
      skip(`alert "${name}"`);
      return;
    }
    const alarm = builder.makeDeviceEventAlarm()
      .with_alarmType(match[1])
      .with_payload(_.pickBy({ alert: name, sound }));
    records.push(addTime(alarm, row).done());
  });

  // ----- Suspends and basal -----
  // Walk through the pump history keeping track of the programmed basal rate,
  // any temp basal and whether delivery is suspended, emitting a segment on
  // every change.
  //
  // The "Basal Rate" column is ambiguous: while suspended the pump logs 0 U/h,
  // and while a temp basal runs it logs both the scheduled rate and the
  // resulting temp rate (e.g. 0.9 and 0.45 for a 50% temp basal at 0.9 U/h).
  // Temp basals end after their programmed duration.
  const segments = [];
  const suspensions = [];
  let scheduledRate = null;
  let suspended = null;
  let temp = null;
  let current = null;

  const round = (value) => Math.round(value * 1000) / 1000;
  const tempRate = () => (temp.percent != null ? round(scheduledRate * temp.percent) : temp.rate);
  const sameRate = (a, b) => Math.abs(a - b) < 0.001;

  const deliveryState = () => {
    if (scheduledRate == null && !(temp && temp.percent == null)) {
      return null; // nothing known yet
    }
    let state = { kind: 'scheduled', rate: scheduledRate };
    if (temp) {
      state = {
        kind: 'temp',
        rate: tempRate(),
        percent: temp.percent,
        scheduledRate,
        tempIndex: temp.row.index,
        programmedDuration: temp.duration,
      };
    }
    if (suspended) {
      state = { kind: 'suspend', suppressed: state };
    }
    return state;
  };

  // at: the row (or { jsDate, index }) where the new state starts
  const setState = (at) => {
    const state = deliveryState();
    if (state == null || (current && _.isEqual(current.state, state))) {
      return;
    }
    if (current) {
      current.end = at.jsDate;
      segments.push(current);
    }
    current = { state, row: at };
  };

  const endTemp = () => {
    const at = { jsDate: temp.end, index: temp.row.index };
    temp = null;
    setState(at);
  };

  _.each(_.groupBy(pumpRows, (row) => row.jsDate.valueOf()), (rowsAtTime) => {
    if (temp && temp.end <= rowsAtTime[0].jsDate) {
      endTemp();
    }

    // handle suspend/resume before basal rate changes at the same time, as the
    // pump logs a 0 U/h rate while suspended
    rowsAtTime.forEach((row) => {
      if (!row.Suspend) {
        return;
      }
      if (RESUME_VALUES.test(row.Suspend)) {
        if (suspended) {
          suspended.resume = row;
          suspensions.push(suspended);
          suspended = null;
        }
      } else if (!suspended) {
        suspended = { row, reason: row.Suspend };
      }
      setState(row);
    });

    rowsAtTime.forEach((row) => {
      const amount = toNumber(row['Temp Basal Amount']);
      if (amount == null) {
        return;
      }
      const duration = toDuration(row['Temp Basal Duration']);
      const type = row['Temp Basal Type'] || '';
      if (duration == null || !/^(Percent|Rate|Insulin Rate)$/i.test(type)) {
        warn(`Unsupported temp basal "${amount} ${type} ${row['Temp Basal Duration']}" at ${row.Date} ${row.Time}; ignored`);
        skip('unsupported temp basal');
        return;
      }
      temp = {
        row,
        duration,
        end: new Date(row.jsDate.valueOf() + duration),
        percent: /percent/i.test(type) ? amount / 100 : null,
        rate: /percent/i.test(type) ? null : amount,
      };
      setState(row);
    });

    const rateRows = rowsAtTime.filter((row) => {
      const rate = toNumber(row['Basal Rate']);
      return rate != null && !(suspended && rate === 0);
    });
    const isTempRate = (rate) => {
      if (!temp) {
        return false;
      }
      if (temp.percent == null) {
        return sameRate(rate, temp.rate);
      }
      if (scheduledRate != null && !sameRate(rate, scheduledRate) &&
        sameRate(rate, scheduledRate * temp.percent)) {
        return true;
      }
      // logged next to the new scheduled rate at a schedule change
      return rateRows.some((other) => {
        const otherRate = toNumber(other['Basal Rate']);
        return !sameRate(otherRate, rate) && sameRate(otherRate * temp.percent, rate);
      });
    };
    rateRows.forEach((row) => {
      const rate = toNumber(row['Basal Rate']);
      if (isTempRate(rate)) {
        return;
      }
      scheduledRate = rate;
      setState(row);
    });
  });
  if (temp && temp.end <= dataEnd) {
    endTemp();
  }
  if (current) {
    current.end = dataEnd;
    current.open = true;
    segments.push(current);
  }
  if (suspended) {
    suspensions.push(suspended);
  }

  suspensions.forEach(({ row, reason, resume }) => {
    const end = resume ? resume.jsDate : dataEnd;
    const glucoseSuspend = /LOW|PREDICT|THRESHOLD|PLGM/.test(reason);
    const event = builder.makeDeviceEventSuspendResume()
      .with_reason({
        suspended: /USER/.test(reason) ? 'manual' : 'automatic',
        resumed: glucoseSuspend ? 'automatic' : 'manual',
      })
      .with_duration(end - row.jsDate)
      .with_payload({
        suspended: { cause: reason },
        resumed: { cause: resume ? resume.Suspend : 'not_resumed' },
      });
    if (!resume) {
      annotate.annotateEvent(event, 'status/incomplete-tuple');
    }
    records.push(addTime(event, row).done());
  });

  if (options.skipBasal) {
    skip('basal segments (--skip-basal)');
  } else {
    const suppressedFor = (state) => {
      if (state.kind === 'temp') {
        return _.pickBy({
          type: 'basal',
          deliveryType: 'temp',
          rate: state.rate,
          percent: state.percent,
          suppressed: state.scheduledRate == null ? null :
            { type: 'basal', deliveryType: 'scheduled', rate: state.scheduledRate },
        }, (v) => v != null);
      }
      return { type: 'basal', deliveryType: 'scheduled', rate: state.rate };
    };

    segments.forEach((segment) => {
      const { state } = segment;
      const duration = segment.end - segment.row.jsDate;
      if (duration <= 0) {
        return;
      }
      if (duration > MAX_BASAL_DURATION) {
        warn(`Basal segment at ${sundial.formatDeviceTime(segment.row.jsDate)} is longer than 7 days; skipped`);
        skip('basal segment too long');
        return;
      }
      let basal;
      if (state.kind === 'suspend') {
        basal = builder.makeSuspendBasal().with_duration(duration);
        if (state.suppressed.rate != null) {
          basal.with_suppressed(suppressedFor(state.suppressed));
        }
      } else if (state.kind === 'temp') {
        basal = builder.makeTempBasal()
          .with_rate(state.rate)
          .with_duration(duration)
          .with_payload({ programmedDuration: state.programmedDuration });
        if (state.percent != null) {
          basal.with_percent(state.percent);
        }
        if (state.scheduledRate != null) {
          basal.with_suppressed({ type: 'basal', deliveryType: 'scheduled', rate: state.scheduledRate });
        }
      } else {
        basal = builder.makeScheduledBasal()
          .with_rate(state.rate)
          .with_duration(duration);
      }
      if (segment.open) {
        annotate.annotateEvent(basal, 'basal/unknown-duration');
      }
      records.push(addTime(basal, segment.row).done());
    });
  }

  // ----- Daily auto insulin totals (not uploaded, no matching data type) -----
  if (aggregateSection) {
    chronological(aggregateSection.rows).forEach((row) => {
      const total = toNumber(row['Bolus Volume Delivered']);
      if (total != null) {
        stats.autoInsulinDailyTotals.push({ date: row.Date, units: total });
      }
    });
  }

  const sorted = _.sortBy(records, (rec) => rec.time);
  return {
    records: sorted,
    deviceInfo,
    timeProcessing: tzoUtil.type,
    stats,
  };
}

export function summarize(records) {
  return _.countBy(records, (rec) => (rec.subType ? `${rec.type}/${rec.subType}` :
    (rec.deliveryType ? `${rec.type}/${rec.deliveryType}` : rec.type)));
}

/*
 * Driver interface, used through driverManager
 */
export default function carelinkCsvDriver(config) {
  return {
    detect: (obj, cb) => cb(null, obj),

    setup: (deviceInfo, progress, cb) => {
      progress(100);
      cb(null, { devices: deviceInfo || {} });
    },

    connect: (progress, payload, cb) => {
      progress(100);
      cb(null, payload);
    },

    getConfigInfo: (progress, payload, cb) => {
      progress(100);
      cb(null, payload);
    },

    fetchData: (progress, payload, cb) => {
      try {
        let data = config.filedata;
        if (typeof data !== 'string') {
          data = new TextDecoder().decode(new Uint8Array(data));
        }
        payload.parsed = parseCsv(data);
      } catch (err) {
        return cb(err);
      }
      progress(100);
      return cb(null, payload);
    },

    processData: (progress, payload, cb) => {
      try {
        const result = buildRecords(payload.parsed, {
          builder: config.builder,
          timezone: config.timezone,
          skipBasal: config.skipBasal,
        });
        _.assign(payload, result);
      } catch (err) {
        return cb(err);
      }
      payload.stats.warnings.forEach((w) => debug('Warning:', w));
      progress(100);
      return cb(null, payload);
    },

    uploadData: (progress, payload, cb) => {
      progress(0);
      const { deviceInfo } = payload;
      const records = payload.records.map((rec) => _.omit(rec, 'index'));

      const sessionInfo = {
        deviceTags: records.some((rec) => rec.type === 'cbg') ? ['insulin-pump', 'cgm'] : ['insulin-pump'],
        deviceManufacturers: ['Medtronic'],
        deviceModel: deviceInfo.model,
        deviceSerialNumber: deviceInfo.serialNumber,
        deviceId: deviceInfo.deviceId,
        start: sundial.utcDateString(),
        timeProcessing: payload.timeProcessing,
        tzName: config.timezone,
        version: config.version,
        source: 'CareLink CSV',
      };

      config.api.upload.toPlatform(records, sessionInfo, progress, config.groupId, (err) => {
        progress(100);
        if (err) {
          return cb(err);
        }
        payload.post_records = records;
        return cb(null, payload);
      }, 'dataservices');
    },

    disconnect: (progress, payload, cb) => {
      progress(100);
      cb(null, payload);
    },

    cleanup: (progress, payload, cb) => {
      progress(100);
      cb(null, payload);
    },
  };
}
