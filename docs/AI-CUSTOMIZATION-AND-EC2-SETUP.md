# AI-tailored CRM + AI Studio: how it works and how to run it on EC2

Covers three features and how to deploy them:

| | What the client does | What happens | AI used |
|---|---|---|---|
| **A. Setup questions** | Answers a few questions right after sign-up: industry, what they sell, how they sell, what they must record | They get an industry CRM: Nursing → a clinical CRM with **Patients, Care visits, Nursing staff**; Real estate → **Properties, Site visits**, its own pipeline, fields and wording | OpenAI key (existing integration). Without AI the industry template is used |
| **B. AI assistant inside the CRM** | Clicks **Customize with AI** (on every screen) and types "hide Sales Training", "add an Appointments module", "call Patients *My patients* and put it first"… | The assistant proposes a change. The admin sees a readable diff and presses **Apply**; **Undo** restores it | Same OpenAI key |
| **C. AI Studio** | Asks for a page with its own logic: "medication schedule per patient", "EMI calculator" | Claude writes it **in that workspace's own folder and sandbox**, builds it, the admin previews, publishes it to the sidebar, and can roll back any time | **Claude Agent SDK + Claude API key** |

---

## 1. Claude Code, the Claude Agent SDK, or neither?

**Short answer: use the Claude Agent SDK with a Claude API key for code generation (C). For menus, modules and fields
(A and B), don't generate code at all: change configuration.**

1. **A Claude Pro subscription can't be used.** Anthropic's Agent SDK documentation: *"Unless previously approved,
   Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including
   agents built on the Claude Agent SDK."* Serving your clients needs an API key from the Claude Console
   (platform.claude.com), billed per use, under Anthropic's Commercial Terms. Keep Pro for your own development work.
2. **Don't install the Claude Code CLI on EC2 and let clients drive it.** It's a developer tool with a shell. Prompt
   rules like "don't touch other projects" are requests, not walls: one cleverly worded client message, or a mistake,
   and it can read `backend/.env`, which holds the MongoDB URI for every workspace. Separate folders don't help if the
   process can `cd ..`.
3. **The Agent SDK is Claude Code as a library,** with the controls needed here: which tools exist, a hook on every
   tool call, permission mode, turn and dollar caps, and the exact environment the agent sees. This repository runs it
   in a container per request with only that workspace's folder mounted (part C).
4. **Most "customize my CRM" requests are configuration, not code.** Adding menus, modules, fields, stages and wording
   by editing a validated config is instant, costs a fraction of a cent, can't break the app, and can be undone. Forking
   the CRM's code per client would also mean every bug fix or update must be merged into N copies. So the core CRM stays
   one codebase for everyone; per-client code exists only as **Studio pages**, which plug into the CRM through a narrow,
   permission-checked bridge.

---

## 2. Part A: setup questions → industry CRM

New workspaces (sign-ups) see the setup questions before the CRM. Existing workspaces are not affected. Admins can
re-run the questions from Settings → Customize with AI → *Answer the setup questions*.

Flow: answers → **industry template** (`config/industryTemplates.js`) → if the workspace has AI, the model tailors it
(OpenAI structured output, validated, with up to two correction rounds) → **preview** (nothing saved) → **Use this
setup** → applied with a version snapshot for **Undo**.

| Industry | Modules (each with its own menu, list and form) | Pipeline (won stage) |
|---|---|---|
| Healthcare – nursing / home care | Patients (clinical details, care type, assigned nurse, status), Care visits (vitals: BP, pulse, temp, SpO2, sugar, notes, escalate), Nursing staff (admins only) | … → Assessment → Care plan & quote → **Admitted** |
| Healthcare – clinic / hospital | Patients, Appointments | … → Appointment booked → Consultation → **Treatment started** |
| Real estate | Properties (inventory, price, status), Site visits | … → Site visit scheduled / done → Negotiation → **Booked** |
| Education / coaching | Students, Batches | … → Demo / campus visit → Fee discussion → **Enrolled** |
| Insurance & finance | Policies (renewal dates) | … → Needs analysis → Quote → **Issued** |
| Automobile | Test drives, Vehicle stock | … → Test drive → Quotation / finance → **Delivered** |
| Travel | Trips | … → Itinerary → Advance pending → **Booked** |
| Retail / e-commerce | Orders | … → **Ordered** |
| IT services / agency | Projects | … → Proposal → Negotiation → **Won** |
| Manufacturing / B2B | Quotations | … → Quotation → PO pending → **PO received** |
| Other | AI designs 0–4 modules from the description | AI designs it |

