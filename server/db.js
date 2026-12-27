import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// What each role may do. Every API route names the permission it needs.
const PERMISSIONS = {
  view: 'See servers, domains, websites and the audit log',
  'clients.add': 'Upload, check and save new clients',
  'clients.create': 'Create the websites of saved clients on the server',
  'clients.remove': 'Remove clients from the saved list and take websites offline',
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
  CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'The audit log cannot be changed'); END;
  CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'The audit log cannot be changed'); END;
`;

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
