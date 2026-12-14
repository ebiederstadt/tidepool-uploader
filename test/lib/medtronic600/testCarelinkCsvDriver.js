/* global describe, test, expect */

import _ from 'lodash';

import { parseCsv, buildRecords } from '../../../lib/drivers/medtronic600/carelinkCsvDriver';
import builder from '../../../lib/objectBuilder';

const COLUMNS = ['Index', 'Date', 'Time', 'New Device Time', 'BG Source', 'BG Reading (mmol/L)',
  'Linked BG Meter ID', 'Basal Rate (U/h)', 'Temp Basal Amount', 'Temp Basal Type',
  'Temp Basal Duration (h:mm:ss)', 'Bolus Type', 'Bolus Volume Selected (U)',
  'Bolus Volume Delivered (U)', 'Bolus Duration (h:mm:ss)', 'Prime Type',
  'Prime Volume Delivered (U)', 'Estimated Reservoir Volume after Fill (U)', 'Alert',
  'User Cleared Alerts', 'Suspend', 'Rewind', 'BWZ Estimate (U)', 'BWZ Target High BG (mmol/L)',
  'BWZ Target Low BG (mmol/L)', 'BWZ Carb Ratio (g/U)', 'BWZ Insulin Sensitivity (mmol/L/U)',
  'BWZ Carb Input (grams)', 'BWZ BG/SG Input (mmol/L)', 'BWZ Correction Estimate (U)',
  'BWZ Food Estimate (U)', 'BWZ Active Insulin (U)', 'BWZ Status', 'Sensor Calibration BG (mmol/L)',
  'Sensor Glucose (mmol/L)', 'ISIG Value', 'Event Marker', 'Bolus Number',
  'Bolus Cancellation Reason', 'BWZ Unabsorbed Insulin Total (U)', 'Final Bolus Estimate',
  'Scroll Step Size', 'Insulin Action Curve Time', 'Sensor Calibration Rejected Reason',
  'Preset Bolus', 'Bolus Source'];

const unit = (name) => COLUMNS.find((c) => c === name || c.startsWith(`${name} (`));

// rows are [date, time, {column: value}], given newest first like CareLink does
function section(header, rows, startIndex) {
  const lines = [header, COLUMNS.join(',')];
  rows.forEach(([date, time, values], i) => {
    const line = COLUMNS.map(() => '');
    line[0] = `${startIndex + i}.00000`;
    line[1] = date;
    line[2] = time;
    _.each(values, (v, k) => { line[COLUMNS.indexOf(unit(k))] = v.includes(',') ? `"${v}"` : v; });
    lines.push(line.join(','));
  });
  return lines.join('\n');
}

function makeCsv(pumpRows, sensorRows = []) {
  return [
    '﻿Last Name,First Name,Patient ID,System ID,Start Date,End Date,Device,MiniMed 780G MMT-1885',
    '"Doe","Jane","","","18/05/2025 12:00:00 AM","31/05/2025 12:00:00 AM","Serial Number",NG0000000H',
    '',
    section('-------,MiniMed 780G MMT-1885,Pump,NG0000000H,------- ', pumpRows, 0),
    '',
    section('-------,MiniMed 780G MMT-1885,Pump,NG0000000H,Aggregated Auto Insulin Data ', [
      ['2025/05/31', '00:00:00', { 'Bolus Type': 'Normal', 'Bolus Volume Selected': '20.5', 'Bolus Volume Delivered': '20.5', 'Bolus Source': 'CLOSED_LOOP_AUTO_INSULIN' }],
    ], 1000),
    '',
    section('-------,MiniMed 780G MMT-1885,Sensor,NG0000000H,------- ', sensorRows, 2000),
  ].join('\n');
}

function convert(csv, options = {}) {
  return buildRecords(parseCsv(csv), { builder: builder(), timezone: 'Europe/Amsterdam', ...options });
}

