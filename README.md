# 📞 AutoDialer Pro — USA Edition

A professional, browser-based auto-dialer with a real-time dashboard, softphone, and Twilio backend.

---

## ✅ Features

| Feature | Details |
|---|---|
| **Auto Dialer** | Loads numbers from XLSX/CSV, dials automatically with 15s delay |
| **AMD Detection** | Twilio detects human vs. voicemail — only connects humans to agents |
| **Browser Softphone** | Agents take/make calls directly in the browser (no physical phone needed) |
| **2 Agent Logins** | agent1 / agent2 (+ admin account) |
| **Welcome Greeting** | Custom TTS message plays when human picks up |
| **Live Dashboard** | Real-time stats, active call, agent status, live feed |
| **Dialpad** | Manual outbound calling with DTMF, mute, hold |
| **Call History** | Full log with CSV export |
| **Admin Panel** | Change greeting, delay, passwords, caller ID |
| **XLSX Import** | Drag & drop upload, supports Phone/Name/Company/Email columns |

---

## 🚀 Quick Start

### 1. Clone & Install
```bash
git clone <repo>
cd autodialer
npm install
```

### 2. Copy & Fill `.env`
```bash
cp .env.example .env
# Edit .env with your Twilio credentials
```

### 3. Set Up Twilio (One-time)

**a) Get a Twilio phone number**
- Go to https://console.twilio.com
- Buy a US phone number with Voice capability

**b) Create a TwiML App**
- Console → Voice → TwiML Apps → Create
- Friendly Name: `AutoDialer Pro`
- Voice Request URL: `https://YOUR_DOMAIN/voice/manual-outbound`
- Copy the App SID → paste as `TWILIO_TWIML_APP_SID`

**c) Create API Key**
- Console → Account → API Keys & Tokens → Create
- Copy Key SID → `TWILIO_API_KEY`
- Copy Secret → `TWILIO_API_SECRET`

**d) Set Webhook URLs**
The following endpoints must be publicly accessible (use ngrok for local):
```
POST /voice/outbound        ← outbound call TwiML
POST /voice/amd             ← AMD result callback
POST /voice/status          ← call status callback
POST /voice/connect-agent   ← agent connection TwiML
POST /voice/manual-outbound ← dialpad TwiML
```

### 4. Start the Server
```bash
npm start
# or for development:
npm run dev
```

Open: http://localhost:3000

---

## 🔐 Login Credentials

| Username | Password | Role |
|---|---|---|
| `agent1` | `agent1pass` | Extension 1 |
| `agent2` | `agent2pass` | Extension 2 |
| `admin`  | `admin@123`  | Administrator |

> Change passwords in Admin Panel or in `.env`

---

## 📊 XLSX File Format

Required column: **Phone**
Optional columns: Name, Company, Email, Notes

| Name | Phone | Company | Email | Notes |
|---|---|---|---|---|
| John Smith | 2125551234 | Acme Corp | john@acme.com | Called before |
| Jane Doe | 3105559876 | | | |

Phone numbers can be 10-digit (2125551234) or include country code (12125551234).

---

## ⚙️ Architecture

```
Browser (Agent)
  │
  ├── WebSocket ──────→ server.js ──→ Real-time events
  │
  ├── REST API ───────→ server.js ──→ Controls, uploads
  │
  └── Twilio Client ──→ Twilio ────→ Browser softphone
                                        │
server.js                               │
  │                                     │
  ├── Twilio API ──→ Outbound calls ←──┘
  │      │
  │      ├── AMD ──→ /voice/amd ──→ Human? → Ring agent browser
  │      │                            Machine? → Skip, dial next
  │      │
  │      └── Conference rooms (caller + agent)
  │
  └── XLSX parser → Contact queue
```

### Call Flow
```
1. Dialer picks next pending contact
2. Twilio dials their number (from your Twilio number)
3. Contact answers → TTS welcome message plays → hold music
4. Twilio AMD runs in parallel:
   - HUMAN detected → rings agent browser client
   - Agent accepts → both join same conference room → live call
   - MACHINE/VOICEMAIL → hangup → wait 15s → dial next
5. After call ends → status logged → next contact
```

---

## 🌐 Deploying to Production

### Option A: Railway / Render / Fly.io
```bash
# Set environment variables in dashboard
# Deploy with git push
```

### Option B: VPS (Ubuntu)
```bash
npm install -g pm2
pm2 start server.js --name autodialer
pm2 save
pm2 startup
```

### Nginx Reverse Proxy
```nginx
server {
    server_name yourdomain.com;
    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
    }
}
```

---

## 🛠 Local Development with ngrok

```bash
npm install -g ngrok
ngrok http 3000
# Copy the https URL → paste as BASE_URL in .env
```

---

## 📁 Project Structure

```
autodialer/
├── server.js          ← Node.js backend (Express + WebSocket)
├── public/
│   └── index.html     ← Complete SPA frontend
├── uploads/           ← Temp XLSX upload dir (auto-created)
├── .env               ← Your config (never commit this)
├── .env.example       ← Template
├── package.json
└── README.md
```

---

## 💡 Tips

- **AMD Accuracy**: Twilio's AMD is ~85-90% accurate. Some human calls may be missed.
- **Caller ID**: Use a real Twilio number. Using fake numbers violates TCPA.
- **Compliance**: Ensure you comply with TCPA, DNC Registry, and state telemarketing laws.
- **Rate Limits**: Default 15s between calls. Increase for higher compliance safety.
- **Recording**: Calls are recorded by default in the TwiML. Remove `record=` param if not needed.

---

## 🆘 Troubleshooting

| Problem | Solution |
|---|---|
| Softphone shows "offline" | Check Twilio API Key + TwiML App SID in `.env` |
| AMD not working | Ensure `asyncAmdStatusCallback` URL is publicly accessible |
| Agent not receiving calls | Check `client:agent1` is the Twilio identity |
| Calls going straight to voicemail | Increase `CALL_TIMEOUT` or check `machineDetection` |
| WebSocket disconnects | Check firewall / proxy supports WS upgrade |
