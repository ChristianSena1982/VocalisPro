import express from 'express';
import { createClient } from '@supabase/supabase-js';
import Groq, { toFile } from 'groq-sdk';
import { google } from 'googleapis';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import fs from 'fs';
import path from 'path';

const app = express();
app.use(express.json({ limit: '5mb' }));

// Normalizza eventuali doppi slash nelle richieste in ingresso
app.use((req, res, next) => {
  if (req.url.includes('//')) {
    req.url = req.url.replace(/\/{2,}/g, '/');
  }
  next();
});

app.use(express.static('public'));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const MODEL_NAME = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const STT_MODEL = process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo';
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const GRAPH_API_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';
const ALLOWED_PLATFORMS = ['whatsapp', 'email', 'instagram', 'facebook', 'tiktok', 'linkedin'];

// Mappa in memoria delle sessioni WhatsApp QR attive per singolo utente
const waSessions = new Map();

// Deduplica eventi Meta (comment_id / mid) con TTL di 10 minuti
const seenFbEvents = new Map();
function isDuplicateEvent(key) {
  if (!key) return false;
  const now = Date.now();
  for (const [k, ts] of seenFbEvents.entries()) {
    if (now - ts > 10 * 60 * 1000) seenFbEvents.delete(k);
  }
  if (seenFbEvents.has(key)) return true;
  seenFbEvents.set(key, now);
  return false;
}

function getOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    `${BASE_URL}/api/oauth/google/callback`
  );
}

async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Token mancante' });

  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return res.status(401).json({ error: 'Sessione scaduta' });

  req.user = user;
  next();
}

app.get('/api/config', (req, res) => {
  res.json({
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY
  });
});

// ======================================================
// MOTORE DI NAVIGAZIONE SITI REALI (ZERO LINK INVENTATI)
// ======================================================
function extractHtmlTextAndLinks(html, baseUrl) {
  const links = [];
  const seen = new Set();

  const hrefRegex = /href\s*=\s*["']([^"'#]+)["']/gi;
  let match;
  while ((match = hrefRegex.exec(html)) !== null) {
    const raw = match[1].trim();
    if (/^(mailto:|tel:|javascript:)/i.test(raw)) continue;
    try {
      const fullUrl = new URL(raw, baseUrl).href;
      if (!seen.has(fullUrl) && links.length < 40) {
        seen.add(fullUrl);
        links.push(fullUrl);
      }
    } catch {
      // ignora URL malformati
    }
  }

  const cleanText = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();

  return { text: cleanText.slice(0, 6000), links };
}

async function browseWebsite(targetUrl) {
  let cleanUrl = String(targetUrl || '').trim();
  if (!cleanUrl) return { status: 'ERROR', message: 'URL mancante' };
  if (!/^https?:\/\//i.test(cleanUrl)) cleanUrl = `https://${cleanUrl}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);

    const response = await fetch(cleanUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'it-IT,it;q=0.9,en;q=0.8'
      }
    });

    clearTimeout(timer);

    if (!response.ok) {
      return {
        status: 'HTTP_ERROR',
        url: response.url || cleanUrl,
        http_status: response.status,
        message: `Impossibile leggere la pagina (HTTP ${response.status})`
      };
    }

    const contentType = response.headers.get('content-type') || '';
    const bodyText = await response.text();

    if (contentType.includes('application/json')) {
      return {
        status: 'OK',
        url: response.url || cleanUrl,
        content_type: 'json',
        text: bodyText.slice(0, 6000),
        links: []
      };
    }

    const { text, links } = extractHtmlTextAndLinks(bodyText, response.url || cleanUrl);
    return { status: 'OK', url: response.url || cleanUrl, text, links };
  } catch (err) {
    return {
      status: 'ERROR',
      url: cleanUrl,
      message: err.name === 'AbortError' ? 'Timeout nella lettura del sito' : err.message
    };
  }
}

const browseToolDefinition = {
  type: 'function',
  function: {
    name: 'browse_website',
    description: 'Apre e legge in tempo reale una pagina web estraendo testo, servizi, prezzi e link reali.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL completo da consultare.' }
      },
      required: ['url']
    }
  }
};

// ======================================================
// HELPER CONDIVISI (REGOLE AI, CREDENZIALI, LOG)
// ======================================================
async function getChannelAndRule(userId, platform) {
  const [{ data: channel }, { data: rule }] = await Promise.all([
    supabase
      .from('social_channels')
      .select('*')
      .eq('user_id', userId)
      .eq('platform', platform)
      .maybeSingle(),
    supabase
      .from('automation_rules')
      .select('*')
      .eq('user_id', userId)
      .eq('platform', platform)
      .maybeSingle()
  ]);
  return { channel, rule };
}

function sanitizeRulesWithoutToolNames(raw) {
  return String(raw || '')
    .replace(/browse_website/gi, 'consultazione del sito')
    .replace(/browser\.(search|open)/gi, 'consultazione del sito')
    .replace(/apri(li)? con\s+`?browse_website`?/gi, 'fai riferimento alle pagine del sito');
}