describe('carelinkCsvDriver', () => {
  test('parses device info, units and CGM values', () => {
    const result = convert(makeCsv([], [
      ['2025/05/31', '10:05:00', { 'Sensor Glucose': '6.20', 'ISIG Value': '30.1' }],
      ['2025/05/31', '10:00:00', { 'Sensor Glucose': '1.9' }],
      ['2025/05/31', '09:55:00', { 'ISIG Value': '30.1' }],
    ]));

    expect(result.deviceInfo.deviceId).toBe('MMT-1885:NG0000000H');
    const cbgs = result.records.filter((r) => r.type === 'cbg');
    expect(cbgs).toHaveLength(2);
    expect(cbgs[0]).toMatchObject({
      value: 2.1,
      units: 'mmol/L',
      deviceTime: '2025-05-31T10:00:00',
      time: '2025-05-31T08:00:00.000Z',
      timezoneOffset: 120,
      annotations: [{ code: 'bg/out-of-range', value: 'low', threshold: 2.2 }],
    });
    expect(cbgs[1].value).toBe(6.2);
    expect(result.stats.autoInsulinDailyTotals).toEqual([{ date: '2025/05/31', units: 20.5 }]);
  });

  test('pairs programmed and delivered bolus rows and links the wizard', () => {
    const result = convert(makeCsv([
      ['2025/05/31', '18:09:30', { 'Bolus Type': 'Normal', 'Bolus Volume Selected': '6.075', 'Bolus Volume Delivered': '5.5', 'Bolus Number': '152', 'Bolus Source': 'CLOSED_LOOP_BG_CORRECTION_AND_FOOD_BOLUS' }],
      ['2025/05/31', '18:09:03', { 'Bolus Type': 'Normal', 'Bolus Volume Selected': '6.075', 'Bolus Number': '152', 'Bolus Source': 'CLOSED_LOOP_BG_CORRECTION_AND_FOOD_BOLUS' }],
      ['2025/05/31', '18:09:03', {
        'BWZ Estimate': '6.075', 'BWZ Carb Ratio': '6.80', 'BWZ Carb Input': '40.00', 'BWZ BG/SG Input': '8.00', 'BWZ Correction Estimate': '0.2', 'BWZ Food Estimate': '5.875', 'BWZ Status': 'Delivered',
      }],
      ['2025/05/31', '12:00:00', { 'Bolus Type': 'Normal', 'Bolus Volume Selected': '1.0', 'Bolus Volume Delivered': '1.0', 'Bolus Number': '151', 'Bolus Source': 'MANUAL' }],
      ['2025/05/31', '11:59:50', { 'Bolus Type': 'Normal', 'Bolus Volume Selected': '1.0', 'Bolus Number': '151', 'Bolus Source': 'MANUAL' }],
    ]));

    const boluses = result.records.filter((r) => r.type === 'bolus');
    expect(boluses).toHaveLength(1);
    expect(boluses[0]).toMatchObject({ subType: 'normal', normal: 1, deviceTime: '2025-05-31T11:59:50' });

    const wizards = result.records.filter((r) => r.type === 'wizard');
    expect(wizards).toHaveLength(1);
    expect(wizards[0]).toMatchObject({
      deviceTime: '2025-05-31T18:09:03',
      recommended: { carb: 5.875, correction: 0.2, net: 6.075 },
      carbInput: 40,
      bgInput: 8,
      insulinCarbRatio: 6.8,
      units: 'mmol/L',
      annotations: [{ code: 'wizard/target-automated' }],
      bolus: {
        type: 'bolus', subType: 'normal', normal: 5.5, expectedNormal: 6.075, deviceTime: '2025-05-31T18:09:03',
      },
    });
    expect(wizards[0].bolus.index).toBeUndefined();
  });

  test('combines dual wave bolus parts', () => {
    const result = convert(makeCsv([
      ['2025/05/31', '13:00:05', { 'Bolus Type': 'Dual (square part)', 'Bolus Volume Selected': '2', 'Bolus Volume Delivered': '1.5', 'Bolus Duration': '0:45:00', 'Bolus Number': '7' }],
      ['2025/05/31', '12:00:10', { 'Bolus Type': 'Dual (normal part)', 'Bolus Volume Selected': '3', 'Bolus Volume Delivered': '3', 'Bolus Number': '7' }],
      ['2025/05/31', '12:00:00', { 'Bolus Type': 'Dual (square part)', 'Bolus Volume Selected': '2', 'Bolus Duration': '1:00:00', 'Bolus Number': '7' }],
      ['2025/05/31', '12:00:00', { 'Bolus Type': 'Dual (normal part)', 'Bolus Volume Selected': '3', 'Bolus Number': '7' }],
    ]));

    const boluses = result.records.filter((r) => r.type === 'bolus');
    expect(boluses).toHaveLength(1);
    expect(boluses[0]).toMatchObject({
      subType: 'dual/square',
      normal: 3,
      extended: 1.5,
      duration: 45 * 60 * 1000,
      expectedExtended: 2,
      expectedDuration: 60 * 60 * 1000,
      deviceTime: '2025-05-31T12:00:00',
    });
  });

  test('builds basal segments around a suspend for reservoir change', () => {
    const csv = makeCsv([
      ['2025/05/30', '12:00:00', { 'Basal Rate': '0.9' }],
      ['2025/05/30', '09:10:26', { 'Basal Rate': '1.2' }],
      ['2025/05/30', '09:10:26', { Suspend: 'NORMAL_PUMPING' }],
      ['2025/05/30', '09:10:26', { 'Prime Type': 'Cannula Fill', 'Prime Volume Delivered': '0.3' }],
      ['2025/05/30', '09:06:47', { 'Prime Type': 'Tubing Fill', 'Prime Volume Delivered': '6.9741' }],
      ['2025/05/30', '09:05:00', { 'Prime Type': 'Cannula Fill', 'Prime Volume Delivered': '0' }],
      ['2025/05/30', '09:04:20', { Rewind: 'Rewind', 'Basal Rate': '0' }],
      ['2025/05/30', '09:03:39', { 'Basal Rate': '0' }],
      ['2025/05/30', '09:03:39', { 'Basal Rate': '0', Suspend: 'NOTSEATED_SUSPEND' }],
      ['2025/05/30', '06:00:00', { 'Basal Rate': '1.2' }],
      ['2025/05/30', '06:00:00', { 'Basal Rate': '1.2' }],
    ], [
      ['2025/05/30', '13:00:00', { 'Sensor Glucose': '6.0' }],
    ]);

    const result = convert(csv);
    const basals = result.records.filter((r) => r.type === 'basal')
      .map((r) => _.pick(r, ['deviceTime', 'deliveryType', 'rate', 'duration', 'suppressed', 'annotations']));
    expect(basals).toEqual([
      { deviceTime: '2025-05-30T06:00:00', deliveryType: 'scheduled', rate: 1.2, duration: ((3 * 3600) + (3 * 60) + 39) * 1000 },
      {
        deviceTime: '2025-05-30T09:03:39',
        deliveryType: 'suspend',
        duration: ((6 * 60) + 47) * 1000,
        suppressed: { type: 'basal', deliveryType: 'scheduled', rate: 1.2 },
      },
      { deviceTime: '2025-05-30T09:10:26', deliveryType: 'scheduled', rate: 1.2, duration: ((2 * 3600) + (49 * 60) + 34) * 1000 },
      {
        deviceTime: '2025-05-30T12:00:00',
        deliveryType: 'scheduled',
        rate: 0.9,
        duration: 3600 * 1000,
        annotations: [{ code: 'basal/unknown-duration' }],
      },
    ]);

    const status = result.records.filter((r) => r.subType === 'status');
    expect(status).toHaveLength(1);
    expect(status[0]).toMatchObject({
      status: 'suspended',
      reason: { suspended: 'automatic', resumed: 'manual' },
      duration: ((6 * 60) + 47) * 1000,
    });

    expect(result.records.filter((r) => r.subType === 'reservoirChange')).toHaveLength(1);
    const primes = result.records.filter((r) => r.subType === 'prime');
    expect(primes.map((p) => [p.primeTarget, p.volume])).toEqual([['tubing', 6.9741], ['cannula', 0.3]]);

    expect(convert(csv, { skipBasal: true }).records.filter((r) => r.type === 'basal')).toHaveLength(0);
  });

  test('converts fingersticks, calibrations and pump alarms', () => {
    const result = convert(makeCsv([
      ['2025/05/27', '13:43:00', { 'Sensor Calibration BG': '13.00' }],
      ['2025/05/27', '13:42:11', { 'BG Source': 'BG_SENT_FOR_CALIB', 'BG Reading': '13.00' }],
      ['2025/05/27', '13:40:00', { 'BG Source': 'ENTERED_IN_BG_ENTRY', 'BG Reading': '13.00' }],
      ['2025/05/27', '13:13:00', { 'BG Source': 'ENTERED_IN_BG_ENTRY', 'BG Reading': '13.00' }],
      ['2025/05/27', '08:19:14', { Alert: 'RESERVOIR ESTIMATE 0 ALERT: tone' }],
      ['2025/05/27', '08:00:00', { Alert: 'URGENT LOW SENSOR GLUCOSE: siren' }],
    ]));

    const smbgs = result.records.filter((r) => r.type === 'smbg');
    expect(smbgs.map((r) => [r.deviceTime, r.value, r.subType])).toEqual([
      ['2025-05-27T13:13:00', 13, 'manual'],
      ['2025-05-27T13:40:00', 13, 'manual'],
    ]);
    expect(result.stats.skipped['duplicate BG reading']).toBe(1);

    expect(result.records.filter((r) => r.subType === 'calibration')[0]).toMatchObject({ value: 13, units: 'mmol/L' });

    const alarms = result.records.filter((r) => r.subType === 'alarm');
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toMatchObject({ alarmType: 'no_insulin', payload: { alert: 'RESERVOIR ESTIMATE 0 ALERT', sound: 'tone' } });
  });

  test('builds temp basal segments, ignoring the temp rate logged next to the scheduled rate', () => {
    const result = convert(makeCsv([
      ['2026/12/12', '22:00:00', { 'Basal Rate': '0.9' }],
      ['2026/12/12', '21:03:00', { 'Basal Rate': '0.9' }],
      ['2026/12/12', '21:02:49', { 'Basal Rate': '0.9' }],
      ['2026/12/12', '18:00:00', { 'Basal Rate': '0.9' }],
      ['2026/12/12', '18:00:00', { 'Basal Rate': '0.45' }],
      ['2026/12/12', '17:03:00', { 'Basal Rate': '1.0' }],
      ['2026/12/12', '17:02:49', { 'Basal Rate': '0.5' }],
      ['2026/12/12', '17:02:49', { 'Temp Basal Amount': '50', 'Temp Basal Type': 'Percent', 'Temp Basal Duration': '04:00:00' }],
      ['2026/12/12', '16:00:00', { 'Basal Rate': '1.0' }],
    ]));

    const basals = result.records.filter((r) => r.type === 'basal')
      .map((r) => _.pick(r, ['deviceTime', 'deliveryType', 'rate', 'percent', 'duration', 'suppressed']));
    const scheduled = (rate) => ({ type: 'basal', deliveryType: 'scheduled', rate });
    expect(basals).toEqual([
      {
        deviceTime: '2026-12-12T16:00:00', deliveryType: 'scheduled', rate: 1, duration: ((62 * 60) + 49) * 1000,
      },
      {
        deviceTime: '2026-12-12T17:02:49', deliveryType: 'temp', rate: 0.5, percent: 0.5, duration: ((57 * 60) + 11) * 1000, suppressed: scheduled(1),
      },
      {
        deviceTime: '2026-12-12T18:00:00', deliveryType: 'temp', rate: 0.45, percent: 0.5, duration: ((182 * 60) + 49) * 1000, suppressed: scheduled(0.9),
      },
      {
        deviceTime: '2026-12-12T21:02:49', deliveryType: 'scheduled', rate: 0.9, duration: ((57 * 60) + 11) * 1000,
      },
    ]);
  });

  test('a suspend during a temp basal suppresses the temp basal', () => {
    const result = convert(makeCsv([
      ['2026/12/01', '03:00:00', { 'Basal Rate': '0.75' }],
      ['2026/12/01', '02:00:00', { 'Basal Rate': '0.75' }],
      ['2026/12/01', '02:00:00', { Suspend: 'NORMAL_PUMPING' }],
      ['2026/12/01', '01:30:00', { 'Basal Rate': '0', Suspend: 'USER_SUSPEND' }],
      ['2026/12/01', '00:36:07', { 'Basal Rate': '0.525' }],
      ['2026/12/01', '00:36:07', { 'Temp Basal Amount': '70', 'Temp Basal Type': 'Percent', 'Temp Basal Duration': '06:20:00' }],
      ['2026/12/01', '00:00:00', { 'Basal Rate': '0.75' }],
    ]));

    const basals = result.records.filter((r) => r.type === 'basal');
    expect(basals.map((r) => [r.deviceTime, r.deliveryType, r.rate])).toEqual([
      ['2026-12-01T00:00:00', 'scheduled', 0.75],
      ['2026-12-01T00:36:07', 'temp', 0.525],
      ['2026-12-01T01:30:00', 'suspend', undefined],
      ['2026-12-01T02:00:00', 'temp', 0.525],
    ]);
    expect(basals[2].suppressed).toEqual({
      type: 'basal',
      deliveryType: 'temp',
      rate: 0.525,
      percent: 0.7,
      suppressed: { type: 'basal', deliveryType: 'scheduled', rate: 0.75 },
    });
    expect(result.records.find((r) => r.subType === 'status').reason)
      .toEqual({ suspended: 'manual', resumed: 'manual' });
  });

  test('handles a cancelled bolus and battery alarms', () => {
    const result = convert(makeCsv([
      ['2026/11/30', '22:38:00', { Alert: 'REPLACE BATTERY ALARM, DELIVERY STOPPED: tone' }],
      ['2026/11/30', '22:07:00', { Alert: 'REPLACE BATTERY ALERT: tone' }],
      ['2026/11/28', '13:36:42', { 'Bolus Type': 'Normal', 'Bolus Volume Selected': '6.475', 'Bolus Volume Delivered': '1.95', 'Bolus Number': '163', 'Bolus Source': 'BOLUS_WIZARD' }],
      ['2026/11/28', '13:36:42', { 'Bolus Type': 'Normal', 'Bolus Number': '163', 'Bolus Cancellation Reason': 'User Request' }],
      ['2026/11/28', '13:36:33', { 'Bolus Type': 'Normal', 'Bolus Volume Selected': '6.475', 'Bolus Number': '163', 'Bolus Source': 'BOLUS_WIZARD' }],
    ]));

    const bolus = result.records.find((r) => r.type === 'bolus');
    expect(bolus).toMatchObject({
      deviceTime: '2026-11-28T13:36:33',
      normal: 1.95,
      expectedNormal: 6.475,
      payload: { cancellationReason: 'User Request' },
    });
    expect(result.records.filter((r) => r.subType === 'alarm').map((r) => r.alarmType))
      .toEqual(['low_power', 'no_power']);
  });

  test('rejects files that are not CareLink exports', () => {
    expect(() => convert('a,b,c\n1,2,3\n')).toThrow();
  });
});
