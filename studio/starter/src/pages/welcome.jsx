import React from 'react';

// Starter page. AI Studio replaces or extends it with the pages you ask for.
export default function Welcome({ context }) {
  return (
    <div className="mx-auto max-w-3xl p-6">
      <h1 className="text-xl font-bold text-slate-900">{context.workspace.name}: Studio pages</h1>
      <p className="mt-2 text-sm text-slate-600">
        Ask AI Studio for a page, for example a dashboard, a calculator or a tracker for your team.
      </p>
      <p className="mt-4 text-xs text-slate-400">
        Modules available to pages: {context.modules.map((m) => m.label).join(', ') || 'none yet'}.
      </p>
    </div>
  );
}