async function generateAIReply({ platform, systemRules, tone, incomingText, extraContext = '' }) {
  const toneInstruction = tone ? `Tono richiesto: ${tone}.` : '';
  const cleanRules = sanitizeRulesWithoutToolNames(systemRules);

  // 1) Pre-lettura diretta dei URL presenti nelle regole (zero tool call allucinati)
  const urlMatches = [...new Set(`${systemRules}\n${incomingText}`.match(/https?:\/\/[^\s"'<>)]+/gi) || [])];
  const preloadedPages = [];
  for (const rawUrl of urlMatches.slice(0, 3)) {
    const page = await browseWebsite(rawUrl);
    if (page.status === 'OK') {
      console.log(`[AI BROWSE ${platform}]`, page.url);
      preloadedPages.push({
        url: page.url,
        links: (page.links || []).slice(0, 20),
        excerpt: (page.text || '').slice(0, 2200)
      });
    }
  }

  const contextBlock = preloadedPages.length
    ? `\nDati reali estratti dal sito (usa SOLO questi URL e queste informazioni):\n${JSON.stringify(preloadedPages)}`
    : '';

  const baseSystem = [
    `Sei l'assistente automatico di Artsoftware2022 per il canale ${platform}. ${toneInstruction}`,
    `Segui rigorosamente queste regole:\n${cleanRules}`,
    contextBlock,
    extraContext ? `Contesto: ${extraContext}` : '',
    `Rispondi in modo chiaro, utile e naturale nella lingua del cliente. Non inventare mai URL e non citare nomi di strumenti o funzioni.`
  ].filter(Boolean).join('\n');

  // 2) Chiamata principale SENZA tools (evita tool_use_failed e "Tool choice is none")
  try {
    const completion = await groq.chat.completions.create({
      model: MODEL_NAME,
      messages: [
        { role: 'system', content: baseSystem },
        { role: 'user', content: incomingText }
      ],
      temperature: 0.3,
      max_tokens: 1200
    });

    const text = completion.choices?.[0]?.message?.content?.trim() || '';
    if (text) {
      console.log(`[AI REPLY OK ${platform}] (direct, len=${text.length})`);
      return text;
    }
  } catch (err) {
    console.error(`[AI DIRECT ERROR ${platform}]`, err.message);

    // Se Groq restituisce failed_generation con un URL, prova a leggerlo e rifare un giro
    const failedUrlMatch = String(err.message || '').match(/https?:\/\/[^\s"'\\}]+/);
    if (failedUrlMatch) {
      try {
        const extraPage = await browseWebsite(failedUrlMatch[0]);
        const retryCompletion = await groq.chat.completions.create({
          model: MODEL_NAME,
          messages: [
            {
              role: 'system',
              content: `${baseSystem}\nContenuto aggiuntivo letto: ${JSON.stringify(extraPage).slice(0, 3000)}`
            },
            { role: 'user', content: incomingText }
          ],
          temperature: 0.3,
          max_tokens: 1200
        });
        const retryText = retryCompletion.choices?.[0]?.message?.content?.trim() || '';
        if (retryText) {
          console.log(`[AI REPLY OK ${platform}] (retry-url, len=${retryText.length})`);
          return retryText;
        }
      } catch (retryErr) {
        console.error(`[AI RETRY ERROR ${platform}]`, retryErr.message);
      }
    }
  }

  return 'Grazie per averci scritto! Ti abbiamo inviato le informazioni principali: se vuoi un preventivo dettagliato o assistenza diretta, indicaci date e preferenze qui in chat.';
}
  // Fallback sullo stesso MODEL_NAME senza tool attivi, passando solo i dati già letti
  try {
    const pagesContext = browsedPages.length
      ? `\nPagine già lette:\n${JSON.stringify(browsedPages)}`
      : '';

    const fallback = await groq.chat.completions.create({
      model: MODEL_NAME,
      messages: [
        {
          role: 'system',
          content: `${baseSystem}${pagesContext}\nRispondi SOLO con testo semplice. Non chiamare alcun tool e non inventare URL.`
        },
        { role: 'user', content: incomingText }
      ],
      tool_choice: 'none',
      temperature: 0.3
    });

    const fallbackText = fallback.choices?.[0]?.message?.content?.trim() || '';
    console.log(`[AI REPLY OK ${platform}] (fallback, len=${fallbackText.length})`);
    return fallbackText;
  } catch (err) {
    console.error(`[AI FALLBACK ERROR ${platform}]`, err.message);
    return '';
  }
}

async function logMessageSafe(payload) {
  try {
    await supabase.from('message_logs').insert(payload);
  } catch {
    // Ignora se la tabella non esiste ancora
  }
}

// ======================================================
// TRASCRIZIONE VOCALI (GROQ WHISPER)
// ======================================================
async function transcribeAudioBuffer(buffer, mimetype = 'audio/ogg; codecs=opus') {
  const ext = mimetype.includes('mpeg') || mimetype.includes('mp3')
    ? 'mp3'
    : mimetype.includes('mp4') || mimetype.includes('m4a')
      ? 'm4a'
      : 'ogg';

  const file = await toFile(buffer, `voice.${ext}`, { type: mimetype });
  const transcription = await groq.audio.transcriptions.create({
    file,
    model: STT_MODEL,
    language: 'it',
    response_format: 'text'
  });

  return typeof transcription === 'string'
    ? transcription.trim()
    : String(transcription?.text || '').trim();
}

// ======================================================
// MOTORE WHATSAPP QR CODE REALE (BAILEYS)
// ======================================================
async function startWhatsAppQRSession(userId) {
  const authDir = path.join(process.cwd(), 'wa_auth', userId);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sessionState = {
    status: 'connecting',
    qr: null,
    sock: null,
    connectedNumber: null
  };
  waSessions.set(userId, sessionState);

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    browser: ['JARVIS Social Suite', 'Chrome', '2.0.0']
  });

  sessionState.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      sessionState.qr = await QRCode.toDataURL(qr, { margin: 2, width: 320 });
      sessionState.status = 'qr_ready';
    }

    if (connection === 'open') {
      sessionState.qr = null;
      sessionState.status = 'connected';
      sessionState.connectedNumber = sock.user?.id?.split(':')[0] || 'Collegato';

      await supabase.from('social_channels').upsert({
        user_id: userId,
        platform: 'whatsapp',
        account_label: `WhatsApp (${sessionState.connectedNumber})`,
        credentials: { mode: 'qr_baileys', number: sessionState.connectedNumber },
        webhook_url: `${BASE_URL}/api/whatsapp/webhook/${userId}`,
        active: true,
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id,platform' });
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      sessionState.status = shouldReconnect ? 'reconnecting' : 'logged_out';
      sessionState.qr = null;

      if (shouldReconnect) {
        setTimeout(() => startWhatsAppQRSession(userId), 3000);
      } else {
        waSessions.delete(userId);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages[0];
    if (!msg?.message || msg.key.fromMe) return;

    const jid = msg.key.remoteJid;
    if (!jid || jid.endsWith('@g.us')) return;

    let incomingText =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      '';

    const audioMsg = msg.message.audioMessage;
    if (!incomingText && audioMsg) {
      try {
        await sock.sendPresenceUpdate('composing', jid);
        const buffer = await downloadMediaMessage(
          msg,
          'buffer',
          {},
          { logger: console, reuploadRequest: sock.updateMediaMessage }
        );
        incomingText = await transcribeAudioBuffer(buffer, audioMsg.mimetype || 'audio/ogg; codecs=opus');
        if (!incomingText) {
          await sock.sendMessage(jid, { text: 'Ho ricevuto il tuo vocale ma non sono riuscito a capirlo. Puoi riscriverlo o riprovare?' });
          return;
        }
      } catch (err) {
        console.error('Errore trascrizione vocale WA:', err.message);
        await sock.sendMessage(jid, { text: 'Non sono riuscito ad ascoltare il vocale al momento. Scrivimi pure un messaggio di testo.' });
        return;
      }
    }

    if (!incomingText) return;

    const [{ data: rule }, { data: bot }] = await Promise.all([
      supabase.from('automation_rules').select('*').eq('user_id', userId).eq('platform', 'whatsapp').maybeSingle(),
      supabase.from('whatsapp_bots').select('*').eq('user_id', userId).maybeSingle()
    ]);

    const isActive = rule ? rule.active : bot?.active;
    const systemRules = rule?.system_rules || bot?.system_rules;
    if (!isActive || !systemRules) return;

    try {
      await sock.sendPresenceUpdate('composing', jid);
      const reply = await generateAIReply({
        platform: 'whatsapp',
        systemRules,
        tone: rule?.tone,
        incomingText,
        extraContext: 'Se l utente ha inviato un vocale, rispondi direttamente al contenuto trascritto.'
      });
      if (reply) {
        await sock.sendMessage(jid, { text: reply });
        await logMessageSafe({ user_id: userId, platform: 'whatsapp', sender: jid, incoming: incomingText, reply });
      }
    } catch (err) {
      console.error('Errore auto-reply WA QR:', err.message);
    }
  });

  return sessionState;
}

app.post('/api/whatsapp/qr/start', requireAuth, async (req, res) => {
  const userId = req.user.id;
  try {
    let s = waSessions.get(userId);
    if (!s || s.status === 'logged_out') {
      s = await startWhatsAppQRSession(userId);
    }
    res.json({ status: s.status, qr: s.qr, connectedNumber: s.connectedNumber });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/whatsapp/qr/status', requireAuth, (req, res) => {
  const s = waSessions.get(req.user.id);
  if (!s) return res.json({ status: 'disconnected', qr: null, connectedNumber: null });
  res.json({ status: s.status, qr: s.qr, connectedNumber: s.connectedNumber });
});

app.post('/api/whatsapp/qr/logout', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const s = waSessions.get(userId);
  if (s?.sock) {
    try { await s.sock.logout(); } catch {}
  }
  waSessions.delete(userId);
  const authDir = path.join(process.cwd(), 'wa_auth', userId);
  fs.rmSync(authDir, { recursive: true, force: true });

  await supabase.from('social_channels').upsert({
    user_id: userId,
    platform: 'whatsapp',
    active: false,
    updated_at: new Date().toISOString()
  }, { onConflict: 'user_id,platform' });

  res.json({ status: 'logged_out' });
});

app.get('/api/qr/link', requireAuth, async (req, res) => {
  const url = String(req.query.url || '').trim();
  if (!url) return res.status(400).json({ error: 'URL mancante' });
  try {
    const dataUrl = await QRCode.toDataURL(url, { margin: 2, width: 260 });
    res.json({ qr: dataUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// FACEBOOK MESSENGER + COMMENTI POST (VERIFY + AUTO-REPLY AI)
// ======================================================
app.get('/api/facebook/webhook/:userId', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const { channel } = await getChannelAndRule(req.params.userId, 'facebook');
  const expectedToken =
    channel?.verify_token ||
    channel?.credentials?.verify_token ||
    process.env.FB_VERIFY_TOKEN ||
    'jarvis_verify_token';

  if (mode === 'subscribe' && token === expectedToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/api/facebook/webhook/:userId', async (req, res) => {
  res.sendStatus(200);
  try {
    const { userId } = req.params;
    const body = req.body;
    console.log('[FB IN]', userId, JSON.stringify(body));

    if (body?.object !== 'page') return;

    const { channel, rule } = await getChannelAndRule(userId, 'facebook');
    const creds = channel?.credentials || {};
    const pageToken =
      creds.page_access_token ||
      creds.access_token ||
      creds.token ||
      process.env.FB_PAGE_ACCESS_TOKEN;

    const isActive = (rule?.active !== false) && (channel?.active !== false);
    const systemRules = rule?.system_rules;

    console.log('[FB CHECK]', {
      userId,
      hasRule: Boolean(systemRules),
      ruleActive: rule?.active,
      chanActive: channel?.active,
      hasToken: Boolean(pageToken)
    });

    if (!isActive || !systemRules || !pageToken) return;

    for (const entry of body.entry || []) {
      const pageId = String(entry.id || channel?.account_id || '');

      for (const ev of entry.messaging || []) {
        const senderId = ev.sender?.id;
        const text = ev.message?.text;
        const mid = ev.message?.mid;
        if (!senderId || !text || ev.message?.is_echo || String(senderId) === pageId) continue;
        if (isDuplicateEvent(`dm:${mid || `${senderId}:${text}`}`)) continue;

        const replyText = await generateAIReply({
          platform: 'facebook',
          systemRules,
          tone: rule?.tone,
          incomingText: text,
          extraContext: 'Messaggio privato su Messenger.'
        });
        if (!replyText) continue;

        const fbRes = await fetch(
          `https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages?access_token=${encodeURIComponent(pageToken)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recipient: { id: senderId },
              message: { text: replyText },
              messaging_type: 'RESPONSE'
            })
          }
        );
        const fbData = await fbRes.json().catch(() => ({}));
        if (!fbRes.ok) {
          console.error('[FB DM SEND ERROR]', fbData);
          continue;
        }

        await logMessageSafe({ user_id: userId, platform: 'facebook', sender: senderId, incoming: text, reply: replyText });
      }

      for (const change of entry.changes || []) {
        if (change.field !== 'feed') continue;
        const val = change.value || {};
        if (val.item !== 'comment' || val.verb !== 'add') continue;

        const commentId = val.comment_id;
        const fromId = String(val.from?.id || '');
        const fromName = val.from?.name || 'Utente';
        const message = String(val.message || '').trim();
        const postId = val.post_id || '';

        if (!commentId || !message || !fromId || fromId === pageId) continue;
        if (isDuplicateEvent(`comment:${commentId}`)) continue;

        const replyText = await generateAIReply({
          platform: 'facebook',
          systemRules,
          tone: rule?.tone,
          incomingText: message,
          extraContext: `Risposta pubblica a un commento di ${fromName} sotto il post ${postId}. Sii breve e invitalo in DM se serve un preventivo.`
        });
        if (!replyText) continue;

        const cRes = await fetch(
          `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(commentId)}/comments?access_token=${encodeURIComponent(pageToken)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: replyText })
          }
        );
        const cData = await cRes.json().catch(() => ({}));
        if (!cRes.ok) {
          console.error('[FB COMMENT REPLY ERROR]', cData);
          continue;
        }

        await logMessageSafe({
          user_id: userId,
          platform: 'facebook',
          sender: `comment:${fromId}`,
          incoming: message,
          reply: replyText
        });
      }
    }
  } catch (err) {
    console.error('Errore webhook Facebook:', err.message);
  }
});

// ======================================================
// EMAIL AUTO-REPLY WEBHOOK (BREVO / RESEND / GENERICO)
// ======================================================
async function sendEmailReply({ to, subject, text, messageId, creds }) {
  const fromEmail = creds?.from_email || creds?.account_id || process.env.EMAIL_FROM;
  const fromName = creds?.from_name || 'Artsoftware2022';

  if (process.env.BREVO_API_KEY && fromEmail) {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': process.env.BREVO_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        sender: { email: fromEmail, name: fromName },
        to: [{ email: to }],
        subject: subject.startsWith('Re:') ? subject : `Re: ${subject || 'Richiesta'}`,
        textContent: text,
        headers: messageId ? { 'In-Reply-To': messageId, References: messageId } : undefined
      })
    });
    if (!r.ok) throw new Error(`Brevo error ${r.status}`);
    return 'brevo';
  }

  if (process.env.RESEND_API_KEY && fromEmail) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: `${fromName} <${fromEmail}>`,
        to: [to],
        subject: subject.startsWith('Re:') ? subject : `Re: ${subject || 'Richiesta'}`,
        text
      })
    });
    if (!r.ok) throw new Error(`Resend error ${r.status}`);
    return 'resend';
  }

  return 'skipped_no_provider';
}

