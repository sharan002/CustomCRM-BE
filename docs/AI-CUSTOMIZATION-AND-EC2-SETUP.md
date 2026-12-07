# AI-tailored CRM: how it works and EC2 setup

This CRM now tailors itself to each customer's business:

1. **Setup questions after sign-up.** A new workspace's admin answers a few questions (industry, who they sell to, what they sell, lead sources, sales steps, what they must record). The CRM starts from a ready-made industry template (nursing, clinic, real estate, education, insurance, automobile, travel, retail, IT/agency, manufacturing, or other), and the AI tailors it to the answers. The admin sees the full result (pipeline, fields, wording, lists) and nothing is saved until they press **Use this setup**.
2. **Settings → Customize with AI.** A chat assistant inside the CRM. The admin writes things like "add a field for insurance provider" or "add a Site visit stage after Contacted". The assistant prepares the change, shows it as a readable list (+ added, − removed, ~ changed), and nothing changes until the admin presses **Apply**. Every applied change can be undone.

It uses the **OpenAI key the CRM already uses** for its other AI screens. No Claude subscription or Anthropic API key is needed.

---

## 1. Why this doesn't use Claude Code, even restricted with rules

The question was whether Claude Code (on a Pro plan) could serve clients if its rules limit it to one project, so it can't touch other clients' data. It can't, for three reasons:

| | Claude Code for clients | What was built |
|---|---|---|
| **Terms** | A Pro plan is for your own use. Using it to serve your customers isn't allowed; a product needs API-key billing. | Uses your OpenAI API key, which is allowed for products. |
| **Capacity** | One Pro plan's usage limit is shared by every client using it at once, so it runs out quickly. | Normal API rate limits; each request costs about 1–3 US cents. |
| **Data safety** | `CLAUDE.md` rules are instructions, not locks. An agent that can run commands can still read `.env`, which holds the database URL for **all** workspaces and the keys for every client's WhatsApp and Meta accounts. | The AI has **no file, shell or database access**. Its only tool is "propose a configuration change". The server checks every proposal, and it can only reach the current workspace's settings. |

**Separate folders or a separate CRM per client on EC2** aren't needed either. Every workspace already has its **own MongoDB database** (`services/tenancy.js`), so one client's customization can never reach another's. A copy per client would mean N codebases to patch, N servers to run, and no way to ship one fix to everyone.

### What makes the assistant reliable

Claude Code works well because it runs a loop: act, check the result, fix mistakes. The assistant uses the same pattern, limited to configuration:

- **Tool loop:** the model calls `propose_changes` (OpenAI function calling with a strict JSON schema). The server validates the proposal and sends any problems back, such as "Field 'Ward' is a select and needs at least 2 options" or "stage *New enquiry* still has 12 leads". The model fixes the proposal and tries again (up to 6 rounds).
- **Setup generation:** the model must answer in a strict JSON schema. If the result breaks a rule (for example, no "lost" stage), the server returns the problems and the model gets one more attempt. If that fails too, the admin gets the plain industry template, so sign-up never gets stuck.
- **Context:** the model sees the workspace's current configuration, the number of leads in each stage, and the onboarding answers. It never sees lead or customer records.

---

## 2. Safety rules (enforced in code, not just in the prompt)

