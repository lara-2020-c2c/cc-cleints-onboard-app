import { useRef, useState } from 'react';
import Placement from './Placement.jsx';
import { ClientTable, Messages, plural } from './SavedClients.jsx';
import { COLUMNS, rowsFromSheet, templateCells, templateColumns } from './sheet.js';
import { jsonOptions } from './ui.jsx';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PAGE = 50;
const PLACE = ['mainDomain', 'server'];

async function downloadTemplate() {
  const { default: writeExcelFile } = await import('write-excel-file/universal-single-thread');
  const blob = await writeExcelFile(templateCells(), { columns: templateColumns() }).toBlob();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'new-clients.xlsx';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function readFile(file) {
  if (!file.name.toLowerCase().endsWith('.xlsx')) throw new Error('Choose an Excel file ending in .xlsx.');
  if (file.size > MAX_FILE_BYTES) throw new Error('The file is larger than 2 MB.');
  const { readSheet } = await import('read-excel-file/universal-single-thread');
  let cells;
  try {
    cells = await readSheet(await file.arrayBuffer());
  } catch {
    throw new Error('This file could not be read. Save it again as an Excel workbook (.xlsx) and retry.');
  }
  return rowsFromSheet(cells);
}

function Field({ column, row, options, onChange, onSuggestion }) {
  const error = row.errors?.[column.key];
  const props = {
    'aria-label': `${column.title}, row ${row.number}`,
    'aria-invalid': Boolean(error),
    value: row[column.key],
    onChange: (event) => onChange(event.target.value),
  };
  return (
    <td>
      {options ? (
        <select {...props} title={row[column.key]}>
          <option value="">Choose</option>
          {row[column.key] && !options.includes(row[column.key]) && <option>{row[column.key]}</option>}
          {options.map((option) => <option key={option}>{option}</option>)}
        </select>
      ) : <input {...props} />}
      {error && <div className="field-error">{error}</div>}
      {column.key === 'subdomain' && row.suggestions?.length > 0 && (
        <div className="suggestions">
          {row.suggestions.map((name) => <button key={name} type="button" onClick={() => onSuggestion(name)}>{name}</button>)}
        </div>
      )}
    </td>
  );
}

/** How many clients go where, for example "50 on a.com, server one". */
function SplitSummary({ rows }) {
  const groups = Map.groupBy(rows.filter((row) => row.mainDomain && row.server), (row) => `${row.mainDomain} ${row.server}`);
  if (!groups.size) return null;
  return (
    <div className="card table-wrap split-summary">
      <table>
        <thead><tr><th>Main domain</th><th>Server</th><th className="num">Clients</th></tr></thead>
        <tbody>
          {[...groups.values()].map((list) => (
            <tr key={`${list[0].mainDomain} ${list[0].server}`}><td>{list[0].mainDomain}</td><td>{list[0].server}</td><td className="num">{list.length}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Remembered in this browser tab, so reloading the page still shows the clients of this upload.
const batchMemory = {
  get: () => sessionStorage.getItem('batch') ?? '',
  set: (value) => sessionStorage.setItem('batch', value),
};

const hasProblem = (row) => Object.values(row.errors || {}).some(Boolean);

export default function Onboarding({ api, can, clients }) {
  const { info, busy, message, setMessage, work, reload } = clients;
  const [rows, setRows] = useState([]);
  const [upload, setUpload] = useState(0);
  const [placed, setPlaced] = useState(false);
  const [checked, setChecked] = useState(false);
  const [warnings, setWarnings] = useState([]);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [batch, setBatch] = useState(batchMemory.get);
  const nextId = useRef(1);

  const plain = (list) => list.map((row) => Object.fromEntries(COLUMNS.map(({ key }) => [key, row[key]])));
  const send = (path, body) => api(path, jsonOptions('POST', body));
  const rememberBatch = (value) => { batchMemory.set(value); setBatch(value); };

  /** Keeps what the file said about the place, so the clients can be split again differently. */
  function show(result, list) {
    setRows(result.rows.map((row, index) => ({ ...row, id: list[index].id, wanted: list[index].wanted })));
    setWarnings(result.warnings);
    setChecked(true);
    setPlaced(true);
  }
  const check = async (list) => show(await send('/api/onboarding/check', { rows: plain(list) }), list);

  const openFile = (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    work('Reading the file…', async () => {
      const list = (await readFile(file)).map((row) => ({ ...row, id: nextId.current++, wanted: { mainDomain: row.mainDomain, server: row.server } }));
      setRows(list);
      setUpload((number) => number + 1);
      setWarnings([]);
      setChecked(false);
      setPlaced(false);
      setOnlyProblems(false);
      setLimit(PAGE);
      rememberBatch('');
      // Counts change while other clients are created.
      await reload();
      if (list.every((row) => row.mainDomain && row.server)) await check(list);
    });
  };

  const split = (servers, domains) => work('Splitting and checking…', async () => {
    const list = rows.map((row) => ({ ...row, ...row.wanted }));
    show(await send('/api/onboarding/split', { rows: plain(list), servers, domains }), list);
  });

  const change = (id, key, value) => {
    setChecked(false);
    const list = rows.map((row) => (row.id === id
      ? {
        ...row,
        [key]: value,
        wanted: PLACE.includes(key) ? { ...row.wanted, [key]: value } : row.wanted,
        errors: { ...row.errors, [key]: undefined },
        suggestions: key === 'subdomain' ? [] : row.suggestions,
      }
      : row));
    setRows(list);
    return list;
  };

  const removeRow = (id) => {
    const list = rows.filter((row) => row.id !== id);
    setRows(list);
    setChecked(false);
    if (list.length) work('Checking…', () => check(list));
    else setWarnings([]);
  };

  const good = rows.filter((row) => !hasProblem(row));
  const problems = rows.length - good.length;
  const save = () => work('Checking the names in Hostinger again and saving. This can take a minute or two…', async () => {
    const result = await send('/api/onboarding/confirm', { rows: plain(good), batch }).catch(async (error) => {
      // A name was taken since the last check: show the new problems.
      if (error.status === 409) await check(rows);
      throw error.status === 409 ? new Error('Something changed since the last check. Fix the marked rows and try again.') : error;
    });
    const rest = rows.filter(hasProblem);
    setRows(rest);
    setWarnings([]);
    setOnlyProblems(false);
    rememberBatch(result.batch);
    setMessage({ text: `${plural(result.count)} saved. Their names are reserved here, but the websites are not created yet.${rest.length ? ` ${plural(rest.length)} with problems stay in the list above.` : ''}` });
    await reload();
  });

  const options = { server: info?.servers.filter((item) => item.canCreate).map((item) => item.name) ?? [], mainDomain: info?.domains.map((item) => item.domain) ?? [] };
  const unplaced = rows.filter((row) => !row.wanted.mainDomain || !row.wanted.server).length;
  const listed = rows.map((row, index) => ({ ...row, number: index + 1 })).filter((row) => !onlyProblems || hasProblem(row));
  const current = info?.saved.filter((item) => batch && item.batch === batch) ?? [];

  return (
    <>
      {can('clients.add') && (
        <div className="panel">
          <h2>Upload new clients</h2>
          <p className="muted">Fill in only the client name, WhatsApp number and subdomain name. You choose the servers and main domains after the upload.</p>
          <div className="actions">
            <button type="button" onClick={() => work('Preparing…', downloadTemplate)} disabled={Boolean(busy)}>Download template</button>
            <label>Excel file
              <input type="file" accept=".xlsx" onChange={openFile} disabled={Boolean(busy) || !info} />
            </label>
          </div>
        </div>
      )}

      {info && unplaced > 0 && (
        <fieldset disabled={Boolean(busy)}>
          <Placement key={upload} api={api} info={info} count={unplaced} onSplit={split} />
        </fieldset>
      )}

      <Messages busy={busy} message={message} />
      {warnings.map((warning) => <div key={warning} className="notice">{warning}</div>)}

      {rows.length > 0 && placed && (
        <>
          <SplitSummary rows={rows} />
          <fieldset className="card" disabled={Boolean(busy)}>
            <div className="filters">
              <strong>{plural(rows.length)}{!checked ? ', not checked yet' : problems ? `, ${problems} need changes` : ', all ready'}</strong>
              {problems > 0 && (
                <label className="check"><input type="checkbox" checked={onlyProblems} onChange={(event) => setOnlyProblems(event.target.checked)} />Show only those that need changes</label>
              )}
              <div className="push row-actions">
                <button type="button" onClick={() => work('Checking…', () => check(rows))}>Check again</button>
                <button type="button" className="primary" onClick={save} disabled={!checked || !good.length}>Save {plural(good.length)}</button>
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>#</th>{COLUMNS.map((column) => <th key={column.key}>{column.title}</th>)}<th aria-label="Actions" /></tr></thead>
                <tbody>
                  {listed.slice(0, limit).map((row) => (
                    <tr key={row.id}>
                      <td className="muted">{row.number}</td>
                      {COLUMNS.map((column) => (
                        <Field
                          key={column.key}
                          column={column}
                          row={row}
                          options={options[column.key]}
                          onChange={(value) => change(row.id, column.key, value)}
                          onSuggestion={(name) => {
                            const list = change(row.id, 'subdomain', name);
                            work('Checking…', () => check(list));
                          }}
                        />
                      ))}
                      <td><button type="button" aria-label={`Remove row ${row.number}`} onClick={() => removeRow(row.id)}>Remove</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {listed.length > limit && <div className="card-foot"><button type="button" onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, listed.length - limit)} more of {listed.length}</button></div>}
          </fieldset>
        </>
      )}

      {current.length > 0 && (
        <>
          <h2 className="section-title">Saved from this upload ({current.length})</h2>
          <ClientTable clients={clients} items={current} can={can} />
        </>
      )}
      {info && !rows.length && <p className="muted">All clients, also from earlier uploads, are under <a href="#saved">Saved clients</a>.</p>}
    </>
  );
}