app.post('/api/email/webhook/:userId', async (req, res) => {
  try {
    const expectedSecret = process.env.EMAIL_WEBHOOK_SECRET;
    if (expectedSecret && req.headers['x-webhook-secret'] !== expectedSecret) {
      return res.status(401).json({ error: 'Webhook secret non valido' });
    }

    const { userId } = req.params;
    const { from, subject = '', text = '', messageId = '' } = req.body || {};
    if (!from || !text) {
      return res.status(400).json({ error: 'Campi from e text obbligatori' });
    }

    const { channel, rule } = await getChannelAndRule(userId, 'email');
    const isActive = (rule?.active !== false) && (channel?.active !== false);
    const systemRules = rule?.system_rules;
    if (!isActive || !systemRules) {
      return res.status(200).json({ ok: true, skipped: 'inactive_or_no_rules' });
    }

    const replyText = await generateAIReply({
      platform: 'email',
      systemRules,
      tone: rule?.tone,
      incomingText: text,
      extraContext: `Oggetto email: ${subject}`
    });

    const provider = await sendEmailReply({
      to: from,
      subject,
      text: replyText,
      messageId,
      creds: channel?.credentials || {}
    });

    await logMessageSafe({ user_id: userId, platform: 'email', sender: from, incoming: text, reply: replyText });
    res.json({ ok: true, provider, reply_sent: provider !== 'skipped_no_provider' });
  } catch (err) {
    console.error('Errore webhook Email:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// CALLBACK GOOGLE CALENDAR & HOSTING SITI
// ======================================================
app.get('/api/oauth/google/callback', async (req, res) => {
  const { code, state: userId } = req.query;
  if (!code || !userId) return res.status(400).send('Parametri mancanti');

  try {
    const oauth2Client = getOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);

    await supabase.from('user_integrations').upsert({
      user_id: userId,
      service: 'google_calendar',
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expiry_date: tokens.expiry_date
    }, { onConflict: 'user_id,service' });

    res.send('<h2>Google Calendar collegato con successo! Puoi chiudere questa finestra e tornare su JARVIS.</h2>');
  } catch (err) {
    res.status(500).send('Errore collegamento Google: ' + err.message);
  }
});

app.get('/s/:slug', async (req, res) => {
  const { data } = await supabase
    .from('user_sites')
    .select('html_code')
    .eq('slug', req.params.slug)
    .maybeSingle();

  if (!data) return res.status(404).send('<h1>Sito non trovato</h1>');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(data.html_code);
});

// ======================================================
// WEBHOOK WHATSAPP CLOUD API (FALLBACK UFFICIALE META)
// ======================================================
app.get('/api/whatsapp/webhook/:userId', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const { data: bot } = await supabase
    .from('whatsapp_bots')
    .select('verify_token')
    .eq('user_id', req.params.userId)
    .maybeSingle();

  const expectedToken = bot?.verify_token || process.env.WHATSAPP_VERIFY_TOKEN || 'jarvis_verify_token';
  if (mode === 'subscribe' && token === expectedToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/api/whatsapp/webhook/:userId', async (req, res) => {
  res.sendStatus(200);
  try {
    const { userId } = req.params;
    const value = req.body?.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];
    if (!msg) return;

    const senderPhone = msg.from;
    let incomingText = msg.type === 'text' ? msg.text?.body : '';

    const [{ data: bot }, { data: rule }] = await Promise.all([
      supabase.from('whatsapp_bots').select('*').eq('user_id', userId).maybeSingle(),
      supabase.from('automation_rules').select('*').eq('user_id', userId).eq('platform', 'whatsapp').maybeSingle()
    ]);

    const phoneNumberId = bot?.phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID;
    const accessToken = bot?.access_token || process.env.WHATSAPP_ACCESS_TOKEN;

    if (!incomingText && msg.type === 'audio' && msg.audio?.id && accessToken) {
      const mediaInfo = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${msg.audio.id}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      }).then(r => r.json());

      if (mediaInfo?.url) {
        const audioRes = await fetch(mediaInfo.url, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        const buf = Buffer.from(await audioRes.arrayBuffer());
        incomingText = await transcribeAudioBuffer(buf, msg.audio.mime_type || 'audio/ogg');
      }
    }

    if (!incomingText) return;

    const isActive = rule ? rule.active : bot?.active;
    const systemRules = rule?.system_rules || bot?.system_rules;
    if (!isActive || !systemRules) return;

    const replyText = await generateAIReply({
      platform: 'whatsapp',
      systemRules,
      tone: rule?.tone,
      incomingText
    });

    if (replyText && phoneNumberId && accessToken) {
      await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: senderPhone,
          text: { body: replyText }
        })
      });
      await logMessageSafe({ user_id: userId, platform: 'whatsapp', sender: senderPhone, incoming: incomingText, reply: replyText });
    }
  } catch (err) {
    console.error('Errore webhook WhatsApp:', err.message);
  }
});

