import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { problem } from './remote.js';
import { runOnServer } from './tunnel.js';

const SCRIPT = readFileSync(new URL('./deploy.py', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
export const STAGES = ['Check', 'Download', 'Build', 'Backup', 'Switch', 'Verify'];
// Until here nothing on the live website was changed, so an update can still be stopped.
const LAST_STOPPABLE = STAGES.indexOf('Backup');

const RUNS = '/var/lib/cc-deploy/runs';
const KEEP_MS = 60_000;
const RETRY_MS = 10_000;
const GIVE_UP_MS = 15 * 60 * 1000;
const LONGEST_MS = 3 * 60 * 60 * 1000;
const MAX_LOG = 2_000_000;

const refuse = (status, message) => Object.assign(new Error(message), { status, expose: true });
const now = () => new Date().toISOString();
const short = (commit) => commit.slice(0, 7);

/**
 * Updates the client app on the servers, one server after the other. Each update runs on the server
 * by itself and writes a log there. This app only follows that log, so it can lose the connection
 * or be restarted meanwhile.
 */
export function createDeployments({
  db, overview, audit, targets, repositories, privateKey, isServerBusy = () => false,
  run = runOnServer, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const sql = {
    list: db.prepare('SELECT * FROM deployments ORDER BY id DESC LIMIT 50'),
    find: db.prepare('SELECT * FROM deployments WHERE id = ?'),
    active: db.prepare("SELECT * FROM deployments WHERE status = 'running' ORDER BY id LIMIT 1"),
    add: db.prepare(`INSERT INTO deployments (repository, branch, commit_id, subject, scripts, run_key, status, started_at, started_by)
      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`),
    finish: db.prepare('UPDATE deployments SET status = ?, finished_at = ? WHERE id = ?'),
    stopping: db.prepare('UPDATE deployments SET stopping = 1 WHERE id = ?'),
    servers: db.prepare('SELECT id, deployment_id, server, ip, from_commit, status, stages, message, started_at, finished_at FROM deployment_servers WHERE deployment_id = ? ORDER BY id'),
    addServer: db.prepare('INSERT INTO deployment_servers (deployment_id, server, ip, from_commit) VALUES (?, ?, ?, ?)'),
    beginServer: db.prepare("UPDATE deployment_servers SET status = 'running', started_at = ? WHERE id = ?"),
    endServer: db.prepare('UPDATE deployment_servers SET status = ?, message = ?, finished_at = ? WHERE id = ?'),
    setStages: db.prepare('UPDATE deployment_servers SET stages = ? WHERE id = ?'),
    received: db.prepare('SELECT log_bytes FROM deployment_servers WHERE id = ?'),
    addLog: db.prepare(`UPDATE deployment_servers SET log = CASE WHEN length(log) < ${MAX_LOG} THEN log || ? ELSE log END, log_bytes = ? WHERE id = ?`),
    log: db.prepare('SELECT substr(log, ?) AS text FROM deployment_servers WHERE deployment_id = ? AND server = ?'),
  };

  const serverSettings = (name, ip) => ({ host: ip, username: targets[name].username, hostKey: targets[name].hostKey, privateKey });
  const scriptWith = (settings) => `SETTINGS = '${Buffer.from(JSON.stringify(settings)).toString('base64')}'\n${SCRIPT}`;
  const settingsFor = (name, repository) => {
    const { envFile, port, restart, deploy } = targets[name];
    const { url, scripts } = repositories[repository];
    return { envFile, port, restart, url, scripts, folder: deploy.folder, nodePath: deploy.nodePath, keep: deploy.keep ?? [] };
  };

  /** Runs a step that only reads. */
  async function ask(step, name, ip, settings) {
    const output = await run(serverSettings(name, ip), `python3 - ${step}`, scriptWith(settings), 3 * 60 * 1000);
    const data = /^DATA (\S+)$/m.exec(output)?.[1];
    if (data) return JSON.parse(inflateSync(Buffer.from(data, 'base64')).toString());
    console.error(`Reading ${step} on ${name}:`, output.slice(-1000));
    throw problem(/^PROBLEM: (.+)$/m.exec(output)?.[1] ?? `${name} gave an unexpected answer`);
  }

  // ------------------------------------------------------------------ versions

  const kept = new Map();
  /** Remembers an answer for a minute, and lets several people wait for the same one. */
  function remember(key, fresh, read) {
    const old = kept.get(key);
    if (old && !fresh && Date.now() - old.at < KEEP_MS) return old.answer;
    const answer = read();
    kept.set(key, { at: Date.now(), answer });
    answer.catch(() => kept.delete(key));
    return answer;
  }

  async function addresses() {
    const { inventory } = await overview.snapshot({ withBilling: false });
    return new Map(inventory.servers.map((server) => [server.name, server.state === 'running' ? server.ips[0] : undefined]));
  }

  const readVersions = (repository, fresh) => remember(repository, fresh, async () => {
    const { url, scripts, readFrom } = repositories[repository];
    const ip = (await addresses()).get(readFrom);
    if (!ip) throw problem(`${readFrom} is not running, and the branches are read through it.`);
    return ask('versions', readFrom, ip, { url, scripts });
  });

  const readServer = (name, repository, ip, fresh) => remember(`${repository}/${name}`, fresh, () => ask('status', name, ip, settingsFor(name, repository)));

  async function serversOf(repository, fresh) {
    const ips = await addresses();
    return Promise.all(Object.keys(targets).filter((name) => ips.has(name) && targets[name].deploy !== undefined).map(async (name) => {
      const { deploy, whyNoDeploy = null } = targets[name];
      const server = { name, branches: deploy?.branches ?? null, reason: whyNoDeploy };
      if (!deploy) return server;
      if (!ips.get(name)) return { ...server, reason: 'This server is not running.' };
      try {
        const found = await readServer(name, repository, ips.get(name), fresh);
        const reason = !found.installed ? 'The client app is not installed on this server.'
          : !found.running ? 'The client app does not answer on this server. Repair it first.' : null;
        return { ...server, ...found, reason };
      } catch (error) {
        return { ...server, reason: `This server could not be read. ${error.message}` };
      }
    }));
  }

  // ------------------------------------------------------------------ the work

  /** Splits the output of the server into the log that people see and the marks in between. */
  function reader(row, runId) {
    const markLine = new RegExp(`^\\[\\[${runId}:(stage|result):(.+)\\]\\]$`);
    let bytes = sql.received.get(row.id).log_bytes;
    let rest = Buffer.alloc(0);
    let result = null;
    const stages = JSON.parse(row.stages);
    return {
      get offset() { return bytes; },
      get result() { return result; },
      /** After a lost connection the last unfinished line comes again. */
      restart() { rest = Buffer.alloc(0); },
      take(chunk) {
        const all = Buffer.concat([rest, chunk]);
        const end = all.lastIndexOf('\n') + 1;
        rest = all.subarray(end);
        if (!end) return;
        const shown = [];
        for (const line of all.toString('utf8', 0, end).split('\n').slice(0, -1)) {
          const [, kind, value] = markLine.exec(line) ?? [];
          if (kind === 'result') result = JSON.parse(Buffer.from(value, 'base64').toString());
          else if (kind === 'stage') {
            const [name, seconds] = value.split(':');
            stages.push({ name, at: Number(seconds) * 1000 });
          } else shown.push(`${line}\n`);
        }
        bytes += end;
        // Together, so that a restart of this app continues at exactly the right place.
        db.transaction(() => {
          sql.setStages.run(JSON.stringify(stages), row.id);
          sql.addLog.run(shown.join(''), bytes, row.id);
        });
      },
    };
  }

  const runIdOf = (deployment, row) => `${row.id}-${deployment.run_key}`;

  async function launch(deployment, row) {
    const id = runIdOf(deployment, row);
    const folder = `${RUNS}/${id}`;
    const settings = {
      ...settingsFor(row.server, deployment.repository),
      id,
      branch: deployment.branch,
      commit: deployment.commit_id,
      confirmedScripts: JSON.parse(deployment.scripts),
    };
    // The second mkdir fails when this update was started before, so it can never run twice.
    const output = await run(serverSettings(row.server, row.ip), `mkdir -p -m 700 /var/lib/cc-deploy ${RUNS} && mkdir -m 700 ${folder} && cat > ${folder}/deploy.py && cd / && `
      + `{ setsid python3 ${folder}/deploy.py run ${id} > ${folder}/log 2>&1 < /dev/null & echo $! > ${folder}/pid; } && echo STARTED`, scriptWith(settings), 60_000);
    if (!/^STARTED$/m.test(output)) throw problem(`The update could not be started. ${output.trim().slice(-200)}`);
  }

  /** Follows the log until the update is finished. */
  async function follow(deployment, row, giveUpMs = GIVE_UP_MS) {
    const id = runIdOf(deployment, row);
    const folder = `${RUNS}/${id}`;
    const log = reader(row, id);
    const until = Date.now() + LONGEST_MS;
    let lastContact = Date.now();
    for (;;) {
      log.restart();
      const from = log.offset + 1;
      try {
        const output = await run(
          serverSettings(row.server, row.ip),
          // Ends when the update ends. The check of its name matters after a restart of the server.
          `if [ ! -d ${folder} ]; then echo NOT-STARTED >&2; elif p=$(cat ${folder}/pid) && grep -qa ${id} /proc/$p/cmdline 2>/dev/null; `
          + `then tail -c +${from} -s 1 -f --pid=$p ${folder}/log; else tail -c +${from} ${folder}/log; fi; echo FOLLOWED >&2`,
          '',
          LONGEST_MS,
          (chunk) => { lastContact = Date.now(); log.take(chunk); return Boolean(log.result); },
        );
        if (log.result) return log.result;
        if (/^NOT-STARTED$/m.test(output)) return { ok: false, message: 'The update was not started. Nothing was changed. Deploy again.' };
        // The update has ended, and all of its log was read.
        if (/^FOLLOWED$/m.test(output)) return { ok: false, message: 'The update ended unexpectedly, for example by a restart of the server. Check the client websites, then deploy again: that first repairs what is half done.' };
      } catch (error) {
        if (log.result) return log.result;
        console.error(`Following the update on ${row.server}:`, error.message);
      }
      if (Date.now() - lastContact > giveUpMs || Date.now() > until) {
        return { ok: false, message: 'The connection to the server was lost. The update may still be running there. Check the client websites before you deploy again.' };
      }
      await sleep(RETRY_MS);
    }
  }

  async function workOnServer(deployment, row, user) {
    const what = `${repositories[deployment.repository].label} ${short(deployment.commit_id)} on ${row.server}`;
    let result;
    try {
      if (row.status === 'queued') {
        sql.beginServer.run(now(), row.id);
        // When only the answer got lost, the update may have started. Following it shows that.
        const lost = await launch(deployment, row).then(() => null, (error) => { if (error.expose) throw error; return error; });
        result = await follow(deployment, row, lost ? 0 : undefined);
      } else result = await follow(deployment, row);
    } catch (error) {
      console.error(`Update #${deployment.id} on ${row.server}:`, error.message);
      result = { ok: false, message: error.expose ? error.message : `The server could not be reached (${error.code || error.message})` };
    }
    const status = result.ok ? 'success' : result.stopped ? 'stopped' : 'failed';
    sql.endServer.run(status, result.message, now(), row.id);
    kept.delete(`${deployment.repository}/${row.server}`);
    const action = { success: 'deployments.done', stopped: 'deployments.stopped', failed: 'deployments.failed' }[status];
    audit.record(user, action, `#${deployment.id}, ${what}: ${result.message}`);
    return status;
  }

  async function work(deployment, user) {
    let status = 'success';
    for (const row of sql.servers.all(deployment.id)) {
      if (['success', 'failed', 'stopped'].includes(row.status)) {
        if (row.status !== 'success') status = row.status;
        continue;
      }
      if (status === 'success' && row.status === 'queued' && sql.find.get(deployment.id).stopping) status = 'stopped';
      // After a failure the other servers keep their version.
      if (status !== 'success' && row.status === 'queued') sql.endServer.run('skipped', null, null, row.id);
      else status = await workOnServer(deployment, row, user);
    }
    sql.finish.run(status, now(), deployment.id);
  }

  function begin(deployment, user) {
    return work(deployment, user).catch((error) => {
      console.error(`Update #${deployment.id}:`, error);
      sql.finish.run('failed', now(), deployment.id);
    });
  }

  // ------------------------------------------------------------------ for the pages

  const present = (row) => ({
    id: row.id,
    repository: row.repository,
    repositoryLabel: repositories[row.repository]?.label ?? row.repository,
    branch: row.branch,
    commit: row.commit_id,
    subject: row.subject,
    scripts: JSON.parse(row.scripts),
    status: row.status,
    stopping: Boolean(row.stopping) && row.status === 'running',
    startedAt: row.started_at,
    startedBy: row.started_by,
    finishedAt: row.finished_at,
    servers: sql.servers.all(row.id).map((server) => ({
      name: server.server,
      fromCommit: server.from_commit,
      status: server.status,
      stages: JSON.parse(server.stages),
      message: server.message,
      startedAt: server.started_at,
      finishedAt: server.finished_at,
    })),
  });
  const find = (id) => {
    const row = sql.find.get(Number(id) || 0);
    if (!row) throw refuse(404, 'This deployment was not found');
    return row;
  };

  return {
    list: () => ({
      stages: STAGES,
      repositories: Object.entries(repositories).map(([id, { label, url }]) => ({ id, label, address: url.replace(/^git@([^:]+):/, '$1/').replace(/\.git$/, '') })),
      builds: sql.list.all().map(present),
    }),
    find: (id) => present(find(id)),
    /** The log from this character on. */
    log: (id, server, from) => {
      const row = sql.log.get((Number.isSafeInteger(Number(from)) && Number(from) > 0 ? Number(from) : 0) + 1, find(id).id, String(server));
      if (!row) throw refuse(404, 'This server is not part of this deployment');
      return { text: row.text };
    },
    async versions(repository, { fresh = false } = {}) {
      if (!Object.hasOwn(repositories, repository)) throw refuse(404, 'Unknown repository');
      const [versions, servers] = await Promise.all([
        readVersions(repository, fresh).catch((error) => ({ error: `The branches could not be read. ${error.message}`, branches: [], commits: {} })),
        serversOf(repository, fresh),
      ]);
      return { ...versions, servers };
    },
    isBusy: (server) => {
      const active = sql.active.get();
      return Boolean(active) && sql.servers.all(active.id).some((row) => row.server === server && ['queued', 'running'].includes(row.status));
    },
    async start(input, user) {
      const repository = String(input?.repository ?? '');
      const branch = String(input?.branch ?? '');
      const commit = String(input?.commit ?? '');
      const wanted = new Set(Array.isArray(input?.servers) ? input.servers.map(String) : []);
      const confirmed = new Set(Array.isArray(input?.scripts) ? input.scripts.map(String) : []);
      if (!Object.hasOwn(repositories, repository)) throw refuse(400, 'Choose a repository');
      const { branches, commits, error } = await readVersions(repository);
      if (error) throw refuse(502, error);
      // Everything that reaches a command on the server is one of the values that GitHub gave.
      if (!branches.find((item) => item.name === branch)?.commits.includes(commit)) throw refuse(400, 'This version is not on this branch any more. Read the versions again.');

      const ips = await addresses();
      const chosen = (await serversOf(repository)).filter((server) => wanted.has(server.name));
      if (!chosen.length || chosen.length !== wanted.size) throw refuse(400, 'Choose at least one server');
      for (const server of chosen) {
        if (server.reason) throw refuse(409, `${server.name}: ${server.reason}`);
        if (server.branches && !server.branches.includes(branch)) throw refuse(409, `${server.name} is a live server. Only ${server.branches.join(', ')} can be deployed there.`);
        if (isServerBusy(server.name)) throw refuse(409, `Clients are being created or taken offline on ${server.name}. Wait until that is finished.`);
      }
      const newScripts = [...new Set(chosen.flatMap((server) => commits[commit].scripts.filter((name) => !server.scripts.includes(name))))];
      if (newScripts.some((name) => !confirmed.has(name))) throw refuse(409, 'This version has new database scripts. Check them and confirm that first.');

      // From here on nothing waits, so two people cannot start at the same moment.
      if (sql.active.get()) throw refuse(409, 'Another deployment is running. Wait until it is finished.');
      const deployment = db.transaction(() => {
        const { lastInsertRowid } = sql.add.run(repository, branch, commit, commits[commit].subject, JSON.stringify(newScripts), randomBytes(4).toString('hex'), now(), user?.username ?? null);
        for (const server of chosen) sql.addServer.run(lastInsertRowid, server.name, ips.get(server.name), server.version?.commit ?? null);
        return sql.find.get(lastInsertRowid);
      });
      audit.record(user, 'deployments.started', `#${deployment.id}, ${repositories[repository].label} ${branch} ${short(commit)} on ${chosen.map((server) => server.name).join(', ')}`
        + `${newScripts.length ? `. Confirmed database scripts: ${newScripts.join(', ')}` : ''}`);
      return { deployment: present(deployment), finished: begin(deployment, user) };
    },
    /** Stops before the switch. A switch that has begun is finished or put back, never left halfway. */
    async stop(id, user) {
      const deployment = find(id);
      if (deployment.status !== 'running') throw refuse(409, 'This deployment is already finished');
      sql.stopping.run(deployment.id);
      audit.record(user, 'deployments.stop_asked', `#${deployment.id}`);
      const row = sql.servers.all(deployment.id).find((item) => item.status === 'running');
      const at = row ? STAGES.indexOf(JSON.parse(row.stages).at(-1)?.name) : -1;
      if (!row || at > LAST_STOPPABLE) return { message: 'The current server is being finished. No other server will be started.' };
      const output = await run(serverSettings(row.server, row.ip), `touch ${RUNS}/${runIdOf(deployment, row)}/stop && echo ASKED`, '', 30_000);
      if (!/^ASKED$/m.test(output)) throw refuse(502, 'The server did not accept the request to stop. No other server will be started.');
      return { message: 'Stopping. The live version stays as it is.' };
    },
    /** Continues after a restart of this app. The updates themselves were not interrupted. */
    resume() {
      const deployment = sql.active.get();
      return deployment ? begin(deployment, { username: deployment.started_by }) : null;
    },
  };
}
