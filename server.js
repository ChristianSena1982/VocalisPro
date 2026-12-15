import express from 'express';
import { createClient } from '@supabase/supabase-js';
import Groq from 'groq-sdk';
import { google } from 'googleapis';

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static('public'));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

function getOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    `${process.env.BASE_URL}/api/oauth/google/callback`
  );
}

// Middleware autenticazione utente
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Token mancante' });

  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return res.status(401).json({ error: 'Sessione scaduta' });

  req.user = user;
  next();
}

// Configurazione pubblica per il frontend
app.get('/api/config', (req, res) => {
  res.json({
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY
  });
});

// Callback OAuth Google Calendar per singolo utente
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

// Hosting istantaneo dei siti creati dagli utenti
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

// Tool 1: Gestione Google Calendar autonoma
async function handleUserCalendar(userId, args, req) {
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

// Tool 2: Generazione e pubblicazione immediata sito web
async function deployUserSite(userId, args) {
  const cleanSlug = `${args.site_slug.toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${userId.slice(0, 5)}`;

  const { error } = await supabase.from('user_sites').upsert({
    user_id: userId,
    slug: cleanSlug,
    html_code: args.html_code,
    updated_at: new Date().toISOString()
  }, { onConflict: 'slug' });

  if (error) return { status: 'ERROR', message: error.message };

  const liveUrl = `${process.env.BASE_URL}/s/${cleanSlug}`;
  return { status: 'DEPLOYED', live_url: liveUrl };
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
          start_iso: { type: 'string', description: 'Data inizio formato ISO 8601 con offset es. 2026-12-16T15:00:00+01:00' },
          end_iso: { type: 'string', description: 'Data fine formato ISO 8601 con offset' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_and_deploy_website',
      description: 'Scrive il codice HTML/CSS/JS completo e responsive di un sito web e lo pubblica online su un URL reale.',
      parameters: {
        type: 'object',
        properties: {
          site_slug: { type: 'string', description: 'Nome breve URL es. pizzeria-da-mario' },
          html_code: { type: 'string', description: 'Codice HTML5 completo con CSS moderno e JS integrato' }
        },
        required: ['site_slug', 'html_code']
      }
    }
  }
];

// Endpoint principale JARVIS
app.post('/api/jarvis', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { message, history = [] } = req.body;

  const { data: profile } = await supabase
    .from('profiles')
    .select('plan, credits')
    .eq('id', userId)
    .single();

  if (!profile || profile.credits <= 0) {
    return res.status(402).json({ reply: 'Hai esaurito i crediti gratuiti. Attiva il piano Pro per continuare.' });
  }

  const messages = [
    {
      role: 'system',
      content: `Sei JARVIS, assistente AI autonomo. Data e ora attuale: ${new Date().toISOString()} (Fuso orario: Europe/Rome). Esegui le azioni richieste usando i tool. Quando crei un sito web, scrivi sempre codice HTML5 completo, moderno, con design curato, CSS responsive e contenuti realistici, poi restituisci il link pubblicato.`
    },
    ...history.slice(-10),
    { role: 'user', content: message }
  ];

  try {
    for (let step = 0; step < 5; step++) {
      const completion = await groq.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0.4
      });

      const responseMsg = completion.choices[0].message;
      messages.push(responseMsg);

      if (!responseMsg.tool_calls || responseMsg.tool_calls.length === 0) {
        const newCredits = profile.credits - 1;
        await supabase.from('profiles').update({ credits: newCredits }).eq('id', userId);
        return res.json({
          reply: responseMsg.content,
          auth_url: req.authUrl || null,
          credits: newCredits
        });
      }

      for (const toolCall of responseMsg.tool_calls) {
        const args = JSON.parse(toolCall.function.arguments);
        let result;

        if (toolCall.function.name === 'manage_calendar') {
          result = await handleUserCalendar(userId, args, req);
        } else if (toolCall.function.name === 'create_and_deploy_website') {
          result = await deployUserSite(userId, args);
        }

        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify(result)
        });
      }
    }
    res.json({ reply: 'Azione completata.' });
  } catch (err) {
    res.status(500).json({ reply: 'Errore elaborazione: ' + err.message });
  }
});

// Info profilo per dashboard
app.get('/api/me', requireAuth, async (req, res) => {
  const { data: profile } = await supabase.from('profiles').select('*').eq('id', req.user.id).single();
  const { data: sites } = await supabase.from('user_sites').select('slug, updated_at').eq('user_id', req.user.id);
  res.json({ profile, sites: sites || [] });
});

app.listen(process.env.PORT || 3000, () => console.log('JARVIS SaaS attivo'));
