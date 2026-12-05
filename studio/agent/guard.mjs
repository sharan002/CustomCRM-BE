// Path guard for the Studio agent (used by the PreToolUse hook in run-agent.mjs).
//
// The agent gets only file tools. It may READ inside the workspace folder (its src/ and the read-only runtime/ with the
// guide) and WRITE only inside src/. Anything else — another workspace's folder, the worker's files, /proc, /etc,
// environment files, absolute globs elsewhere, ".." tricks, symlinks pointing out — is denied.
//
// This is the second wall. The first is the container: in production each job's container has only this workspace's
// folder mounted, so there is nothing else to reach even if this guard had a bug.
import fs from 'node:fs';
import path from 'node:path';

export const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
export const ALL_TOOLS = [...READ_TOOLS, 'Write', 'Edit'];

const inside = (p, dir) => {
  const rel = path.relative(dir, p);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};

// Resolves symlinks of the longest existing part of the path, so a link cannot point out of the folder.
function real(p) {
  let cur = p;
  const rest = [];
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* does not exist yet */ }
    const parent = path.dirname(cur);
    if (parent === cur) return p;
    rest.push(path.basename(cur));
    cur = parent;
  }
  return p;
}

/**
 * @param {string} tool   tool name
 * @param {object} input  tool input
 * @param {{ root: string, writable: string }} dirs  absolute workspace folder and its writable src/ folder
 * @returns {string|null} a reason to deny, or null to allow
 */
export function checkToolUse(tool, input = {}, { root, writable }) {
  const rootReal = real(path.resolve(root));
  const writableReal = real(path.resolve(writable));
  const resolveIn = (p) => real(path.resolve(rootReal, String(p)));

  if (!READ_TOOLS.has(tool) && !WRITE_TOOLS.has(tool)) return `The ${tool} tool is not available. Only Read, Glob, Grep, Write and Edit can be used.`;

  if (WRITE_TOOLS.has(tool)) {
    const target = input.file_path;
    if (typeof target !== 'string' || !target) return 'A file path is required.';
    const abs = resolveIn(target);
    if (!inside(abs, writableReal)) return `You can only create or change files inside src/ (${writableReal}). "${target}" is outside it.`;
    if (path.basename(abs).startsWith('.')) return 'Hidden files (starting with ".") cannot be created.';
    return null;
  }

  // Read / Glob / Grep
  const paths = [];
  if (typeof input.file_path === 'string') paths.push(input.file_path);
  if (typeof input.path === 'string' && input.path) paths.push(input.path);
  if (tool === 'Read' && !paths.length) return 'A file path is required.';
  for (const p of paths) {
    if (!inside(resolveIn(p), rootReal)) return `You can only read inside the workspace folder (${rootReal}). "${p}" is outside it.`;
  }
  if (tool === 'Glob' || tool === 'Grep') {
    for (const key of ['pattern', 'glob']) {
      const g = input[key];
      if (typeof g !== 'string') continue;
      if (tool === 'Grep' && key === 'pattern') continue; // a regex over file contents, not a path
      if (g.split(/[\\/]/).includes('..')) return 'Patterns cannot contain "..".';
      if (path.isAbsolute(g) || /^[a-zA-Z]:/.test(g) || g.startsWith('~')) {
        if (!inside(path.resolve(g.replace(/[*?[{].*$/, '') || '/'), rootReal)) return 'Patterns must stay inside the workspace folder.';
      }
    }
  }
  return null;
}
