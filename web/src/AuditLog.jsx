import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { ErrorBox, PageHeader, Pill } from './ui.jsx';

const AREAS = { signin: 'Sign-in', clients: 'Clients', users: 'Users', servers: 'Servers and SSL', deployments: 'Deployments' };
const ACTIONS = {
  'signin.success': ['Signed in', 'good'],
  'signin.failed': ['Sign-in failed', 'bad'],
  'signin.signed_out': ['Signed out', ''],
  'signin.refused': ['Not allowed', 'bad'],
  'clients.checked': ['Clients checked', ''],
  'clients.saved': ['Clients saved', 'good'],
  'clients.not_saved': ['Clients not saved', 'warn'],
  'clients.vertical_changed': ['Vertical name changed', 'info'],
  'clients.ise_changed': ['ISE name changed', 'info'],
  'clients.received_date_changed': ['Received date changed', 'info'],
  'clients.split': ['Clients split', ''],
  'clients.create_stopped': ['Creating stopped', 'warn'],
  'clients.create_started': ['Creating started', 'info'],
  'clients.created': ['Client created', 'good'],
  'clients.create_failed': ['Creating failed', 'bad'],
  'clients.offline_started': ['Taking offline started', 'info'],
  'clients.taken_offline': ['Client taken offline', 'warn'],
  'clients.offline_failed': ['Taking offline failed', 'bad'],
  'clients.removed': ['Client removed', 'warn'],
  'users.added': ['User added', 'good'],
  'users.changed': ['User changed', 'info'],
  'users.password_reset': ['Password reset', 'warn'],
  'users.password_changed': ['Password changed', 'info'],
  'deployments.started': ['Deployment started', 'info'],
  'deployments.done': ['Deployed', 'good'],
  'deployments.failed': ['Deployment failed', 'bad'],
  'deployments.stop_asked': ['Stop deployment', 'warn'],
  'deployments.stopped': ['Deployment stopped', 'warn'],
  'servers.refreshed': ['Data refreshed', ''],
  'servers.ssl_checked': ['SSL checked', ''],
};

// A big upload names every website it saved.
const LONG = 300;

export default function AuditLog({ api }) {
  const [items, setItems] = useState(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [area, setArea] = useState('');
  const latest = useRef(0);

  const load = useCallback(async (before = 0) => {
    const call = ++latest.current;
    try {
      const page = await api(`/api/audit?${new URLSearchParams({ search, area, before })}`);
      // A slower, older search must not replace a newer one.
      if (call !== latest.current) return;
      setItems((current) => (before ? [...current, ...page.items] : page.items));
      setMore(page.more);
      setError('');
    } catch (failure) {
      if (call === latest.current) setError(failure.message);
    }
  }, [api, search, area]);

  useEffect(() => {
    const timer = setTimeout(() => load(), search ? 250 : 0);
    return () => clearTimeout(timer);
  }, [load, search]);

  return (
    <>
      <PageHeader title="Audit log" description="Who did what, and when. Entries cannot be changed or deleted here.">
        <button type="button" onClick={() => load()}><RefreshCw size={16} aria-hidden="true" />Refresh</button>
      </PageHeader>
      <ErrorBox>{error}</ErrorBox>
      <section className="card">
        <div className="filters">
          <input type="search" aria-label="Search the audit log" placeholder="Search user, client or website" value={search} onChange={(event) => setSearch(event.target.value)} />
          <select aria-label="Type of activity" value={area} onChange={(event) => setArea(event.target.value)}>
            <option value="">All activity</option>
            {Object.entries(AREAS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>When</th><th>User</th><th>Activity</th><th>Details</th></tr></thead>
            <tbody>
              {items?.map((item) => {
                const [label, tone] = ACTIONS[item.action] ?? [item.action, ''];
                return (
                  <tr key={item.id}>
                    <td className="nowrap">{new Date(item.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })}</td>
                    <td>{item.username ? `@${item.username}` : <span className="muted">Not signed in</span>}</td>
                    <td><Pill tone={tone}>{label}</Pill></td>
                    <td className="details">
                      {item.details.length <= LONG ? item.details : <details><summary>{item.details.slice(0, LONG)}…</summary>{item.details}</details>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!items && !error && <p className="empty">Loading…</p>}
          {items?.length === 0 && <p className="empty">Nothing found.</p>}
        </div>
        {more && <div className="card-foot"><button type="button" onClick={() => load(items.at(-1).id)}>Show older entries</button></div>}
      </section>
    </>
  );
}
