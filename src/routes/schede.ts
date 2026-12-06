import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { autentica } from '../middleware/auth.js';
import { Prisma } from '@prisma/client';
import { clienteDelTrainer, eAutonomo, MASSIMO_SCHEDE_PERSONALI, schedeDelTrainer, schedeGestibili, schedePersonali } from '../proprieta.js';
import { leggiId, leggiIdFacoltativo, linkVideoSchema } from '../utils.js';

const router = Router();

// Una serie aggiunta dal trainer dopo le serie normali, con numeri propri.
// Ripetizioni: un numero, oppure null per "Max" (a cedimento).
// Per un intervallo ("6-9") si usa anche il massimo: reps = 6, repsMax = 9.
// Tetti ragionevoli su tutti i numeri e i testi: un errore di battitura (o una richiesta
// fatta apposta) non può riempire il database di valori assurdi.
const repsSchema = z.number().int().positive().max(1000).nullable();
const repsMaxBase = z.number().int().positive().max(1000).nullable();
const repsMaxSchema = repsMaxBase.default(null);

// "+ max" (drop set): fatte le ripetizioni previste, si scala il peso e si va a cedimento ("6-9 + max").
const piuMaxBase = z.boolean();
const piuMaxSchema = piuMaxBase.default(false);
// "+ rp" (rest-pause): pausa in secondi prima di riprendere con lo stesso peso ("6-9 + rp 15"). null = no.
const rpBase = z.number().int().min(5, 'Pausa del rest-pause tra 5 e 120 secondi').max(120, 'Pausa del rest-pause tra 5 e 120 secondi').nullable();
const rpSchema = rpBase.default(null);
// Cluster: numero di mini-serie uguali ("5+5+5+5" → 4), con la pausa tra una e l'altra in rpSecondi. null = no.
const clusterBase = z.number().int().min(2, 'Cluster da 2 a 10 mini-serie').max(10, 'Cluster da 2 a 10 mini-serie').nullable();
const clusterSchema = clusterBase.default(null);
// EMOM ("every minute on the minute"): ogni emomSecondi parte un giro con repsTarget ripetizioni
// (null = Max) e serieTarget è il numero di giri. 60 = EMOM classico, 30 = ogni 30 secondi.
// Esclude intervallo, "+ max", rest-pause, cluster e serie extra. null = esercizio normale.
const emomBase = z.number().int().min(10, 'EMOM: un giro ogni 10-300 secondi').max(300, 'EMOM: un giro ogni 10-300 secondi').nullable();
const emomSchema = emomBase.default(null);
// Cluster a totale: con il peso da repsTarget RM si va a cedimento, poi pause da rpSecondi (15 di base)
// finché le ripetizioni sommate arrivano a clusterTotale. Ogni serie è un cluster. null = esercizio normale.
const clusterTotaleBase = z.number().int().min(10, 'Cluster a totale: da 10 a 100 ripetizioni').max(100, 'Cluster a totale: da 10 a 100 ripetizioni').nullable();
const clusterTotaleSchema = clusterTotaleBase.default(null);
export const PAUSA_CLUSTER_TOTALE = 15;
const MAX_SERIE = 20; // serie normali
const MAX_GIRI_EMOM = 60; // es. 30 minuti ogni 30 secondi

const serieExtraSchema = z.object({
  reps: repsSchema,
  repsMax: repsMaxSchema,
  piuMax: piuMaxSchema,
  rpSecondi: rpSchema,
  cluster: clusterSchema,
  recuperoSecondi: z.number().int().min(0).max(3600),
  nota: z.string().max(200).optional(),
});
type SerieExtraInput = z.infer<typeof serieExtraSchema>;

const esercizioSchema = z.object({
  nome: z.string().trim().min(1, 'Il nome dell’esercizio non può essere vuoto').max(100),
  videoUrl: linkVideoSchema.optional(),
  descrizione: z.string().max(1000).optional(),
  serieTarget: z.number().int().positive().max(MAX_GIRI_EMOM), // oltre 20 solo con l'EMOM (vedi troppeSerie)
  repsTarget: repsSchema,
  repsMax: repsMaxSchema,
  piuMax: piuMaxSchema,
  rpSecondi: rpSchema,
  cluster: clusterSchema,
  emomSecondi: emomSchema,
  clusterTotale: clusterTotaleSchema,
  // A tempo: le "reps" sono secondi (es. plank 30-45 s); niente EMOM, cluster, rest-pause o + max
  aTempo: z.boolean().default(false),
  recuperoSecondi: z.number().int().min(0).max(3600), // 0 = nessun recupero
  serieExtra: z.array(serieExtraSchema).max(10).default([]),
  // Collegato all'esercizio successivo: SUPERSET (senza recupero in mezzo) o JUMPSET
  // (con recupero). null = esercizio singolo.
  collegamento: z.enum(['SUPERSET', 'JUMPSET']).nullable().default(null),
});

