import { useCallback, useEffect, useState } from 'react';
import { AppWindow, ArrowLeft, Globe, History, KeyRound, ListChecks, LogOut, Menu, RefreshCw, Rocket, Server, UserPlus, Users as UsersIcon } from 'lucide-react';
import AuditLog from './AuditLog.jsx';
import Deployments from './Deployments.jsx';
import DomainDetails from './DomainDetails.jsx';
import Onboarding from './Onboarding.jsx';
import SavedClients, { useSavedClients } from './SavedClients.jsx';
import { ChooseOwnPassword, Login, PASSWORD_HINT, Setup } from './SignIn.jsx';
import { DomainsTable, ServersTable, SitesTable } from './tables.jsx';
import { ErrorBox, LogoMark, PageHeader, PanelForm, PasswordField, SidePanel, jsonOptions, request } from './ui.jsx';
import Users from './Users.jsx';

const PAGES = [
  { group: 'Workspace', id: 'servers', label: 'Servers', icon: Server, permission: 'view', text: 'All servers in the Hostinger account' },
  { group: 'Workspace', id: 'domains', label: 'Main domains', icon: Globe, permission: 'view', text: 'Choose a domain to see its name servers and DNS records' },
  { group: 'Workspace', id: 'sites', label: 'Websites', icon: AppWindow, permission: 'view', text: 'Client websites found in DNS' },
  { group: 'Workspace', id: 'onboarding', label: 'Add clients', icon: UserPlus, permission: 'view', text: 'Upload new clients from Excel and create their websites' },
  { group: 'Workspace', id: 'saved', label: 'Saved clients', icon: ListChecks, permission: 'view', text: 'All clients that were saved here, from every upload' },
  { group: 'Workspace', id: 'deployments', label: 'Deployments', icon: Rocket, permission: 'view' },
  { group: 'Administration', id: 'users', label: 'Users', icon: UsersIcon, permission: 'users.manage' },
  { group: 'Administration', id: 'audit', label: 'Audit log', icon: History, permission: 'view' },
];
const LIVE_PAGES = ['servers', 'domains', 'sites', 'onboarding', 'saved'];

function HostingerNotice({ hostinger }) {
  if (hostinger.status === 'not_connected') {
    return (
      <div className="notice">
        <strong>Hostinger is not connected.</strong> Add HOSTINGER_API_TOKEN to the .env file and restart the app.
      </div>
    );
  }
  if (hostinger.status === 'connected') return null;
  return (
    <div className="notice bad" role="alert">
      <strong>{hostinger.message}</strong>
      {hostinger.status === 'stale' && ' Showing the last successful update.'}
    </div>
  );
}

function BillingNotice({ status }) {
  if (status === 'connected') return null;
  return (
    <div className="notice">
      <strong>{status === 'error' ? 'The billing database could not be read.' : 'Billing is not connected.'}</strong>{' '}
      Subscription and removal dates are hidden until it is.
    </div>
  );
}

function Sidebar({ user, page, counts, onPage, onPassword, onLogout }) {
  const allowed = PAGES.filter((item) => user.permissions.includes(item.permission));
  return (
    <>
      <div className="brand"><LogoMark /><span>Client onboarding</span></div>
      <nav aria-label="Main menu">
        {[...new Set(allowed.map((item) => item.group))].map((group) => (
          <div key={group} className="nav-group">
            <span className="nav-title">{group}</span>
            {allowed.filter((item) => item.group === group).map(({ id, label, icon: Icon }) => (
              <button key={id} type="button" aria-current={page === id ? 'page' : undefined} onClick={() => onPage(id)}>
                <Icon size={18} strokeWidth={1.8} aria-hidden="true" />{label}
                {counts[id] !== undefined && <span className="count">{counts[id]}</span>}
              </button>
            ))}
          </div>
        ))}
      </nav>
      <div className="user-card">
        <span className="avatar" aria-hidden="true">{user.fullName[0].toUpperCase()}</span>
        <div className="user-name"><strong>{user.fullName}</strong><span>{user.roleLabel}</span></div>
        <button type="button" className="icon" aria-label="Change password" title="Change password" onClick={onPassword}><KeyRound size={17} aria-hidden="true" /></button>
        <button type="button" className="icon danger" aria-label="Sign out" title="Sign out" onClick={onLogout}><LogOut size={17} aria-hidden="true" /></button>
      </div>
    </>
  );
}

// For example #domains/example.com
const pageFromAddress = () => window.location.hash.slice(1);

/** Stays mounted so an uploaded list is not lost when looking at another page. */
function ClientPages({ api, can, page, onFinished, sites }) {
  const clients = useSavedClients(api, onFinished);
  return (
    <>
      <div hidden={page !== 'onboarding'}><Onboarding api={api} can={can} clients={clients} /></div>
      {page === 'saved' && <SavedClients clients={clients} can={can} />}
      {page === 'sites' && <SitesTable {...sites} clients={clients} canRemove={can('clients.remove')} />}
    </>
  );
}