// ======================================================
// TOOLS AI (CALENDAR, SITI, WHATSAPP, VIDEO, BROWSE)
// ======================================================
async function handleUserCalendar(userId, args, req) {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return { status: 'OAUTH_NOT_CONFIGURED', instruction: 'Google OAuth non ancora configurato sul server.' };
  }
  const { data: integration } = await supabase
    .from('user_integrations')
    .select('*')
    .eq('user_id', userId)
    .eq('service', 'google_calendar')
    .maybeSingle();

  if (!integration) {
    const oauth2Client = getOAuthClient();
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: ['https://www.googleapis.com/auth/calendar'],
      state: userId
    });
    req.authUrl = authUrl;
    return { status: 'NOT_CONNECTED', auth_url: authUrl, instruction: 'Chiedi di autorizzare Google Calendar.' };
  }

  const oauth2Client = getOAuthClient();
  oauth2Client.setCredentials({
    access_token: integration.access_token,
    refresh_token: integration.refresh_token,
    expiry_date: integration.expiry_date
  });

  const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
  if (args.action === 'create_event') {
    const event = await calendar.events.insert({
      calendarId: 'primary',
      requestBody: {
        summary: args.title || 'Appuntamento JARVIS',
        description: args.description || '',
        start: { dateTime: args.start_iso, timeZone: 'Europe/Rome' },
        end: { dateTime: args.end_iso, timeZone: 'Europe/Rome' }
      }
    });
    return { status: 'CREATED', event_link: event.data.htmlLink, summary: event.data.summary };
  }
  if (args.action === 'list_events') {
    const list = await calendar.events.list({
      calendarId: 'primary',
      timeMin: new Date().toISOString(),
      maxResults: 10,
      singleEvents: true,
      orderBy: 'startTime'
    });
    return { status: 'OK', events: list.data.items.map(e => ({ summary: e.summary, start: e.start })) };
  }
  return { status: 'CONNECTED' };
}

