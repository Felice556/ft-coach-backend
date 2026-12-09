// Notifica a fine recupero: iscrizione del dispositivo, avviso in attesa e invio allo scadere.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, auth, prisma, token, utentiDiPartenza } from './aiuti';
import { impostaInvio, inviaAvvisiScaduti, type Destinatario } from '../src/notifiche';

let tA: string, tG: string;
let ids: Awaited<ReturnType<typeof utentiDiPartenza>>;
let inviate: { a: Destinatario; contenuto: any }[] = [];
let rispostaInvio: (d: Destinatario) => Promise<void> = async () => undefined;

const ISCRIZIONE = { endpoint: 'https://push.esempio.com/abc', keys: { p256dh: 'chiave-p256dh', auth: 'chiave-auth' } };
const avviso = (t: string, corpo: unknown) => api().put('/push/avviso').set(auth(t)).send(corpo);
const iscrivi = (t: string, corpo: unknown = ISCRIZIONE) => api().post('/push/iscrizione').set(auth(t)).send(corpo);
// Porta l'avviso "nel passato", come se il recupero fosse finito.
const scadi = (userId: number) => prisma.avvisoTimer.update({ where: { userId }, data: { scadeIl: new Date(Date.now() - 1000) } });

beforeEach(async () => {
  process.env.VAPID_PUBLIC_KEY = 'chiave-pubblica-di-prova';
  ids = await utentiDiPartenza();
  [tA, tG] = await Promise.all(['alessio@test.com', 'giulia@test.com'].map((e) => token(e)));
  inviate = [];
  rispostaInvio = async () => undefined;
  impostaInvio(async (a, contenuto) => {
    inviate.push({ a, contenuto: JSON.parse(contenuto) });
    await rispostaInvio(a);
  });
});

afterAll(() => {
  delete process.env.VAPID_PUBLIC_KEY;
});