function Dashboard({ user, onSignedOut, onUserChanged }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [wanted, setWanted] = useState(pageFromAddress);
  const [server, setServer] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [message, setMessage] = useState('');

  const can = (permission) => user.permissions.includes(permission);
  const [wantedPage, openDomain] = wanted.split('/');
  const current = PAGES.find((item) => item.id === wantedPage && can(item.permission)) ?? PAGES[0];
  const page = current.id;
  const domain = page === 'domains' ? openDomain : undefined;

  const api = useCallback(async (path, options) => {
    try {
      return await request(path, options);
    } catch (failure) {
      if (failure.status === 401) onSignedOut();
      throw failure;
    }
  }, [onSignedOut]);

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    setError('');
    try {
      setData(refresh ? await api('/api/refresh', { method: 'POST' }) : await api('/api/overview'));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [api]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const follow = () => { setWanted(pageFromAddress()); setMenuOpen(false); };
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const openPage = (id) => {
    window.location.hash = id;
    setMenuOpen(false);
  };

  async function logout() {
    await request('/api/logout', { method: 'POST' }).then(onSignedOut, (failure) => setError(`You are still signed in. ${failure.message}`));
  }

  const counts = { servers: data?.servers?.length, domains: data?.domains?.length, sites: data?.sites?.length };

  return (
    <div className="shell">
      <aside className={menuOpen ? 'sidebar open' : 'sidebar'}>
        <Sidebar user={user} page={page} counts={counts} onPage={openPage} onPassword={() => { setMessage(''); setPasswordOpen(true); }} onLogout={logout} />
      </aside>
      {menuOpen && <div className="backdrop" onClick={() => setMenuOpen(false)} />}
      <div className="content">
        <div className="topbar">
          <button type="button" className="icon" aria-label={menuOpen ? 'Close menu' : 'Open menu'} aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}><Menu size={20} aria-hidden="true" /></button>
          <LogoMark size={28} /><strong>Client onboarding</strong>
        </div>
        <main>
          <div role="status">{message && <div className="notice good">{message}</div>}</div>
          <ErrorBox>{error}</ErrorBox>
          {page === 'users' && <Users api={api} me={user} onOwnChange={onUserChanged} />}
          {page === 'audit' && <AuditLog api={api} />}
          {page === 'deployments' && <Deployments api={api} canRun={can('deployments.run')} view={openDomain} onOpen={(view) => openPage(view ? `deployments/${view}` : 'deployments')} />}
          <div hidden={!LIVE_PAGES.includes(page)}>
            <PageHeader title={domain || current.label} description={domain ? 'Name servers and DNS records, read live from Hostinger' : current.text}>
              {domain && <button type="button" onClick={() => openPage('domains')}><ArrowLeft size={16} aria-hidden="true" />All main domains</button>}
              {!domain && data?.hostinger.syncedAt && <span className="muted">Hostinger data from {new Date(data.hostinger.syncedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>}
              {!domain && <button type="button" onClick={() => load(true)} disabled={loading}><RefreshCw size={16} className={loading ? 'spin' : ''} aria-hidden="true" />{loading ? 'Reading…' : 'Refresh'}</button>}
            </PageHeader>
            {data && <HostingerNotice hostinger={data.hostinger} />}
            {!data && loading && <p className="muted">Reading servers, domains and DNS from Hostinger. The first load can take a minute.</p>}
            {data?.servers && (
              <>
                {!domain && <BillingNotice status={data.billing.status} />}
                {page === 'servers' && <ServersTable servers={data.servers} onOpen={(name) => { setServer(name); openPage('sites'); }} />}
                <ClientPages
                  api={api}
                  can={can}
                  page={page}
                  onFinished={load}
                  sites={{
                    sites: data.sites,
                    servers: data.servers,
                    server,
                    onServer: setServer,
                    showBilling: data.billing.status === 'connected',
                    checkSsl: (host) => api(`/api/ssl?host=${encodeURIComponent(host)}`),
                  }}
                />
                {page === 'domains' && !domain && <DomainsTable domains={data.domains} onOpen={(name) => openPage(`domains/${name}`)} />}
                {domain && <DomainDetails key={domain} api={api} domain={domain} />}
              </>
            )}
          </div>
        </main>
      </div>
      {passwordOpen && (
        <SidePanel title="Change password" onClose={() => setPasswordOpen(false)}>
          <PanelForm submitLabel="Change password" onClose={() => setPasswordOpen(false)} onSubmit={async (values) => {
            await api('/api/password', jsonOptions('POST', values));
            setPasswordOpen(false);
            setMessage('Your password was changed. Your other devices were signed out.');
          }}>
            <PasswordField label="Current password" name="current" autoComplete="current-password" autoFocus />
            <PasswordField label="New password" name="next" hint={PASSWORD_HINT} />
          </PanelForm>
        </SidePanel>
      )}
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(null);
  const [error, setError] = useState('');

  const loadSession = useCallback(async () => {
    try {
      setSession(await request('/api/session'));
      setError('');
    } catch (failure) {
      setError(failure.message);
    }
  }, []);
  useEffect(() => { loadSession(); }, [loadSession]);

  const signedIn = (user) => setSession({ setupNeeded: false, user });
  const signedOut = useCallback(() => setSession({ setupNeeded: false, user: null }), []);

  if (error && !session) return <main className="auth"><ErrorBox>{error}</ErrorBox><button type="button" onClick={loadSession}>Try again</button></main>;
  if (!session) return null;
  if (session.setupNeeded) return <Setup onDone={signedIn} />;
  if (!session.user) return <Login onDone={signedIn} />;
  if (session.user.mustChangePassword) return <ChooseOwnPassword onDone={loadSession} />;
  return <Dashboard user={session.user} onSignedOut={signedOut} onUserChanged={loadSession} />;
}
