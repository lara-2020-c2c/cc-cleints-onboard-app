import { useCallback, useEffect, useState } from 'react';
import { csvText, dayOf, excelCells, excelColumns, isBetween, reportName, saveFile, showDay } from './report.js';
import { Field, PanelForm, Pill, SidePanel, jsonOptions } from './ui.jsx';

const PAGE = 100;
const CREATING = ['queued', 'creating', 'prepared'];
const BUSY = [...CREATING, 'removing'];
const STATUSES = { waiting: 'Waiting', busy: 'Being created', created: 'Created', removing: 'Being taken offline', offline: 'Offline', failed: 'Stopped with a problem' };
const GROUPS = { queued: 'busy', creating: 'busy', prepared: 'busy', remove_failed: 'failed' };
const statusOf = (item) => GROUPS[item.status] ?? item.status;
export const plural = (count) => `${count} client${count === 1 ? '' : 's'}`;

const asIs = (value) => value;
/** What an admin can change after saving. inText is the name inside a sentence. */
const DETAILS = {
  verticalName: { label: 'Vertical name', inText: 'vertical name', article: 'a', show: asIs, hint: 'The salesperson who brought the client. Leave it empty to remove the name.', input: { maxLength: 100 } },
  iseName: { label: 'ISE name', inText: 'ISE name', article: 'an', show: asIs, hint: 'Leave it empty to remove the name.', input: { maxLength: 100 } },
  receivedDate: { label: 'Received date', inText: 'received date', article: 'a', show: showDay, hint: 'Day first, as dd-mm-yyyy, for example 31-01-2027. Leave it empty to remove the date.', input: { placeholder: 'dd-mm-yyyy', maxLength: 10 } },
};

/** The saved list and everything that can be done with it, shared by both pages. */
export function useSavedClients(api, onFinished) {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState(null);

  const reload = useCallback(async () => {
    try {
      setInfo(await api('/api/onboarding'));
    } catch (error) {
      setMessage({ bad: true, text: error.message });
    }
  }, [api]);
  useEffect(() => { reload(); }, [reload]);

  const running = info?.saved.some((item) => BUSY.includes(item.status)) ?? false;
  const creating = info?.saved.some((item) => CREATING.includes(item.status)) ?? false;
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(reload, 4000);
    // Also runs when the work is finished, so the Websites page shows the new state.
    return () => { clearInterval(timer); onFinished(); };
  }, [running, reload, onFinished]);

  async function work(label, task) {
    setBusy(label);
    setMessage(null);
    try {
      await task();
    } catch (error) {
      setMessage({ bad: true, text: error.message });
    } finally {
      setBusy('');
    }
  }

  function create(items) {
    const servers = [...new Set(items.map((item) => item.server))];
    const what = items.length === 1 ? items[0].host : plural(items.length);
    if (!window.confirm(`Create ${what} on ${servers.join(', ')} now?\n\nThis adds DNS records and SSL certificates. At the end the client app restarts once on ${servers.length === 1 ? 'that server' : 'each of these servers'}. During the restart, all websites on it are not available, for several minutes if it has many clients.${items.length > 250 ? '\n\nThis can take many hours: about 300 SSL certificates are possible per server in 3 hours, then about 100 an hour.' : ''}`)) return;
    work('Counting SSL certificates and starting…', async () => {
      const { started, skipped } = await api('/api/onboarding/create', jsonOptions('POST', { ids: items.map((item) => item.id) }));
      if (skipped.length) {
        const reasons = [...new Set(skipped.map((item) => item.reason))].join(' ');
        setMessage({ text: `${plural(started)} started. ${skipped.length} not started and still waiting: ${reasons}` });
      }
      await reload();
    });
  }

  function stop() {
    if (!window.confirm('Stop creating? Clients that were already begun are finished, which includes the restart. The others stay on the list as waiting.')) return;
    work('Stopping…', async () => {
      await api('/api/onboarding/stop', { method: 'POST' });
      setMessage({ text: 'Stopping. The clients that were already begun are being finished first.' });
    });
  }

  /** Asked and confirmed by the page that calls it. */
  async function takeOffline(items) {
    const { started, skipped } = await api('/api/onboarding/offline', jsonOptions('POST', { ids: items.filter((item) => item.id).map((item) => item.id), hosts: items.filter((item) => !item.id).map((item) => item.host) }));
    setMessage({ text: `${plural(started)} being taken offline.${skipped.length ? ` ${skipped.length} not started: ${[...new Set(skipped.map((item) => item.reason))].join(' ')}` : ''} The progress is shown under Saved clients.` });
    await reload();
  }

  function remove(item) {
    if (!window.confirm(`Remove ${item.host} from the saved list? ${item.status === 'remove_failed' ? 'Its website stays as it is.' : 'Its name becomes free again.'}`)) return;
    work('Removing…', async () => {
      await api(`/api/onboarding/${item.id}`, { method: 'DELETE' });
      await reload();
    });
  }

  /** Called by the panel, which shows the error when it fails. */
  async function setDetail(items, field, value) {
    const { changed } = await api('/api/onboarding/details', jsonOptions('PATCH', { ids: items.map((item) => item.id), field, value }));
    setMessage({ text: changed ? `${DETAILS[field].label} changed for ${plural(changed)}.` : 'Nothing was changed.' });
    await reload();
  }

  return { info, busy, message, running, creating, setMessage, work, reload, create, stop, takeOffline, remove, setDetail };
}

