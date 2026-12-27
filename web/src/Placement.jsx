import { useEffect, useState } from 'react';
import { plural } from './SavedClients.jsx';

const COUNTERS = 4;
// A main domain with fewer subdomains than this may be the own website of one client.
const SHARED_FROM = 10;

/** Counts the possible SSL certificates of every main domain and shows each result as it arrives. */
function useRoom(api, domains) {
  const [usage, setUsage] = useState({});
  const names = domains.map((item) => item.domain).join(' ');
  useEffect(() => {
    let current = true;
    const queue = names.split(' ').filter(Boolean);
    const worker = async () => {
      while (current && queue.length) {
        const domain = queue.shift();
        const result = await api(`/api/certificates/${encodeURIComponent(domain)}`).catch((error) => ({ error: error.message }));
        if (current) setUsage((all) => ({ ...all, [domain]: result }));
      }
    };
    Array.from({ length: COUNTERS }, worker);
    return () => { current = false; };
  }, [api, names]);
  return usage;
}

function Choice({ checked, disabled, onChange, title, note, bad }) {
  return (
    <label className={`choice ${checked ? 'chosen' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange} />
      <span><strong>{title}</strong><span className={bad ? 'field-error' : 'muted'}>{note}</span></span>
    </label>
  );
}

/** Asks where new clients should go. count is the number that still needs a main domain or server. */
export default function Placement({ api, info, count, onSplit }) {
  const ready = info.servers.filter((item) => item.canCreate);
  const [servers, setServers] = useState(() => new Set(ready.length === 1 ? [ready[0].name] : []));
  const [domains, setDomains] = useState(() => new Set());
  const usage = useRoom(api, info.domains);
  const shared = info.domains.filter((item) => item.subdomains >= SHARED_FROM);
  const others = info.domains.filter((item) => item.subdomains < SHARED_FROM);

  const freeOf = (item) => (usage[item.domain]?.left === undefined ? null : Math.max(0, usage[item.domain].left - item.waiting));
  const known = info.domains.filter((item) => freeOf(item) !== null);
  const counted = info.domains.filter((item) => usage[item.domain]).length;
  const room = known.filter((item) => domains.has(item.domain)).reduce((sum, item) => sum + freeOf(item), 0);
  const suggested = known.filter((item) => shared.includes(item));
  const total = suggested.reduce((sum, item) => sum + freeOf(item), 0);
  const toggle = (set, update, name) => {
    const next = new Set(set);
    if (!next.delete(name)) next.add(name);
    update(next);
  };
  const chooseEnough = () => {
    const next = new Set();
    let left = count;
    for (const item of [...suggested].sort((a, b) => freeOf(b) - freeOf(a))) {
      if (left <= 0 || !freeOf(item)) break;
      next.add(item.domain);
      left -= freeOf(item);
    }
    setDomains(next);
  };
  const noteOf = (item) => {
    const result = usage[item.domain];
    if (!result) return 'Counting…';
    if (result.error) return 'Could not be counted';
    return `Room for ${freeOf(item)} now, ${item.subdomains} subdomains${result.unread ? `, ${result.unread} not answering` : ''}`;
  };

  const domainChoice = (item) => (
    <Choice
      key={item.domain}
      title={item.domain}
      note={noteOf(item)}
      bad={freeOf(item) === 0 || Boolean(usage[item.domain]?.error)}
      checked={domains.has(item.domain)}
      disabled={!freeOf(item)}
      onChange={() => toggle(domains, setDomains, item.domain)}
    />
  );

  return (
    <div className="panel">
      <h2>Where should {count === 1 ? 'this client' : `these ${count} clients`} go?</h2>
      <p className="muted">Choose one or more servers and main domains. The app then splits the clients by the SSL certificates that each main domain can still get.</p>

      <h3>Servers</h3>
      <div className="choices">
        {info.servers.map((item) => (
          <Choice
            key={item.name}
            title={item.name}
            note={`${item.subdomains} subdomains${item.canCreate ? '' : ', not set up for Create yet'}`}
            disabled={!item.canCreate}
            checked={servers.has(item.name)}
            onChange={() => toggle(servers, setServers, item.name)}
          />
        ))}
      </div>

      <div className="choices-head">
        <h3>Main domains</h3>
        <button type="button" className="link" disabled={counted < info.domains.length} onClick={chooseEnough}>Choose enough for {plural(count)}</button>
        <button type="button" className="link" disabled={!suggested.length} onClick={() => setDomains(new Set(suggested.filter(freeOf).map((item) => item.domain)))}>Choose all</button>
        <button type="button" className="link" disabled={!domains.size} onClick={() => setDomains(new Set())}>Clear</button>
        <span className="muted">{counted < info.domains.length ? `Counting certificates: ${counted} of ${info.domains.length} main domains` : `Room for ${total} on the shared main domains together`}</span>
      </div>
      <div className="choices scroll">{shared.map(domainChoice)}</div>
      {others.length > 0 && (
        <details className="other-domains">
          <summary>{others.length} other main domains with few or no subdomains. Some may be the own website of one client, so check before choosing them.</summary>
          <div className="choices scroll">{others.map(domainChoice)}</div>
        </details>
      )}

      <div className="actions">
        <button type="button" className="primary" disabled={!servers.size || !domains.size} onClick={() => onSplit([...servers], [...domains])}>Split the clients</button>
        {domains.size > 0 && (
          <span className={room < count ? 'field-error' : 'muted'}>
            The {domains.size} chosen main domain{domains.size === 1 ? ' has' : 's have'} room for {room}{room < count ? `, so ${count - room} of your ${count} clients do not fit yet` : ''}.
          </span>
        )}
      </div>
    </div>
  );
}