// Un collegamento "al successivo" sull'ultimo esercizio non ha senso: lo togliamo,
// così nel database non restano collegamenti che non portano a niente.
function senzaCollegamentoFinale<T extends { collegamento: 'SUPERSET' | 'JUMPSET' | null }>(esercizi: T[]): T[] {
  return esercizi.map((e, i) => (i === esercizi.length - 1 ? { ...e, collegamento: null } : e));
}

// Un massimo ha senso solo se c'è un minimo ed è più grande: altrimenti lo ignoriamo,
// così nel database non finiscono mai intervalli incoerenti tipo "Max-9" o "9-6".
function massimoValido(min: number | null, max: number | null): number | null {
  return min != null && max != null && max > min ? max : null;
}

// "+ max" solo dopo un numero di ripetizioni: "Max + max" non vuol dire niente, quindi lo togliamo.
// Con il rest-pause il "+ max" si toglie: la tecnica finale è una sola.
const piuMaxValido = (reps: number | null, piuMax: boolean | undefined, rpSecondi?: number | null) => reps != null && piuMax === true && rpSecondi == null;

// Tecnica di una serie messa in ordine prima di salvarla.
// Cluster solo con un numero di ripetizioni (non "Max"): niente intervallo né "+ max", e la pausa
// c'è sempre (di base 15 secondi). Senza cluster valgono le regole di sopra.
const PAUSA_PREDEFINITA = 15;
function tecnica(reps: number | null, repsMax: number | null | undefined, piuMax: boolean | undefined, rpSecondi: number | null | undefined, cluster: number | null | undefined) {
  if (reps != null && cluster != null) return { repsMax: null, piuMax: false, rpSecondi: rpSecondi ?? PAUSA_PREDEFINITA, cluster };
  return { repsMax: massimoValido(reps, repsMax ?? null), piuMax: piuMaxValido(reps, piuMax, rpSecondi), rpSecondi: rpSecondi ?? null, cluster: null };
}

// Tecnica di un esercizio: con l'EMOM nessun'altra tecnica, altrimenti le regole di tecnica().
function tecnicaEsercizio(es: { repsTarget: number | null; repsMax?: number | null; piuMax?: boolean; rpSecondi?: number | null; cluster?: number | null; emomSecondi?: number | null; clusterTotale?: number | null; aTempo?: boolean }) {
  // A tempo: solo i secondi (anche un intervallo, es. 30-45, o Max), nessuna tecnica
  if (es.aTempo) return { repsMax: massimoValido(es.repsTarget, es.repsMax ?? null), piuMax: false, rpSecondi: null, cluster: null, emomSecondi: null, clusterTotale: null, aTempo: true };
  if (es.emomSecondi != null) return { repsMax: null, piuMax: false, rpSecondi: null, cluster: null, emomSecondi: es.emomSecondi, clusterTotale: null, aTempo: false };
  if (es.clusterTotale != null)
    return { repsMax: null, piuMax: false, rpSecondi: es.rpSecondi ?? PAUSA_CLUSTER_TOTALE, cluster: null, emomSecondi: null, clusterTotale: es.clusterTotale, aTempo: false };
  return { ...tecnica(es.repsTarget, es.repsMax, es.piuMax, es.rpSecondi, es.cluster), emomSecondi: null, clusterTotale: null, aTempo: false };
}

// Le serie extra di un esercizio a tempo sono solo secondi: niente tecniche
const extraPer = <T extends { piuMax?: boolean; rpSecondi?: number | null; cluster?: number | null }>(aTempo: boolean | undefined, extra: T[]): T[] =>
  aTempo ? extra.map((x) => ({ ...x, piuMax: false, rpSecondi: null, cluster: null })) : extra;

