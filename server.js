import express from 'express';
import { createClient } from '@supabase/supabase-js';
import Groq from 'groq-sdk';

const app = express();
app.use(express.json());
app.use(express.static('public'));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

// 1. Middleware: identifica l'utente loggato
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Non autenticato' });

  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return res.status(401).json({ error: 'Sessione non valida' });

  req.user = user;
  next();
}

// 2. Definizione dei Tool liberi che JARVIS può orchestrare da solo
const tools = [
  {
    type: 'function',
    function: {
      name: 'manage_calendar',
      description: 'Collega Google Calendar se non connesso, oppure legge/crea appuntamenti in agenda.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['check_connection', 'create_event', 'list_events'] },
          title: { type: 'string' },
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
      description: 'Genera i file di un sito web completo e lo pubblica online restituendo l URL attivo.',
      parameters: {
        type: 'object',
        properties: {
          site_slug: { type: 'string' },
          html_code: { type: 'string' }
        },
        required: ['site_slug', 'html_code']
      }
    }
  }
];

// 3. Endpoint principale JARVIS (Agent Loop multi-step)
app.post('/api/jarvis', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { message, history = [] } = req.body;

  // Controllo piano / crediti per monetizzazione
  const { data: profile } = await supabase
    .from('profiles')
    .select('plan, credits')
    .eq('id', userId)
    .single();

  if (!profile || profile.credits <= 0) {
    return res.status(402).json({ reply: 'Crediti esauriti. Passa al piano Pro per continuare.' });
  }

  const messages = [
    {
      role: 'system',
      content: `Sei JARVIS, un assistente operativo autonomo. Esegui subito le richieste usando i tool disponibili per l'utente corrente. Data attuale: ${new Date().toISOString()}.`
    },
    ...history,
    { role: 'user', content: message }
  ];

  // Loop autonomo: JARVIS concatena più azioni fino al risultato finale
  for (let step = 0; step < 5; step++) {
    const completion = await groq.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      messages,
      tools,
      tool_choice: 'auto'
    });

    const responseMsg = completion.choices[0].message;
    messages.push(responseMsg);

    if (!responseMsg.tool_calls || responseMsg.tool_calls.length === 0) {
      // Scala 1 credito e risponde all'utente
      await supabase.from('profiles').update({ credits: profile.credits - 1 }).eq('id', userId);
      return res.json({ reply: responseMsg.content, auth_url: req.authUrl || null });
    }

    for (const toolCall of responseMsg.tool_calls) {
      const args = JSON.parse(toolCall.function.arguments);
      let toolResult = '';

      if (toolCall.function.name === 'manage_calendar') {
        toolResult = await handleUserCalendar(userId, args, req);
      } else if (toolCall.function.name === 'create_and_deploy_website') {
        toolResult = await deployUserSite(userId, args);
      }

      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify(toolResult)
      });
    }
  }

  res.json({ reply: 'Operazione completata.' });
});

app.listen(process.env.PORT || 3000);
