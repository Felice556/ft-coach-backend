// Ordine delle schede: il trainer le sposta con le frecce e il cliente le vede in quell'ordine.
import { beforeEach, describe, expect, it } from 'vitest';
import { altroTrainerConCliente, api, auth, schedaDiProva, token, utentiDiPartenza } from './aiuti';

let tF: string, tA: string;
let ids: Awaited<ReturnType<typeof utentiDiPartenza>>;

beforeEach(async () => {
  ids = await utentiDiPartenza();
  [tF, tA] = await Promise.all(['felice@test.com', 'alessio@test.com'].map((e) => token(e)));
});

const crea = async (nome: string, clienteId = ids.alessio.id) =>
  (await api().post('/schede').set(auth(tF)).send({ ...schedaDiProva(clienteId), nome })).body;
const nomiCliente = async () => (await api().get('/schede').set(auth(tA))).body.map((s: any) => s.nome);
const nomiTrainer = async () =>
  (await api().get(`/schede?clienteId=${ids.alessio.id}`).set(auth(tF))).body.map((s: any) => s.nome);

describe('Ordine delle schede', () => {
  it('senza riordino valgono l’ordine di creazione, uguale per trainer e cliente', async () => {
    for (const n of ['Giorno C', 'Giorno A', 'Giorno B']) await crea(n);
    expect(await nomiCliente()).toEqual(['Giorno C', 'Giorno A', 'Giorno B']);
    expect(await nomiTrainer()).toEqual(['Giorno C', 'Giorno A', 'Giorno B']);
  });

  it('il trainer cambia l’ordine e il cliente le vede così; le schede nuove e ripristinate vanno in fondo', async () => {
    const [c, a, b] = [await crea('Giorno C'), await crea('Giorno A'), await crea('Giorno B')];
    const r = await api().put('/schede/ordine').set(auth(tF)).send({ clienteId: ids.alessio.id, ids: [a.id, b.id, c.id] });
    expect(r.status).toBe(204);
    expect(await nomiCliente()).toEqual(['Giorno A', 'Giorno B', 'Giorno C']);
    expect(await nomiTrainer()).toEqual(['Giorno A', 'Giorno B', 'Giorno C']);

    await crea('Giorno D');
    expect(await nomiCliente()).toEqual(['Giorno A', 'Giorno B', 'Giorno C', 'Giorno D']);

    expect((await api().post(`/schede/${a.id}/archivia`).set(auth(tF))).status).toBe(204);
    expect(await nomiCliente()).toEqual(['Giorno B', 'Giorno C', 'Giorno D']);
    expect((await api().post(`/schede/${a.id}/ripristina`).set(auth(tF))).status).toBe(204);
    expect(await nomiCliente()).toEqual(['Giorno B', 'Giorno C', 'Giorno D', 'Giorno A']);
  });

  it('il riordino non tocca esercizi né storico', async () => {
    const [x, y] = [await crea('X'), await crea('Y')];
    const es = x.esercizi[0];
    expect((await api().post('/registro').set(auth(tA)).send({ esercizioId: es.id, pesoUsato: 50, repsFatte: 8 })).status).toBe(201);
    await api().put('/schede/ordine').set(auth(tF)).send({ clienteId: ids.alessio.id, ids: [y.id, x.id] });
    const storico = (await api().get(`/schede/${x.id}/storico`).set(auth(tF))).body;
    expect(storico.esercizi.map((e: any) => e.id)).toEqual(x.esercizi.map((e: any) => e.id));
    expect(storico.esercizi[0].registri).toHaveLength(1);
  });

  it('rifiuta elenchi incompleti, doppi o con schede di altri, e chi non è il suo trainer', async () => {
    const [x, y] = [await crea('X'), await crea('Y')];
    const g = await crea('Di Giulia', ids.giulia.id);
    const manda = (t: string, body: any) => api().put('/schede/ordine').set(auth(t)).send(body);
    expect((await manda(tF, { clienteId: ids.alessio.id, ids: [x.id] })).status).toBe(409);
    expect((await manda(tF, { clienteId: ids.alessio.id, ids: [x.id, x.id] })).status).toBe(409);
    expect((await manda(tF, { clienteId: ids.alessio.id, ids: [x.id, g.id] })).status).toBe(409);
    expect((await manda(tF, { clienteId: ids.alessio.id, ids: [y.id, x.id, g.id] })).status).toBe(409);
    expect((await manda(tA, { clienteId: ids.alessio.id, ids: [y.id, x.id] })).status).toBe(403);
    const { paolo } = await altroTrainerConCliente();
    const tM = await token('marta@test.com');
    expect((await manda(tM, { clienteId: ids.alessio.id, ids: [y.id, x.id] })).status).toBe(400);
    expect((await manda(tF, { clienteId: paolo.id, ids: [y.id, x.id] })).status).toBe(400);
    expect(await nomiCliente()).toEqual(['X', 'Y']);
  });
});
