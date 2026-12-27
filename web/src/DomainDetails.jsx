import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { ErrorBox, Pill } from './ui.jsx';

const PAGE = 100;

const readableTime = (seconds) => {
  if (!seconds) return '—';
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
};

/** Read live from Hostinger each time it is opened; nothing here is stored. */
export default function DomainDetails({ api, domain }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const [limit, setLimit] = useState(PAGE);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api(`/api/domains/${encodeURIComponent(domain)}`));
      setError('');
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [api, domain]);
  useEffect(() => { load(); }, [load]);

  if (!data) return error ? <ErrorBox>{error}</ErrorBox> : <p className="muted">Reading {domain} from Hostinger…</p>;

  const text = search.trim().toLowerCase();
  const types = [...new Set(data.records.map((record) => record.type))].sort();
  const shown = data.records.filter((record) => (!type || record.type === type)
    && `${record.host} ${record.value} ${record.serverName ?? ''}`.toLowerCase().includes(text));

  return (
    <>
      <ErrorBox>{error}</ErrorBox>
      <section className="card padded domain-summary">
        <h2>Name servers</h2>
        <ErrorBox>{data.nameServersError}</ErrorBox>
        {data.nameServers.length > 0 && <ul className="mono">{data.nameServers.map((name) => <li key={name}>{name}</li>)}</ul>}
        {!data.nameServersError && !data.nameServers.length && <p className="muted">Hostinger lists no name servers for this domain.</p>}
        {data.nameServers.length > 0 && !data.usesHostingerDns && (
          <p className="warn-text">These are not Hostinger&apos;s name servers, so the DNS records below may not be the ones in use.</p>
        )}
      </section>

      <section className="card">
        <div className="filters">
          <h2>DNS records</h2>
          <input type="search" aria-label="Search DNS records" placeholder="Search name, value or server" value={search} onChange={(event) => setSearch(event.target.value)} />
          <select aria-label="Record type" value={type} onChange={(event) => setType(event.target.value)}>
            <option value="">All types</option>
            {types.map((item) => <option key={item}>{item}</option>)}
          </select>
          <span className="muted">{shown.length} of {data.records.length}</span>
          <button type="button" onClick={load} disabled={loading}><RefreshCw size={16} className={loading ? 'spin' : ''} aria-hidden="true" />Read again</button>
        </div>
        {data.recordsError ? <div className="card-foot"><ErrorBox>{data.recordsError}</ErrorBox></div> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Type</th><th>Name</th><th>Value</th><th>Server</th><th className="num">TTL</th></tr></thead>
              <tbody>
                {shown.slice(0, limit).map((record, index) => (
                  <tr key={`${record.type} ${record.host} ${record.value} ${index}`}>
                    <td><Pill tone="info">{record.type}</Pill></td>
                    <td>{record.host}{record.disabled && <> <Pill tone="warn">Turned off</Pill></>}</td>
                    <td className="mono details">{record.value}</td>
                    <td>{record.serverName || '—'}</td>
                    <td className="num nowrap">{readableTime(record.ttl)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!shown.length && <p className="empty">No DNS records {data.records.length ? 'match' : 'found'}.</p>}
          </div>
        )}
        {shown.length > limit && <div className="card-foot"><button type="button" onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, shown.length - limit)} more</button></div>}
      </section>
    </>
  );
}
