import express from 'express';
import { createClient } from '@supabase/supabase-js';
import Groq from 'groq-sdk';
import { google } from 'googleapis';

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
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');

const ALLOWED_PLATFORMS = ['whatsapp', 'email', 'instagram', 'facebook', 'tiktok', 'linkedin'];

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

// Callback OAuth Google Calendar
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

// Hosting siti pubblicati dagli utenti
app.get('/s/:slug', async (req, res) => {
  const { data } = await supabase
    .from('user_sites')
    .select('html_code')
    .eq('slug', req.params.slug)
    .single();

  if (!data) return res.status(404).send('<h1>Sito non trovato</h1>');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(data.html_code);
});

// Verifica Webhook WhatsApp Cloud API per singolo utente
app.get('/api/whatsapp/webhook/:userId', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const { data: bot } = await supabase
    .from('whatsapp_bots')
    .select('verify_token')
    .eq('user_id', req.params.userId)
    .single();

  const expectedToken = bot?.verify_token || process.env.WHATSAPP_VERIFY_TOKEN || 'jarvis_verify_token';

  if (mode === 'subscribe' && token === expectedToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Ricezione messaggi WhatsApp e risposta automatica basata su regole (priorità a automation_rules, fallback su whatsapp_bots)
app.post('/api/whatsapp/webhook/:userId', async (req, res) => {
  res.sendStatus(200);

  try {
    const { userId } = req.params;
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const msg = change?.value?.messages?.[0];

    if (!msg || msg.type !== 'text') return;

    const incomingText = msg.text.body;
    const senderPhone = msg.from;

    const [{ data: bot }, { data: rule }] = await Promise.all([
      supabase.from('whatsapp_bots').select('*').eq('user_id', userId).single(),
      supabase.from('automation_rules').select('*').eq('user_id', userId).eq('platform', 'whatsapp').single()
    ]);

    const isActive = rule ? rule.active : bot?.active;
    const systemRules = rule?.system_rules || bot?.system_rules;
    const toneInstruction = rule?.tone ? `Tono richiesto: ${rule.tone}.` : '';

    if (!isActive || !systemRules) return;

    const completion = await groq.chat.completions.create({
      model: MODEL_NAME,
      messages: [
        {
          role: 'system',
          content: `Sei l'assistente WhatsApp automatico di questo account. ${toneInstruction}\nSegui rigorosamente queste regole e istruzioni:\n${systemRules}\nRispondi in modo chiaro, utile e naturale nella lingua del cliente.`
        },
        {
          role: 'user',
          content: incomingText
        }
      ],
      temperature: 0.3
    });

    const replyText = completion.choices?.[0]?.message?.content?.trim();
    const phoneNumberId = bot?.phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID;
    const accessToken = bot?.access_token || process.env.WHATSAPP_ACCESS_TOKEN;

    if (replyText && phoneNumberId && accessToken) {
      await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: senderPhone,
          text: { body: replyText }
        })
      });
    }
  } catch (err) {
    console.error('Errore webhook WhatsApp:', err.message);
  }
});

// Tool 1: Google Calendar
async function handleUserCalendar(userId, args, req) {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return {
      status: 'OAUTH_NOT_CONFIGURED',
      instruction: 'Google OAuth non è ancora configurato sul server. Informa l utente senza bloccarti.'
    };
  }

  const { data: integration } = await supabase
    .from('user_integrations')
    .select('*')
    .eq('user_id', userId)
    .eq('service', 'google_calendar')
    .single();

  if (!integration) {
    const oauth2Client = getOAuthClient();
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: ['https://www.googleapis.com/auth/calendar'],
      state: userId
    });
    req.authUrl = authUrl;
    return { status: 'NOT_CONNECTED', auth_url: authUrl, instruction: 'Chiedi all utente di cliccare il link per autorizzare Google Calendar.' };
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

