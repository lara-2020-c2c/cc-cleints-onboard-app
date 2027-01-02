import test from 'node:test';
import assert from 'node:assert/strict';
import { readSheet } from 'read-excel-file/node';
import writeExcelFile from 'write-excel-file/universal-single-thread';
import { csvText, dayOf, excelCells, excelColumns, isBetween, reportName } from '../web/src/report.js';

// Local times, so the tests do not depend on the time zone of the computer.
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();
const client = (fields) => ({ clientName: 'Sample', verticalName: 'Ravi', iseName: 'Meena', receivedDate: '2027-01-05', mobile: '9000000001', host: 'a.example.com', mainDomain: 'example.com', server: 'one', status: 'created', savedAt: at(27, 9, 5), savedBy: 'boss', createdAt: at(28, 0, 30), ...fields });
const label = (item) => item.status.toUpperCase();

test('days are counted in local time and both ends are included', () => {
  const early = at(28, 0, 1);
  const late = at(28, 23, 59);
  assert.equal(dayOf(early), '2026-12-28');
  for (const time of [early, late]) {
    assert.equal(isBetween(time, '2026-12-28', '2026-12-28'), true);
    assert.equal(isBetween(time, '2026-12-29', ''), false);
    assert.equal(isBetween(time, '', '2026-12-27'), false);
    assert.equal(isBetween(time, '2026-12-01', ''), true);
  }
  assert.equal(isBetween(undefined, '', ''), true);
  assert.equal(isBetween(undefined, '', '2026-12-28'), false);
});

test('the CSV keeps every value in its own column and never holds a formula', () => {
  const lines = csvText([client(), client({ clientName: '+cmd, "x"', createdAt: undefined })], label).split('\r\n');
  assert.equal(lines[0], '\uFEFFClient name,Vertical name,ISE name,Received date,WhatsApp number,Website,Main domain,Server,Status,Saved on,Saved by,Created on,Taken offline on');
  assert.equal(lines[1], 'Sample,Ravi,Meena,05-01-2027,9000000001,a.example.com,example.com,one,CREATED,2026-12-27 09:05,boss,2026-12-28 00:30,');
  assert.match(lines[2], /^"'\+cmd, ""x""",Ravi,Meena,05-01-2027,9000000001,.*,boss,,$/);
});

test('the Excel file has the same clients, numbers as text and real dates', async () => {
  const blob = await writeExcelFile(excelCells([client()], label), { columns: excelColumns() }).toBlob();
  const [headings, row] = await readSheet(Buffer.from(await blob.arrayBuffer()));
  assert.equal(headings.length, 13);
  assert.deepEqual(row.slice(0, 3), ['Sample', 'Ravi', 'Meena']);
  assert.equal(row[3].toISOString(), '2027-01-05T00:00:00.000Z');
  assert.deepEqual(row.slice(4, 9), ['9000000001', 'a.example.com', 'example.com', 'one', 'CREATED']);
  assert.equal(row[9].toISOString().slice(0, 16), '2026-12-27T09:05');
  assert.equal(row[11].toISOString().slice(0, 16), '2026-12-28T00:30');
});

test('the file name tells which days are in it', () => {
  assert.equal(reportName({ dateKey: 'createdAt', from: '2026-12-28', to: '2026-12-28' }, 'xlsx'), 'clients-created-2026-12-28.xlsx');
  assert.equal(reportName({ dateKey: 'savedAt', from: '2026-12-01', to: '' }, 'csv'), 'clients-saved-from-2026-12-01.csv');
  assert.match(reportName({ dateKey: 'savedAt', from: '', to: '' }, 'csv'), /^clients-\d{4}-\d\d-\d\d\.csv$/);
});
