import webpush from 'web-push';
import { prisma } from './prisma.js';

// Notifica a fine recupero (notifiche "push").
//
// Come funziona:
// - Il cliente dice "Sì, avvisami": il suo browser ci dà un indirizzo a cui mandare notifiche
//   (PushIscrizione). Funziona anche con l'app chiusa e lo schermo spento.
// - Quando esce dall'app con il timer che corre, l'app ci dice "avvisami tra N secondi" (AvvisoTimer).
//   Quando torna nell'app l'avviso si cancella: lì il timer suona da solo.
// - Ogni 2 secondi guardiamo gli avvisi scaduti e mandiamo la notifica.
//
// Servono due chiavi (VAPID) nelle variabili d'ambiente di Render: VAPID_PUBLIC_KEY e
// VAPID_PRIVATE_KEY (si generano con `npx web-push generate-vapid-keys`). Senza, la funzione
// resta spenta: l'app non propone le notifiche e tutto il resto funziona come prima.
// VAPID_SUBJECT (facoltativa) è il contatto per i servizi push: di base l'indirizzo dell'app.

const OGNI_MS = 2000;
// Se il telefono è irraggiungibile (es. offline) il servizio push riprova per al massimo 2 minuti:
// una notifica di fine recupero arrivata dopo non serve più a niente.
const VALIDITA_SECONDI = 120;

export function chiavePubblica(): string | null {
  return process.env.VAPID_PUBLIC_KEY || null;
}

function configurate(): boolean {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

export interface Destinatario {
  endpoint: string;
  p256dh: string;
  auth: string;
}
type Invio = (destinatario: Destinatario, contenuto: string) => Promise<void>;

// Invio vero con web-push. Nei test si sostituisce con impostaInvio(), così non si chiama internet.
let invia: Invio = async (d, contenuto) => {
  await webpush.sendNotification({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } }, contenuto, {
    TTL: VALIDITA_SECONDI,
    urgency: 'high',
    vapidDetails: {
      subject: process.env.VAPID_SUBJECT || 'https://liftio.it',
      publicKey: process.env.VAPID_PUBLIC_KEY!,
      privateKey: process.env.VAPID_PRIVATE_KEY!,
    },
  });
};

export function impostaInvio(nuovo: Invio) {
  invia = nuovo;
}

// Manda le notifiche degli avvisi scaduti. Restituisce quante notifiche ha provato a mandare.
export async function inviaAvvisiScaduti(adesso = new Date()): Promise<number> {
  const scaduti = await prisma.avvisoTimer.findMany({
    where: { scadeIl: { lte: adesso } },
    include: { user: { select: { pushIscrizioni: true } } },
    take: 100,
  });
  if (scaduti.length === 0) return 0;

  // Prima li cancelliamo (solo quelli letti e non cambiati nel frattempo), poi mandiamo:
  // così, anche se un invio va storto, nessuno riceve la stessa notifica due volte.
  for (const a of scaduti) {
    await prisma.avvisoTimer.deleteMany({ where: { userId: a.userId, scadeIl: a.scadeIl } });
  }

  let inviate = 0;
  for (const a of scaduti) {
    const contenuto = JSON.stringify({ titolo: a.titolo, testo: a.testo });
    for (const iscrizione of a.user.pushIscrizioni) {
      inviate++;
      try {
        await invia(iscrizione, contenuto);
      } catch (err) {
        const codice = (err as { statusCode?: number })?.statusCode;
        // 404/410: il browser ha tolto l'iscrizione (notifiche disattivate, app disinstallata…).
        if (codice === 404 || codice === 410) {
          await prisma.pushIscrizione.deleteMany({ where: { id: iscrizione.id } });
        } else {
          console.error(`Notifica di fine recupero non inviata:`, codice ?? err);
        }
      }
    }
  }
  return inviate;
}

// Avviato da server.ts (non nei test). Un giro alla volta: se uno è lento, il successivo aspetta.
export function avviaControlloAvvisi() {
  if (!configurate()) {
    console.log(`Notifiche di fine recupero spente: mancano VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY.`);
    return;
  }
  let inCorso = false;
  setInterval(async () => {
    if (inCorso) return;
    inCorso = true;
    try {
      await inviaAvvisiScaduti();
    } catch (err) {
      console.error(`Controllo avvisi di fine recupero non riuscito:`, err);
    } finally {
      inCorso = false;
    }
  }, OGNI_MS);
}