async function deployUserSite(userId, args) {
  const cleanSlug = `${String(args.site_slug || 'sito').toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${userId.slice(0, 5)}`;
  const { error } = await supabase.from('user_sites').upsert({
    user_id: userId,
    slug: cleanSlug,
    html_code: args.html_code,
    updated_at: new Date().toISOString()
  }, { onConflict: 'slug' });
  if (error) return { status: 'ERROR', message: error.message };
  return { status: 'DEPLOYED', live_url: `${BASE_URL}/s/${cleanSlug}` };
}

async function configureWhatsappBot(userId, args) {
  const verifyToken = args.verify_token || 'jarvis_verify_token';
  const isActive = args.active !== undefined ? args.active : true;
  const { data: existingBot } = await supabase
    .from('whatsapp_bots')
    .select('phone_number_id, access_token')
    .eq('user_id', userId)
    .maybeSingle();

  const finalPhoneId = args.phone_number_id || existingBot?.phone_number_id || null;
  const finalAccessToken = args.access_token || existingBot?.access_token || null;

  const { error } = await supabase.from('whatsapp_bots').upsert({
    user_id: userId,
    phone_number_id: finalPhoneId,
    access_token: finalAccessToken,
    verify_token: verifyToken,
    system_rules: args.system_rules,
    active: isActive,
    updated_at: new Date().toISOString()
  }, { onConflict: 'user_id' });

  if (error) return { status: 'ERROR', message: error.message };

  await supabase.from('automation_rules').upsert({
    user_id: userId,
    platform: 'whatsapp',
    name: 'Auto-reply WhatsApp',
    tone: 'professionale',
    system_rules: args.system_rules,
    active: isActive,
    updated_at: new Date().toISOString()
  }, { onConflict: 'user_id,platform' });

  return {
    status: 'CONFIGURED',
    webhook_url: `${BASE_URL}/api/whatsapp/webhook/${userId}`,
    verify_token: verifyToken,
    has_credentials: Boolean(finalPhoneId && finalAccessToken)
  };
}