// Cluster a totale: servono le reps di riferimento (il peso da N RM), più basse del totale; niente EMOM insieme.
function erroreClusterTotale(esercizi: { repsTarget?: number | null; emomSecondi?: number | null; clusterTotale?: number | null; aTempo?: boolean }[]): string | null {
  for (const e of esercizi) {
    if (e.aTempo && (e.emomSecondi != null || e.clusterTotale != null)) return 'Un esercizio a tempo non può essere anche EMOM o cluster a totale';
    if (e.clusterTotale == null) continue;
    if (e.emomSecondi != null) return 'Scegli EMOM oppure cluster a totale, non tutti e due';
    if (e.repsTarget == null || e.repsTarget >= e.clusterTotale) return 'Cluster a totale: nelle reps scrivi il peso di riferimento (es. 12), più basso del totale';
  }
  return null;
}

// Serie extra solo per gli esercizi normali (non con EMOM o cluster a totale)
const senzaExtra = (e: { emomSecondi?: number | null; clusterTotale?: number | null }) => e.emomSecondi != null || e.clusterTotale != null;

// Più di 20 serie solo per i giri di un EMOM: messaggio d'errore, oppure null se va tutto bene.
function troppeSerie(esercizi: { serieTarget?: number; emomSecondi?: number | null }[]): string | null {
  const sbagliato = esercizi.find((e) => e.serieTarget !== undefined && e.emomSecondi == null && e.serieTarget > MAX_SERIE);
  return sbagliato ? 'Massimo 20 serie per esercizio (fino a 60 giri solo con l’EMOM)' : null; // testo fisso: serve alla traduzione
}

// Ogni lettura di una scheda porta con sé gli esercizi ATTIVI (non archiviati)
// e le loro serie extra, sempre nello stesso ordine.
const conEsercizi = {
  esercizi: {
    where: { archiviatoIl: null },
    // Nell'ordine scelto dal trainer (trascinando gli esercizi); a parità, quello di inserimento.
    orderBy: [{ ordine: 'asc' as const }, { id: 'asc' as const }],
    include: { serieExtra: { orderBy: { ordine: 'asc' as const } } },
  },
};

// Da [{reps, recuperoSecondi, nota}] al formato che Prisma vuole per crearle,
// con l'ordine esplicito (0, 1, 2…) e la nota vuota salvata come null.
function datiSerieExtra(extra: SerieExtraInput[]) {
  return extra.map((s, i) => ({
    ordine: i,
    reps: s.reps,
    ...tecnica(s.reps, s.repsMax, s.piuMax, s.rpSecondi, s.cluster),
    recuperoSecondi: s.recuperoSecondi,
    nota: s.nota || null,
  }));
}

const schedaSchema = z.object({
  nome: z.string().trim().min(1, 'Il nome della scheda non può essere vuoto').max(100),
  clienteId: z.number().int().optional(), // il trainer lo indica sempre; chi si allena da solo no (è sé stesso)
  esercizi: z.array(esercizioSchema).min(1, 'Serve almeno un esercizio'),
});

// true solo se clienteId è un CLIENTE seguito da questo trainer.
async function eUnSuoCliente(trainerId: number, clienteId: number) {
  return (await clienteDelTrainer(trainerId, clienteId)) !== null;
}

const trainerDi = (req: any) => req.userId as number;

// Schede che chi fa la richiesta può gestire (vedi proprieta.ts). Se nessuna, risponde 403.
async function gestibiliORifiuta(req: any, res: any): Promise<Prisma.SchedaWhereInput | null> {
  const filtro = await schedeGestibili(req);
  if (!filtro) res.status(403).json({ errore: 'Le tue schede le prepara il tuo trainer' });
  return filtro;
}

// Ordine delle schede attive di un cliente: prima quelle messe in fila dal trainer con le frecce,
// poi quelle mai riordinate dalla più vecchia. Uguale per il trainer e per il cliente.
const ORDINE_SCHEDE = [{ ordine: { sort: 'asc' as const, nulls: 'last' as const } }, { id: 'asc' as const }];

// Una scheda nuova (o ripristinata) va in fondo: se le altre del cliente sono già state riordinate
// prende la posizione dopo l'ultima, altrimenti resta senza posizione (vale l'ordine di creazione).
async function ordineInFondo(clienteId: number, trainerId: number | null, personale: boolean) {
  const { _max } = await prisma.scheda.aggregate({
    where: { clienteId, trainerId, personale, archiviataIl: null },
    _max: { ordine: true },
  });
  return _max.ordine === null ? null : _max.ordine + 1;
}

