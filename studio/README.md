# AI Studio worker

AI Studio lets a workspace admin ask for a **custom page** ("a medication schedule per patient", "an EMI calculator
for bookings"). Claude writes it for **that workspace only**, the admin previews it, then publishes it to the sidebar.

This folder is the part that runs Claude. It is a separate process from the CRM backend, with its own `.env`, and it
holds no database credentials. The full deployment runbook is in [`../docs/AI-CUSTOMIZATION-AND-EC2-SETUP.md`](../docs/AI-CUSTOMIZATION-AND-EC2-SETUP.md), part C.

```
backend/studio/
├── worker.mjs          queue loop: claim → reset source → agent → validate → build → commit → publish files → report
├── agent/run-agent.mjs runs Claude (Claude Agent SDK) on one workspace's src/   (inside the agent container)
├── agent/guard.mjs     path guard for every tool call (read inside the workspace, write only in src/)
├── lib/validate.mjs    checks src/ before building (pages.json, imports, forbidden APIs, size)
├── runner/             build toolchain (React + Vite + Tailwind) and the read-only runtime (bridge, entry point, GUIDE.md)
├── starter/src/        the first page every workspace starts from
├── Dockerfile          the runner image (agent + build steps)
└── deploy/             systemd unit, nginx config for the Studio host, optional egress proxy
```

## Claude Code, Agent SDK, or a Pro subscription?

- **Use the Claude Agent SDK with a Claude API key.** The SDK is Claude Code as a library: the same agent loop and file
  tools, with the controls this feature needs. You choose exactly which tools exist (`tools`), get a hook on every tool
  call (`PreToolUse`), set permission mode, turn and dollar limits, and decide what environment the agent process sees.
- **Don't run the interactive Claude Code CLI for clients.** It is built for a developer at a terminal: shell access,
  settings files, project memory. Wrapping it in prompt rules isn't isolation, because a prompt is a request, not a wall.
- **A Claude Pro or Max subscription cannot power this.** Anthropic's Agent SDK docs: "Unless previously approved,
  Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including
  agents built on the Claude Agent SDK." Use API-key authentication. Create a key in the Claude Console
  (platform.claude.com), set a monthly spend limit there, and put it in `ANTHROPIC_API_KEY`. Usage of the SDK is under
  Anthropic's Commercial Terms. If you show Claude branding, the docs allow "Powered by Claude" but not "Claude Code".

## Security model: why one tenant cannot touch another

Prompt rules are only the last of five walls:

| Wall | What it stops |
|---|---|
| **1. One container per step, one workspace mounted** (`--read-only`, `--cap-drop ALL`, no-new-privileges, pids/memory/CPU limits, non-root uid) | The agent container contains only that workspace's `src/` (writable) and `runtime/` (read-only). Other workspaces, the CRM code, `.env` files and the database simply aren't there. |
| **2. Tools = Read, Write, Edit, Glob, Grep only** (`tools`, `allowedTools`, `disallowedTools`, `permissionMode: 'dontAsk'`, `settingSources: []`) | No shell, no web, no sub-agents, no settings or CLAUDE.md from disk. |
| **3. Path guard on every tool call** (`agent/guard.mjs`, PreToolUse hook) | Reads only inside the workspace folder, writes only inside `src/`. `..`, absolute paths, symlinks and globs pointing elsewhere are denied. |
| **4. Build with no network** (separate container, `--network none`, src mounted read-only, build config outside `src/`) | Agent-written code can't change how it is built and can't reach anything while building. |
| **5. Runtime sandbox** (separate origin + `<iframe sandbox>` without `allow-same-origin` + CSP `connect-src 'none'`) | A page can't read the CRM's session, storage or DOM and can't call any server. It talks to the CRM only through the bridge, which allows a fixed list of methods and runs them with the **viewing user's own permissions**. |

Plus, in the backend: every Studio API call is filtered by the signed-in workspace, the worker API requires a 32+
character shared secret, there is one active request per workspace, a daily limit, and a dollar cap per request.

All of this is tested: [`../docs/AI-CUSTOMIZATION-AND-EC2-SETUP.md`](../docs/AI-CUSTOMIZATION-AND-EC2-SETUP.md) → "What was tested".

## Per-workspace folders

```
/srv/crm-studio/
├── tenants/<workspaceId>/workspace/   a git repository per workspace
│   ├── src/                           Claude's working copy (the only writable folder)
│   └── runtime/                       read-only copy of runner/runtime (guide, bridge)
├── public/<workspaceId>/<requestId>/  every successful build, served by nginx (rollback = publish an older one)
└── tmp/                               per-request scratch (removed afterwards)
```

Each successful build is a commit tagged `job-<requestId>`. A failed request resets `src/` to where it started.

## Run it locally (no Docker, no API key)

```bash
cd backend/studio
npm install
cd runner && npm install && cd ..
# backend/.env:  STUDIO_WORKER_SECRET=<32+ chars>  STUDIO_PUBLIC_URL=http://localhost:4222
CRM_API_URL=http://localhost:4000 STUDIO_WORKER_SECRET=<same> STUDIO_ROOT=./.studio-data \
STUDIO_SANDBOX=none STUDIO_AGENT=fake node worker.mjs
# serve the builds on a second origin, with the headers from deploy/nginx-studio.conf, e.g.:
npx http-server ./.studio-data/public -p 4222 --cors
```

Then switch on "AI Studio" for the plan in the admin panel (`#/admin` → Plans), open the CRM as a workspace admin, open
**AI Studio**, and send a request. `STUDIO_AGENT=fake` writes a sample page without calling the API. Remove it (and set
`ANTHROPIC_API_KEY`) to use Claude. `STUDIO_SANDBOX=none` is for development only: the agent then runs without a container.

## Hardening (recommended once it's live)

- **Egress allow-list for the agent container:** run the proxy in `deploy/squid-anthropic-only.conf`, set
  `STUDIO_AGENT_HTTPS_PROXY`, and drop other outbound traffic from the Docker bridge, e.g.
  `sudo iptables -I DOCKER-USER -s 172.17.0.0/16 ! -d 172.17.0.1 -j DROP`. (The agent has no web tools anyway; this
  is defence in depth.)
- **Docker access = root on the host.** The `crmstudio` user is in the `docker` group, so keep that account for the
  worker only, or use rootless Docker.
- **Cost:** a spend limit in the Claude Console, plus `STUDIO_MAX_BUDGET_USD` (per request) and `STUDIO_DAILY_LIMIT`
  (per workspace, backend `.env`).
- **Disk:** builds are small (a few hundred KB) and kept for rollback. Prune `public/<ws>/<id>` folders of old,
  unpublished requests if needed.