describe('Notifica a fine recupero', () => {
  it('dà la chiave pubblica; senza chiavi sul server le notifiche non si attivano', async () => {
    expect((await api().get('/push/chiave').set(auth(tA))).body.chiave).toBe('chiave-pubblica-di-prova');
    delete process.env.VAPID_PUBLIC_KEY;
    expect((await api().get('/push/chiave').set(auth(tA))).body.chiave).toBeNull();
    expect((await iscrivi(tA)).status).toBe(503);
    expect((await api().get('/push/chiave')).status).toBe(401);
  });

  it('allo scadere manda la notifica a tutti i dispositivi del cliente, una volta sola', async () => {
    expect((await iscrivi(tA)).status).toBe(200);
    expect((await iscrivi(tA, { ...ISCRIZIONE, endpoint: 'https://push.esempio.com/tablet' })).status).toBe(200);
    expect((await avviso(tA, { traSecondi: 90, titolo: 'Recupero finito', testo: 'Panca piana' })).status).toBe(200);

    // non ancora scaduto: niente
    expect(await inviaAvvisiScaduti()).toBe(0);
    await scadi(ids.alessio.id);
    expect(await inviaAvvisiScaduti()).toBe(2);
    expect(inviate.map((i) => i.a.endpoint).sort()).toEqual(['https://push.esempio.com/abc', 'https://push.esempio.com/tablet']);
    expect(inviate[0].contenuto).toEqual({ titolo: 'Recupero finito', testo: 'Panca piana' });
    // l'avviso è stato consumato: al giro dopo non riparte
    expect(await inviaAvvisiScaduti()).toBe(0);
    expect(await prisma.avvisoTimer.count()).toBe(0);
  });

  it('tornando nell\'app l\'avviso si cancella; un avviso nuovo sostituisce il vecchio', async () => {
    await iscrivi(tA);
    await avviso(tA, { traSecondi: 60, titolo: 'Recupero finito', testo: 'Squat' });
    await avviso(tA, { traSecondi: 120, titolo: 'Pausa finita', testo: 'Squat' });
    expect(await prisma.avvisoTimer.count()).toBe(1);
    expect((await prisma.avvisoTimer.findUnique({ where: { userId: ids.alessio.id } }))!.titolo).toBe('Pausa finita');

    expect((await api().delete('/push/avviso').set(auth(tA))).status).toBe(200);
    expect(await prisma.avvisoTimer.count()).toBe(0);
  });

  it('ognuno riceve solo i suoi avvisi', async () => {
    await iscrivi(tA);
    await iscrivi(tG, { ...ISCRIZIONE, endpoint: 'https://push.esempio.com/giulia' });
    await avviso(tG, { traSecondi: 30, titolo: 'Recupero finito', testo: 'Rematore' });
    await scadi(ids.giulia.id);
    await inviaAvvisiScaduti();
    expect(inviate.map((i) => i.a.endpoint)).toEqual(['https://push.esempio.com/giulia']);
    // Alessio non può cancellare l'avviso di Giulia (cancella solo il suo)
    await avviso(tG, { traSecondi: 30, titolo: 'Recupero finito', testo: 'Rematore' });
    await api().delete('/push/avviso').set(auth(tA));
    expect(await prisma.avvisoTimer.count()).toBe(1);
  });

  it('se il browser dice che l\'iscrizione non vale più, la cancella', async () => {
    await iscrivi(tA);
    rispostaInvio = async () => {
      throw Object.assign(new Error('Gone'), { statusCode: 410 });
    };
    await avviso(tA, { traSecondi: 10, titolo: 'Recupero finito', testo: '' });
    await scadi(ids.alessio.id);
    await inviaAvvisiScaduti();
    expect(await prisma.pushIscrizione.count()).toBe(0);
  });

  it('spegnere le notifiche toglie il dispositivo; lo stesso telefono passa a chi lo attiva', async () => {
    await iscrivi(tA);
    await iscrivi(tG); // stesso telefono, altro account
    const righe = await prisma.pushIscrizione.findMany();
    expect(righe).toHaveLength(1);
    expect(righe[0].userId).toBe(ids.giulia.id);
    // Alessio non può togliere il dispositivo di Giulia
    await api().delete('/push/iscrizione').set(auth(tA)).send({ endpoint: ISCRIZIONE.endpoint });
    expect(await prisma.pushIscrizione.count()).toBe(1);
    await api().delete('/push/iscrizione').set(auth(tG)).send({ endpoint: ISCRIZIONE.endpoint });
    expect(await prisma.pushIscrizione.count()).toBe(0);
  });

  it('rifiuta dati non validi', async () => {
    expect((await iscrivi(tA, { endpoint: 'http://non-sicuro.com/x', keys: ISCRIZIONE.keys })).status).toBe(400);
    expect((await iscrivi(tA, { endpoint: ISCRIZIONE.endpoint })).status).toBe(400);
    expect((await avviso(tA, { traSecondi: 0, titolo: 'x', testo: '' })).status).toBe(400);
    expect((await avviso(tA, { traSecondi: 4000, titolo: 'x', testo: '' })).status).toBe(400);
    expect((await avviso(tA, { traSecondi: 30, titolo: '', testo: '' })).status).toBe(400);
    expect((await avviso(tA, { traSecondi: 30, titolo: 'x'.repeat(61), testo: '' })).status).toBe(400);
  });

  it('eliminando l\'account spariscono dispositivi e avvisi', async () => {
    await iscrivi(tA);
    await avviso(tA, { traSecondi: 30, titolo: 'Recupero finito', testo: '' });
    expect((await api().delete('/me').set(auth(tA)).send({ password: 'password123', conferma: 'ELIMINA' })).status).toBe(204);
    expect(await prisma.pushIscrizione.count()).toBe(0);
    expect(await prisma.avvisoTimer.count()).toBe(0);
  });
});