// Crea una scheda:
// - il TRAINER la prepara per un suo cliente;
// - il CLIENTE che si allena da solo se la crea per sé (per ora senza limiti: l'app avvisa soltanto
//   che in futuro, dalla quarta in poi, servirà Liftio Pro).
router.post('/schede', autentica, async (req, res) => {
  const risultato = schedaSchema.safeParse(req.body);
  if (!risultato.success) {
    res.status(400).json({ errori: risultato.error.issues });
    return;
  }
  const { nome } = risultato.data;
  const esercizi = senzaCollegamentoFinale(risultato.data.esercizi);
  const erroreSerie = troppeSerie(esercizi) ?? erroreClusterTotale(esercizi);
  if (erroreSerie) {
    res.status(400).json({ errore: erroreSerie });
    return;
  }
  const userId = trainerDi(req);

  let autore: { clienteId: number; trainerId: number | null; personale: boolean };
  if ((req as any).ruolo === 'TRAINER') {
    // Verifica che il clienteId passato sia davvero un CLIENTE di questo trainer.
    const clienteId = risultato.data.clienteId;
    if (clienteId === undefined || !(await eUnSuoCliente(userId, clienteId))) {
      res.status(400).json({ errore: 'Cliente non valido: controlla l’ID del cliente' });
      return;
    }
    autore = { clienteId, trainerId: userId, personale: false };
  } else {
    if (!(await eAutonomo(userId))) {
      res.status(403).json({ errore: 'Le tue schede le prepara il tuo trainer' });
      return;
    }
    // Solo un tetto di sicurezza sulle schede attive (non è il limite "Pro", che per ora è solo un avviso).
    if ((await prisma.scheda.count({ where: { ...schedePersonali(userId), archiviataIl: null } })) >= MASSIMO_SCHEDE_PERSONALI) {
      res.status(400).json({ errore: 'Hai già 30 schede attive: archiviane qualcuna per crearne altre' });
      return;
    }
    autore = { clienteId: userId, trainerId: null, personale: true };
  }

  const scheda = await prisma.scheda.create({
    data: {
      nome,
      ...autore,
      ordine: await ordineInFondo(autore.clienteId, autore.trainerId, autore.personale),
      // Creazione annidata su tre livelli: scheda → esercizi → serie extra, in un colpo solo.
      esercizi: {
        create: esercizi.map(({ serieExtra, ...es }, ordine) => ({
          ...es,
          ordine,
          ...tecnicaEsercizio(es),
          serieExtra: { create: datiSerieExtra(senzaExtra(es) ? [] : extraPer(es.aTempo, serieExtra)) },
        })),
      },
    },
    include: conEsercizi,
  });

  res.status(201).json(scheda);
});

// Elenco schede ATTIVE. Il CLIENTE vede le proprie: quelle del suo trainer attuale oppure,
// se si allena da solo, quelle che si è creato (le altre restano salvate, "in pausa").
// Il TRAINER vede quelle che ha preparato per i SUOI clienti (o per uno solo con ?clienteId=3).
// Con ?archiviate=1 si vede l'archivio (trainer e chi si allena da solo).
router.get('/schede', autentica, async (req, res) => {
  const userId = (req as any).userId as number;
  const ruolo = (req as any).ruolo as string;
  const archiviate = req.query.archiviate === '1';

  if (ruolo === 'CLIENTE') {
    const io = await prisma.user.findUnique({ where: { id: userId }, select: { trainerId: true } });
    if (archiviate && io?.trainerId) {
      res.json([]); // l'archivio delle schede del trainer lo gestisce il trainer
      return;
    }
    const schede = await prisma.scheda.findMany({
      where: {
        clienteId: userId,
        ...(io?.trainerId ? { trainerId: io.trainerId, personale: false } : { personale: true }),
        archiviataIl: archiviate ? { not: null } : null,
      },
      orderBy: archiviate ? { archiviataIl: 'desc' } : ORDINE_SCHEDE,
      include: conEsercizi,
    });
    res.json(archiviate ? await Promise.all(schede.map(async (s) => ({ ...s, haStorico: await haStorico(s.id) }))) : schede);
    return;
  }

  const clienteIdQuery = leggiIdFacoltativo(req.query.clienteId, res);
  if (clienteIdQuery === null) return;

  const schede = await prisma.scheda.findMany({
    where: {
      ...schedeDelTrainer(userId),
      ...(clienteIdQuery ? { clienteId: clienteIdQuery } : {}),
      archiviataIl: archiviate ? { not: null } : null,
    },
    // Trainer: nello stesso ordine in cui le vede il cliente, così le frecce spostano proprio quello.
    orderBy: archiviate ? { archiviataIl: 'desc' } : ORDINE_SCHEDE,
    include: conEsercizi,
  });

  if (!archiviate) {
    res.json(schede);
    return;
  }

  // Per l'archivio diciamo anche se la scheda ha storico (serie o allenamenti conclusi):
  // serve al frontend per sapere se l'eliminazione definitiva è possibile.
  const conStorico = await Promise.all(
    schede.map(async (s) => ({ ...s, haStorico: await haStorico(s.id) }))
  );
  res.json(conStorico);
});

