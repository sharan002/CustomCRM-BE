// The bridge between an AI Studio page and the CRM.
//
// A Studio page runs in a sandboxed iframe on a separate origin: it has no access to the CRM's session, cookies or
// storage, and cannot call the CRM API itself. Every request goes through postMessage to the CRM window, which checks
// the method against an allow-list and runs it with the signed-in user's own permissions
// (frontend: src/components/ExtensionFrame.tsx). This file is part of the read-only runtime.
let seq = 0;
const pending = new Map();
const TIMEOUT_MS = 30000;

window.addEventListener('message', (e) => {
  if (e.source !== window.parent) return;
  const m = e.data;
  if (!m || m.__crm !== 1 || m.type !== 'response') return;
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  clearTimeout(p.timer);
  if (m.ok) p.resolve(m.result);
  else p.reject(Object.assign(new Error(m.error || 'The request failed.'), { status: m.status || 0 }));
});

function call(method, args = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('The CRM did not answer in time.')); }, TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    // '*' because this document has an opaque origin; the CRM only accepts messages from this frame's window.
    window.parent.postMessage({ __crm: 1, type: 'request', id, method, args }, '*');
  });
}

export const crm = {
  /** { user: { username, role }, workspace: { name, industry, currency, currencySymbol, primaryColor }, labels, stages, leadFields, modules, page } */
  context: () => call('context'),

  /** Records of the workspace's custom modules (see context().modules for keys and fields). */
  records: {
    list: (module, { q = '', page = 1, limit = 50, sort = '-createdAt' } = {}) => call('records.list', { module, q, page, limit, sort }), // → { records, total, page, pages }
    get: (module, id) => call('records.get', { module, id }),                  // → record
    create: (module, data) => call('records.create', { module, data }),       // → record
    update: (module, id, data) => call('records.update', { module, id, data }), // → record (only the fields sent change)
    remove: (module, id) => call('records.remove', { module, id }),
  },

  /** Leads the signed-in user can see (read-only). */
  leads: {
    list: ({ search = '', page = 1, limit = 50, view = 'all' } = {}) => call('leads.list', { search, page, limit, view }), // → { leads, total, page, pages }
    get: (id) => call('leads.get', { id }),                                                                                  // → lead
  },

  /** This page's own data: JSON documents (max 32 KB each) in named collections, shared by the whole workspace. */
  db: {
    list: (collection, { where = null, page = 1, limit = 50 } = {}) => call('db.list', { collection, where, page, limit }), // → { items, total, page, pages }
    get: (collection, id) => call('db.get', { collection, id }),
    create: (collection, data) => call('db.create', { collection, data }),
    update: (collection, id, data) => call('db.update', { collection, id, data }), // replaces data
    remove: (collection, id) => call('db.remove', { collection, id }),
  },

  ui: {
    toast: (message, kind = 'info') => call('ui.toast', { message: String(message), kind }), // kind: info | success | error
    navigate: (view) => call('ui.navigate', { view }), // a sidebar id, e.g. 'leads', 'mod:patients'
  },
};

export default crm;
