import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '~/lib/db/client';
import { invitation, seatingSeat, sendLog, type Invitation } from '~/lib/db/schema';
import { hasTestDb, resetTestDb } from '~/lib/db/test-db';
import {
  computeKpis,
  createInvitation,
  getAdminInvitation,
  updateInvitation,
} from '../admin/invitations.service';
import { logManualSend, queueBulk } from '../messaging/send.service';
import { submitResponse } from '../rsvp/rsvp.service';
import {
  addManualGuest,
  deleteManualGuest,
  manualGuestBody,
  NotManualError,
  SameNameConfirmedError,
  SameNamePendingError,
} from './manual-guest.service';
import { createPlan, getPlan, planPeople, savePlan } from './seating.service';

const input = (v: Record<string, unknown>) => manualGuestBody.parse(v);
const flat = async () => (await planPeople(getDb())).flatMap((f) => f.people);

describe.skipIf(!hasTestDb)('personnes ajoutées à la main depuis le plan de table (base réelle)', () => {
  let pending: Invitation;
  beforeAll(async () => {
    await resetTestDb();
    pending = await createInvitation(getDb(), {
      first: 'Josiane',
      last: 'Técher',
      email: 'josiane@example.re',
      phone: undefined,
      displayName: 'Famille Técher',
      maxSeats: 2,
    });
    const confirmed = await createInvitation(getDb(), {
      first: 'Paul',
      last: 'Hoarau',
      email: 'paul@example.re',
      phone: undefined,
      displayName: 'Famille Hoarau',
      maxSeats: 2,
    });
    await submitResponse(getDb(), confirmed.token, [
      { first: 'Paul', last: 'Hoarau', note: '' },
      { first: 'Mamie', last: 'Hoarau', note: '' },
      ...Array.from({ length: 4 }, () => null),
    ]);
  });
  afterAll(() => closeDb());

  it('ajoute une personne seule, confirmée, comptée dans les couverts, avec le ✎', async () => {
    const before = await computeKpis(getDb());
    const id = await addManualGuest(getDb(), input({ first: 'Lucienne', last: 'Grondin', note: 'sans sel' }));
    const after = await computeKpis(getDb());
    expect(after.seats).toBe(before.seats + 1);
    expect(after.yes).toBe(before.yes + 1);
    const p = (await flat()).find((x) => x.id === id);
    expect(p).toMatchObject({ first: 'Lucienne', last: 'Grondin', note: 'sans sel', byHand: true });
  });

  it('accepte une personne sans nom ni contact', async () => {
    const id = await addManualGuest(getDb(), input({ first: 'Tonton' }));
    expect((await flat()).some((x) => x.id === id && x.byHand)).toBe(true);
  });

  it('propose de confirmer l’invitation existante d’une personne qui n’a pas répondu', async () => {
    const err = await addManualGuest(getDb(), input({ first: 'josiane', last: 'TECHER' })).catch((e) => e);
    expect(err).toBeInstanceOf(SameNamePendingError);
    expect((err as SameNamePendingError).existing.invitationId).toBe(pending.id);

    const id = await addManualGuest(
      getDb(),
      input({ first: 'Josiane', last: 'Técher', useInvitation: pending.id }),
    );
    const [inv] = await getDb().select().from(invitation).where(eq(invitation.id, pending.id));
    expect(inv).toMatchObject({ status: 'submitted', addedByHand: true, email: 'josiane@example.re' });
    expect((await flat()).find((x) => x.id === id)?.byHand).toBe(true);
  });

  it('signale une personne déjà confirmée, et crée quand même si on le demande (homonyme)', async () => {
    await expect(addManualGuest(getDb(), input({ first: 'Mamie', last: 'Hoarau' }))).rejects.toBeInstanceOf(
      SameNameConfirmedError,
    );
    const id = await addManualGuest(getDb(), input({ first: 'Mamie', last: 'Hoarau', confirmName: true }));
    expect((await flat()).filter((x) => x.first === 'Mamie')).toHaveLength(2);
    await deleteManualGuest(getDb(), id);
  });

  it('le ✎ disparaît une fois le faire-part envoyé, et la suppression n’est plus possible', async () => {
    const id = await addManualGuest(getDb(), input({ first: 'Gisèle', last: 'Payet', phone: '0692112233' }));
    const inv = (await planPeople(getDb())).find((f) => f.people.some((p) => p.id === id))!;
    // la fiche reste modifiable sans contact obligatoire
    const admin = await getAdminInvitation(getDb(), inv.key, 'http://x');
    expect(admin?.byHand).toBe(true);
    // déjà « confirmée » mais jamais envoyée : l'envoi est le faire-part, pas une relance
    await queueBulk(getDb(), [inv.key], 'whatsapp');
    const [log] = await getDb().select().from(sendLog).where(eq(sendLog.invitationId, inv.key));
    expect(log?.purpose).toBe('invitation');
    await updateInvitation(getDb(), inv.key, { phone: null, expectedUpdatedAt: admin!.updatedAt });
    await logManualSend(getDb(), inv.key, 'sms');
    expect((await flat()).find((x) => x.id === id)?.byHand).toBe(false);
    await expect(deleteManualGuest(getDb(), id)).rejects.toBeInstanceOf(NotManualError);
  });

  it('supprime la personne : chaise libérée sans alerte, couverts en moins', async () => {
    const id = await addManualGuest(getDb(), input({ first: 'Marcel', last: 'Rivière' }));
    const planId = await createPlan(getDb(), 'Plan test', null, true);
    const plan = await getPlan(getDb(), planId);
    const tableId = '00000000-0000-4000-8000-000000000001';
    await savePlan(getDb(), planId, {
      expectedUpdatedAt: plan!.updatedAt,
      tables: [{ id: tableId, name: 'Table 1', shape: 'round', n: 8, x: 200, y: 200 }],
      assign: { [`${tableId}:0`]: id },
    });
    const before = await computeKpis(getDb());
    await deleteManualGuest(getDb(), id);
    expect((await computeKpis(getDb())).seats).toBe(before.seats - 1);
    expect(await getDb().select().from(seatingSeat).where(eq(seatingSeat.planId, planId))).toHaveLength(0);
    expect((await getPlan(getDb(), planId))!.warnings).toHaveLength(0);
    expect((await flat()).some((x) => x.id === id)).toBe(false);
  });

  it('refuse un email ou un téléphone invalide', () => {
    expect(manualGuestBody.safeParse({ first: 'A', email: 'pas-un-email' }).success).toBe(false);
    expect(manualGuestBody.safeParse({ first: 'A', phone: '12' }).success).toBe(false);
    expect(manualGuestBody.safeParse({ first: '' }).success).toBe(false);
  });
});
