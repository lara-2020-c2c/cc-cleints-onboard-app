const pad = (number) => String(number).padStart(2, '0');

/** The day in the user's own time zone, written like a date field does: 2026-12-31. */
export const dayOf = (value) => {
  const date = new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
/** A stored day like 2027-01-31, shown as 31-01-2027. */
export const showDay = (day) => (day ? day.split('-').reverse().join('-') : '');
const timeOf = (value) => `${dayOf(value)} ${pad(new Date(value).getHours())}:${pad(new Date(value).getMinutes())}`;

/** from and to are days and both are included. A client without this date only matches when no day is chosen. */
export function isBetween(value, from, to) {
  if (!from && !to) return true;
  if (!value) return false;
  const day = dayOf(value);
  return (!from || day >= from) && (!to || day <= to);
}

const COLUMNS = [
  { title: 'Client name', width: 28, value: (item) => item.clientName },
  { title: 'Vertical name', width: 24, value: (item) => item.verticalName },
  { title: 'ISE name', width: 24, value: (item) => item.iseName },
  { title: 'Received date', width: 16, day: true, value: (item) => item.receivedDate },
  { title: 'WhatsApp number', width: 18, value: (item) => item.mobile },
  { title: 'Website', width: 40, value: (item) => item.host },
  { title: 'Main domain', width: 26, value: (item) => item.mainDomain },
  { title: 'Server', width: 24, value: (item) => item.server },
  { title: 'Status', width: 22, value: (item, statusLabel) => statusLabel(item) },
  { title: 'Saved on', width: 18, date: true, value: (item) => item.savedAt },
  { title: 'Saved by', width: 14, value: (item) => item.savedBy },
  { title: 'Created on', width: 18, date: true, value: (item) => item.createdAt },
  { title: 'Taken offline on', width: 18, date: true, value: (item) => item.offlineAt },
];

export const excelColumns = () => COLUMNS.map(({ width }) => ({ width }));
export const excelCells = (items, statusLabel) => [
  COLUMNS.map(({ title }) => ({ value: title, type: String, fontWeight: 'bold' })),
  ...items.map((item) => COLUMNS.map(({ date, day, value }) => {
    const found = value(item, statusLabel);
    if (!found) return null;
    if (day) return { value: new Date(found), type: Date, format: 'dd-mm-yyyy' };
    if (!date) return { value: String(found), type: String };
    // Excel has no time zones, so it gets the user's own time.
    const time = new Date(found);
    return { value: new Date(time.getTime() - time.getTimezoneOffset() * 60_000), type: Date, format: 'dd-mmm-yyyy hh:mm' };
  })),
];

function csvCell(text) {
  // A spreadsheet program would run text that starts like this as a formula.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** Starts with a byte order mark, so Excel shows letters of every language correctly. */
export const csvText = (items, statusLabel) => `\uFEFF${[
  COLUMNS.map(({ title }) => title),
  ...items.map((item) => COLUMNS.map(({ date, day, value }) => {
    const found = value(item, statusLabel);
    return csvCell(!found ? '' : day ? showDay(found) : date ? timeOf(found) : String(found));
  })),
].map((cells) => `${cells.join(',')}\r\n`).join('')}`;

export function reportName({ dateKey, from, to }, extension) {
  if (!from && !to) return `clients-${dayOf(Date.now())}.${extension}`;
  const days = from === to ? from : [from && `from-${from}`, to && `to-${to}`].filter(Boolean).join('-');
  return `clients-${dateKey === 'savedAt' ? 'saved' : 'created'}-${days}.${extension}`;
}

export function saveFile(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
