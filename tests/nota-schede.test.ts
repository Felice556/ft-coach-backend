// Nota del trainer in cima alla sezione Schede: la scrive il trainer, la vedono lui e il cliente.
import { beforeEach, describe, expect, it } from 'vitest';
import { altroTrainerConCliente, api, auth, token, utentiDiPartenza } from './aiuti';

let tF: string, tA: string;
let ids: Awaited<ReturnType<typeof utentiDiPartenza>>;

beforeEach(async () => {
  ids = await utentiDiPartenza();
  [tF, tA] = await Promise.all(['felice@test.com', 'alessio@test.com'].map((e) => token(e)));
});

const scrivi = (t: string, id: number, testo: unknown) => api().put(`/clienti/${id}/nota-schede`).set(auth(t)).send({ testo });
const delTrainer = async () => (await api().get('/clienti').set(auth(tF))).body.find((c: any) => c.id === ids.alessio.id);

describe('Nota sulle schede', () => {
  it('il trainer la scrive, la vedono lui e il cliente; vuota la cancella', async () => {
    const r = await scrivi(tF, ids.alessio.id, '  Schede valide fino al 17/01  ');
    expect(r.status).toBe(200);
    expect(r.body.notaSchede).toBe('Schede valide fino al 17/01');
    expect((await delTrainer()).notaSchede).toBe('Schede valide fino al 17/01');
    const me = (await api().get('/me').set(auth(tA))).body;
    expect(me.notaSchede).toBe('Schede valide fino al 17/01');
    expect(me.notaSchedeIl).toBeTruthy();
    // l'altra cliente non la vede
    const tG = await token('giulia@test.com');
    expect((await api().get('/me').set(auth(tG))).body.notaSchede).toBeNull();

    expect((await scrivi(tF, ids.alessio.id, '   ')).body.notaSchede).toBeNull();
    expect((await api().get('/me').set(auth(tA))).body.notaSchede).toBeNull();
  });

  it('rifiuta testi troppo lunghi, il cliente stesso e i clienti di altri trainer', async () => {
    expect((await scrivi(tF, ids.alessio.id, 'x'.repeat(501))).status).toBe(400);
    expect((await scrivi(tF, ids.alessio.id, 42)).status).toBe(400);
    expect((await scrivi(tA, ids.alessio.id, 'ciao')).status).toBe(403);
    const { paolo } = await altroTrainerConCliente();
    expect((await scrivi(tF, paolo.id, 'ciao')).status).toBe(404);
    const tM = await token('marta@test.com');
    expect((await scrivi(tM, ids.alessio.id, 'ciao')).status).toBe(404);
  });

  it('se il cliente lascia il trainer la nota sparisce', async () => {
    await scrivi(tF, ids.alessio.id, 'Schede valide fino al 17/01');
    expect((await api().delete('/me/trainer').set(auth(tA)).send({ password: 'password123' })).status).toBe(200);
    expect((await api().get('/me').set(auth(tA))).body.notaSchede).toBeNull();
  });
});
