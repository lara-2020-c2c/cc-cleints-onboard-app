import { useCallback, useEffect, useState } from 'react';
import { KeyRound, Pencil, Plus } from 'lucide-react';
import { PASSWORD_HINT } from './SignIn.jsx';
import { ErrorBox, Field, PageHeader, PanelForm, PasswordField, Pill, SidePanel, jsonOptions } from './ui.jsx';

const initials = (name) => name.split(' ').map((word) => word[0]).slice(0, 2).join('').toUpperCase();
const formatDate = (value) => (value ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never');

function RoleSelect({ roles, value = '' }) {
  return (
    <Field label="Role">
      <select name="role" defaultValue={value} required>
        <option value="" disabled>Choose a role</option>
        {roles.map((role) => <option key={role.name} value={role.name}>{role.label}</option>)}
      </select>
    </Field>
  );
}

export default function Users({ api, me, onOwnChange }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [search, setSearch] = useState('');
  const [panel, setPanel] = useState(null);

  const load = useCallback(async () => {
    try {
      setData(await api('/api/users'));
      setError('');
    } catch (failure) {
      setError(failure.message);
    }
  }, [api]);
  useEffect(() => { load(); }, [load]);

  const close = () => setPanel(null);
  const done = async (text) => {
    close();
    setMessage(text);
    await load();
  };

  const text = search.trim().toLowerCase();
  const shown = data?.users.filter((user) => `${user.fullName} ${user.username}`.toLowerCase().includes(text)) ?? [];
  const user = panel?.user;

  return (
    <>
      <PageHeader title="Users" description="People who can sign in, and what they may do">
        <button type="button" className="primary" disabled={!data} onClick={() => { setMessage(''); setPanel({ type: 'add' }); }}><Plus size={16} aria-hidden="true" />Add user</button>
      </PageHeader>
      <ErrorBox>{error}</ErrorBox>
      <div role="status">{message && <div className="notice good">{message}</div>}</div>
      {!data && !error && <p className="muted">Loading users…</p>}
      {data && (
        <>
          <section className="card">
            <div className="filters">
              <input type="search" aria-label="Search users" placeholder="Search name or username" value={search} onChange={(event) => setSearch(event.target.value)} />
              <span className="muted">{shown.length} of {data.users.length}</span>
            </div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>User</th><th>Role</th><th>Status</th><th>Last sign-in</th><th>Created</th><th aria-label="Actions" /></tr></thead>
                <tbody>
                  {shown.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <div className="person">
                          <span className="avatar" aria-hidden="true">{initials(item.fullName)}</span>
                          <div><strong>{item.fullName}</strong>{item.id === me.id && ' (you)'}<div className="muted">@{item.username}</div></div>
                        </div>
                      </td>
                      <td><Pill tone={item.role === 'admin' ? 'info' : ''}>{item.roleLabel}</Pill></td>
                      <td>
                        <Pill tone={item.active ? 'good' : ''}>{item.active ? 'Active' : 'Turned off'}</Pill>
                        {item.active && item.mustChangePassword && <div className="muted">Must choose own password</div>}
                      </td>
                      <td>{formatDate(item.lastLoginAt)}</td>
                      <td>{formatDate(item.createdAt)}</td>
                      <td>
                        <div className="row-actions">
                          <button type="button" className="icon" title="Edit" aria-label={`Edit ${item.fullName}`} onClick={() => { setMessage(''); setPanel({ type: 'edit', user: item }); }}><Pencil size={17} aria-hidden="true" /></button>
                          {item.id !== me.id && (
                            <button type="button" className="icon" title="Reset password" aria-label={`Reset password of ${item.fullName}`} onClick={() => { setMessage(''); setPanel({ type: 'password', user: item }); }}><KeyRound size={17} aria-hidden="true" /></button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!shown.length && <p className="empty">No users match.</p>}
            </div>
          </section>

          <h2 className="section-title">What each role can do</h2>
          <div className="role-cards">
            {data.roles.map((role) => (
              <section key={role.name} className="card padded">
                <h3>{role.label}</h3>
                <ul>{role.permissions.map((permission) => <li key={permission}>{permission}</li>)}</ul>
              </section>
            ))}
          </div>
        </>
      )}

      {panel?.type === 'add' && (
        <SidePanel title="Add user" onClose={close}>
          <PanelForm submitLabel="Create user" onClose={close} onSubmit={async (values) => {
            const created = await api('/api/users', jsonOptions('POST', values));
            await done(`${created.fullName} can now sign in as "${created.username}" and will be asked to choose a new password.`);
          }}>
            <Field label="Full name"><input name="fullName" maxLength={100} autoComplete="off" autoFocus required /></Field>
            <Field label="Username" hint="3 to 40 letters, numbers, dots, hyphens or underscores"><input name="username" maxLength={40} autoComplete="off" autoCapitalize="none" required /></Field>
            <PasswordField label="Password" name="password" hint={`${PASSWORD_HINT}. The user must replace it at the first sign-in.`} />
            <RoleSelect roles={data.roles} />
          </PanelForm>
        </SidePanel>
      )}
      {panel?.type === 'edit' && (
        <SidePanel title={`Edit @${user.username}`} onClose={close}>
          <PanelForm submitLabel="Save changes" onClose={close} onSubmit={async (values) => {
            const changed = await api(`/api/users/${user.id}`, jsonOptions('PATCH', { fullName: values.fullName, role: values.role, active: values.active === 'yes' }));
            if (user.id === me.id) await onOwnChange();
            await done(`${changed.fullName} was updated.`);
          }}>
            <Field label="Full name"><input name="fullName" defaultValue={user.fullName} maxLength={100} autoComplete="off" required /></Field>
            <RoleSelect roles={data.roles} value={user.role} />
            <Field label="Status" hint="A turned off account is signed out at once and cannot sign in.">
              <select name="active" defaultValue={user.active ? 'yes' : 'no'}><option value="yes">Active</option><option value="no">Turned off</option></select>
            </Field>
          </PanelForm>
        </SidePanel>
      )}
      {panel?.type === 'password' && (
        <SidePanel title={`Reset password of @${user.username}`} onClose={close}>
          <PanelForm submitLabel="Reset password" onClose={close} onSubmit={async (values) => {
            await api(`/api/users/${user.id}/password`, jsonOptions('POST', values));
            await done(`The password of ${user.fullName} was reset. They were signed out and must choose a new one at the next sign-in.`);
          }}>
            <PasswordField label="New password" name="password" hint={PASSWORD_HINT} autoFocus />
          </PanelForm>
        </SidePanel>
      )}
    </>
  );
}