async function generateUserVideo(args) {
  if (!process.env.FAL_KEY) {
    return { status: 'MISSING_API_KEY', instruction: 'Manca FAL_KEY nelle variabili d ambiente.' };
  }
  const endpoint = 'https://queue.fal.run/fal-ai/minimax/video-01';
  const submitRes = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Key ${process.env.FAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: args.prompt, prompt_optimizer: true })
  });
  if (!submitRes.ok) return { status: 'ERROR', message: await submitRes.text() };

  const { request_id } = await submitRes.json();
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 3000));
    const statusData = await fetch(`${endpoint}/requests/${request_id}/status`, {
      headers: { Authorization: `Key ${process.env.FAL_KEY}` }
    }).then(r => r.json());

    if (statusData.status === 'COMPLETED') {
      const resultData = await fetch(`${endpoint}/requests/${request_id}`, {
        headers: { Authorization: `Key ${process.env.FAL_KEY}` }
      }).then(r => r.json());
      if (resultData?.video?.url) {
        return { status: 'VIDEO_READY', video_url: resultData.video.url };
      }
      return { status: 'ERROR', message: 'URL video assente.' };
    }
    if (statusData.status === 'FAILED') return { status: 'ERROR', message: 'Generazione video fallita.' };
  }
  return { status: 'TIMEOUT', message: 'Timeout generazione video.' };
}

