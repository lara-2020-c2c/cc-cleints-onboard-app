export const COLUMNS = [
  { key: 'clientName', title: 'Client name', required: true, width: 28, aliases: ['name', 'client'] },
  { key: 'mobile', title: 'WhatsApp number', required: true, width: 20, aliases: ['whatsapp', 'mobile', 'mobile number', 'phone', 'phone number'] },
  { key: 'subdomain', title: 'Subdomain name', required: true, width: 24, aliases: ['subdomain', 'sub domain', 'sub domain name'] },
  { key: 'verticalName', title: 'Vertical name', inTemplate: true, width: 24, aliases: ['vertical', 'sales person', 'salesperson'] },
  { key: 'iseName', title: 'ISE name', inTemplate: true, width: 24, aliases: ['ise'] },
  { key: 'receivedDate', title: 'Received date (dd-mm-yyyy)', inTemplate: true, isDay: true, width: 28, aliases: ['received date', 'received on', 'date received'] },
  { key: 'mainDomain', title: 'Main domain', width: 26, aliases: ['domain'] },
  { key: 'server', title: 'Server', width: 18, aliases: ['vps', 'server name'] },
];

const normalize = (value) => String(value ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();

/** A real Excel date comes as a Date at midnight UTC; text stays as it was typed. */
const textOf = (cell) => (cell instanceof Date ? cell.toISOString().slice(0, 10).split('-').reverse().join('-') : String(cell ?? '').trim());

/** Turns raw cells into client rows, finding columns by their heading. */
export function rowsFromSheet(cells) {
  const lines = cells.filter((line) => line.some((cell) => String(cell ?? '').trim()));
  const headings = (lines[0] || []).map(normalize);
  const positions = COLUMNS.map((column) =>
    headings.findIndex((heading) => heading === normalize(column.title) || column.aliases.includes(heading)));

  const missing = COLUMNS.filter((column, index) => column.required && positions[index] < 0);
  if (missing.length) {
    throw new Error(`The first row must contain these headings: ${missing.map((column) => column.title).join(', ')}.`);
  }
  if (lines.length < 2) throw new Error('The file has headings but no clients.');

  return lines.slice(1).map((line) =>
    Object.fromEntries(COLUMNS.map((column, index) => [column.key, textOf(line[positions[index]])])));
}

// The main domain and server columns are still read when a file has them.
const TEMPLATE = COLUMNS.filter((column) => column.required || column.inTemplate);
const ROWS = 2000;
/** The cells for dates are text, because Excel may otherwise swap the day and the month, depending on the computer. */
export const templateCells = () => [
  TEMPLATE.map((column) => ({ value: column.title, type: String, fontWeight: 'bold' })),
  ...Array.from({ length: ROWS }, () => TEMPLATE.map((column) => (column.isDay ? { value: '', type: String, format: '@' } : null))),
];
export const templateColumns = () => TEMPLATE.map((column) => ({ width: column.width }));