// true se la scheda ha anche una sola serie registrata (in qualsiasi esercizio,
// archiviati compresi) o un allenamento concluso.
async function haStorico(schedaId: number): Promise<boolean> {
  const [serie, sessioni] = await Promise.all([
    prisma.registroAllenamento.count({ where: { esercizio: { schedaId } } }),
    prisma.sessioneAllenamento.count({ where: { schedaId } }),
  ]);
  return serie > 0 || sessioni > 0;
}

// In modifica, un esercizio può avere un id (esiste già) oppure no (appena aggiunto).
const esercizioModificaSchema = esercizioSchema.extend({
  id: z.number().int().optional(),
});

const modificaSchedaSchema = z.object({
  nome: z.string().trim().min(1, 'Il nome della scheda non può essere vuoto').max(100),
  clienteId: z.number().int().optional(),
  // Se assente, la PUT fa solo la rinomina (compatibile con l'uso precedente).
  esercizi: z.array(esercizioModificaSchema).min(1, 'Serve almeno un esercizio').optional(),
});

// Modifica completa di una scheda: nome, cliente assegnato (solo il trainer) ed elenco esercizi.
// Il trainer mette in fila le schede attive di un suo cliente (frecce su e giù):
// manda tutti gli id nell'ordine nuovo. Si cambia solo la posizione, nient'altro.
const ordineSchema = z.object({
  clienteId: z.number().int(),
  ids: z.array(z.number().int()).min(1).max(100),
});

router.put('/schede/ordine', autentica, async (req, res) => {
  if ((req as any).ruolo !== 'TRAINER') {
    res.status(403).json({ errore: 'Solo il trainer può cambiare l’ordine delle schede' });
    return;
  }
  const risultato = ordineSchema.safeParse(req.body);
  if (!risultato.success) {
    res.status(400).json({ errori: risultato.error.issues });
    return;
  }
  const { clienteId, ids } = risultato.data;
  const trainerId = trainerDi(req);
  if (!(await eUnSuoCliente(trainerId, clienteId))) {
    res.status(400).json({ errore: 'Cliente non valido: controlla l’ID del cliente' });
    return;
  }
  const attive = await prisma.scheda.findMany({
    where: { clienteId, trainerId, personale: false, archiviataIl: null },
    select: { id: true },
  });
  // Devono esserci tutte e sole le schede attive del cliente, una volta ciascuna:
  // se nel frattempo ne è stata creata o archiviata una, l'app ricarica e riprova.
  const attese = new Set(attive.map((s) => s.id));
  if (ids.length !== attese.size || new Set(ids).size !== ids.length || ids.some((id) => !attese.has(id))) {
    res.status(409).json({ errore: 'Le schede sono cambiate nel frattempo: ricarica la pagina e riprova' });
    return;
  }
  await prisma.$transaction(ids.map((id, ordine) => prisma.scheda.update({ where: { id }, data: { ordine } })));
  res.status(204).send();
});

