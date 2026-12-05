# Writing AI Studio pages

You write pages for one CRM workspace. Only the files in `src/` are yours to change. Everything in `runtime/`
(this guide, `main.jsx`, `crm.js`) is read-only and is replaced on every build.

## Files

- `src/pages.json`: the list of pages. Each one gets its own entry in the CRM's sidebar:
  ```json
  [{ "id": "care-dashboard", "title": "Care dashboard", "icon": "CalendarCheck" }]
  ```
  - `id`: lower-case letters, digits and `-` (max 40). It must match the file name `src/pages/<id>.jsx`.
  - `title`: the sidebar name (max 40 characters).
  - `icon`: one of: Members, User, UserCheck, UserCog, UserSearch, Calendar, CalendarCheck, Clock, Briefcase, FileText,
    Folder, Layers, ShoppingBag, MapPin, Target, Star, Shield, ShieldCheck, DollarSign, Bank, Grid, Bell, Presentation,
    HardDrive, ScheduleTasks, BarChart3, Eye, Link.
  - 1 to 10 pages.
- `src/pages/<id>.jsx`: default-exports a React component. It receives `{ crm, context }` as props.
- `src/components/*.jsx`: shared components (optional).
- `src/styles.css`: global styles. Tailwind CSS is available (`@tailwind base; @tailwind components; @tailwind utilities;`).
  The workspace's brand colour is the CSS variable `--brand`.

Allowed file types in `src/`: `.jsx`, `.js`, `.json`, `.css`, `.svg`, `.md`. At most 150 files, 1.5 MB in total.

## Data: the `crm` bridge

Import it with `import { crm } from '@crm';` (or use the `crm` prop). Every call returns a Promise and runs with the
permissions of the person viewing the page.

```js
const ctx = await crm.context();
// ctx.user = { username, role }        role: admin | user (sales team) | hr
// ctx.workspace = { name, industry, currency, currencySymbol, primaryColor }
// ctx.labels = { lead, leads, product, purchased, rep }   what this business calls things
// ctx.stages = [{ key, label, type }]                      the sales pipeline (type: open | won | lost | junk)
// ctx.leadFields = [{ key, label, type, options }]         extra fields on every lead (lead.customFields[key])
// ctx.modules = [{ key, label, singular, fields: [{ key, label, type, options, required }] }]

await crm.records.list('patients', { q: 'ravi', page: 1, limit: 50, sort: '-createdAt' }); // { records, total, page, pages }
// record = { _id, data: { <fieldKey>: value }, title, createdBy, createdAt, updatedAt }
await crm.records.create('patients', { patient_name: 'Ravi', age: 71 });
await crm.records.update('patients', id, { status: 'Discharged' });
await crm.records.remove('patients', id);

await crm.leads.list({ search: '', page: 1, limit: 50 }); // { leads, total, page, pages }  (read-only)
// lead = { _id, name, phone, email, source, pipeline (stage key), assignedTo, customFields: {}, createdAt, … }

// Data that belongs to your pages only (anything the modules don't cover): JSON documents in collections.
await crm.db.list('medication-schedule', { where: { patientId: 'abc' }, limit: 100 }); // { items: [{ _id, data, … }], total }
await crm.db.create('medication-schedule', { patientId: 'abc', drug: 'Metformin', time: '08:00' });
await crm.db.update('medication-schedule', id, { … });   // replaces data
await crm.db.remove('medication-schedule', id);

crm.ui.toast('Saved', 'success');   // info | success | error
crm.ui.navigate('mod:patients');    // open another CRM screen ('leads', 'dashboard', 'mod:<module key>', …)
```

Errors are thrown as `Error` with `message` (and `status`): show them to the user.

Field types: text, textarea, number, currency, date (YYYY-MM-DD), select, multiselect (array), checkbox (boolean),
email, phone, url. `select` values must be one of the field's `options`.

## Rules of the sandbox

The page runs in a sandboxed iframe. These do **not** work there, so don't use them:
`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `localStorage`, `sessionStorage`, `indexedDB`, cookies,
`window.top`, `window.parent` (use `crm`), `eval`, `new Function`, external scripts, fonts, images or CDNs.
The only packages are `react` and `react-dom`. Put SVG icons inline.

Build pages that work on a phone and on a desktop, show loading and empty states, and confirm before deleting.