// Tool 2: Pubblicazione siti web
async function deployUserSite(userId, args) {
  const cleanSlug = `${String(args.site_slug || 'sito').toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${userId.slice(0, 5)}`;

  const { error } = await supabase.from('user_sites').upsert({
    user_id: userId,
    slug: cleanSlug,
    html_code: args.html_code,
    updated_at: new Date().toISOString()
  }, { onConflict: 'slug' });

  if (error) return { status: 'ERROR', message: error.message };

  const liveUrl = `${BASE_URL}/s/${cleanSlug}`;
  return { status: 'DEPLOYED', live_url: liveUrl };
}

// Tool 3: Configurazione e attivazione assistente WhatsApp automatico (sincronizzato con automation_rules e social_channels)
async function configureWhatsappBot(userId, args) {
  const verifyToken = args.verify_token || 'jarvis_verify_token';
  const isActive = args.active !== undefined ? args.active : true;

  const { data: existingBot } = await supabase
    .from('whatsapp_bots')
    .select('phone_number_id, access_token')
    .eq('user_id', userId)
    .single();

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

  const webhookUrl = `${BASE_URL}/api/whatsapp/webhook/${userId}`;

  await Promise.all([
    supabase.from('automation_rules').upsert({
      user_id: userId,
      platform: 'whatsapp',
      name: 'Auto-reply WhatsApp',
      tone: 'professionale',
      system_rules: args.system_rules,
      active: isActive,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,platform' }),
    supabase.from('social_channels').upsert({
      user_id: userId,
      platform: 'whatsapp',
      account_label: 'WhatsApp Business',
      credentials: {
        primary_id: finalPhoneId,
        phone_number_id: finalPhoneId,
        access_token: finalAccessToken
      },
      webhook_url: webhookUrl,
      verify_token: verifyToken,
      active: isActive,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,platform' })
  ]);

  return {
    status: 'CONFIGURED',
    webhook_url: webhookUrl,
    verify_token: verifyToken,
    has_credentials: Boolean(finalPhoneId && finalAccessToken)
  };
}

// Tool 4: Generazione Video AI (via Fal.ai Queue API)
async function generateUserVideo(args) {
  if (!process.env.FAL_KEY) {
    return {
      status: 'MISSING_API_KEY',
      instruction: 'Manca FAL_KEY nelle variabili d ambiente di Render. Avvisa l utente.'
    };
  }

  const endpoint = 'https://queue.fal.run/fal-ai/minimax/video-01';

  const submitRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Authorization': `Key ${process.env.FAL_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      prompt: args.prompt,
      prompt_optimizer: true
    })
  });

  if (!submitRes.ok) {
    const errText = await submitRes.text();
    return { status: 'ERROR', message: `Errore avvio video: ${errText}` };
  }

  const { request_id } = await submitRes.json();

  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 3000));

    const statusRes = await fetch(`${endpoint}/requests/${request_id}/status`, {
      headers: { 'Authorization': `Key ${process.env.FAL_KEY}` }
    });
    const statusData = await statusRes.json();

    if (statusData.status === 'COMPLETED') {
      const resultRes = await fetch(`${endpoint}/requests/${request_id}`, {
        headers: { 'Authorization': `Key ${process.env.FAL_KEY}` }
      });
      const resultData = await resultRes.json();
      const videoUrl = resultData?.video?.url;

      if (videoUrl) {
        return {
          status: 'VIDEO_READY',
          video_url: videoUrl,
          instruction: 'Restituisci esattamente l URL del video nel messaggio così la chat renderizza il player MP4.'
        };
      }
      return { status: 'ERROR', message: 'Render completato ma URL video assente.' };
    }

    if (statusData.status === 'FAILED') {
      return { status: 'ERROR', message: 'Generazione video fallita sul motore AI.' };
    }
  }

  return { status: 'TIMEOUT', message: 'Il video sta impiegando più del previsto. Riprova con un prompt più breve.' };
}