router.put('/schede/:id', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const risultato = modificaSchedaSchema.safeParse(req.body);
  if (!risultato.success) {
    res.status(400).json({ errori: risultato.error.issues });
    return;
  }
  const { nome } = risultato.data;
  // Solo il trainer sposta una scheda a un altro cliente; chi si allena da solo non ha nessuno a cui darla.
  const clienteId = (req as any).ruolo === 'TRAINER' ? risultato.data.clienteId : undefined;
  const esercizi = risultato.data.esercizi && senzaCollegamentoFinale(risultato.data.esercizi);
  const erroreSerie = esercizi ? (troppeSerie(esercizi) ?? erroreClusterTotale(esercizi)) : null;
  if (erroreSerie) {
    res.status(400).json({ errore: erroreSerie });
    return;
  }
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;

  const esistente = await prisma.scheda.findFirst({
    where: { id, ...gestibili },
    include: { esercizi: { where: { archiviatoIl: null } } },
  });
  if (!esistente) {
    res.status(404).json({ errore: 'Scheda non trovata' });
    return;
  }
  if (esistente.archiviataIl) {
    res.status(400).json({ errore: 'La scheda è archiviata: ripristinala prima di modificarla' });
    return;
  }

  if (clienteId !== undefined && !(await eUnSuoCliente(trainerDi(req), clienteId))) {
    res.status(400).json({ errore: 'Cliente non valido: controlla l’ID del cliente' });
    return;
  }

  // Spostare a un altro cliente una scheda che ha già storico porterebbe con sé le serie
  // e le note del primo cliente (che perderebbe l'accesso ai suoi dati). Lo impediamo:
  // per l'altro cliente si crea una scheda nuova.
  if (clienteId !== undefined && clienteId !== esistente.clienteId && (await haStorico(id))) {
    res.status(409).json({
      errore: 'Questa scheda ha già allenamenti registrati: non si può assegnare a un altro cliente. Creane una nuova per lui.',
    });
    return;
  }

  // Gli id mandati dal client devono appartenere a QUESTA scheda (ed essere attivi):
  // altrimenti si potrebbe "rubare" e modificare l'esercizio di un'altra scheda.
  const idEsistenti = new Set<number>(esistente.esercizi.map((e) => e.id));
  if (esercizi?.some((e) => e.id !== undefined && !idEsistenti.has(e.id))) {
    res.status(400).json({ errore: 'Esercizio non appartenente a questa scheda' });
    return;
  }

  // Transazione: o vanno a buon fine tutte le operazioni, o nessuna.
  // Evita schede "a metà" se qualcosa fallisce in mezzo.
  const scheda = await prisma.$transaction(async (tx) => {
    await tx.scheda.update({ where: { id }, data: { nome, clienteId } });

    if (esercizi) {
      const idMantenuti = new Set<number>(
        esercizi.flatMap((e) => (e.id !== undefined ? [e.id] : []))
      );

      // 1) Esercizi tolti dal trainer: ARCHIVIATI, non cancellati.
      //    Escono dalla scheda, ma le serie registrate dal cliente restano nel database.
      const daArchiviare = [...idEsistenti].filter((eid) => !idMantenuti.has(eid));
      if (daArchiviare.length > 0) {
        await tx.esercizio.updateMany({
          where: { id: { in: daArchiviare } },
          data: { archiviatoIl: new Date() },
        });
      }

      for (const [ordine, { id: esercizioId, serieExtra: extraMandate, ...dati }] of esercizi.entries()) {
        const serieExtra = senzaExtra(dati) ? [] : extraPer(dati.aTempo, extraMandate); // EMOM e cluster a totale non hanno serie extra
        // Campi opzionali svuotati → null, altrimenti Prisma lascerebbe il vecchio valore.
        // L'ordine è la posizione nell'elenco mandato: così si salva anche il riordino.
        const campi = {
          ...dati,
          ordine,
          ...tecnicaEsercizio(dati),
          videoUrl: dati.videoUrl ?? null,
          descrizione: dati.descrizione ?? null,
        };
        if (esercizioId !== undefined) {
          // 2) Esercizi mantenuti: aggiornati sul posto → lo storico del cliente resta intatto.
          //    Le serie extra invece si sostituiscono in blocco: non hanno storico collegato,
          //    quindi cancellarle e ricrearle è la strada più semplice e sicura.
          await tx.esercizio.update({
            where: { id: esercizioId },
            data: { ...campi, serieExtra: { deleteMany: {}, create: datiSerieExtra(serieExtra) } },
          });
        } else {
          // 3) Esercizi nuovi: creati insieme alle loro serie extra.
          await tx.esercizio.create({
            data: { ...campi, schedaId: id, serieExtra: { create: datiSerieExtra(serieExtra) } },
          });
        }
      }
    }

    return tx.scheda.findUnique({ where: { id }, include: conEsercizi });
  });

  res.json(scheda);
});

// ---------- Archiviazione: al posto della cancellazione ----------

// "Archivia": la scheda sparisce dalle viste (anche da quella del cliente),
// ma resta nel database con esercizi, serie registrate e allenamenti conclusi.
router.post('/schede/:id/archivia', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;
  const { count } = await prisma.scheda.updateMany({
    where: { id, archiviataIl: null, ...gestibili },
    data: { archiviataIl: new Date() },
  });
  if (count === 0) {
    res.status(404).json({ errore: 'Scheda non trovata o già archiviata' });
    return;
  }
  res.status(204).send();
});