export function Messages({ busy, message }) {
  return (
    <div role="status">
      {busy && <p className="muted">{busy}</p>}
      {message && <div className={`notice ${message.bad ? 'bad' : 'good'}`}>{message.text}</div>}
    </div>
  );
}

const formatTime = (value) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function Status({ item, steps, offlineSteps }) {
  const step = item.step ?? 0;
  if (item.status === 'created') return <Pill tone="good">Created</Pill>;
  if (item.status === 'offline') return <><Pill>Offline</Pill><div className="muted">since {new Date(item.offlineAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}. {item.hasData === false ? 'It had no data in the client app' : 'Its data is kept'}</div></>;
  if (item.status === 'removing') return <><Pill tone="warn">Being taken offline</Pill><div className="muted">{item.step === null ? 'In the queue' : offlineSteps[item.step]}</div></>;
  if (item.status === 'remove_failed') return <><Pill tone="bad">Not completely offline</Pill><div className="field-error">{offlineSteps[step]}: {item.error}</div></>;
  if (item.status === 'queued') return <Pill tone="info">In the queue</Pill>;
  if (item.status === 'prepared') return <><Pill tone="info">Prepared</Pill><div className="muted">Waiting for the restart at the end</div></>;
  if (item.status === 'creating') return <><Pill tone="info">Creating, step {step + 1} of {steps.length}</Pill><div className="muted">{steps[step]}</div></>;
  if (item.status === 'failed') return <><Pill tone="bad">Stopped at step {step + 1} of {steps.length}</Pill><div className="field-error">{steps[step]}: {item.error}</div></>;
  return <Pill>Waiting</Pill>;
}

/** Changes one detail of one client or of all clients that the filters show. */
function DetailPanel({ field, items, names, onSave, onClose }) {
  const { label, inText, article, show, hint, input } = DETAILS[field];
  const replaced = items.filter((item) => item[field]).length;
  return (
    <SidePanel title={label} onClose={onClose}>
      <PanelForm submitLabel="Save" onClose={onClose} onSubmit={async (values) => { await onSave(items, field, values[field]); onClose(); }}>
        <p>{items.length === 1 ? items[0].host : `For the ${plural(items.length)} shown in the list.`}</p>
        {items.length > 1 && replaced > 0 && <div className="notice">{plural(replaced)} already {replaced === 1 ? 'has' : 'have'} {article} {inText}, which is replaced.</div>}
        <Field label={label} hint={hint}>
          <input name={field} list={names && 'known-names'} autoComplete="off" autoFocus defaultValue={items.length === 1 ? show(items[0][field] ?? '') : ''} {...input} />
        </Field>
        {names && <datalist id="known-names">{names.map((name) => <option key={name} value={name} />)}</datalist>}
      </PanelForm>
    </SidePanel>
  );
}

/** A detail in the table, with a button to add or change it. */
function Detail({ item, field, onEdit }) {
  const { inText, show } = DETAILS[field];
  return (
    <td className={field === 'receivedDate' ? 'nowrap' : undefined}>
      {item[field] ? show(item[field]) : <span className="muted">—</span>}
      {onEdit && <div><button type="button" className="link" aria-label={`Change the ${inText} of ${item.host}`} onClick={() => onEdit({ field, items: [item] })}>{item[field] ? 'Change' : 'Add'}</button></div>}
    </td>
  );
}

/** The table with its progress line and the button that creates everything in it. */
export function ClientTable({ clients, items, can, children }) {
  const { info, busy, running, creating, create, stop, takeOffline, work, remove, setDetail } = clients;
  const [limit, setLimit] = useState(PAGE);
  const [editing, setEditing] = useState(null);
  const ready = new Set(info.servers.filter((item) => item.canCreate).map((item) => item.name));
  const isOpen = (item) => ['waiting', 'failed'].includes(item.status);
  // Nothing of these clients is left, or nothing was changed yet.
  const isFree = (item) => item.imported && (item.status === 'offline' ? item.hasData === false : item.status === 'remove_failed' && !item.removalStarted);
  const creatable = items.filter((item) => isOpen(item) && ready.has(item.server));
  const locked = running || Boolean(busy);
  const counts = Object.entries(STATUSES).map(([status, label]) => [label, items.filter((item) => statusOf(item) === status).length]).filter(([, count]) => count);

  return (
    <section className="card">
      <div className="filters">
        {children}
        <span className="muted">{counts.map(([label, count]) => `${label}: ${count}`).join(' · ')}</span>
        <div className="push row-actions">
          {can('clients.edit') && items.length > 0 && Object.entries(DETAILS).map(([field, { inText }]) => <button key={field} type="button" onClick={() => setEditing({ field, items })}>Set {inText}</button>)}
          {can('clients.create') && creating && <button type="button" onClick={stop} disabled={Boolean(busy)}>Stop creating</button>}
          {can('clients.create') && creatable.length > 0 && (
            <button type="button" className="primary" disabled={locked} onClick={() => create(creatable)}>Create {plural(creatable.length)}</button>
          )}
        </div>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Client</th><th>Vertical name</th><th>ISE name</th><th>Received date</th><th>Website</th><th>Server</th><th>Status</th><th>Saved</th><th>Created</th><th aria-label="Actions" /></tr></thead>
          <tbody>
            {items.slice(0, limit).map((item) => (
              <tr key={item.id}>
                <td>{item.clientName || <span className="muted">Not known</span>}<div className="muted">{item.mobile}</div></td>
                {Object.keys(DETAILS).map((field) => <Detail key={field} item={item} field={field} onEdit={can('clients.edit') ? setEditing : null} />)}
                <td>{item.status === 'created' ? <a href={`https://${item.host}`} target="_blank" rel="noreferrer">{item.host}</a> : item.host}</td>
                <td>{item.server}</td>
                <td><Status item={item} steps={info.steps} offlineSteps={info.offlineSteps} /></td>
                <td className="when">{formatTime(item.savedAt)}{item.savedBy && <div className="muted">@{item.savedBy}</div>}</td>
                <td className="when">{item.createdAt ? formatTime(item.createdAt) : '—'}</td>
                <td>
                  <div className="row-actions">
                    {can('clients.create') && isOpen(item) && (ready.has(item.server)
                      ? <button type="button" aria-label={`Create ${item.host}`} disabled={locked} onClick={() => create([item])}>{item.status === 'failed' ? 'Try again' : 'Create'}</button>
                      : <span className="muted">Create is not set up for this server</span>)}
                    {can('clients.create') && item.status === 'offline' && item.clientName && ready.has(item.server) && (
                      <button type="button" aria-label={`Bring ${item.host} back online`} disabled={locked} onClick={() => create([item])}>Bring back online</button>
                    )}
                    {can('clients.remove') && item.status === 'remove_failed' && (
                      <button type="button" aria-label={`Take ${item.host} offline again`} disabled={locked} onClick={() => work('Starting…', () => takeOffline([item]))}>Try again</button>
                    )}
                    {can('clients.remove') && (isFree(item) || (isOpen(item) && !item.dnsStarted && !item.offlineAt)) && (
                      <button type="button" aria-label={`Remove ${item.host} from the list`} disabled={Boolean(busy)} onClick={() => remove(item)}>Remove</button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!items.length && <p className="empty">No clients match.</p>}
      </div>
      {items.length > limit && <div className="card-foot"><button type="button" onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, items.length - limit)} more of {items.length}</button></div>}
      {editing && <DetailPanel {...editing} names={editing.field === 'receivedDate' ? null : optionsOf(info.saved, editing.field)} onSave={setDetail} onClose={() => setEditing(null)} />}
    </section>
  );
}

const optionsOf = (items, key) => [...new Set(items.map((item) => item[key]).filter(Boolean))].sort();
const verticalsOf = (items) => optionsOf(items, 'verticalName');

const statusLabel = (item) => STATUSES[statusOf(item)] ?? item.status;

async function download(items, days, extension) {
  let blob;
  if (extension === 'csv') blob = new Blob([csvText(items, statusLabel)], { type: 'text/csv;charset=utf-8' });
  else {
    const { default: writeExcelFile } = await import('write-excel-file/universal-single-thread');
    blob = await writeExcelFile(excelCells(items, statusLabel), { columns: excelColumns() }).toBlob();
  }
  saveFile(blob, reportName(days, extension));
}

const ANY_DAY = { from: '', to: '' };

// A value that no name can have, because names are trimmed.
const NO_VERTICAL = ' ';

export default function SavedClients({ clients, can }) {
  const { info, busy, message, work } = clients;
  const [days, setDays] = useState({ dateKey: 'createdAt', ...ANY_DAY });
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [server, setServer] = useState('');
  const [mainDomain, setMainDomain] = useState('');
  const [vertical, setVerticalFilter] = useState('');
  if (!info) return <Messages busy={busy || (message ? '' : 'Loading…')} message={message} />;

  const text = search.trim().toLowerCase();
  const shown = info.saved.filter((item) => (!text || `${item.clientName} ${item.verticalName ?? ''} ${item.iseName ?? ''} ${item.mobile} ${item.host}`.toLowerCase().includes(text))
    && (!status || statusOf(item) === status)
    && (!server || item.server === server)
    && (!mainDomain || item.mainDomain === mainDomain)
    && (!vertical || (item.verticalName ?? NO_VERTICAL) === vertical)
    && isBetween(item[days.dateKey], days.from, days.to)).reverse();
  const today = dayOf(Date.now());
  const wrongOrder = days.from && days.to && days.from > days.to;

  return (
    <>
      <Messages busy={busy} message={message} />
      {info.saved.length ? (
        <ClientTable clients={clients} items={shown} can={can}>
          <input type="search" aria-label="Search saved clients" placeholder="Search name, vertical, ISE, number or website" value={search} onChange={(event) => setSearch(event.target.value)} />
          <select aria-label="Status" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">Any status</option>
            {Object.entries(STATUSES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <select aria-label="Server" value={server} onChange={(event) => setServer(event.target.value)}>
            <option value="">All servers</option>
            {optionsOf(info.saved, 'server').map((name) => <option key={name}>{name}</option>)}
          </select>
          <select aria-label="Main domain" value={mainDomain} onChange={(event) => setMainDomain(event.target.value)}>
            <option value="">All main domains</option>
            {optionsOf(info.saved, 'mainDomain').map((name) => <option key={name}>{name}</option>)}
          </select>
          <select aria-label="Vertical name" value={vertical} onChange={(event) => setVerticalFilter(event.target.value)}>
            <option value="">All verticals</option>
            <option value={NO_VERTICAL}>No vertical name</option>
            {verticalsOf(info.saved).map((name) => <option key={name}>{name}</option>)}
          </select>
          <div className="date-row">
            <select aria-label="Date to filter by" value={days.dateKey} onChange={(event) => setDays({ ...days, dateKey: event.target.value })}>
              <option value="createdAt">Created date</option>
              <option value="savedAt">Saved date</option>
            </select>
            <label>From <input type="date" value={days.from} max={today} onChange={(event) => setDays({ ...days, from: event.target.value })} /></label>
            <label>To <input type="date" value={days.to} max={today} onChange={(event) => setDays({ ...days, to: event.target.value })} /></label>
            <button type="button" onClick={() => setDays({ ...days, from: today, to: today })}>Today</button>
            {(days.from || days.to) && <button type="button" onClick={() => setDays({ ...days, ...ANY_DAY })}>All dates</button>}
            {wrongOrder && <span className="field-error">The From date is after the To date.</span>}
            <div className="push row-actions">
              {[['xlsx', 'Excel'], ['csv', 'CSV']].map(([extension, name]) => (
                <button key={extension} type="button" className="primary" disabled={!shown.length || Boolean(busy)} onClick={() => work('Preparing the file…', () => download(shown, days, extension))}>Download {name}</button>
              ))}
            </div>
          </div>
        </ClientTable>
      ) : <div className="card"><p className="empty">No clients are saved yet. Upload them under Add clients.</p></div>}
    </>
  );
}