const tools = [
  browseToolDefinition,
  {
    type: 'function',
    function: {
      name: 'manage_calendar',
      description: 'Collega Google Calendar, legge o crea appuntamenti.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['check_connection', 'create_event', 'list_events'] },
          title: { type: 'string' },
          description: { type: 'string' },
          start_iso: { type: 'string' },
          end_iso: { type: 'string' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_and_deploy_website',
      description: 'Genera e pubblica una pagina web HTML5/CSS/JS completa.',
      parameters: {
        type: 'object',
        properties: { site_slug: { type: 'string' }, html_code: { type: 'string' } },
        required: ['site_slug', 'html_code']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'configure_whatsapp_bot',
      description: 'Salva e attiva le regole di risposta automatica WhatsApp.',
      parameters: {
        type: 'object',
        properties: {
          system_rules: { type: 'string' },
          phone_number_id: { type: 'string' },
          access_token: { type: 'string' },
          verify_token: { type: 'string' },
          active: { type: 'boolean' }
        },
        required: ['system_rules']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'generate_video',
      description: 'Genera un video AI MP4.',
      parameters: {
        type: 'object',
        properties: { prompt: { type: 'string' } },
        required: ['prompt']
      }
    }
  }
];

app.post('/api/jarvis', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { message, history = [] } = req.body;

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('plan, credits')
    .eq('id', userId)
    .maybeSingle();

  if (profileError || !profile) return res.status(500).json({ reply: 'Errore lettura profilo.' });

  const wantsVideo = /video|clip|reel|animazione/i.test(message || '');
  const wantsWebsite = /sito|landing|pagina|3d|web/i.test(message || '');
  if (profile.credits <= 0 || (wantsVideo && profile.credits < 10)) {
    return res.status(402).json({ reply: 'Crediti insufficienti.' });
  }

  const cleanHistory = Array.isArray(history)
    ? history.slice(-4).map(m => ({
        role: m.role,
        content: typeof m.content === 'string' && m.content.length > 1500 ? m.content.slice(0, 1500) + '...' : m.content
      }))
    : [];

  const messages = [
    {
      role: 'system',
      content: `Sei JARVIS, assistente AI operativo per Social Media Manager. Data: ${new Date().toISOString()} (Europe/Rome). Usa i tool disponibili in modo concreto e non inventare mai URL.`
    },
    ...cleanHistory,
    { role: 'user', content: String(message || '').slice(0, 4000) }
  ];

  let creditCost = 1;
  try {
    for (let step = 0; step < 5; step++) {
      const completion = await groq.chat.completions.create({
        model: MODEL_NAME,
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0.35,
        max_tokens: wantsWebsite ? 4096 : 1200
      });

      const responseMsg = completion.choices?.[0]?.message;
      if (!responseMsg) return res.status(500).json({ reply: 'Risposta vuota.' });
      messages.push(responseMsg);

      if (!responseMsg.tool_calls || responseMsg.tool_calls.length === 0) {
        const newCredits = Math.max(0, profile.credits - creditCost);
        await supabase.from('profiles').update({ credits: newCredits }).eq('id', userId);
        return res.json({ reply: responseMsg.content || 'Fatto.', auth_url: req.authUrl || null, credits: newCredits });
      }

      for (const toolCall of responseMsg.tool_calls) {
        let args = {};
        try { args = JSON.parse(toolCall.function.arguments || '{}'); } catch {}

        let result = { status: 'UNKNOWN_TOOL' };
        if (toolCall.function.name === 'browse_website') result = await browseWebsite(args.url);
        else if (toolCall.function.name === 'manage_calendar') result = await handleUserCalendar(userId, args, req);
        else if (toolCall.function.name === 'create_and_deploy_website') result = await deployUserSite(userId, args);
        else if (toolCall.function.name === 'configure_whatsapp_bot') result = await configureWhatsappBot(userId, args);
        else if (toolCall.function.name === 'generate_video') {
          result = await generateUserVideo(args);
          if (result.status === 'VIDEO_READY') creditCost = 10;
        }

        messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(result) });
      }
    }

    const newCredits = Math.max(0, profile.credits - creditCost);
    await supabase.from('profiles').update({ credits: newCredits }).eq('id', userId);
    res.json({ reply: 'Azione completata.', credits: newCredits });
  } catch (err) {
    res.status(500).json({ reply: 'Errore: ' + err.message });
  }
});