const tools = [
  {
    type: 'function',
    function: {
      name: 'manage_calendar',
      description: 'Collega Google Calendar se non connesso, legge gli appuntamenti o crea un nuovo appuntamento.',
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
      description: `Genera e pubblica una pagina web HTML5/CSS/JS completa, moderna e responsive su un URL reale.
Includi sempre navbar, hero, sezioni di contenuto ben strutturate (servizi, progetti/prodotti, contatti) e footer.
Se viene richiesto il 3D, usa Three.js da CDN con illuminazione, materiali curati e movimento fluido, evitando sovrapposizioni che rendano il testo illeggibile.`,
      parameters: {
        type: 'object',
        properties: {
          site_slug: { type: 'string' },
          html_code: { type: 'string' }
        },
        required: ['site_slug', 'html_code']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'configure_whatsapp_bot',
      description: 'Salva e attiva le regole di risposta automatica e le credenziali WhatsApp per l utente corrente, restituendo Webhook URL e Verify Token.',
      parameters: {
        type: 'object',
        properties: {
          system_rules: { type: 'string', description: 'Regole dettagliate, FAQ, orari, tono e comportamenti per le risposte automatiche su WhatsApp' },
          phone_number_id: { type: 'string', description: 'Phone Number ID di WhatsApp Cloud API se fornito dall utente' },
          access_token: { type: 'string', description: 'Access Token di WhatsApp Cloud API se fornito dall utente' },
          verify_token: { type: 'string', description: 'Token di verifica webhook opzionale' },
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
      description: 'Genera un video AI cinematografico in formato MP4 partendo da una descrizione dettagliata della scena e restituisce il link diretto al video.',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'Descrizione dettagliata in inglese della scena, soggetto, movimenti di camera, illuminazione e stile visivo per ottenere la massima qualità.'
          }
        },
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
    .single();

  if (profileError || !profile) {
    return res.status(500).json({ reply: 'Errore lettura profilo utente.' });
  }

  const wantsVideo = /video|clip|reel|animazione/i.test(message || '');
  const wantsWebsite = /sito|landing|pagina|3d|web/i.test(message || '');

  if (profile.credits <= 0 || (wantsVideo && profile.credits < 10)) {
    return res.status(402).json({
      reply: wantsVideo
        ? 'Per generare un video servono almeno 10 crediti. Controlla il tuo saldo o ricarica il piano.'
        : 'Hai esaurito i crediti gratuiti. Attiva il piano Pro per continuare.'
    });
  }

  const cleanHistory = Array.isArray(history)
    ? history.slice(-4).map(m => ({
        role: m.role,
        content: typeof m.content === 'string' && m.content.length > 1500
          ? m.content.slice(0, 1500) + '... [troncato]'
          : m.content
      }))
    : [];

  const messages = [
    {
      role: 'system',
      content: `Sei JARVIS, un assistente AI operativo e autonomo per Social Media Manager. Data e ora attuale: ${new Date().toISOString()} (Fuso orario: Europe/Rome).
Agisci sempre in modo concreto usando i tool disponibili invece di fare lunghe spiegazioni teoriche non richieste.
- Se l'utente chiede di impostare, aggiornare o collegare un assistente/risponditore automatico per WhatsApp con regole specifiche, chiama subito configure_whatsapp_bot e poi mostra in modo chiaro Webhook URL, Verify Token e stato delle credenziali.
- Se l'utente chiede un sito web, chiama subito create_and_deploy_website e restituisci il link pubblicato.
- Se l'utente chiede di generare un video, chiama subito generate_video e restituisci il link MP4 pronto.
- Se l'utente chiede agenda o appuntamenti, chiama manage_calendar.`
    },
    ...cleanHistory,
    { role: 'user', content: String(message || '').slice(0, 4000) }
  ];

  let creditCost = 1;

  try {
    for (let step = 0; step < 4; step++) {
      const completion = await groq.chat.completions.create({
        model: MODEL_NAME,
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0.35,
        max_tokens: wantsWebsite ? 4096 : 1200
      });

      const responseMsg = completion.choices?.[0]?.message;
      if (!responseMsg) {
        return res.status(500).json({ reply: 'Risposta vuota dal modello AI.' });
      }

      messages.push(responseMsg);

      if (!responseMsg.tool_calls || responseMsg.tool_calls.length === 0) {
        const newCredits = Math.max(0, profile.credits - creditCost);
        await supabase.from('profiles').update({ credits: newCredits }).eq('id', userId);
        return res.json({
          reply: responseMsg.content || 'Fatto.',
          auth_url: req.authUrl || null,
          credits: newCredits
        });
      }

      for (const toolCall of responseMsg.tool_calls) {
        let args = {};
        try {
          args = JSON.parse(toolCall.function.arguments || '{}');
        } catch {
          args = {};
        }

        let result;
        if (toolCall.function.name === 'manage_calendar') {
          result = await handleUserCalendar(userId, args, req);
        } else if (toolCall.function.name === 'create_and_deploy_website') {
          result = await deployUserSite(userId, args);
        } else if (toolCall.function.name === 'configure_whatsapp_bot') {
          result = await configureWhatsappBot(userId, args);
        } else if (toolCall.function.name === 'generate_video') {
          result = await generateUserVideo(args);
          if (result.status === 'VIDEO_READY') {
            creditCost = 10;
          }
        } else {
          result = { status: 'UNKNOWN_TOOL' };
        }

        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify(result)
        });
      }
    }

    const newCredits = Math.max(0, profile.credits - creditCost);
    await supabase.from('profiles').update({ credits: newCredits }).eq('id', userId);
    res.json({ reply: 'Azione completata.', credits: newCredits });
  } catch (err) {
    console.error('Errore /api/jarvis:', err);
    res.status(500).json({ reply: 'Errore elaborazione: ' + err.message });
  }
});

