import React, { useEffect, useState } from 'react';
import { api } from '../api/client';
import { appAlert } from '../dialog/dialogService';
import { useMountedRef } from '../hooks/useMountedRef';

// "Require Elevated Access" for one library: the toggle, plus the list of
// accounts that may see the library while it is on. Admin accounts are listed
// as always allowed.

export default function LibraryAccessControl({ library, onUpdated }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const elevated = !!library.requires_elevated_access;

  async function handleToggle() {
    setSaving(true);
    try {
      const updated = await api.updateLibrary(library.id, { requires_elevated_access: !elevated });
      onUpdated(updated);
      // Turning it on locks everyone out, so go straight to granting access.
      setOpen(!elevated);
    } catch (err) {
      appAlert('Failed to update: ' + err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="lp-access-section">
      <div className="lp-card-toggle-row">
        <span className="lp-toggle-label">Require Elevated Access</span>
        <button
          className={`lp-toggle${elevated ? ' on' : ''}`}
          onClick={handleToggle}
          disabled={saving}
          role="switch"
          aria-checked={elevated}
          aria-label={`Require Elevated Access for ${library.name}`}
          title={elevated
            ? 'Let every account see this library'
            : 'Hide this library from accounts you have not granted access'}
        >
          <span className="lp-toggle-thumb" />
        </button>
        {elevated && (
          <button className="lp-access-link" onClick={() => setOpen(o => !o)} aria-expanded={open}>
            {open ? 'Hide accounts' : 'Manage accounts'}
          </button>
        )}
      </div>
      {elevated && open && <AccessList library={library} />}
    </div>
  );
}

function AccessList({ library }) {
  const [users, setUsers] = useState(null);
  const [error, setError] = useState(null);
  const [multiUser, setMultiUser] = useState(true);
  const [savingId, setSavingId] = useState(null);
  const mounted = useMountedRef();

  useEffect(() => {
    api.adminGetLibraryAccess(library.id)
      .then(data => { if (mounted.current) setUsers(data); })
      .catch(err => { if (mounted.current) setError(err.message); });
    api.getSecuritySettings()
      .then(s => { if (mounted.current) setMultiUser(s.multi_user_enabled !== false); })
      .catch(() => { /* only drives the hint below */ });
  }, [library.id, mounted]);

  async function setAccess(user, granted) {
    setSavingId(user.id);
    try {
      await api.adminSetLibraryAccess(library.id, user.id, granted);
      if (mounted.current) setUsers(prev => prev.map(u => (u.id === user.id ? { ...u, granted } : u)));
    } catch (err) {
      appAlert('Failed to update access: ' + err.message);
    } finally {
      if (mounted.current) setSavingId(null);
    }
  }

  if (error) return <p className="lp-access-note">Could not load accounts: {error}</p>;
  if (users === null) return <p className="lp-access-note">Loading accounts…</p>;

  const general = users.filter(u => !u.always);
  const admins = users.filter(u => u.always);

  return (
    <div className="lp-access">
      {!multiUser && (
        <p className="lp-access-note">
          Multi-user accounts are off, so everyone uses the primary account and can see this library.
        </p>
      )}
      {general.length === 0 ? (
        <p className="lp-access-note">There are no general accounts to grant access to yet.</p>
      ) : (
        general.map(u => (
          <label key={u.id} className="lp-access-user">
            <input
              type="checkbox"
              checked={u.granted}
              disabled={savingId !== null}
              onChange={e => setAccess(u, e.target.checked)}
            />
            <span>@{u.username}{u.disabled ? ' (disabled)' : ''}</span>
          </label>
        ))
      )}
      <p className="lp-access-note">
        Always has access: {admins.map(u => `@${u.username}`).join(', ')}
      </p>
    </div>
  );
}