// ======================================================
// ROTTE SOCIAL MEDIA MANAGER (SUPABASE)
// ======================================================
app.get('/api/smm/state', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const [channelsRes, rulesRes, adsRes] = await Promise.all([
    supabase.from('social_channels').select('*').eq('user_id', userId),
    supabase.from('automation_rules').select('*').eq('user_id', userId),
    supabase.from('ad_campaigns').select('*').eq('user_id', userId).order('created_at', { ascending: false })
  ]);
  res.json({
    channels: channelsRes.data || [],
    rules: rulesRes.data || [],
    ads: adsRes.data || []
  });
});

app.post('/api/smm/channels', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { platform, account_label, credentials, verify_token, active } = req.body;
  if (!ALLOWED_PLATFORMS.includes(platform)) return res.status(400).json({ error: 'Piattaforma non valida' });

  const { data, error } = await supabase.from('social_channels').upsert({
    user_id: userId,
    platform,
    account_label: account_label || platform.toUpperCase(),
    credentials: credentials || {},
    webhook_url: `${BASE_URL}/api/${platform}/webhook/${userId}`,
    verify_token: verify_token || 'jarvis_verify_token',
    active: active !== false,
    updated_at: new Date().toISOString()
  }, { onConflict: 'user_id,platform' }).select().single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ channel: data });
});

app.post('/api/smm/rules', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { platform, name, tone, system_rules, keywords, active } = req.body;
  if (!ALLOWED_PLATFORMS.includes(platform)) return res.status(400).json({ error: 'Piattaforma non valida' });

  const cleanRules = String(system_rules || '').trim();
  if (!cleanRules) {
    return res.status(400).json({ error: 'Inserisci le istruzioni per l AI prima di salvare' });
  }

  const isActive = active !== false;

  const { data, error } = await supabase
    .from('automation_rules')
    .upsert({
      user_id: userId,
      platform,
      name: name || `Auto-reply ${platform}`,
      tone: tone || 'professionale',
      system_rules: cleanRules,
      keywords: Array.isArray(keywords) ? keywords : [],
      active: isActive,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,platform' })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message, details: error.details || null });

  if (platform === 'whatsapp') {
    const { error: waErr } = await supabase
      .from('whatsapp_bots')
      .upsert({
        user_id: userId,
        system_rules: cleanRules,
        active: isActive,
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });

    if (waErr) {
      return res.status(400).json({ error: `Regola salvata, ma errore whatsapp_bots: ${waErr.message}` });
    }
  }

  res.json({ rule: data });
});

app.post('/api/smm/ads', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { name, platform, objective, daily_budget, target_audience, copy_text } = req.body;
  const cleanName = String(name || '').trim();
  if (!cleanName) return res.status(400).json({ error: 'Nome campagna obbligatorio' });

  const { data, error } = await supabase.from('ad_campaigns').insert({
    user_id: userId,
    name: cleanName,
    platform: platform || 'meta',
    objective: objective || 'Messaggi WhatsApp / DM',
    daily_budget: Number(daily_budget) || 10,
    target_audience: target_audience || '',
    copy_text: copy_text || '',
    status: 'draft'
  }).select().single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ campaign: data });
});

app.get('/api/me', requireAuth, async (req, res) => {
  const { data: profile } = await supabase.from('profiles').select('*').eq('id', req.user.id).maybeSingle();
  const { data: sites } = await supabase.from('user_sites').select('slug, updated_at').eq('user_id', req.user.id);
  const { data: whatsappBot } = await supabase.from('whatsapp_bots').select('*').eq('user_id', req.user.id).maybeSingle();
  res.json({ profile, sites: sites || [], whatsappBot: whatsappBot || null });
});

app.listen(process.env.PORT || 3000, () => console.log('JARVIS Social Suite 3D attivo'));