router.post('/schede/:id/ripristina', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;
  const scheda = await prisma.scheda.findFirst({ where: { id, archiviataIl: { not: null }, ...gestibili } });
  const { count } = scheda
    ? await prisma.scheda.updateMany({
        where: { id, archiviataIl: { not: null }, ...gestibili },
        // Torna in fondo all'elenco del cliente
        data: { archiviataIl: null, ordine: await ordineInFondo(scheda.clienteId, scheda.trainerId, scheda.personale) },
      })
    : { count: 0 };
  if (count === 0) {
    res.status(404).json({ errore: 'Scheda non trovata o non archiviata' });
    return;
  }
  res.status(204).send();
});

// Eliminazione DEFINITIVA: solo per schede già archiviate e SENZA storico
// (es. una scheda creata per sbaglio). Se il cliente ha registrato anche una sola
// serie, la scheda non si può eliminare: resta in archivio per sempre.
// Anche se questo controllo avesse un bug, il database stesso rifiuterebbe
// (onDelete: Restrict su serie e allenamenti conclusi).
router.delete('/schede/:id', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;
  const scheda = await prisma.scheda.findFirst({ where: { id, ...gestibili } });
  if (!scheda) {
    res.status(404).json({ errore: 'Scheda non trovata' });
    return;
  }
  if (!scheda.archiviataIl) {
    res.status(400).json({ errore: 'Archivia la scheda prima di eliminarla definitivamente' });
    return;
  }
  if (await haStorico(id)) {
    res.status(409).json({
      errore: 'Questa scheda ha allenamenti registrati: per proteggere i dati del cliente resta in archivio',
    });
    return;
  }
  await prisma.scheda.delete({ where: { id } }); // cascade su esercizi e serie extra (senza storico)
  res.status(204).send();
});

// ---------- Singolo esercizio ----------

// Per la modifica singola tutto è facoltativo: quello che non mandi resta com'è.
// Attenzione: con zod 4 .partial() applicherebbe comunque i .default() (es. piuMax → false),
// quindi i campi con un default vanno ridichiarati qui senza default.
const modificaEsercizioSchema = esercizioSchema.partial().extend({
  repsMax: repsMaxBase.optional(),
  piuMax: piuMaxBase.optional(),
  rpSecondi: rpBase.optional(),
  cluster: clusterBase.optional(),
  emomSecondi: emomBase.optional(),
  clusterTotale: clusterTotaleBase.optional(),
  aTempo: z.boolean().optional(),
  serieExtra: z.array(serieExtraSchema).max(10).optional(),
  collegamento: z.enum(['SUPERSET', 'JUMPSET']).nullable().optional(),
});

// Modifica un singolo esercizio (es. solo il recupero, senza toccare il resto della scheda).
router.put('/esercizi/:id', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;
  const risultato = modificaEsercizioSchema.safeParse(req.body);
  if (!risultato.success) {
    res.status(400).json({ errori: risultato.error.issues });
    return;
  }
  const { serieExtra, ...campi } = risultato.data;

  const esistente = await prisma.esercizio.findFirst({ where: { id, archiviatoIl: null, scheda: gestibili } });
  if (!esistente) {
    res.status(404).json({ errore: 'Esercizio non trovato' });
    return;
  }

  const min = campi.repsTarget !== undefined ? campi.repsTarget : esistente.repsTarget;
  const max = campi.repsMax !== undefined ? campi.repsMax : esistente.repsMax;
  const piuMax = campi.piuMax !== undefined ? campi.piuMax : esistente.piuMax;
  const rpSecondi = campi.rpSecondi !== undefined ? campi.rpSecondi : esistente.rpSecondi;
  const cluster = campi.cluster !== undefined ? campi.cluster : esistente.cluster;
  const emomSecondi = campi.emomSecondi !== undefined ? campi.emomSecondi : esistente.emomSecondi;
  const clusterTotale = campi.clusterTotale !== undefined ? campi.clusterTotale : esistente.clusterTotale;
  const aTempo = campi.aTempo !== undefined ? campi.aTempo : esistente.aTempo;
  const erroreSerie =
    troppeSerie([{ serieTarget: campi.serieTarget ?? esistente.serieTarget, emomSecondi }]) ?? erroreClusterTotale([{ repsTarget: min, emomSecondi, clusterTotale, aTempo }]);
  if (erroreSerie) {
    res.status(400).json({ errore: erroreSerie });
    return;
  }
  // Con l'EMOM le serie extra si tolgono (anche quelle che c'erano).
  const extra = senzaExtra({ emomSecondi, clusterTotale }) ? [] : serieExtra && extraPer(aTempo, serieExtra);

  const esercizio = await prisma.esercizio.update({
    where: { id },
    data: {
      ...campi,
      ...tecnicaEsercizio({ repsTarget: min, repsMax: max, piuMax, rpSecondi, cluster, emomSecondi, clusterTotale, aTempo }),
      ...(extra ? { serieExtra: { deleteMany: {}, create: datiSerieExtra(extra) } } : {}),
    },
    include: { serieExtra: { orderBy: { ordine: 'asc' } } },
  });
  res.json(esercizio);
});