- **Admin only.** All endpoints use `auth` and `requireAdmin`. Sales reps get 403 and are never shown the setup questions.
- **One workspace only.** Requests run inside the admin's own workspace context, so proposals, history and settings are read from and written to that workspace's database only. This was tested: workspace B cannot apply or see workspace A's proposals or history.
- **What the AI can change:** wording, pipeline stages, custom fields, lead sources, products, lost reasons and the industry text. Nothing else.
- **Nothing is applied without a click.** Proposals are stored with status `pending` until the admin presses Apply.
- **Removals need a second confirmation.** Removing a stage, field, option or list entry asks again. A stage that still has leads **cannot** be removed by any path: the Settings screen, onboarding, the assistant and Undo all use the same check (`stagesInUse`).
- **Stale proposals are refused.** If the settings changed after the AI proposed something, applying it is refused, so it can't overwrite newer edits.
- **Undo.** Before every AI change, the previous values are saved (the `configversions` collection in the workspace's database). Settings → Customize with AI → **Undo last** restores them.
- **No lead data goes to the AI.** Only configuration and lead *counts* per stage are sent.
- **Rate limit:** 30 AI requests per admin per hour.
- **Provider errors** (bad key, quota, outage) come back as status 502 with a plain message, so the CRM never mistakes an OpenAI 401 for the user's own login expiring.
- **Audit:** every apply and undo is written to the platform audit log (`settings.ai_onboarding`, `settings.ai_assistant`, `settings.ai_undo`).

---

## 3. What changed in the code

**Backend** (`CustomCRM-BE`)

| File | What it does |
|---|---|
| `config/industryTemplates.js` *(new)* | The 11 industry starting points: pipeline, fields, wording, lead sources and lost reasons. Edit freely; everything goes through `sanitizePatch`. |
| `services/aiCustomize.js` *(new)* | Answers → template → AI setup (strict JSON schema plus one self-correction round), the assistant's tool loop, validation, the readable diff, apply, and undo. |
| `routes/aiCustomize.js` *(new)* | `GET /onboarding`, `POST /onboarding/preview \| apply \| skip`, `POST /ai/customize/chat`, `POST /ai/customize/proposals/:id/apply \| discard`, `GET /ai/customize/history`, `POST /ai/customize/undo` |
| `models/AiCustomize.js` *(new)* | `AiProposal` and `ConfigVersion`, both stored in each workspace's own database. |
| `services/settings.js` | New shared `stagesInUse()` check. Public settings now include `onboarding: { completed, skipped }`; the answers themselves stay on the server. |
| `routes/settings.js` | Uses the shared stage check. Behaviour is unchanged. |
| `config/defaults.js`, `services/provision.js` | Only **new** sign-ups get `onboarding.completed = false`. Workspaces that existed before this change are never sent to the setup questions (tested). |
| `services/ai.js` | Also exports `getClient` and `model`, so the new code reuses the same per-workspace key logic. |
| `server.js` | Mounts the new routes. |

**Frontend** (`CustomCRM-FE`)

| File | What it does |
|---|---|
| `src/views/Onboarding.tsx` *(new)* | The setup questions: two short steps, then a preview, then **Use this setup** or **Skip**. |
| `src/components/AiCustomizer.tsx` *(new)* | The Settings tab: chat, proposal cards with Apply / Discard, history with Undo, and "Answer the setup questions again". |
| `src/components/AiSetupParts.tsx` *(new)* | The diff list and the setup preview. |
| `src/App.tsx` | An admin of a new workspace sees the setup questions before the CRM. |
| `src/views/SettingsView.tsx` | New first tab: **Customize with AI**. |
| `src/lib/api.ts`, `src/types.ts` | API calls and types. |

### Which AI key and model are used

The same key the CRM's other AI features use:

- **A workspace's own key**, if its admin pasted one in **Connectors → OpenAI**. That workspace's model choice is used too.
- Otherwise **the platform's shared key**: admin panel → Platform settings → AI, or `OPENAI_API_KEY` in `.env`. This applies only to workspaces whose plan includes AI; the default Starter and Growth plans do, Free does not.
- **`AI_CUSTOMIZER_MODEL`** (optional, in `backend/.env`) picks a stronger model for this feature only, for workspaces on the shared key. The default model, `gpt-4o-mini`, is fine for the CRM's chat features, but a larger model designs noticeably better pipelines and fields. Set it to a model your OpenAI account can use, for example `gpt-4.1`. Workspaces with no AI available still get the industry template, without AI tailoring.

The request avoids parameters that newer models reject: it sends `max_completion_tokens` and no `temperature`. If an OpenAI-compatible endpoint rejects `max_completion_tokens`, JSON-schema output or strict tools, the call automatically retries in a compatible form.

### How it was tested

- Backend syntax check (`npm run check`), frontend type-check (`npm run typecheck`) and a production build all pass.
- End to end, against the real backend with a throwaway MongoDB and a fake OpenAI server (52 checks, all passing):
  - sign-up through the questions, the AI self-correction round, apply, and double-apply refused
  - the assistant proposal, apply, removing a stage that still has leads (refused, and the model is told why), an invalid select field, a no-op change, and an OpenAI 401 becoming 502
  - history and undo, two workspaces isolated from each other, a stale proposal refused, and a sales rep getting 403
  - a free plan getting the template, and an existing workspace never being sent to onboarding
- **Not yet tested against the real OpenAI API.** Do that once with your key before launch (section 6.11).

---

## 4. Using it

- **New customer:** signs up at `https://crm.botkovai.in/#/signup`, answers the questions, checks the preview, and presses **Use this setup**. **Skip** keeps the standard setup.
- **Later:** Settings → **Customize with AI**. Chat, review, **Apply**. **Undo last** reverts the most recent AI change. **Answer the setup questions** re-runs onboarding; stages that still hold leads are protected.
- **Your own team** can keep using Claude Code (Pro) on your laptop to develop the CRM itself. That's allowed and unrelated to clients. Push to GitHub, then deploy with `~/crm/deploy.sh` (section 6.12).

### Adding or changing an industry

Edit `backend/config/industryTemplates.js`: copy an entry, change its pipeline, fields, wording and sources, then deploy. The onboarding screen lists it automatically.

---

## 5. Limits worth knowing

- The AI changes **configuration**: wording, stages, fields and lists. Industry-specific **screens** (for example nurse rostering, a property inventory, or a care-visit calendar) still need code. Build them once, for everyone, and switch them on per plan through the existing feature flags.
- Removing a custom field hides it, but values already saved on records stay in the database. Adding the field back with the same name shows them again.
- "Undo last" restores the parts of the settings that the AI change touched. A manual edit made to those same parts afterwards is reverted too, and the confirmation dialog says so.
- Each AI request costs a few cents on your OpenAI bill. Set a monthly budget in the OpenAI dashboard (Settings → Limits).

---

## 6. EC2 deployment runbook

```
                 ┌──────────── EC2 (Ubuntu 24.04) ────────────┐
https://crm.botkovai.in ──► nginx ──► /var/www/crm (frontend build)
https://api.botkovai.in ──► nginx ──► 127.0.0.1:4000 (Node backend, run by PM2)
                 └────────────────────────────────────────────┘
                                     │
                                     ├──► MongoDB Atlas (platform DB + one DB per workspace)
                                     └──► api.openai.com (outbound HTTPS)
```

One server serves every client. Each client's data lives in its own database, so there's no folder or server per client.

### 6.1 Launch the instance

1. AWS Console → EC2 → **Launch instance**.
   - **AMI:** Ubuntu Server 24.04 LTS (x86_64).
   - **Type:** `t3.medium` (4 GB) is recommended. `t3.small` (2 GB) works with the swap file from 6.3.
   - **Key pair:** create one and download the `.pem` file.
   - **Storage:** 30 GB gp3.
2. **Security group (inbound):** SSH 22 from **My IP** only; HTTP 80 and HTTPS 443 from `0.0.0.0/0` and `::/0`. **Do not open port 4000.**
3. EC2 → **Elastic IPs** → Allocate → **Associate** with the instance.

### 6.2 DNS

Create two A records pointing at the Elastic IP:

```
crm.botkovai.in   A   <ELASTIC_IP>
api.botkovai.in   A   <ELASTIC_IP>
```

Before requesting certificates in 6.10, check that `nslookup api.botkovai.in` returns the Elastic IP.

### 6.3 Base packages

```bash
ssh -i /path/to/key.pem ubuntu@<ELASTIC_IP>

sudo apt update && sudo apt -y upgrade
sudo apt install -y git nginx certbot python3-certbot-nginx

# Node.js 24 LTS (same major version as development)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v && npm -v

sudo npm install -g pm2

# Only on t3.small (2 GB): 2 GB swap so the frontend build doesn't run out of memory
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

# Optional host firewall. Allow SSH FIRST or you lock yourself out.
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw --force enable
```

### 6.4 MongoDB Atlas

Atlas → **Network Access** → Add IP address → `<ELASTIC_IP>/32`.

### 6.5 Get the code (read-only deploy keys)

```bash
ssh-keygen -t ed25519 -f ~/.ssh/crm_be -N "" -C "ec2-crm-backend"
ssh-keygen -t ed25519 -f ~/.ssh/crm_fe -N "" -C "ec2-crm-frontend"
cat ~/.ssh/crm_be.pub   # GitHub → CustomCRM-BE → Settings → Deploy keys → Add (no write access)
cat ~/.ssh/crm_fe.pub   # GitHub → CustomCRM-FE → Settings → Deploy keys → Add (no write access)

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
git clone -b Multi_Tenant git@github-crm-be:sharan002/CustomCRM-BE.git backend
git clone -b Multi_tenant git@github-crm-fe:sharan002/CustomCRM-FE.git frontend
```

The backend branch is `Multi_Tenant` and the frontend branch is `Multi_tenant`; the capital T differs. Switch both to `master` once you merge.

### 6.6 Backend configuration

```bash
cd ~/crm/backend
npm ci --omit=dev
cp .env.production.example .env
chmod 600 .env
nano .env
```

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | `4000` |
| `MONGO_URI` | your Atlas URI, with the database name in it |
| `JWT_SECRET` | output of `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `CONNECTORS_ENC_KEY` | a **different** value from the same command. **Never change it after launch.** When moving from an existing server, copy both secrets from its `.env`. |
| `PUBLIC_URL` / `APP_URL` / `CORS_ORIGINS` | `https://api.botkovai.in` / `https://crm.botkovai.in` / `https://crm.botkovai.in` |
| `PLATFORM_ADMIN_EMAIL` / `PLATFORM_ADMIN_PASSWORD` | your email and a **new strong** password. The example file in git contains `12345678@`; never use it. Remove the password line after the first start. |
| `OPENAI_API_KEY` | the platform's shared OpenAI key. You can enter it in the admin panel instead (6.11). |
| `AI_CUSTOMIZER_MODEL` | optional, e.g. `gpt-4.1` (section 3) |

`.env` must stay writable by `ubuntu`, because Connectors writes values back into it. Keep a backup copy somewhere safe.

### 6.7 Run the backend with PM2

The backend must run as **one process**: the rate limits, Socket.IO rooms and scheduled jobs are held in memory, so don't use cluster mode. It loads `.env` from its working directory.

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

### 6.8 Build the frontend

```bash
cd ~/crm/frontend
cat .env.production                  # must say VITE_API_URL=https://api.botkovai.in
npm ci                               # needs devDependencies (tsc, vite): don't export NODE_ENV=production in this shell
npm run build
sudo mkdir -p /var/www/crm
sudo rsync -a --delete dist/ /var/www/crm/
```

### 6.9 nginx

```bash
sudo tee /etc/nginx/sites-available/crm >/dev/null <<'EOF'
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 80;
    server_name api.botkovai.in;
    client_max_body_size 25m;                  # HR uploads allow 20 MB files

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;          # Socket.IO websockets
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;                         # building a setup with AI can take up to a minute or two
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

### 6.10 HTTPS

```bash
sudo certbot --nginx -d api.botkovai.in -d crm.botkovai.in --redirect --agree-tos -m <your-email>
sudo certbot renew --dry-run
```

### 6.11 First start checks

1. `https://api.botkovai.in/health` → `{"ok":true,"db":true,...}`.
2. `https://crm.botkovai.in/#/admin` → sign in as the platform owner. Then remove `PLATFORM_ADMIN_PASSWORD` from `.env` and run `pm2 restart crm-api`.
3. Admin panel → **Platform settings**: SMTP, the Meta app, S3 and **AI**. Paste the OpenAI key there (or keep `OPENAI_API_KEY` in `.env`) and press its **Test** button.
4. **Test the new feature with the real API:**
   - Open `https://crm.botkovai.in/#/signup` in a private window and create a test workspace on the Growth plan.
   - Answer the questions as "Healthcare – nursing / home care" and confirm the preview says **"Designed for you by AI"**.
   - Apply it, then go to Settings → Customize with AI and ask *"Add a field for insurance provider with Star Health and HDFC Ergo"*. Apply, then **Undo last**.
   - If anything fails, check `pm2 logs crm-api` for lines starting with `AI customize call failed:`.
5. In Meta for Developers, set the webhook to `https://api.botkovai.in/webhooks/meta`.

### 6.12 Deploying updates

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
echo "deployed"
EOF
chmod +x ~/crm/deploy.sh
~/crm/deploy.sh
```

`pm2 restart` causes a few seconds of downtime. To roll back, run `git checkout <previous-commit>` in the affected folder and rerun the steps for that part.

### 6.13 Backups, monitoring and costs

- Atlas backups on. Each workspace's AI change history (`configversions`) lives in its database too.
- Keep an offline copy of `backend/.env`. Without `CONNECTORS_ENC_KEY`, saved connector secrets can't be decrypted.
- Weekly EBS snapshot (AWS Data Lifecycle Manager), a CloudWatch alarm on CPU and `StatusCheckFailed`, and an uptime check on `/health`.
- OpenAI dashboard → Limits: set a monthly budget.

### 6.14 Troubleshooting

| Symptom | Likely cause |
|---|---|
| `502 Bad Gateway` on every request | Backend not running: `pm2 status`, `pm2 logs crm-api` |
| Backend exits with "JWT_SECRET must be a long random string" | `JWT_SECRET` is empty, short, or contains "change-me" |
| `MongoDB connection failed` | The Elastic IP is missing from Atlas Network Access, or the URI or password is wrong |
| Chat and notifications don't update live | nginx is missing the `Upgrade` / `Connection` headers |
| CORS error in the browser | `CORS_ORIGINS` isn't exactly `https://crm.botkovai.in` |
| The site calls `localhost:4000` | The frontend was built without `.env.production`; rebuild |
| `npm run build` is killed | Out of memory: add swap or use t3.medium |
| Onboarding preview says "AI is not set up" | No AI key for that workspace: its plan lacks AI and it has no key of its own in Connectors |
| "The AI key was rejected" | Wrong or expired OpenAI key |
| "The AI model … is not available for this key" | `AI_CUSTOMIZER_MODEL` (or the workspace model) names a model the key can't use |
| "busy or out of credit" | OpenAI rate limit or no credit: check OpenAI billing |
| Preview times out after 60 s | `proxy_read_timeout` is missing from nginx (6.9) |

### 6.15 Security checklist

- [ ] Port 4000 closed; SSH limited to your IP
- [ ] `.env` is `chmod 600`, not in git, and backed up
- [ ] Strong `JWT_SECRET` / `CONNECTORS_ENC_KEY`; the platform owner password is strong and removed from `.env`
- [ ] HTTPS on both domains; the renewal dry-run passes
- [ ] Atlas allows only the Elastic IP; backups are on
- [ ] Monthly budget set on the OpenAI account
- [ ] No Claude Code or other agent with shell access is reachable by clients