// --- ROTTE SOCIAL MEDIA MANAGER (SUPABASE) ---

// Legge canali, regole di risposta e bozze campagne Ads dell'utente autenticato
app.get('/api/smm/state', requireAuth, async (req, res) => {
  const userId = req.user.id;
  try {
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
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Salva o aggiorna la connessione di un canale (WhatsApp, Email, IG, FB, TikTok, LinkedIn)
app.post('/api/smm/channels', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { platform, account_label, credentials, verify_token, active } = req.body;

  if (!ALLOWED_PLATFORMS.includes(platform)) {
    return res.status(400).json({ error: 'Piattaforma non supportata' });
  }

  const webhookUrl = `${BASE_URL}/api/${platform}/webhook/${userId}`;
  const finalVerifyToken = verify_token || 'jarvis_verify_token';
  const isActive = active !== false;

  const { data, error } = await supabase
    .from('social_channels')
    .upsert({
      user_id: userId,
      platform,
      account_label: account_label || platform.toUpperCase(),
      credentials: credentials || {},
      webhook_url: webhookUrl,
      verify_token: finalVerifyToken,
      active: isActive,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,platform' })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  // Sincronizza whatsapp_bots per compatibilità con il webhook WhatsApp esistente
  if (platform === 'whatsapp') {
    await supabase.from('whatsapp_bots').upsert({
      user_id: userId,
      phone_number_id: credentials?.phone_number_id || credentials?.primary_id || null,
      access_token: credentials?.access_token || null,
      verify_token: finalVerifyToken,
      active: isActive,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' });
  }

  res.json({ channel: data });
});

// Salva le regole di risposta automatica per una singola piattaforma
app.post('/api/smm/rules', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { platform, name, tone, system_rules, keywords, fallback_action, active } = req.body;

  if (!ALLOWED_PLATFORMS.includes(platform)) {
    return res.status(400).json({ error: 'Piattaforma non supportata' });
  }
  if (!system_rules || !String(system_rules).trim()) {
    return res.status(400).json({ error: 'Le regole di risposta sono obbligatorie' });
  }

  const isActive = active !== false;

  const { data, error } = await supabase
    .from('automation_rules')
    .upsert({
      user_id: userId,
      platform,
      name: name || `Auto-reply ${platform}`,
      tone: tone || 'professionale',
      system_rules: String(system_rules).trim(),
      keywords: Array.isArray(keywords) ? keywords : [],
      fallback_action: fallback_action || 'chiedi_info',
      active: isActive,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,platform' })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  // Sincronizza whatsapp_bots se la regola riguarda WhatsApp
  if (platform === 'whatsapp') {
    await supabase.from('whatsapp_bots').upsert({
      user_id: userId,
      system_rules: String(system_rules).trim(),
      active: isActive,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' });
  }

  res.json({ rule: data });
});

// Salva una nuova bozza di campagna Ads
app.post('/api/smm/ads', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { name, platform, objective, daily_budget, target_audience, copy_text } = req.body;

  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Nome campagna obbligatorio' });
  }

  const { data, error } = await supabase
    .from('ad_campaigns')
    .insert({
      user_id: userId,
      name: String(name).trim(),
      platform: platform || 'meta',
      objective: objective || 'Messaggi WhatsApp / DM',
      daily_budget: Number(daily_budget) || 10,
      target_audience: target_audience || '',
      copy_text: copy_text || '',
      status: 'draft'
    })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ campaign: data });
});

// Endpoint generico per verifica e ricezione webhook delle altre piattaforme (email, instagram, facebook, tiktok, linkedin)
app.get('/api/:platform/webhook/:userId', async (req, res) => {
  const { platform, userId } = req.params;
  if (!ALLOWED_PLATFORMS.includes(platform) || platform === 'whatsapp') {
    return res.sendStatus(404);
  }

  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const { data: channel } = await supabase
    .from('social_channels')
    .select('verify_token')
    .eq('user_id', userId)
    .eq('platform', platform)
    .single();

  const expectedToken = channel?.verify_token || process.env.WHATSAPP_VERIFY_TOKEN || 'jarvis_verify_token';
  if (mode === 'subscribe' && token === expectedToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/api/:platform/webhook/:userId', async (req, res) => {
  const { platform, userId } = req.params;
  if (!ALLOWED_PLATFORMS.includes(platform) || platform === 'whatsapp') {
    return res.sendStatus(404);
  }

  res.sendStatus(200);

  try {
    const { data: rule } = await supabase
      .from('automation_rules')
      .select('*')
      .eq('user_id', userId)
      .eq('platform', platform)
      .eq('active', true)
      .single();

    if (!rule) return;

    const incomingText =
      req.body?.message ||
      req.body?.text ||
      req.body?.entry?.[0]?.messaging?.[0]?.message?.text ||
      '';

    if (!incomingText) return;

    const completion = await groq.chat.completions.create({
      model: MODEL_NAME,
      messages: [
        {
          role: 'system',
          content: `Sei l'assistente automatico per ${platform.toUpperCase()}. Tono: ${rule.tone || 'professionale'}.\nRegole:\n${rule.system_rules}`
        },
        { role: 'user', content: incomingText }
      ],
      temperature: 0.3
    });

    const suggestedReply = completion.choices?.[0]?.message?.content?.trim();
    console.log(`[SMM Auto-Reply ${platform} user=${userId}]`, suggestedReply);
  } catch (err) {
    console.error(`Errore webhook ${platform}:`, err.message);
  }
});

app.get('/api/me', requireAuth, async (req, res) => {
  const { data: profile } = await supabase.from('profiles').select('*').eq('id', req.user.id).single();
  const { data: sites } = await supabase.from('user_sites').select('slug, updated_at').eq('user_id', req.user.id);
  const { data: whatsappBot } = await supabase
    .from('whatsapp_bots')
    .select('phone_number_id, verify_token, system_rules, active, updated_at')
    .eq('user_id', req.user.id)
    .single();

  res.json({ profile, sites: sites || [], whatsappBot: whatsappBot || null });
});

app.listen(process.env.PORT || 3000, () => console.log('JARVIS SaaS attivo'));