// Storico completo di una scheda per il trainer: tutti gli esercizi (anche quelli tolti,
// se hanno serie registrate) con tutte le serie del cliente, dalla più vecchia.
// Serve per i grafici "per esercizio" e per il dettaglio "per allenamento" (raggruppando per giorno).
router.get('/schede/:id/storico', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;
  const scheda = await prisma.scheda.findFirst({
    where: { id, ...gestibili },
    select: { id: true, nome: true, clienteId: true, archiviataIl: true, creataIl: true, cliente: { select: { nome: true } } },
  });
  if (!scheda) {
    res.status(404).json({ errore: 'Scheda non trovata' });
    return;
  }
  const esercizi = await prisma.esercizio.findMany({
    where: {
      schedaId: id,
      // attivi sempre; quelli tolti solo se hanno serie (altrimenti non c'è niente da mostrare)
      OR: [{ archiviatoIl: null }, { registri: { some: {} } }],
    },
    orderBy: [{ ordine: 'asc' }, { id: 'asc' }],
    include: {
      serieExtra: { orderBy: { ordine: 'asc' } },
      registri: {
        // solo le serie del proprietario della scheda
        where: { clienteId: scheda.clienteId },
        orderBy: { data: 'asc' },
        select: { id: true, pesoUsato: true, repsFatte: true, nota: true, data: true, esercizioId: true, clienteId: true },
      },
    },
  });
  res.json({ ...scheda, esercizi });
});

// Esercizi tolti da una scheda (archiviati): il trainer li vede nella modifica
// della scheda e può rimetterli, con tutto lo storico del cliente ancora collegato.
router.get('/schede/:id/esercizi-archiviati', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;
  const esercizi = await prisma.esercizio.findMany({
    where: { schedaId: id, archiviatoIl: { not: null }, scheda: gestibili },
    orderBy: { archiviatoIl: 'desc' },
    include: { serieExtra: { orderBy: { ordine: 'asc' } }, _count: { select: { registri: true } } },
  });
  res.json(esercizi);
});

router.post('/esercizi/:id/ripristina', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;
  // Solo se la scheda è attiva: in una scheda archiviata si ripristina prima la scheda.
  const esercizio = await prisma.esercizio.findFirst({
    where: { id, archiviatoIl: { not: null }, scheda: { archiviataIl: null, ...gestibili } },
    select: { schedaId: true },
  });
  if (!esercizio) {
    res.status(404).json({ errore: 'Esercizio non trovato, non archiviato, o scheda archiviata' });
    return;
  }
  // Torna in fondo alla scheda, come lo mostra il form del trainer.
  const ultimo = await prisma.esercizio.aggregate({
    where: { schedaId: esercizio.schedaId, archiviatoIl: null },
    _max: { ordine: true },
  });
  await prisma.esercizio.update({
    where: { id },
    data: { archiviatoIl: null, ordine: (ultimo._max.ordine ?? -1) + 1 },
  });
  res.status(204).send();
});

// "Elimina" un esercizio = archiviarlo: esce dalla scheda, lo storico resta.
router.delete('/esercizi/:id', autentica, async (req, res) => {
  const id = leggiId(req.params.id, res);
  if (id === null) return;
  const gestibili = await gestibiliORifiuta(req, res);
  if (!gestibili) return;
  const { count } = await prisma.esercizio.updateMany({
    where: { id, archiviatoIl: null, scheda: gestibili },
    data: { archiviatoIl: new Date() },
  });
  if (count === 0) {
    res.status(404).json({ errore: 'Esercizio non trovato' });
    return;
  }
  res.status(204).send();
});

export default router;
