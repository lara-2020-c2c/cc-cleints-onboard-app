import { useMemo, useState } from 'react';
import { Messages } from './SavedClients.jsx';
import { Field, PanelForm, Pill, SidePanel } from './ui.jsx';

const PAGE = 100;
const CONFIRM_WORD = 'OFFLINE';
const OUTSIDE = '__outside__';

const formatDate = (value) =>
  value ? new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const gigabytes = (megabytes) => `${Math.round(megabytes / 1024)} GB`;
const readable = (value) => {
  const words = String(value || 'unknown').replaceAll('_', ' ');
  return words[0].toUpperCase() + words.slice(1);
};

const BILLING_LABELS = {
  subscribed: ['Subscribed', 'good'],
  trial: ['Trial', 'good'],
  extra_days: ['Expired, in 7 extra days', 'warn'],
  download_only: ['Download only', 'warn'],
  past_removal_date: ['Past removal date', 'bad'],
  cancelled: ['Cancelled, rule not confirmed', 'warn'],
  no_record: ['No billing record', ''],
};

export function ServersTable({ servers, onOpen }) {
  return (
    <div className="card table-wrap">
      <table>
        <thead>
          <tr>
            <th>Server</th><th>IP address</th><th>State</th><th>Plan</th>
            <th className="num">Subdomains</th><th className="num">Main domains</th><th>Paid until</th><th>Auto-renew</th>
          </tr>
        </thead>
        <tbody>
          {servers.map((server) => (
            <tr key={server.id}>
              <td><button type="button" className="link" onClick={() => onOpen(server.name)}>{server.name}</button></td>
              <td className="mono">{server.ips.join(', ') || '—'}</td>
              <td><Pill tone={server.state === 'running' ? 'good' : 'bad'}>{readable(server.state)}</Pill></td>
              <td>{server.plan || '—'}<div className="muted">{server.cpus} CPU, {gigabytes(server.memoryMb)} memory, {gigabytes(server.diskMb)} disk</div></td>
              <td className="num">{server.subdomains}</td>
              <td className="num">{server.mainDomains}</td>
              <td className="nowrap">{formatDate(server.paidUntil)}</td>
              <td>{server.autoRenew === null ? '—' : <Pill tone={server.autoRenew ? 'good' : 'warn'}>{server.autoRenew ? 'On' : 'Off'}</Pill>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DomainsTable({ domains, onOpen }) {
  const [search, setSearch] = useState('');
  const shown = domains.filter((item) => item.domain.includes(search.trim().toLowerCase()));
  return (
    <section className="card">
      <div className="filters">
        <input type="search" aria-label="Search domains" placeholder="Search domains" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Domain</th><th>Status</th><th>Expires</th><th>Points to</th><th className="num">Subdomains</th></tr>
          </thead>
          <tbody>
            {shown.map((item) => (
              <tr key={item.domain}>
                <td><button type="button" className="link" onClick={() => onOpen(item.domain)}>{item.domain}</button></td>
                <td><Pill tone={item.status === 'active' ? 'good' : 'warn'}>{readable(item.status)}</Pill></td>
                <td>{formatDate(item.expiresAt)}</td>
                <td>
                  {item.dnsError ? <Pill tone="warn">DNS not readable: {item.dnsError}</Pill> : (
                    <>{item.serverName || (item.ip ? 'Not a server in this account' : '—')}<div className="muted mono">{item.ip}</div></>
                  )}
                </td>
                <td className="num">{item.dnsError ? '—' : item.subdomains}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!shown.length && <p className="empty">No domains match.</p>}
      </div>
    </section>
  );
}

function SslCell({ host, checkSsl }) {
  const [state, setState] = useState(null);
  async function run() {
    setState({ loading: true });
    try {
      setState(await checkSsl(host));
    } catch (error) {
      setState({ error: error.message });
    }
  }
  if (state?.loading) return <span className="muted">Checking…</span>;
  if (!state) return <button type="button" onClick={run}>Check</button>;
  if (state.error) return <Pill tone="bad">{state.error}</Pill>;
  return state.checks.map((check, index) => (
    <div key={check.host} className="ssl">
      <span className="muted">{index ? 'www' : 'main'}</span>{' '}
      <Pill tone={check.ok ? 'good' : 'bad'}>{check.message}</Pill>{' '}
      {check.expiresAt && <span className="muted">until {formatDate(check.expiresAt)}</span>}
    </div>
  ));
}

function BillingCells({ billing, contact }) {
  const [label, tone] = BILLING_LABELS[billing.state];
  return (
    <>
      <td>{contact?.name || '—'}<div className="muted">{contact?.mobile}</div></td>
      <td><Pill tone={tone}>{label}</Pill></td>
      <td>{formatDate(billing.endsAt)}</td>
      <td>{formatDate(billing.removeOn)}</td>
    </>
  );
}

function OfflinePanel({ items, onClose, onConfirm }) {
  const label = `Take ${items.length === 1 ? 'this website' : `these ${items.length} websites`} offline`;
  return (
    <SidePanel title={label} onClose={onClose}>
      <PanelForm submitLabel="Take offline" busyLabel="Starting…" tone="danger-solid" onClose={onClose} onSubmit={async ({ word }) => {
        if (word.trim().toUpperCase() !== CONFIRM_WORD) throw new Error(`Type ${CONFIRM_WORD} to confirm.`);
        await onConfirm();
      }}>
        <ul className="host-list">{items.map((item) => <li key={item.id}><strong>{item.host}</strong> <span className="muted">{item.clientName}, {item.server}</span></li>)}</ul>
        <div>
          <strong>Removed now</strong>
          <p className="muted">Access to the client app, the Nginx file, the SSL certificate and both DNS records. Other clients are not interrupted.</p>
        </div>
        <div>
          <strong>Kept</strong>
          <p className="muted">The client's data and files, and its name stays reserved. You can bring it back under Saved clients. Billing is not changed: cancel a running subscription there.</p>
        </div>
        <Field label={`Type ${CONFIRM_WORD} to confirm`}><input name="word" autoComplete="off" required /></Field>
      </PanelForm>
    </SidePanel>
  );
}

export function SitesTable({ sites, servers, server, onServer, showBilling, checkSsl, clients, canRemove }) {
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const [state, setState] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [ticked, setTicked] = useState(() => new Set());
  const [onlyOurs, setOnlyOurs] = useState(false);
  const [confirming, setConfirming] = useState(false);

  // Websites made by this app, on servers it may change. Only these can be taken offline.
  const ours = useMemo(() => {
    const ready = new Set(clients.info?.servers.filter((item) => item.canCreate).map((item) => item.name));
    return new Map(canRemove ? clients.info?.saved.filter((item) => ready.has(item.server) && (['created', 'remove_failed', 'removing'].includes(item.status) || (item.status === 'failed' && item.dnsStarted))).map((item) => [item.host, item]) : []);
  }, [clients.info, canRemove]);

  const shown = useMemo(() => {
    const text = search.trim().toLowerCase();
    return sites.filter((site) =>
      site.host.includes(text)
      && (!type || site.type === type)
      && (!server || (server === OUTSIDE ? !site.serverName : site.serverName === server))
      && (!state || !showBilling || site.billing.state === state)
      && (!onlyOurs || ours.has(site.host)));
  }, [sites, search, type, server, state, showBilling, onlyOurs, ours]);

  const canTick = (host) => ours.has(host) && ours.get(host).status !== 'removing' && !clients.running;
  // Only what is ticked and visible, so a filter never hides something that is about to go offline.
  const chosen = shown.filter((site) => ticked.has(site.host) && canTick(site.host)).map((site) => ours.get(site.host));
  const tickable = shown.slice(0, limit).filter((site) => canTick(site.host));
  const allTicked = tickable.length > 0 && tickable.every((site) => ticked.has(site.host));
  const tick = (host) => {
    const next = new Set(ticked);
    if (!next.delete(host)) next.add(host);
    setTicked(next);
  };

  return (
    <>
    <Messages busy={clients.busy} message={clients.message} />
    <section className="card">
      <div className="filters">
        <input type="search" aria-label="Search websites" placeholder="Search websites" value={search} onChange={(event) => setSearch(event.target.value)} />
        <select aria-label="Server" value={server} onChange={(event) => onServer(event.target.value)}>
          <option value="">All servers</option>
          {servers.map((item) => <option key={item.id} value={item.name}>{item.name}</option>)}
          <option value={OUTSIDE}>Not a server in this account</option>
        </select>
        <select aria-label="Type" value={type} onChange={(event) => setType(event.target.value)}>
          <option value="">Subdomains and main domains</option>
          <option value="subdomain">Subdomains only</option>
          <option value="main">Main domains only</option>
        </select>
        {showBilling && (
          <select aria-label="Billing status" value={state} onChange={(event) => setState(event.target.value)}>
            <option value="">Any billing status</option>
            {Object.entries(BILLING_LABELS).map(([value, [label]]) => <option key={value} value={value}>{label}</option>)}
          </select>
        )}
        <span className="muted">{shown.length} of {sites.length}</span>
        {ours.size > 0 && (
          <>
            <label className="check"><input type="checkbox" checked={onlyOurs} onChange={(event) => setOnlyOurs(event.target.checked)} />Only websites made by this app</label>
            <div className="push"><button type="button" className="danger-solid" disabled={!chosen.length} onClick={() => setConfirming(true)}>Take offline{chosen.length ? ` (${chosen.length})` : ''}</button></div>
          </>
        )}
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {ours.size > 0 && <th className="tick"><input type="checkbox" aria-label="Choose all shown" checked={allTicked} disabled={!tickable.length} onChange={() => setTicked(new Set(allTicked ? [] : tickable.map((site) => site.host)))} /></th>}
              <th>Website</th><th>Server</th>
              {showBilling && <><th>Contact</th><th>Billing</th><th>Ends</th><th>Removal date</th></>}
              <th>SSL (live)</th>
            </tr>
          </thead>
          <tbody>
            {shown.slice(0, limit).map((site) => (
              <tr key={site.host}>
                {ours.size > 0 && <td className="tick">{ours.has(site.host) && <input type="checkbox" aria-label={`Choose ${site.host}`} checked={ticked.has(site.host) && canTick(site.host)} disabled={!canTick(site.host)} onChange={() => tick(site.host)} />}</td>}
                <td>
                  <a href={`https://${site.host}`} target="_blank" rel="noreferrer">{site.host}</a>
                  {ours.get(site.host)?.status === 'removing' && <div className="warn-text">Being taken offline</div>}
                  {site.warnings.map((warning) => <div key={warning} className="warn-text">{warning}</div>)}
                </td>
                <td>{site.serverName || 'Not a server in this account'}<div className="muted mono">{site.ip}</div></td>
                {showBilling && <BillingCells billing={site.billing} contact={site.contact} />}
                <td><SslCell host={site.host} checkSsl={checkSsl} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        {!shown.length && <p className="empty">No websites match.</p>}
      </div>
      {shown.length > limit && <div className="card-foot"><button type="button" onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, shown.length - limit)} more</button></div>}
    </section>
    {confirming && (
      <OfflinePanel items={chosen} onClose={() => setConfirming(false)} onConfirm={async () => {
        await clients.takeOffline(chosen);
        setTicked(new Set());
        setConfirming(false);
      }} />
    )}
    </>
  );
}
