import { Request, Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { autentica } from '../middleware/auth.js';
import { chiavePubblica } from '../notifiche.js';

const router = Router();

// Chi fa la richiesta (lo mette autentica nella request).
const utente = (req: Request) => (req as unknown as { userId: number }).userId;

// Notifica a fine recupero (vedi src/notifiche.ts per come funziona l'invio).

// Chiave pubblica da dare al browser per iscriversi. null = notifiche non configurate sul server:
// l'app allora non le propone nemmeno.
router.get('/push/chiave', autentica, (req, res) => {
  res.json({ chiave: chiavePubblica() });
});

const iscrizioneSchema = z.object({
  endpoint: z.string().url().startsWith('https://').max(1000),
  keys: z.object({
    p256dh: z.string().min(1).max(200),
    auth: z.string().min(1).max(100),
  }),
});

// "Sì, avvisami": salva l'indirizzo di questo dispositivo. Se lo stesso dispositivo era
// di un altro account (telefono condiviso), passa a chi l'ha attivato adesso.
router.post('/push/iscrizione', autentica, async (req, res) => {
  if (!chiavePubblica()) {
    res.status(503).json({ errore: 'Notifiche non disponibili' });
    return;
  }
  const r = iscrizioneSchema.safeParse(req.body);
  if (!r.success) {
    res.status(400).json({ errori: r.error.issues });
    return;
  }
  const { endpoint, keys } = r.data;
  const userId = utente(req);
  await prisma.pushIscrizione.upsert({
    where: { endpoint },
    create: { endpoint, p256dh: keys.p256dh, auth: keys.auth, userId },
    update: { p256dh: keys.p256dh, auth: keys.auth, userId },
  });
  res.json({ ok: true });
});

// Notifiche spente su questo dispositivo (dalle Impostazioni).
router.delete('/push/iscrizione', autentica, async (req, res) => {
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
  await prisma.pushIscrizione.deleteMany({ where: { endpoint, userId: utente(req) } });
  res.json({ ok: true });
});

const avvisoSchema = z.object({
  // tra quanti secondi finisce il recupero (contati dal server: niente problemi di orologi diversi)
  traSecondi: z.number().int().min(1).max(3600),
  titolo: z.string().trim().min(1).max(60),
  testo: z.string().trim().max(160),
});

// Il cliente esce dall'app con il timer che corre: "avvisami tra N secondi".
// Un solo avviso per utente: uno nuovo prende il posto del precedente.
router.put('/push/avviso', autentica, async (req, res) => {
  const r = avvisoSchema.safeParse(req.body);
  if (!r.success) {
    res.status(400).json({ errori: r.error.issues });
    return;
  }
  const userId = utente(req);
  const dati = { scadeIl: new Date(Date.now() + r.data.traSecondi * 1000), titolo: r.data.titolo, testo: r.data.testo };
  await prisma.avvisoTimer.upsert({ where: { userId }, create: { userId, ...dati }, update: dati });
  res.json({ ok: true });
});

// Il cliente è tornato nell'app (lì il timer suona da solo) o ha chiuso il timer: niente notifica.
router.delete('/push/avviso', autentica, async (req, res) => {
  await prisma.avvisoTimer.deleteMany({ where: { userId: utente(req) } });
  res.json({ ok: true });
});

export default router;