The sidebar is arranged automatically: Dashboard, the renamed Leads menu ("Patient enquiries"), then the industry
modules, then everything else. Modules that already hold records are never dropped when the questions are answered again.

**Add or change an industry:** edit `config/industryTemplates.js`. Every value goes through the same validator as the
Settings screen, so a mistake shows up as an error rather than a broken workspace. Icons must be from
`config/navigation.js → MODULE_ICONS`.

---

## 3. Part B: the AI assistant inside the CRM

Admins see a **Customize with AI** button on every screen (bottom right). It opens the assistant in a side panel. The
same assistant is in Settings → Customize with AI, together with the change history.

It can change:

| Area | Examples |
|---|---|
| **Sidebar menus** (`settings.navigation`) | "Hide Sales Training and Review Meeting", "Move Patients to the top and call it My patients", "Show HR Portal again" |
| **Modules** (`settings.modules`) | "Add an Appointments module with patient, doctor, date, time and status", "Add an Allergies field to Patients", "Only admins should see Nursing staff" |
| Pipeline, lead fields, wording, lists | "Add a *Site visit done* stage after Contacted", "Rename Lead to Enquiry", "We also get leads from JustDial" |

**How it stays safe:**

- The model can only call one tool, `propose_changes`. Its output goes through `services/settings.sanitizePatch` (the
  Settings screen's validator) plus business rules: unknown menu ids, duplicate names, select fields without options,
  and stages that still hold leads are all refused. Problems go back to the model so it can fix them.
- Nothing is applied until the admin presses **Apply**. Removals need an extra confirmation. A proposal made before
  the settings changed is refused as stale. Every apply stores a snapshot, so **Undo** restores it.
- It sees configuration and per-stage lead **counts** only, never leads, records, users or messages. It runs inside
  the admin's own workspace context (its own database). Rate limit: 30 AI calls per admin per hour.
- Hiding a menu only removes it from the sidebar. Who may open a screen is still decided by roles and plan.

Admins can do all of this by hand too: **Settings → Menus & modules** (reorder, rename, hide; create and edit modules
and their fields).

Module records: `GET/POST/PUT/DELETE /modules/:key/records…`. Values are checked against the field types (numbers,
dates, select options, email, http(s) URLs, required fields); unknown keys are dropped. Removing a field or a module
hides its values but keeps them. Access follows the module's roles; deleting needs an admin or the record's creator.

---

## 4. Part C: AI Studio (Claude Agent SDK)

```
 Admin (browser) ──► CRM API  ── POST /studio/jobs ──►  studiojobs (platform DB, one queue)
                                                            │  claimed by
                                                            ▼
                             ┌─────────────── Studio worker (EC2 host, user crmstudio) ───────────────┐
                             │ 1. git reset tenants/<ws>/workspace to the chosen build                │
                             │ 2. docker run (agent)  -v <ws>/src:rw  -v runtime:ro   → Claude edits src/ │
                             │ 3. validate src/  (pages.json, imports, forbidden APIs, size)           │
                             │ 4. docker run --network none (build)  → Vite + React + Tailwind         │
                             │ 5. git commit + tag job-<id>;  copy build → public/<ws>/<id>/           │
                             └──────────────────────────────────────────────────────────────────────────┘
                                                            │
 Users ◄── CRM (crm.example.com) ── <iframe sandbox src="https://studio.example.com/<ws>/<id>/…"> ◄── nginx
                     ▲                                │ postMessage bridge (allow-listed methods,
                     └────────── CRM API ◄────────────┘  user's own permissions, no token)
```

**What a client sees:** sidebar → **AI Studio** → describe the page → follow the live build log → **Preview** (real
data) → **Publish**. Published pages appear in the sidebar for everyone in that workspace; admins can rename, reorder
or hide them in Settings → Menus & modules. Any earlier build can be republished (rollback). A failed request never
changes what is published.

**What a page can do** (`studio/runner/runtime/GUIDE.md`, given to Claude): read and write the workspace's module
records, read leads the viewer can see, keep its own JSON data in collections (`/extensions/data/…`, 32 KB per
document), show toasts, and open other CRM screens. Nothing else.

**Isolation between clients, enforced in code, not in the prompt:** see the table in
[`studio/README.md`](../studio/README.md#security-model-why-one-tenant-cannot-touch-another). In short: a container
per step with only that workspace's folder mounted; file tools only (no shell, no web); a path guard on every tool
call; builds without network; pages on a separate origin in a sandboxed iframe with `connect-src 'none'`; and every
backend call filtered by workspace.

**Plans:** AI Studio is the plan feature **studio** (admin panel → Plans). It's off on every plan by default. Switch
it on for the plans that should have it.

---

## 5. What changed in the code

**Backend (`backend/`)**

| File | Change |
|---|---|
| `config/navigation.js` (new) | Catalogue of built-in menus, module icons, field types and limits, shared by validation and the AI |
| `config/industryTemplates.js` (new) | 11 industry templates, now including modules; `navigationFor()` builds the sidebar |
| `config/defaults.js` | New settings: `modules`, `navigation`, `extensions`, `onboarding` |
| `services/settings.js` | Validation for modules, menus and fields (shared); `stagesInUse`; public view adds onboarding status and published Studio pages |
| `services/aiCustomize.js` (new) | Setup questions, assistant (tool calling), readable diffs, apply / undo, menus + modules support |
| `routes/aiCustomize.js` (new) | `/onboarding/*`, `/ai/customize/*` (admin only, rate limited) |
| `routes/modules.js` (new) | Module records API |
| `routes/studio.js` (new) | Studio requests, publish/unpublish (admins), and the worker API `/internal/studio/*` (shared secret) |
| `routes/extensions.js` (new) | Data store for Studio pages |
| `models/AiCustomize.js`, `models/CustomRecords.js` (new) | Proposals, config versions (undo), module records, Studio page data (per workspace DB) |
| `models/platform.js` | Plan feature `studio`; `studiojobs` collection |
| `services/tenancy.js`, `services/plans.js` | Feature `studio`; `/studio` and `/extensions` require it |
| `services/provision.js` | New sign-ups start with `onboarding.completed = false` |
| `server.js` | Mounts the new routes (worker API before the workspace middleware) |
| `studio/` (new) | The Studio worker, agent runner, build toolchain, Dockerfile, deploy files |

**Frontend (`frontend/src/`)**

| File | Change |
|---|---|
| `lib/navigation.ts` (new) | Builds the sidebar from built-ins + modules + Studio pages + saved order/names/visibility |
| `App.tsx` | Sidebar from settings; routes `mod:<key>`, `ext:<page>`, `studio`; floating assistant for admins; setup questions before the CRM for new workspaces |
| `views/Onboarding.tsx`, `components/AiSetupParts.tsx` | Setup questions and preview (now with modules) |
| `components/AiCustomizer.tsx`, `components/AssistantLauncher.tsx` | Assistant (full and side-panel modes) |
| `views/settings/MenusTab.tsx`, `components/FieldListEditor.tsx` | Settings → Menus & modules |
| `views/ModuleView.tsx` | List / search / add / edit / delete records of a module |
| `views/StudioView.tsx`, `components/ExtensionFrame.tsx` | AI Studio screen; sandboxed page host + bridge |
| `types.ts`, `lib/api.ts`, admin plan labels, sign-up labels | New types, API calls, the `studio` feature |

---

## 6. Configuration

**`backend/.env`**

| Variable | Needed for | Notes |
|---|---|---|
| `OPENAI_API_KEY` / admin panel → AI | A, B | Without a key: templates only, assistant disabled (with a clear message) |
| `AI_CUSTOMIZER_MODEL` | A, B (optional) | A stronger model for setup and assistant, for workspaces on the shared key, e.g. `gpt-4.1` |
| `STUDIO_WORKER_SECRET` | C | 32+ random characters; same value in `studio/.env`. Empty = AI Studio off |
| `STUDIO_PUBLIC_URL` | C | Where builds are served, a **separate origin**, e.g. `https://studio.botkovai.in` |
| `STUDIO_DAILY_LIMIT` | C (optional) | Requests per workspace per 24 h (default 10) |
| `STUDIO_STALE_MINUTES` | C (optional) | A running request with no heartbeat for this long is failed (default 20) |

**`studio/.env`** (on the worker): see `studio/.env.example`. Key values are `CRM_API_URL`, `STUDIO_WORKER_SECRET`,
`ANTHROPIC_API_KEY`, `STUDIO_MODEL` (default `claude-opus-5-5`), `STUDIO_MAX_BUDGET_USD` (default 3 per request),
`STUDIO_ROOT`, `STUDIO_SANDBOX=docker`.

---

## 7. EC2 deployment runbook

```
                 ┌───────────────────────── EC2 (Ubuntu 24.04) ──────────────────────────┐
https://crm.botkovai.in    ──► nginx ──► /var/www/crm             (frontend build)
https://api.botkovai.in    ──► nginx ──► 127.0.0.1:4000           (backend, PM2)     ◄── Studio worker (systemd)
https://studio.botkovai.in ──► nginx ──► /srv/crm-studio/public   (built Studio pages)      │ docker containers
                 └────────────────────────────────────────────────────────────────────────┘ ▼ api.anthropic.com
     MongoDB Atlas (platform DB + one DB per workspace)        api.openai.com (A, B)
```

One server serves every client. Each client's data lives in its own database, and each client's Studio source lives
in its own folder. Parts 7.1–7.12 set up the CRM (A + B). Part 7.13 adds AI Studio (C) and can be done later.

### 7.1 Launch the instance

1. AWS Console → EC2 → **Launch instance**.
   - **AMI:** Ubuntu Server 24.04 LTS (x86_64).
   - **Type:** `t3.medium` (4 GB) without AI Studio; **`t3.large` (8 GB)** with AI Studio, since the agent and build
     containers take up to 2 GB each.
   - **Key pair:** create one and download the `.pem` file.
   - **Storage:** 30 GB gp3 (40 GB with AI Studio: Docker image + builds).
2. **Security group (inbound):** SSH 22 from **My IP** only; HTTP 80 and HTTPS 443 from `0.0.0.0/0` and `::/0`. **Do not open port 4000.**
3. EC2 → **Elastic IPs** → Allocate → **Associate** with the instance.

### 7.2 DNS

```
crm.botkovai.in     A   <ELASTIC_IP>
api.botkovai.in     A   <ELASTIC_IP>
studio.botkovai.in  A   <ELASTIC_IP>     # only for AI Studio
```

Check with `nslookup api.botkovai.in` before requesting certificates (7.10).

### 7.3 Base packages

```bash
ssh -i /path/to/key.pem ubuntu@<ELASTIC_IP>

sudo apt update && sudo apt -y upgrade
sudo apt install -y git nginx certbot python3-certbot-nginx

# Node.js 24 LTS (same major version as development)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v && npm -v
sudo npm install -g pm2

# Only on 2 GB instances: swap so the frontend build doesn't run out of memory
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

# Host firewall. Allow SSH FIRST or you lock yourself out.
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw --force enable
```

### 7.4 MongoDB Atlas

Atlas → **Network Access** → Add IP address → `<ELASTIC_IP>/32`.

### 7.5 Get the code (read-only deploy keys)

```bash
ssh-keygen -t ed25519 -f ~/.ssh/crm_be -N "" -C "ec2-crm-backend"
ssh-keygen -t ed25519 -f ~/.ssh/crm_fe -N "" -C "ec2-crm-frontend"
cat ~/.ssh/crm_be.pub   # GitHub → backend repo → Settings → Deploy keys → Add (no write access)
cat ~/.ssh/crm_fe.pub   # GitHub → frontend repo → Settings → Deploy keys → Add (no write access)

cat >> ~/.ssh/config <<'EOF'
Host github-crm-be
  HostName github.com
  IdentityFile ~/.ssh/crm_be
  IdentitiesOnly yes
Host github-crm-fe
  HostName github.com
  IdentityFile ~/.ssh/crm_fe
  IdentitiesOnly yes
EOF

mkdir -p ~/crm && cd ~/crm
git clone -b Multi_Tenant git@github-crm-be:<owner>/<backend-repo>.git backend
git clone -b Multi_tenant git@github-crm-fe:<owner>/<frontend-repo>.git frontend
```

The backend branch is `Multi_Tenant` and the frontend branch is `Multi_tenant`; note the different capital T.

### 7.6 Backend configuration

```bash
cd ~/crm/backend
npm ci --omit=dev
cp .env.production.example .env
chmod 600 .env
nano .env
```

| Variable | Value |
|---|---|
| `NODE_ENV` / `PORT` | `production` / `4000` |
| `MONGO_URI` | your Atlas URI, with the database name in it |
| `JWT_SECRET` | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `CONNECTORS_ENC_KEY` | a **different** value from the same command. **Never change it after launch.** When moving from an existing server, copy both secrets from its `.env`. |
| `PUBLIC_URL` / `APP_URL` / `CORS_ORIGINS` | `https://api.botkovai.in` / `https://crm.botkovai.in` / `https://crm.botkovai.in` |
| `PLATFORM_ADMIN_EMAIL` / `PLATFORM_ADMIN_PASSWORD` | your email and a **new strong** password. The example file in git has a weak placeholder: never use it. Remove the password line after the first start. |
| `OPENAI_API_KEY` | the platform's shared OpenAI key (or enter it in the admin panel, 7.11) |
| `AI_CUSTOMIZER_MODEL` | optional, e.g. `gpt-4.1` |

`.env` must stay writable by `ubuntu` (Connectors writes values back into it). Keep a backup copy somewhere safe.

### 7.7 Run the backend with PM2

The backend must run as **one process**: rate limits, Socket.IO rooms and scheduled jobs are held in memory, so don't
use cluster mode.

```bash
cat > ~/crm/ecosystem.config.js <<'EOF'
module.exports = {
  apps: [{
    name: "crm-api",
    cwd: "/home/ubuntu/crm/backend",
    script: "server.js",
    exec_mode: "fork",
    instances: 1,
    max_memory_restart: "800M",
    time: true,
  }],
};
EOF

pm2 start ~/crm/ecosystem.config.js
pm2 logs crm-api --lines 50          # expect "✅ Connected to MongoDB" and "🚀 CRM SaaS API on http://localhost:4000"
curl -s http://127.0.0.1:4000/health # {"ok":true,"db":true,...}
pm2 install pm2-logrotate
pm2 startup systemd -u ubuntu --hp /home/ubuntu   # prints a "sudo env PATH=..." line: copy and run it
pm2 save
```

### 7.8 Build the frontend

```bash
cd ~/crm/frontend
cat .env.production                  # must say VITE_API_URL=https://api.botkovai.in
npm ci                               # needs devDependencies (tsc, vite): don't export NODE_ENV=production in this shell
npm run build
sudo mkdir -p /var/www/crm
sudo rsync -a --delete dist/ /var/www/crm/
```

### 7.9 nginx (CRM + API)

```bash
sudo tee /etc/nginx/sites-available/crm >/dev/null <<'EOF'
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 80;
    server_name api.botkovai.in;
    client_max_body_size 25m;                  # HR uploads allow 20 MB files

    # the Studio worker talks to 127.0.0.1:4000 directly; this API is never needed from outside
    location /internal/studio/ { return 404; }

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;          # Socket.IO websockets
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;                         # building a setup with AI can take a minute or two
        proxy_send_timeout 300s;
    }
}

server {
    listen 80;
    server_name crm.botkovai.in;
    root /var/www/crm;
    index index.html;

    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }
    location / {
        add_header Cache-Control "no-cache";
        try_files $uri $uri/ /index.html;
    }
}
EOF

sudo ln -sf /etc/nginx/sites-available/crm /etc/nginx/sites-enabled/crm
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

### 7.10 HTTPS

```bash
sudo certbot --nginx -d api.botkovai.in -d crm.botkovai.in --redirect --agree-tos -m <your-email>
sudo certbot renew --dry-run
```

### 7.11 First start checks (parts A and B)

1. `https://api.botkovai.in/health` → `{"ok":true,"db":true,...}`.
2. `https://crm.botkovai.in/#/admin` → sign in as the platform owner. Remove `PLATFORM_ADMIN_PASSWORD` from `.env`, then `pm2 restart crm-api`.
3. Admin panel → **Platform settings**: SMTP, Meta app, S3 and **AI** (paste the OpenAI key, press **Test**).
4. Open `https://crm.botkovai.in/#/signup` in a private window and create a test workspace on a plan that includes AI.
   - Answer as **Healthcare – nursing / home care**. The preview should say **Designed for you by AI** and list the
     Patients / Care visits / Nursing staff modules. Apply.
   - The sidebar shows Dashboard, Patient enquiries, Patients, Care visits, Nursing staff, … Add a patient.
   - Click **Customize with AI** and ask: *"Hide Sales Training and add an Appointments module with patient, doctor,
     date and status"*. Apply, check the sidebar, then **Undo last change**.
   - If anything fails: `pm2 logs crm-api`, lines starting with `AI customize call failed:`.
5. In Meta for Developers, set the webhook to `https://api.botkovai.in/webhooks/meta`.

### 7.12 Deploying updates

```bash
cat > ~/crm/deploy.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "== backend =="
cd ~/crm/backend
git pull --ff-only
npm ci --omit=dev
pm2 restart crm-api
sleep 3 && curl -fsS http://127.0.0.1:4000/health && echo

echo "== frontend =="
cd ~/crm/frontend
git pull --ff-only
npm ci
npm run build
sudo rsync -a --delete dist/ /var/www/crm/

if systemctl list-unit-files | grep -q crm-studio-worker; then
  echo "== AI Studio worker =="
  sudo rsync -a --delete --exclude node_modules --exclude runner/node_modules --exclude .env ~/crm/backend/studio/ /opt/crm-studio/app/
  (cd /opt/crm-studio/app && sudo npm ci --omit=dev --no-audit --no-fund)
  sudo docker build -t crm-studio-runner:latest /opt/crm-studio/app
  sudo systemctl restart crm-studio-worker   # waits for a running request to finish
fi
echo "deployed"
EOF
chmod +x ~/crm/deploy.sh
~/crm/deploy.sh
```

`pm2 restart` causes a few seconds of downtime. To roll back, `git checkout <previous-commit>` in the affected folder and rerun its steps.

### 7.13 Add AI Studio (part C)

**a. Claude API key.** Claude Console (platform.claude.com) → create an organization/workspace for this product →
**API keys** → create a key. Under **Limits**, set a monthly spend limit. (A Claude Pro login can't be used, see part 1.)

**b. Docker**

```bash
sudo apt install -y docker.io
sudo systemctl enable --now docker
docker --version
```

**c. A dedicated user and folders**

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin crmstudio
sudo usermod -aG docker crmstudio            # docker access = root on the host: keep this account for the worker only
sudo mkdir -p /opt/crm-studio/app /srv/crm-studio
sudo chown crmstudio:crmstudio /srv/crm-studio
sudo chmod 755 /srv/crm-studio
```

**d. Code, dependencies and the runner image**

```bash
sudo rsync -a --delete --exclude node_modules --exclude runner/node_modules --exclude .env ~/crm/backend/studio/ /opt/crm-studio/app/
cd /opt/crm-studio/app
sudo npm ci --omit=dev --no-audit --no-fund
sudo docker build -t crm-studio-runner:latest .
```

**e. Secrets**

```bash
SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
echo "$SECRET"     # goes into BOTH files below

# 1) backend
nano ~/crm/backend/.env
#   STUDIO_WORKER_SECRET=<SECRET>
#   STUDIO_PUBLIC_URL=https://studio.botkovai.in
pm2 restart crm-api

# 2) worker
sudo cp /opt/crm-studio/app/.env.example /opt/crm-studio/app/.env
sudo nano /opt/crm-studio/app/.env
#   CRM_API_URL=http://127.0.0.1:4000
#   STUDIO_WORKER_SECRET=<SECRET>
#   ANTHROPIC_API_KEY=<your Claude API key>
#   STUDIO_ROOT=/srv/crm-studio
#   STUDIO_SANDBOX=docker
#   STUDIO_AGENT=fake          ← for the first test only, remove afterwards
sudo chown crmstudio:crmstudio /opt/crm-studio/app/.env
sudo chmod 600 /opt/crm-studio/app/.env
```

**f. The worker service**

```bash
sudo cp /opt/crm-studio/app/deploy/crm-studio-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now crm-studio-worker
journalctl -u crm-studio-worker -f    # "AI Studio worker … sandbox docker, agent fake (…)"
```

**g. The Studio host (nginx + HTTPS)**

```bash
sudo cp /opt/crm-studio/app/deploy/nginx-studio.conf /etc/nginx/sites-available/crm-studio
sudo nano /etc/nginx/sites-available/crm-studio     # set your two domains (studio + CRM in frame-ancestors)
sudo ln -sf /etc/nginx/sites-available/crm-studio /etc/nginx/sites-enabled/crm-studio
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d studio.botkovai.in --redirect --agree-tos -m <your-email>
```

`www-data` must be able to read `/srv/crm-studio/public` (the service uses `UMask=0022`, and `/srv/crm-studio` is 755).

**h. Switch it on for a plan.** `https://crm.botkovai.in/#/admin` → **Plans** → edit a plan → tick
**AI Studio (custom pages, Claude)** → Save.

**i. Test the pipeline without spending anything.** Sign in as an admin of a workspace on that plan → sidebar →
**AI Studio** → send any request. With `STUDIO_AGENT=fake` you should see the log, then **Ready**. Click **Preview
"Overview"**: it shows record counts per module. **Publish** it: "Overview" appears in the sidebar.

**j. Go live with Claude.** Remove `STUDIO_AGENT=fake` from `/opt/crm-studio/app/.env`, then
`sudo systemctl restart crm-studio-worker`. Send a real request, for example *"A medication schedule per patient with
morning / afternoon / night checkboxes the nurse ticks each day"*. A typical request takes 2–8 minutes. The cost of
each request is shown next to it.

**k. Recommended hardening:** the egress allow-list in [`studio/README.md` → Hardening](../studio/README.md#hardening-recommended-once-its-live).

---

## 8. What was tested

Run before handing this over, against an in-memory MongoDB, with no real keys:

- **API end-to-end (48 checks):** sign-up → setup questions (template path) → clinical modules and sidebar order →
  apply / double-apply refused → record validation (required fields, select choices, number coercion, unknown keys
  dropped), search, partial update, delete → menu hide/rename, unknown ids dropped → extension data incl. `$`
  operator injection refused → AI Studio: worker auth, queue, one active request per workspace, worker build (fake
  agent, no sandbox), git repo per workspace, publish, unpublish, cancel, next request starts from the last build →
  **isolation: a second workspace can't see the first one's requests, modules, Studio data or published pages** →
  undo restores the pre-setup configuration.
- **Browser (17 checks, Microsoft Edge):** the clinical sidebar, module list and form, assistant panel, Settings →
  Menus & modules, AI Studio screen, and a published Studio page loaded from a separate origin with the production CSP,
  rendering live data through the bridge. In that page: opaque origin, **no access to the CRM's token**, `fetch` to
  other servers blocked, no storage, and forged bridge messages from other windows ignored.
- **AI paths (24 checks) against a stub OpenAI-compatible server:** both JSON schemas follow OpenAI strict-mode rules;
  an AI-designed setup for an "Other" business (its own module, placed after Leads); the assistant hiding a menu,
  renaming and moving a module, and adding a module in one proposal; a wrong menu id sent back to the model as a
  problem and corrected; apply without confirmation refused; apply; records in the new module; undo.
- **Agent guard (19 cases)** and **source validator** unit checks; `tsc` and the production builds of the CRM and of a
  Studio page.

**Not tested here (no key or Docker on the development PC):** a real Claude run, and the Docker sandbox. Do steps
7.13 i (fake agent, real Docker) and then j (real Claude) on the server and check the log at each step.

---

## 9. Costs

| Item | Rough cost |
|---|---|
| Setup questions + assistant (OpenAI) | A few cents per setup; fractions of a cent per assistant message |
| AI Studio (Claude API) | Depends on the request; capped by `STUDIO_MAX_BUDGET_USD` (default $3) per request and `STUDIO_DAILY_LIMIT` per workspace. Each request's cost is shown in AI Studio |
| EC2 | `t3.large` for AI Studio (8 GB); storage grows by a few hundred KB per build |

Consider pricing AI Studio as a higher plan or an add-on, since every request is real API spend.

---

## 10. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `502 Bad Gateway` everywhere | Backend not running: `pm2 status`, `pm2 logs crm-api` |
| Setup preview says "standard setup for your industry" | No AI key for that workspace (plan without AI and no own key in Connectors), or the AI call failed (see the notice) |
| "The AI key was rejected" / "model … not available" / "busy or out of credit" | OpenAI key, model name (`AI_CUSTOMIZER_MODEL`) or billing |
| Assistant: "This change removes items. Confirm…" | Expected: removals need the extra confirmation |
| AI Studio screen: "isn't running on this server yet" | `STUDIO_WORKER_SECRET` (32+ chars) or `STUDIO_PUBLIC_URL` missing in `backend/.env`; restart `crm-api` |
| Request stays **Queued** | Worker not running or wrong secret: `journalctl -u crm-studio-worker -f` ("claim failed: … 401" = secret mismatch) |
| Request fails "The build worker stopped responding" | The worker crashed or was stopped mid-request; check the journal |
| Fails with "ANTHROPIC_API_KEY is not set" / 401 | The key in `/opt/crm-studio/app/.env` |
| Fails with "reached its cost limit" | Increase `STUDIO_MAX_BUDGET_USD` or split the request |
| `docker: permission denied` in the journal | `crmstudio` isn't in the `docker` group, or the service started before you added it: restart the service |
| Studio page blank; browser console shows a CORS error | nginx on the Studio host is missing `Access-Control-Allow-Origin "*"` |
| Studio page blank; console shows "Refused to frame" | `frame-ancestors` in the Studio nginx config doesn't match your CRM origin exactly |
| "Could not connect to the CRM" inside a page | The page is opened directly instead of inside the CRM; open it from the sidebar |
| Studio pages 404 | `STUDIO_PUBLIC_URL` doesn't match the nginx host, or `www-data` can't read `/srv/crm-studio/public` |

---

## 11. Security checklist

- [ ] Port 4000 closed; SSH limited to your IP
- [ ] `backend/.env` and `/opt/crm-studio/app/.env` are `chmod 600`, not in git, and backed up
- [ ] Strong `JWT_SECRET` / `CONNECTORS_ENC_KEY` / `STUDIO_WORKER_SECRET`; the platform owner password is strong and removed from `.env`
- [ ] HTTPS on all domains; the renewal dry-run passes
- [ ] `location /internal/studio/ { return 404; }` on the public API host
- [ ] The Studio host is its **own** origin (subdomain), with the CSP and `frame-ancestors` from `deploy/nginx-studio.conf`
- [ ] The worker runs as `crmstudio` with `STUDIO_SANDBOX=docker` (never `none` in production)
- [ ] Spend limits set in the OpenAI and Claude Consoles
- [ ] Atlas allows only the Elastic IP; backups are on
- [ ] No Claude Code (or any agent with a shell) is reachable by clients

---

## 12. Limits worth knowing

- **Modules are list + form records.** Links between records (an appointment pointing at a patient record) aren't
  built in: use a text field, or ask AI Studio for a page that combines them.
- **Hiding a menu is not a permission.** A user who knows the URL can still open a screen their role allows. Use module
  roles (or user roles) to restrict access.
- **Studio pages can't send data to other servers** (by design): no external APIs, maps, fonts or analytics inside
  pages.
- **A Studio request is minutes, not seconds,** and costs real money; the configuration assistant (B) is the fast path
  for everything it can do.
- **One worker by default** (`STUDIO_CONCURRENCY=1`); requests from different workspaces queue. Raise it on a larger
  instance.
