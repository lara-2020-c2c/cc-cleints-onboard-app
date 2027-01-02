import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// What each role may do. Every API route names the permission it needs.
const PERMISSIONS = {
  view: 'See servers, domains, websites and the audit log',
  'clients.add': 'Upload, check and save new clients',
  'clients.edit': 'Change the vertical name, ISE name and received date of saved clients',
  'clients.create': 'Create the websites of saved clients on the server',
  'clients.remove': 'Remove clients from the saved list and take websites offline',
  'deployments.run': 'Deploy a new version of the client app to the servers',
  'users.manage': 'Add users, change roles, reset passwords and turn accounts off',
};
const ROLES = {
  admin: { label: 'Admin', permissions: Object.keys(PERMISSIONS) },
  user: { label: 'User', permissions: ['view', 'clients.add'] },
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS roles (
    name TEXT PRIMARY KEY,
    label TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS permissions (
    name TEXT PRIMARY KEY,
    description TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS role_permissions (
    role TEXT NOT NULL REFERENCES roles(name),
    permission TEXT NOT NULL REFERENCES permissions(name),
    PRIMARY KEY (role, permission)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL REFERENCES roles(name),
    active INTEGER NOT NULL DEFAULT 1,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id),
    username TEXT,
    action TEXT NOT NULL,
    details TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS certificates (
    domain TEXT NOT NULL,
    names TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    PRIMARY KEY (domain, names)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS deployments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repository TEXT NOT NULL,
    branch TEXT NOT NULL,
    commit_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    scripts TEXT NOT NULL,
    run_key TEXT NOT NULL,
    status TEXT NOT NULL,
    stopping INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    started_by TEXT,
    finished_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS deployment_servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    deployment_id INTEGER NOT NULL REFERENCES deployments(id),
    server TEXT NOT NULL,
    ip TEXT NOT NULL,
    from_commit TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    stages TEXT NOT NULL DEFAULT '[]',
    message TEXT,
    log TEXT NOT NULL DEFAULT '',
    log_bytes INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    finished_at TEXT,
    UNIQUE (deployment_id, server)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS saved_clients (
    position INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    batch TEXT,
    client_name TEXT NOT NULL DEFAULT '',
    vertical_name TEXT CHECK (length(vertical_name) <= 100),
    mobile TEXT NOT NULL DEFAULT '',
    subdomain TEXT NOT NULL,
    main_domain TEXT NOT NULL,
    server TEXT NOT NULL,
    host TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    step INTEGER,
    error TEXT,
    status_before TEXT,
    imported INTEGER CHECK (imported IN (0, 1)),
    has_data INTEGER CHECK (has_data IN (0, 1)),
    dns_started INTEGER CHECK (dns_started IN (0, 1)),
    has_certificate INTEGER CHECK (has_certificate IN (0, 1)),
    removal_started INTEGER CHECK (removal_started IN (0, 1)),
    saved_at TEXT NOT NULL,
    saved_by TEXT,
    created_at TEXT,
    offline_at TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS saved_clients_status ON saved_clients (status, server);
  CREATE INDEX IF NOT EXISTS saved_clients_batch ON saved_clients (batch);
  CREATE INDEX IF NOT EXISTS saved_clients_vertical ON saved_clients (vertical_name);
  CREATE INDEX IF NOT EXISTS saved_clients_domain ON saved_clients (main_domain);
  CREATE INDEX IF NOT EXISTS saved_clients_created ON saved_clients (created_at);
  CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'The audit log cannot be changed'); END;
  CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'The audit log cannot be changed'); END;
`;

// Columns that came after the first version of the table. Databases made before get them at the next start.
const ADDED_COLUMNS = {
  ise_name: 'TEXT CHECK (length(ise_name) <= 100)',
  // Like 2027-01-31, so dates sort correctly. date() refuses days that do not exist.
  received_date: 'TEXT CHECK (received_date IS date(received_date))',
};

function addColumns(db) {
  const present = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all('saved_clients').map((column) => column.name));
  for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
    if (!present.has(name)) db.exec(`ALTER TABLE saved_clients ADD COLUMN ${name} ${type}`);
    db.exec(`CREATE INDEX IF NOT EXISTS saved_clients_${name} ON saved_clients (${name})`);
  }
}

export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  /** All or nothing. The task must not be async. */
  const transaction = (task) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = task();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  transaction(() => {
    db.exec(SCHEMA);
    addColumns(db);
    const addPermission = db.prepare('INSERT INTO permissions (name, description) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET description = excluded.description');
    for (const [name, description] of Object.entries(PERMISSIONS)) addPermission.run(name, description);
    const addRole = db.prepare('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)');
    const allow = db.prepare('INSERT OR IGNORE INTO role_permissions (role, permission) VALUES (?, ?)');
    for (const [name, { label, permissions }] of Object.entries(ROLES)) {
      addRole.run(name, label);
      for (const permission of permissions) allow.run(name, permission);
    }
  });

  return { prepare: (sql) => db.prepare(sql), transaction, close: () => db.close() };
}
