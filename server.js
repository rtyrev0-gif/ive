/**
 * AutoDialer Pro – server.js
 * Full-stack Node.js backend for USA-based auto dialer
 * Uses Twilio for calls, WebSocket for real-time dashboard updates
 */

'use strict';
require('dotenv').config();

const express    = require('express');
const http       = require('http');
const WebSocket  = require('ws');
const twilio     = require('twilio');
const multer     = require('multer');
const xlsx       = require('xlsx');
const path       = require('path');
const fs         = require('fs');

const app    = express();
const server = http.createServer(app);
const wss    = new WebSocket.Server({ server });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ─────────────────────────────────────────────────────────────────────────────
// Twilio Client
// ─────────────────────────────────────────────────────────────────────────────
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken  = process.env.TWILIO_AUTH_TOKEN;
const client     = (accountSid && authToken) ? twilio(accountSid, authToken) : null;

// ─────────────────────────────────────────────────────────────────────────────
// In-memory Application State
// ─────────────────────────────────────────────────────────────────────────────
const state = {
  contacts:     [],
  currentIndex: 0,
  callHistory:  [],
  isRunning:    false,
  isPaused:     false,
  activeCall:   null,
  dialerTimer:  null,
  nextCallIn:   0,
  countdownInterval: null,
  settings: {
    welcomeNote:  process.env.WELCOME_NOTE   || 'Hello! Please hold while we connect you to an available agent.',
    delay:        parseInt(process.env.DIAL_DELAY     || '15'),  // seconds
    callTimeout:  parseInt(process.env.CALL_TIMEOUT   || '30'),  // seconds
    fromNumber:   process.env.TWILIO_FROM_NUMBER       || '',
    retryFailed:  false,
    maxRetries:   1,
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Agents (2 extensions + admin)
// ─────────────────────────────────────────────────────────────────────────────
const AGENTS = {
  agent1: {
    id:         'agent1',
    name:       process.env.AGENT1_NAME || 'Extension 1',
    password:   process.env.AGENT1_PASS || 'agent1pass',
    ext:        'ext1',
    status:     'offline',
    currentCall: null,
    isAdmin:    false,
    callCount:  0,
  },
  agent2: {
    id:         'agent2',
    name:       process.env.AGENT2_NAME || 'Extension 2',
    password:   process.env.AGENT2_PASS || 'agent2pass',
    ext:        'ext2',
    status:     'offline',
    currentCall: null,
    isAdmin:    false,
    callCount:  0,
  },
  admin: {
    id:         'admin',
    name:       'Administrator',
    password:   process.env.ADMIN_PASS  || 'admin@123',
    ext:        null,
    status:     'offline',
    currentCall: null,
    isAdmin:    true,
    callCount:  0,
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────
function broadcast(type, data = {}) {
  const msg = JSON.stringify({ type, ...data, ts: Date.now() });
  wss.clients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  });
}

function sanitizeAgents() {
  return Object.fromEntries(
    Object.entries(AGENTS).map(([k, v]) => [k, {
      id: v.id, name: v.name, ext: v.ext, status: v.status,
      isAdmin: v.isAdmin, callCount: v.callCount,
      currentCall: v.currentCall ? { name: v.currentCall.name, phone: v.currentCall.phone } : null,
    }])
  );
}

function getStats() {
  const total     = state.contacts.length;
  const dialed    = state.contacts.filter(c => c.status !== 'pending').length;
  const connected = state.contacts.filter(c => ['connected','completed'].includes(c.status)).length;
  const failed    = state.contacts.filter(c => ['failed','busy','no-answer','machine','voicemail','canceled'].includes(c.status)).length;
  const pending   = state.contacts.filter(c => c.status === 'pending').length;
  const dialing   = state.contacts.filter(c => c.status === 'dialing').length;
  return { total, dialed, connected, failed, pending, dialing };
}

function formatPhone(phone) {
  const clean = String(phone).replace(/\D/g, '');
  if (clean.startsWith('1') && clean.length === 11) return `+${clean}`;
  return `+1${clean.slice(-10)}`;
}

function addHistory(contact, status, duration = 0, note = '') {
  const entry = {
    id:       Date.now(),
    name:     contact.name,
    phone:    contact.phone,
    status,
    duration: Number(duration) || 0,
    note,
    time:     new Date().toISOString(),
    agentId:  contact.assignedAgent || null,
  };
  state.callHistory.unshift(entry);
  if (state.callHistory.length > 500) state.callHistory.pop();
  broadcast('history_entry', { entry });
  return entry;
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth Routes
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const agent = AGENTS[username];
  if (!agent || agent.password !== password)
    return res.status(401).json({ error: 'Invalid username or password' });

  AGENTS[username].status = 'available';
  broadcast('agent_update', { agents: sanitizeAgents() });

  res.json({
    success: true,
    agent: { id: agent.id, name: agent.name, ext: agent.ext, isAdmin: agent.isAdmin || false },
  });
});

app.post('/api/logout', (req, res) => {
  const { agentId } = req.body;
  if (AGENTS[agentId]) {
    AGENTS[agentId].status     = 'offline';
    AGENTS[agentId].currentCall = null;
    broadcast('agent_update', { agents: sanitizeAgents() });
  }
  res.json({ success: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// Twilio Token (for browser softphone)
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/token', (req, res) => {
  const { identity } = req.body;
  if (!client) return res.status(503).json({ error: 'Twilio not configured' });

  try {
    const { AccessToken }     = twilio.jwt;
    const { VoiceGrant }      = AccessToken;
    const voiceGrant = new VoiceGrant({
      outgoingApplicationSid: process.env.TWILIO_TWIML_APP_SID,
      incomingAllow:          true,
    });
    const token = new AccessToken(
      accountSid,
      process.env.TWILIO_API_KEY,
      process.env.TWILIO_API_SECRET,
      { identity, ttl: 3600 }
    );
    token.addGrant(voiceGrant);
    res.json({ token: token.toJwt() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Contact Upload (XLSX / CSV)
// ─────────────────────────────────────────────────────────────────────────────
const upload = multer({ dest: 'uploads/', limits: { fileSize: 10 * 1024 * 1024 } });

app.post('/api/upload', upload.single('file'), (req, res) => {
  try {
    const wb   = xlsx.readFile(req.file.path);
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = xlsx.utils.sheet_to_json(ws, { defval: '' });

    const parsed = rows.map((row, i) => {
      const phone = String(
        row.Phone || row.phone || row.PHONE || row.Number || row.number ||
        row.Mobile || row.mobile || row.Cell || row.cell || ''
      ).replace(/\D/g, '');

      return {
        id:      (state.contacts.length > 0 ? Math.max(...state.contacts.map(c => c.id)) : 0) + i + 1,
        name:    String(row.Name || row.name || row.NAME || row['Full Name'] || row.Contact || 'Unknown').trim(),
        phone,
        email:   String(row.Email || row.email || '').trim(),
        company: String(row.Company || row.company || '').trim(),
        notes:   String(row.Notes || row.notes || '').trim(),
        status:  'pending',
        callSid: null,
        retries: 0,
        assignedAgent: null,
      };
    }).filter(c => c.phone.length >= 10);

    // Append or replace
    const mode = req.body.mode || 'replace';
    if (mode === 'append') {
      state.contacts.push(...parsed);
    } else {
      state.contacts = parsed;
      state.currentIndex = 0;
    }

    fs.unlink(req.file.path, () => {});

    broadcast('contacts_loaded', { count: state.contacts.length, contacts: state.contacts });
    res.json({ success: true, added: parsed.length, total: state.contacts.length });
  } catch (e) {
    console.error('[UPLOAD ERROR]', e.message);
    res.status(400).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// State / Dashboard Data
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/state', (req, res) => {
  res.json({
    contacts:     state.contacts,
    callHistory:  state.callHistory,
    isRunning:    state.isRunning,
    isPaused:     state.isPaused,
    agents:       sanitizeAgents(),
    settings:     state.settings,
    stats:        getStats(),
    activeCall:   state.activeCall,
    nextCallIn:   state.nextCallIn,
  });
});

app.get('/api/history', (req, res) => res.json(state.callHistory));
app.delete('/api/history', (req, res) => { state.callHistory = []; res.json({ success: true }); });

// ─────────────────────────────────────────────────────────────────────────────
// Dialer Controls
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/dialer/start', (req, res) => {
  if (state.isRunning) return res.json({ success: false, message: 'Dialer already running' });
  if (!state.contacts.length) return res.json({ success: false, message: 'No contacts loaded' });
  if (!client) return res.json({ success: false, message: 'Twilio not configured' });

  state.isRunning = true;
  state.isPaused  = false;
  broadcast('dialer_status', { status: 'running', stats: getStats() });
  dialNext();
  res.json({ success: true });
});

app.post('/api/dialer/pause', (req, res) => {
  if (!state.isRunning) return res.json({ success: false });
  state.isPaused = !state.isPaused;
  if (state.dialerTimer)        clearTimeout(state.dialerTimer);
  if (state.countdownInterval)  clearInterval(state.countdownInterval);
  state.nextCallIn = 0;

  broadcast('dialer_status', { status: state.isPaused ? 'paused' : 'running', stats: getStats() });
  if (!state.isPaused) dialNext();
  res.json({ success: true, paused: state.isPaused });
});

app.post('/api/dialer/stop', (req, res) => {
  stopDialer();
  res.json({ success: true });
});

app.post('/api/dialer/reset', (req, res) => {
  stopDialer();
  state.contacts.forEach(c => { c.status = 'pending'; c.callSid = null; c.retries = 0; c.assignedAgent = null; });
  state.currentIndex = 0;
  broadcast('contacts_loaded', { count: state.contacts.length, contacts: state.contacts });
  res.json({ success: true });
});

function stopDialer() {
  state.isRunning = false;
  state.isPaused  = false;
  if (state.dialerTimer)       clearTimeout(state.dialerTimer);
  if (state.countdownInterval) clearInterval(state.countdownInterval);
  state.nextCallIn = 0;
  broadcast('dialer_status', { status: 'stopped', stats: getStats() });
}

// ─────────────────────────────────────────────────────────────────────────────
// Core Dial Logic
// ─────────────────────────────────────────────────────────────────────────────
async function dialNext() {
  if (!state.isRunning || state.isPaused) return;

  // Advance past non-pending
  while (
    state.currentIndex < state.contacts.length &&
    state.contacts[state.currentIndex].status !== 'pending'
  ) { state.currentIndex++; }

  if (state.currentIndex >= state.contacts.length) {
    stopDialer();
    broadcast('dialer_completed', { stats: getStats() });
    return;
  }

  const contact = state.contacts[state.currentIndex];
  const to = formatPhone(contact.phone);

  broadcast('dialing', { contact, stats: getStats() });

  try {
    const call = await client.calls.create({
      to,
      from:                           state.settings.fromNumber,
      url:                            `${process.env.BASE_URL}/voice/outbound`,
      statusCallback:                 `${process.env.BASE_URL}/voice/status`,
      statusCallbackMethod:           'POST',
      statusCallbackEvent:            ['initiated', 'ringing', 'answered', 'completed'],
      machineDetection:               'DetectMessageEnd',
      asyncAmdStatusCallback:         `${process.env.BASE_URL}/voice/amd`,
      asyncAmdStatusCallbackMethod:   'POST',
      timeout:                        state.settings.callTimeout,
    });

    contact.status  = 'dialing';
    contact.callSid = call.sid;
    state.activeCall = { ...contact };

    broadcast('call_initiated', { contact, callSid: call.sid, stats: getStats() });
  } catch (err) {
    console.error('[DIAL ERROR]', err.message);
    contact.status = 'failed';
    addHistory(contact, 'failed', 0, err.message);
    state.currentIndex++;
    broadcast('call_failed', { contact, error: err.message, stats: getStats() });
    scheduleNext();
  }
}

function scheduleNext() {
  if (!state.isRunning || state.isPaused) return;
  const delayMs = state.settings.delay * 1000;
  state.nextCallIn = state.settings.delay;

  broadcast('next_call', { seconds: state.nextCallIn });

  if (state.countdownInterval) clearInterval(state.countdownInterval);
  state.countdownInterval = setInterval(() => {
    state.nextCallIn = Math.max(0, state.nextCallIn - 1);
    broadcast('countdown', { seconds: state.nextCallIn });
  }, 1000);

  state.dialerTimer = setTimeout(() => {
    clearInterval(state.countdownInterval);
    state.nextCallIn = 0;
    dialNext();
  }, delayMs);
}

// ─────────────────────────────────────────────────────────────────────────────
// AMD Webhook (Answering Machine Detection)
// ─────────────────────────────────────────────────────────────────────────────
app.post('/voice/amd', (req, res) => {
  const { CallSid, AnsweredBy } = req.body;
  const contact = state.contacts.find(c => c.callSid === CallSid);
  if (!contact) return res.sendStatus(200);

  console.log(`[AMD] ${contact.name} → ${AnsweredBy}`);

  if (AnsweredBy === 'human') {
    contact.status = 'connected';
    broadcast('human_answered', { contact, callSid: CallSid, stats: getStats() });
    ringAgent(CallSid, contact);
  } else {
    contact.status = AnsweredBy.includes('machine') ? 'voicemail' : 'machine';
    addHistory(contact, contact.status, 0, `AMD: ${AnsweredBy}`);
    broadcast('machine_detected', { contact, callSid: CallSid, answeredBy: AnsweredBy, stats: getStats() });
    client.calls(CallSid).update({ status: 'completed' }).catch(() => {});
    state.currentIndex++;
    scheduleNext();
  }

  res.sendStatus(200);
});

// ─────────────────────────────────────────────────────────────────────────────
// Ring Available Agent
// ─────────────────────────────────────────────────────────────────────────────
async function ringAgent(callSid, contact) {
  const agent = Object.values(AGENTS).find(a => a.status === 'available' && !a.isAdmin);

  if (!agent) {
    broadcast('no_agent', { contact, callSid });
    console.warn('[RING] No available agent for call', callSid);
    return;
  }

  agent.status       = 'busy';
  agent.currentCall  = { ...contact, callSid };
  contact.assignedAgent = agent.id;
  agent.callCount++;

  broadcast('agent_update',  { agents: sanitizeAgents() });
  broadcast('agent_ringing', { agent: { id: agent.id, name: agent.name }, contact, callSid });

  try {
    await client.calls.create({
      to:   `client:${agent.id}`,
      from: state.settings.fromNumber,
      url:  `${process.env.BASE_URL}/voice/connect-agent?callSid=${callSid}`,
    });
    console.log(`[RING] Connecting ${agent.name} to ${contact.name}`);
  } catch (err) {
    console.error('[RING ERROR]', err.message);
    agent.status       = 'available';
    agent.currentCall  = null;
    broadcast('agent_update', { agents: sanitizeAgents() });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TwiML Endpoints
// ─────────────────────────────────────────────────────────────────────────────

// Outbound call welcome + conference hold
app.post('/voice/outbound', (req, res) => {
  const { CallSid } = req.body;
  const twiml = new twilio.twiml.VoiceResponse();

  twiml.say({ voice: 'alice', language: 'en-US' }, state.settings.welcomeNote);

  const dial = twiml.dial();
  dial.conference(`room-${CallSid}`, {
    startConferenceOnEnter: false,
    endConferenceOnExit:    true,
    waitUrl: 'https://twimlets.com/holdmusic?Bucket=com.twilio.music.classical',
    beep:    false,
    record:  'record-from-start',
  });

  res.type('text/xml').send(twiml.toString());
});

// Agent connects into the same conference room
app.post('/voice/connect-agent', (req, res) => {
  const { callSid } = req.query;
  const twiml = new twilio.twiml.VoiceResponse();
  const dial  = twiml.dial();
  dial.conference(`room-${callSid}`, {
    startConferenceOnEnter: true,
    endConferenceOnExit:    true,
  });
  res.type('text/xml').send(twiml.toString());
});

// Manual dialpad outbound call TwiML
app.post('/voice/manual-outbound', (req, res) => {
  const twiml = new twilio.twiml.VoiceResponse();
  const { To } = req.body;
  const dial = twiml.dial({ callerId: state.settings.fromNumber, timeout: 30 });
  dial.number(To);
  res.type('text/xml').send(twiml.toString());
});

// ─────────────────────────────────────────────────────────────────────────────
// Call Status Callback
// ─────────────────────────────────────────────────────────────────────────────
app.post('/voice/status', (req, res) => {
  const { CallSid, CallStatus, CallDuration } = req.body;
  const contact = state.contacts.find(c => c.callSid === CallSid);

  if (contact && ['completed','busy','no-answer','failed','canceled'].includes(CallStatus)) {
    const wasConnected = ['connected','busy'].includes(contact.status);
    contact.status = CallStatus;

    addHistory(contact, CallStatus, CallDuration || 0);

    // Free up the agent
    Object.values(AGENTS).forEach(a => {
      if (a.currentCall && a.currentCall.callSid === CallSid) {
        a.status      = 'available';
        a.currentCall = null;
      }
    });

    if (state.activeCall && state.activeCall.callSid === CallSid) state.activeCall = null;

    broadcast('call_ended',   { contact, status: CallStatus, duration: CallDuration, stats: getStats() });
    broadcast('agent_update', { agents: sanitizeAgents() });

    state.currentIndex++;
    scheduleNext();
  }

  res.sendStatus(200);
});

// ─────────────────────────────────────────────────────────────────────────────
// Manual Dial (Dialpad)
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/dial', async (req, res) => {
  const { phone } = req.body;
  if (!client) return res.status(503).json({ error: 'Twilio not configured' });

  const to = formatPhone(phone);
  try {
    const call = await client.calls.create({
      to,
      from:                   state.settings.fromNumber,
      url:                    `${process.env.BASE_URL}/voice/manual-outbound`,
      statusCallback:         `${process.env.BASE_URL}/voice/status`,
      statusCallbackMethod:   'POST',
    });
    res.json({ success: true, callSid: call.sid });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Admin APIs
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/admin/settings', (req, res) => {
  const { welcomeNote, delay, callTimeout, fromNumber, retryFailed, maxRetries } = req.body;
  if (welcomeNote  !== undefined) state.settings.welcomeNote  = welcomeNote;
  if (delay        !== undefined) state.settings.delay        = parseInt(delay);
  if (callTimeout  !== undefined) state.settings.callTimeout  = parseInt(callTimeout);
  if (fromNumber   !== undefined) state.settings.fromNumber   = fromNumber;
  if (retryFailed  !== undefined) state.settings.retryFailed  = retryFailed === 'true' || retryFailed === true;
  if (maxRetries   !== undefined) state.settings.maxRetries   = parseInt(maxRetries);
  broadcast('settings_update', { settings: state.settings });
  res.json({ success: true, settings: state.settings });
});

app.post('/api/admin/agents', (req, res) => {
  const { agentId, name, password } = req.body;
  if (!AGENTS[agentId]) return res.status(404).json({ error: 'Agent not found' });
  if (name)     AGENTS[agentId].name     = name;
  if (password) AGENTS[agentId].password = password;
  res.json({ success: true, agent: { id: agentId, name: AGENTS[agentId].name } });
});

app.get('/api/admin/contacts',   (req, res) => res.json(state.contacts));
app.delete('/api/admin/contacts', (req, res) => {
  stopDialer();
  state.contacts     = [];
  state.currentIndex = 0;
  broadcast('contacts_loaded', { count: 0, contacts: [] });
  res.json({ success: true });
});

app.delete('/api/admin/contacts/:id', (req, res) => {
  const id  = parseInt(req.params.id);
  const idx = state.contacts.findIndex(c => c.id === id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  state.contacts.splice(idx, 1);
  broadcast('contacts_loaded', { count: state.contacts.length, contacts: state.contacts });
  res.json({ success: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// WebSocket – send full state on connect
// ─────────────────────────────────────────────────────────────────────────────
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({
    type:        'init',
    agents:      sanitizeAgents(),
    settings:    state.settings,
    stats:       getStats(),
    isRunning:   state.isRunning,
    isPaused:    state.isPaused,
    contacts:    state.contacts,
    callHistory: state.callHistory,
    activeCall:  state.activeCall,
    nextCallIn:  state.nextCallIn,
  }));

  ws.on('error', () => {});
});

// ─────────────────────────────────────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('\n╔══════════════════════════════════════╗');
  console.log('║     AutoDialer Pro  –  Running       ║');
  console.log(`║     http://localhost:${PORT}           ║`);
  console.log('╚══════════════════════════════════════╝\n');
  if (!client) console.warn('⚠  Twilio credentials not set – add them to .env');
});
