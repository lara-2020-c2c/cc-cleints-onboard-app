import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, CircleStop, Play, RefreshCw } from 'lucide-react';
import { ErrorBox, PageHeader, PanelForm, Field, Pill, SidePanel, jsonOptions } from './ui.jsx';

const STATUS = {
  queued: ['Waiting', ''],
  running: ['Running', 'info'],
  success: ['Success', 'good'],
  failed: ['Failed', 'bad'],
  stopped: ['Stopped', 'warn'],
  skipped: ['Not started', ''],
};
const POLL_MS = 2000;

const short = (commit) => commit?.slice(0, 7);
const when = (value) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function duration(from, to) {
  const seconds = Math.max(0, Math.round((to - from) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const Ball = ({ status }) => <span className={`ball ${status}`} role="img" aria-label={STATUS[status][0]} title={STATUS[status][0]} />;
const StatusPill = ({ status }) => <Pill tone={STATUS[status][1]}>{STATUS[status][0]}</Pill>;

/** One row per server and one column per stage, like the stage view of Jenkins. */
function StageView({ build, stages, selected, onSelect }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (build.status !== 'running') return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [build.status]);

  return (
    <section className="card">
      <div className="table-wrap">
        <table className="stage-view">
          <thead><tr><th>Server</th>{stages.map((name) => <th key={name}>{name}</th>)}</tr></thead>
          <tbody>
            {build.servers.map((server) => (
              <tr key={server.name} className={server.name === selected ? 'selected' : ''}>
                <th scope="row">
                  <button type="button" className="link" aria-pressed={server.name === selected} onClick={() => onSelect(server.name)}><Ball status={server.status} />{server.name}</button>
                  <span className="muted">{server.fromCommit ? short(server.fromCommit) : 'unknown'} → {short(build.commit)}</span>
                </th>
                {stages.map((name) => {
                  const index = server.stages.findIndex((stage) => stage.name === name);
                  if (index < 0) return <td key={name} className="stage" />;
                  const next = server.stages[index + 1];
                  const state = next ? 'success' : server.status;
                  const end = next?.at ?? (server.finishedAt ? Date.parse(server.finishedAt) : now);
                  return <td key={name} className={`stage ${state}`}>{duration(server.stages[index].at, end)}<span>{STATUS[state][0]}</span></td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** The log of one server. Only the new part is read each time. */
function ConsoleOutput({ api, id, server, status }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const box = useRef(null);
  const atEnd = useRef(true);

  useEffect(() => {
    let ended = false;
    let timer;
    let length = 0;
    async function read() {
      try {
        const part = await api(`/api/deployments/${id}/log?${new URLSearchParams({ server, from: length })}`);
        if (ended) return;
        length += part.text.length;
        if (part.text) setText((current) => current + part.text);
        setError('');
      } catch (failure) {
        if (!ended) setError(failure.message);
      }
      if (!ended && ['queued', 'running'].includes(status)) timer = setTimeout(read, POLL_MS);
    }
    setText('');
    read();
    return () => { ended = true; clearTimeout(timer); };
  }, [api, id, server, status]);

  useEffect(() => {
    if (atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);

  return (
    <>
      <h2 className="section-title">Console output: {server}</h2>
      <ErrorBox>{error}</ErrorBox>
      <pre
        ref={box}
        className="console"
        tabIndex={0}
        aria-label={`Console output of ${server}`}
        onScroll={({ currentTarget: at }) => { atEnd.current = at.scrollHeight - at.scrollTop - at.clientHeight < 40; }}
      >
        {text || (status === 'skipped' ? 'This server was not started, so it keeps its version.' : 'Waiting for output…')}
      </pre>
    </>
  );
}

function Build({ api, build, stages, canRun, onChanged }) {
  const [chosen, setChosen] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const active = build.servers.find((server) => server.status === 'running')
    ?? build.servers.find((server) => ['failed', 'stopped'].includes(server.status)) ?? build.servers.at(-1);
  const server = build.servers.find((item) => item.name === chosen) ?? active;

  async function stop() {
    setError('');
    try {
      setMessage((await api(`/api/deployments/${build.id}/stop`, { method: 'POST' })).message);
    } catch (failure) {
      setError(failure.message);
    }
    onChanged();
  }

  return (
    <>
      <PageHeader
        title={<span className="build-title"><Ball status={build.status} />Build #{build.id}</span>}
        description={`Started ${when(build.startedAt)}${build.startedBy ? ` by @${build.startedBy}` : ''}${build.finishedAt ? `, took ${duration(Date.parse(build.startedAt), Date.parse(build.finishedAt))}` : ''}`}
      >
        <StatusPill status={build.status} />
        {canRun && build.status === 'running' && <button type="button" className="danger-solid" disabled={build.stopping} onClick={stop}><CircleStop size={16} aria-hidden="true" />{build.stopping ? 'Stopping…' : 'Stop'}</button>}
      </PageHeader>
      <div role="status">{message && build.status === 'running' && <div className="notice">{message}</div>}</div>
      <ErrorBox>{error}</ErrorBox>
      <dl className="card padded facts">
        <dt>Repository</dt><dd>{build.repositoryLabel}</dd>
        <dt>Branch</dt><dd className="mono">{build.branch}</dd>
        <dt>Version</dt><dd><span className="mono">{short(build.commit)}</span> {build.subject}</dd>
        {build.scripts.length > 0 && <><dt>Confirmed database scripts</dt><dd className="mono">{build.scripts.join(', ')}</dd></>}
      </dl>
      <h2 className="section-title">Stage view</h2>
      <StageView build={build} stages={stages} selected={server.name} onSelect={setChosen} />
      {build.servers.filter((item) => item.message && item.status !== 'success').map((item) => (
        <div key={item.name} className={`notice ${item.status === 'failed' ? 'bad' : ''}`}><strong>{item.name}:</strong> {item.message}</div>
      ))}
      <ConsoleOutput key={`${build.id} ${server.name}`} api={api} id={build.id} server={server.name} status={server.status} />
    </>
  );
}

function ServerState({ server, commit }) {
  if (server.reason) return <span className="field-error">{server.reason}</span>;
  if (!server.version) return <Pill>Unknown version</Pill>;
  return server.version.commit === commit ? <Pill tone="good">Has this version</Pill> : <Pill tone="info">Different version</Pill>;
}

function BuildForm({ api, repositories, running, onStarted }) {
  const [repository, setRepository] = useState(repositories[0].id);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [branch, setBranch] = useState('');
  const [commit, setCommit] = useState('');
  const [servers, setServers] = useState([]);
  const [checked, setChecked] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(async (fresh = false) => {
    setLoading(true);
    setError('');
    try {
      const next = await api(`/api/deployments/versions/${repository}${fresh ? '?fresh=1' : ''}`);
      setData(next);
      setError(next.error ?? '');
      const usual = next.branches.find((item) => item.name === 'production_deployment') ?? next.branches[0];
      setBranch(usual?.name ?? '');
      setCommit(usual?.commits[0] ?? '');
      setServers([]);
      setChecked(false);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [api, repository]);
  useEffect(() => { load(); }, [load]);

  const commits = data?.branches.find((item) => item.name === branch)?.commits ?? [];
  const canHave = (server) => !server.reason && (!server.branches || server.branches.includes(branch));
  const chosen = data?.servers.filter((server) => servers.includes(server.name) && canHave(server)) ?? [];
  const scripts = commit ? [...new Set(chosen.flatMap((server) => data.commits[commit].scripts.filter((name) => !server.scripts.includes(name))))] : [];
  const older = chosen.filter((server) => commits.includes(server.version?.commit) && commits.indexOf(server.version.commit) < commits.indexOf(commit));

  function chooseBranch(name) {
    setBranch(name);
    setCommit(data.branches.find((item) => item.name === name).commits[0]);
    setChecked(false);
  }
  const toggle = (name) => {
    setServers(servers.includes(name) ? servers.filter((item) => item !== name) : [...servers, name]);
    setChecked(false);
  };

  return (
    <>
      <PageHeader title="Build with parameters" description="Choose what to deploy, and where. Servers are updated one after the other.">
        <button type="button" onClick={() => load(true)} disabled={loading}><RefreshCw size={16} className={loading ? 'spin' : ''} aria-hidden="true" />{loading ? 'Reading…' : 'Read again'}</button>
      </PageHeader>
      <ErrorBox>{error}</ErrorBox>
      {!data && loading && <p className="muted">Reading the branches from GitHub and the current version of each server…</p>}
      {data && (
        <fieldset disabled={loading}>
          <section className="panel parameters">
            <Field label="Repository" hint={repositories.find((item) => item.id === repository).address}>
              <select value={repository} onChange={(event) => { setData(null); setRepository(event.target.value); }}>
                {repositories.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </Field>
            <Field label="Branch">
              <select value={branch} onChange={(event) => chooseBranch(event.target.value)}>
                {data.branches.map((item) => <option key={item.name}>{item.name}</option>)}
              </select>
            </Field>
            <Field label="Version" hint={commit && `By ${data.commits[commit].author}. The newest 30 versions of the branch are listed.`}>
              <select value={commit} onChange={(event) => { setCommit(event.target.value); setChecked(false); }}>
                {commits.map((id, index) => <option key={id} value={id}>{index ? '' : 'Latest: '}{short(id)}, {when(data.commits[id].date)}, {data.commits[id].subject.slice(0, 80)}</option>)}
              </select>
            </Field>
          </section>
          <section className="card">
            <div className="table-wrap">
              <table>
                <thead><tr><th className="tick" aria-label="Choose" /><th>Server</th><th>Current version</th><th className="num">Clients</th><th>Status</th></tr></thead>
                <tbody>
                  {data.servers.map((server) => (
                    <tr key={server.name}>
                      <td className="tick"><input type="checkbox" aria-label={server.name} disabled={!canHave(server)} checked={chosen.includes(server)} onChange={() => toggle(server.name)} /></td>
                      <td>{server.name}{!server.branches && !server.reason && <> <Pill tone="warn">Test server</Pill></>}</td>
                      <td>{server.version ? <><span className="mono">{short(server.version.commit)}</span> <span className="muted">{when(server.version.date)}, {server.version.branch}</span></> : <span className="muted">Not known</span>}</td>
                      <td className="num">{server.clients ?? ''}</td>
                      <td>{canHave(server) || server.reason ? <ServerState server={server} commit={commit} /> : <span className="muted">Only {server.branches.join(', ')} can go to this live server</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          {older.length > 0 && <div className="notice"><strong>This is an older version than the one on {older.map((server) => server.name).join(', ')}.</strong> The database is not changed back, so the older version may not work with it.</div>}
          {scripts.length > 0 && (
            <div className="notice">
              <strong>New database scripts in this version</strong>
              <ul className="host-list mono">{scripts.map((name) => <li key={name}>{name}</li>)}</ul>
              <p>The client app does not run these by itself, and neither does this page. Without them, parts of the new version can fail even when the deployment shows Success. Ask the developer which ones must be run by hand, and whether before or after the deployment.</p>
              <label className="check"><input type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} />I have checked these scripts with the developer</label>
            </div>
          )}
          {running && <div className="notice">Another deployment is running. Wait until it is finished.</div>}
          <button type="button" className="primary" disabled={!commit || !chosen.length || running || (scripts.length > 0 && !checked)} onClick={() => setConfirming(true)}><Play size={16} aria-hidden="true" />Build and deploy</button>
        </fieldset>
      )}
      {confirming && (
        <SidePanel title="Deploy this version" onClose={() => setConfirming(false)}>
          <PanelForm
            submitLabel="Deploy"
            busyLabel="Starting…"
            onClose={() => setConfirming(false)}
            onSubmit={async (values) => {
              if (values.word.trim() !== 'DEPLOY') throw new Error('Type DEPLOY in capital letters');
              onStarted(await api('/api/deployments', jsonOptions('POST', { repository, branch, commit, servers: chosen.map((server) => server.name), scripts })));
            }}
          >
            <p>Version <span className="mono">{short(commit)}</span> of <span className="mono">{branch}</span> goes to:</p>
            <ul className="host-list">{chosen.map((server) => <li key={server.name}>{server.name} ({server.clients} client{server.clients === 1 ? '' : 's'})</li>)}</ul>
            <p>Clients stay online during the build. Then the client app restarts, and <strong>all clients on that server are interrupted for a short time</strong>.</p>
            <p>The database is backed up first. If the new version does not work, the previous version is put back.</p>
            <Field label="Type DEPLOY to continue"><input name="word" autoComplete="off" required autoFocus /></Field>
          </PanelForm>
        </SidePanel>
      )}
    </>
  );
}

function Overview({ builds, onOpen }) {
  return (
    <>
      <PageHeader title="Client app" description="Builds the code from GitHub and deploys it to the client servers" />
      <section className="card">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Build</th><th>Version</th><th>Servers</th><th>Started</th><th>Result</th></tr></thead>
            <tbody>
              {builds.map((build) => (
                <tr key={build.id}>
                  <td><button type="button" className="link" onClick={() => onOpen(String(build.id))}><Ball status={build.status} />#{build.id}</button></td>
                  <td><span className="mono">{short(build.commit)}</span> <span className="muted">{build.branch}</span></td>
                  <td>{build.servers.map((server) => <div key={server.name} className="nowrap"><Ball status={server.status} /> {server.name}</div>)}</td>
                  <td className="nowrap">{when(build.startedAt)}{build.startedBy && <div className="muted">@{build.startedBy}</div>}</td>
                  <td><StatusPill status={build.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {!builds.length && <p className="empty">Nothing was deployed from here yet.</p>}
        </div>
      </section>
    </>
  );
}

/** view is empty for the overview, "new" for the form, or the number of a build. */
export default function Deployments({ api, canRun, view = '', onOpen }) {
  const [data, setData] = useState(null);
  const [older, setOlder] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await api('/api/deployments'));
      setError('');
    } catch (failure) {
      setError(failure.message);
    }
  }, [api]);
  const running = data?.builds.some((build) => build.status === 'running') ?? false;
  useEffect(() => {
    load();
    const timer = setInterval(load, running ? POLL_MS : 15_000);
    return () => clearInterval(timer);
  }, [load, running]);

  const isBuild = /^\d+$/.test(view);
  const listed = isBuild ? data?.builds.find((item) => String(item.id) === view) : undefined;
  const missing = isBuild && data && !listed;
  useEffect(() => {
    setOlder(null);
    // The list only has the newest ones.
    if (missing) api(`/api/deployments/${view}`).then(setOlder, (failure) => setError(failure.message));
  }, [api, missing, view]);
  const build = listed ?? older;

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb">
        <button type="button" className="link" onClick={() => onOpen('')}>Deployments</button>
        <ChevronRight size={14} aria-hidden="true" /><span>{view === 'new' ? 'Build with parameters' : isBuild ? `#${view}` : 'Client app'}</span>
      </nav>
      <ErrorBox>{error}</ErrorBox>
      {data && (
        <div className="jobs">
          <aside>
            <div className="job-menu">
              <button type="button" aria-current={!view ? 'page' : undefined} onClick={() => onOpen('')}>Status</button>
              {canRun && <button type="button" aria-current={view === 'new' ? 'page' : undefined} onClick={() => onOpen('new')}><Play size={15} aria-hidden="true" />Build with parameters</button>}
            </div>
            <div className="card">
              <h2 className="history-title">Build history</h2>
              <ol className="history">
                {data.builds.map((item) => (
                  <li key={item.id}>
                    <button type="button" aria-current={view === String(item.id) ? 'page' : undefined} onClick={() => onOpen(String(item.id))}>
                      <Ball status={item.status} /><span><strong>#{item.id}</strong> <span className="mono">{short(item.commit)}</span><small>{when(item.startedAt)}</small></span>
                    </button>
                  </li>
                ))}
              </ol>
              {!data.builds.length && <p className="empty">No builds yet</p>}
            </div>
          </aside>
          <div className="job-main">
            {view === 'new' && canRun && <BuildForm api={api} repositories={data.repositories} running={running} onStarted={(started) => { load(); onOpen(String(started.id)); }} />}
            {isBuild && build && <Build key={build.id} api={api} build={build} stages={data.stages} canRun={canRun} onChanged={load} />}
            {!isBuild && !(view === 'new' && canRun) && <Overview builds={data.builds} onOpen={onOpen} />}
          </div>
        </div>
      )}
    </>
  );
}
