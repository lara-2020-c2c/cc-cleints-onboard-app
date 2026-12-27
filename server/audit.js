const PAGE = 50;

/** Append-only history. The database itself refuses changes and deletions. */
export function createAudit(db) {
  const insert = db.prepare('INSERT INTO audit_log (at, user_id, username, action, details) VALUES (?, ?, ?, ?, ?)');
  // Actions are grouped by the part before the dot, for example "clients.saved".
  const select = db.prepare(`
    SELECT id, at, username, action, details FROM audit_log
    WHERE (:before = 0 OR id < :before)
      AND (:area = '' OR action LIKE :area || '.%')
      AND (:search = '' OR instr(lower(coalesce(username, '')), :search) OR instr(lower(details), :search))
    ORDER BY id DESC LIMIT ${PAGE + 1}`);

  return {
    /** Never put passwords, tokens or mobile numbers in details: everyone can read this log. */
    record(user, action, details = '') {
      insert.run(new Date().toISOString(), user?.id ?? null, user?.username ?? null, action, details);
    },
    list({ search = '', area = '', before = 0 } = {}) {
      const rows = select.all({
        search: String(search).trim().toLowerCase().slice(0, 100),
        area: /^[a-z]+$/.test(area) ? area : '',
        before: Number.isSafeInteger(Number(before)) ? Number(before) : 0,
      });
      return { items: rows.slice(0, PAGE), more: rows.length > PAGE };
    },
  };
}
