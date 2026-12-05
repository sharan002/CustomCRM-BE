// Entry point of an AI Studio build (read-only runtime). Shows the page named in the URL hash (#page=<id>), as listed
// in src/pages.json, and gives it the CRM context. Pages live in src/pages/<id>.jsx and default-export a component.
import React, { Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import pages from '../src/pages.json';
import '../src/styles.css';
import { crm } from './crm.js';

const loaders = import.meta.glob('../src/pages/*.jsx');

const pageId = () => {
  const m = /(?:^#|&)page=([a-z0-9-]+)/.exec(window.location.hash);
  return m ? m[1] : pages[0]?.id;
};

class Boundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ padding: 24, fontFamily: 'system-ui, sans-serif' }}>
        <h2 style={{ fontSize: 16, fontWeight: 700, color: '#b91c1c' }}>This page hit an error</h2>
        <p style={{ fontSize: 14, color: '#475569', marginTop: 8 }}>{String(this.state.error?.message || this.state.error)}</p>
        <p style={{ fontSize: 12, color: '#94a3b8', marginTop: 8 }}>An admin can ask AI Studio to fix it, or roll back to an earlier build.</p>
      </div>
    );
  }
}

function App() {
  const [context, setContext] = React.useState(null);
  const [error, setError] = React.useState('');
  const [id, setId] = React.useState(pageId());

  React.useEffect(() => {
    const onHash = () => setId(pageId());
    window.addEventListener('hashchange', onHash);
    crm.context().then((c) => {
      if (c?.workspace?.primaryColor) document.documentElement.style.setProperty('--brand', c.workspace.primaryColor);
      setContext(c);
    }).catch((e) => setError(e.message));
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const Page = React.useMemo(() => {
    const load = loaders[`../src/pages/${id}.jsx`];
    return load ? React.lazy(load) : null;
  }, [id]);

  if (error) return <p style={{ padding: 24, color: '#b91c1c', fontFamily: 'system-ui' }}>Could not connect to the CRM: {error}</p>;
  if (!context) return <p style={{ padding: 24, color: '#64748b', fontFamily: 'system-ui' }}>Loading…</p>;
  if (!Page) return <p style={{ padding: 24, color: '#64748b', fontFamily: 'system-ui' }}>Page “{id}” not found.</p>;
  return (
    <Boundary key={id}>
      <Suspense fallback={<p style={{ padding: 24, color: '#64748b', fontFamily: 'system-ui' }}>Loading…</p>}>
        <Page crm={crm} context={context} />
      </Suspense>
    </Boundary>
  );
}

createRoot(document.getElementById('root')).render(<App />);
