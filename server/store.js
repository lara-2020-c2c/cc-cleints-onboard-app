import { existsSync, readFileSync, renameSync } from 'node:fs';

// Field of a saved client -> column of the saved_clients table.
const COLUMNS = {
  id: 'id',
  batch: 'batch',
  clientName: 'client_name',
  verticalName: 'vertical_name',
  iseName: 'ise_name',
  receivedDate: 'received_date',
  mobile: 'mobile',
  subdomain: 'subdomain',
  mainDomain: 'main_domain',
  server: 'server',
  host: 'host',
  status: 'status',
  step: 'step',
  error: 'error',
  before: 'status_before',
  imported: 'imported',
  hasData: 'has_data',
  dnsStarted: 'dns_started',
  hasCertificate: 'has_certificate',
  removalStarted: 'removal_started',
  savedAt: 'saved_at',
  savedBy: 'saved_by',
  createdAt: 'created_at',
  offlineAt: 'offline_at',
};
// SQLite has no true and false. An unknown one is left out of the item: "not looked up yet" is not the same as "no".
const FLAGS = new Set(['imported', 'hasData', 'dnsStarted', 'hasCertificate', 'removalStarted']);

const toValue = (key, value) => (value === undefined || value === null ? null : FLAGS.has(key) ? Number(value) : value);
const toItem = (row) => row && Object.fromEntries(Object.entries(COLUMNS)
  .filter(([key, column]) => !FLAGS.has(key) || row[column] !== null)
  .map(([key, column]) => [key, FLAGS.has(key) ? row[column] === 1 : row[column]]));
const marks = (list) => list.map(() => '?').join(', ');

function columnOf(key) {
  if (!Object.hasOwn(COLUMNS, key)) throw new Error(`Saved clients have no field "${key}"`);
  return COLUMNS[key];
}

/** The saved clients, in the saved_clients table. */
export function createStore(db) {
  const all = db.prepare('SELECT * FROM saved_clients ORDER BY position');
  const byId = db.prepare('SELECT * FROM saved_clients WHERE id = ?');
  const byHost = db.prepare('SELECT 1 FROM saved_clients WHERE host = ?');
  const byBatch = db.prepare('SELECT 1 FROM saved_clients WHERE batch = ? LIMIT 1');
  const deleteById = db.prepare('DELETE FROM saved_clients WHERE id = ?');

  const find = (id) => toItem(byId.get(id));

  function insert(item) {
    const fields = Object.entries(item);
    db.prepare(`INSERT INTO saved_clients (${fields.map(([key]) => columnOf(key)).join(', ')}) VALUES (${marks(fields)})`)
      .run(...fields.map(([key, value]) => toValue(key, value)));
  }

  function update(id, changes) {
    const fields = Object.entries(changes);
    db.prepare(`UPDATE saved_clients SET ${fields.map(([key]) => `${columnOf(key)} = ?`).join(', ')} WHERE id = ?`)
      .run(...fields.map(([key, value]) => toValue(key, value)), id);
  }

  return {
    list: () => all.all().map(toItem),
    find,
    hasHost: (host) => Boolean(byHost.get(host)),
    hasBatch: (batch) => Boolean(byBatch.get(batch)),
    /** Whether a client has one of these statuses, on one server or on any. */
    hasStatus: (statuses, server) => Boolean(db.prepare(`SELECT 1 FROM saved_clients WHERE status IN (${marks(statuses)})${server === undefined ? '' : ' AND server = ?'} LIMIT 1`)
      .get(...statuses, ...(server === undefined ? [] : [server]))),
    add: (items) => db.transaction(() => items.forEach(insert)),
    remove: (id) => { deleteById.run(id); },
    /** Adds the new ones, then changes those with these ids. fieldsOf gives the new fields, or null to take a client off the list. */
    change: (ids, fieldsOf, added = []) => db.transaction(() => {
      added.forEach(insert);
      for (const item of [...ids].map(find).filter(Boolean)) {
        const fields = fieldsOf(item);
        if (fields) update(item.id, fields);
        else deleteById.run(item.id);
      }
    }),
  };
}

/**
 * Earlier versions kept the list in a JSON file. Moves it into the table once and renames the file, which stays as a backup.
 * A damaged file stops the app rather than silently forgetting reserved names. Returns how many clients were moved.
 */
export function moveFileToTable(file, store) {
  if (!existsSync(file)) return 0;
  let items;
  try {
    items = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(items)) throw new Error('it holds no list');
  } catch (error) {
    throw new Error(`Could not read ${file}: ${error.message}`);
  }
  // If the app stopped before the file was renamed, the clients are in the table already.
  const missing = items.filter((item) => !store.find(item.id));
  store.add(missing);
  renameSync(file, `${file}.moved-to-database`);
  return missing.length;
}
