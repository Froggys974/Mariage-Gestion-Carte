/**
 * Personnes ajoutées à la main depuis le plan de table : quelqu'un qui ne peut pas répondre lui-même.
 * Chaque personne a sa propre invitation, déjà confirmée (elle compte dans les couverts et le traiteur),
 * marquée « ajoutée à la main » ; le faire-part pourra lui être envoyé plus tard depuis la liste.
 */
import { and, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import { status as statusLabels } from '~/content/fr';
import type { Db, DbOrTx } from '~/lib/db/client';
import { guest, invitation, seatingSeat } from '~/lib/db/schema';
import { normalizePhone } from '~/lib/phone';
import { DuplicateContactError, findByContact, nameKey } from '../admin/invitations.service';
import { generateToken } from '../invitation/token';

const optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);

export const manualGuestBody = z.object({
  first: z.string().trim().min(1).max(80),
  last: z.string().trim().max(80).default(''),
  note: optional(500),
  email: optional(200).transform((v, ctx) => {
    if (!v) return undefined;
    if (!z.email().safeParse(v).success) {
      ctx.addIssue({ code: 'custom', message: 'email' });
      return z.NEVER;
    }
    return v.toLowerCase();
  }),
  phone: optional(40).transform((v, ctx) => {
    if (!v) return undefined;
    const e164 = normalizePhone(v);
    if (!e164) {
      ctx.addIssue({ code: 'custom', message: 'phone' });
      return z.NEVER;
    }
    return e164;
  }),
  /** confirmer cette invitation existante (même nom, pas encore de réponse) au lieu d'en créer une */
  useInvitation: z.uuid().optional(),
  /** créer quand même malgré un homonyme */
  confirmName: z.boolean().optional(),
});
export type ManualGuestInput = z.infer<typeof manualGuestBody>;

/** Même nom qu'une invitation sans réponse : on propose de la confirmer plutôt que d'en créer une 2e. */
export class SameNamePendingError extends Error {
  constructor(readonly existing: { invitationId: string; name: string; family: string; status: string }) {
    super('same_name_pending');
  }
}
/** Même nom qu'une personne déjà confirmée : elle est sûrement déjà dans la liste à placer. */
export class SameNameConfirmedError extends Error {
  constructor(readonly existing: { name: string; family: string }) {
    super('same_name_confirmed');
  }
}
export class NotManualError extends Error {}

async function checkSameName(tx: DbOrTx, first: string, last: string): Promise<void> {
  const key = nameKey(first, last);
  const pending = await tx
    .select()
    .from(invitation)
    .where(and(eq(invitation.kind, 'guest'), ne(invitation.status, 'submitted')));
  const p = pending.find((i) => nameKey(i.contactFirstName, i.contactLastName) === key);
  if (p) {
    throw new SameNamePendingError({
      invitationId: p.id,
      name: `${p.contactFirstName} ${p.contactLastName}`.trim(),
      family: p.displayName,
      status: statusLabels[p.status],
    });
  }
  const confirmed = await tx
    .select({ first: guest.firstName, last: guest.lastName, family: invitation.displayName })
    .from(guest)
    .innerJoin(invitation, eq(invitation.id, guest.invitationId))
    .where(and(eq(invitation.kind, 'guest'), eq(invitation.status, 'submitted')));
  const c = confirmed.find((g) => nameKey(g.first, g.last) === key);
  if (c) throw new SameNameConfirmedError({ name: `${c.first} ${c.last}`.trim(), family: c.family });
}

/** Ajoute (ou confirme) une personne ; renvoie l'id de la personne créée, à placer sur la chaise. */
export async function addManualGuest(db: Db, input: ManualGuestInput): Promise<string> {
  return db.transaction(async (tx) => {
    const now = new Date();
    if (input.useInvitation) {
      const [inv] = await tx
        .select()
        .from(invitation)
        .where(
          and(
            eq(invitation.id, input.useInvitation),
            eq(invitation.kind, 'guest'),
            ne(invitation.status, 'submitted'),
          ),
        )
        .for('update');
      if (!inv) throw new Error('not_found');
      await tx.delete(guest).where(eq(guest.invitationId, inv.id));
      const [g] = await tx
        .insert(guest)
        .values({
          invitationId: inv.id,
          firstName: input.first,
          lastName: input.last,
          notes: input.note ?? null,
          isPrimary: true,
          position: 0,
        })
        .returning({ id: guest.id });
      await tx
        .update(invitation)
        .set({
          status: 'submitted',
          addedByHand: true,
          respondedAt: now,
          email: inv.email ?? input.email ?? null,
          phoneE164: inv.phoneE164 ?? input.phone ?? null,
          updatedAt: now,
        })
        .where(eq(invitation.id, inv.id));
      return g!.id;
    }
    if (!input.confirmName) await checkSameName(tx, input.first, input.last);
    if ((input.email || input.phone) && (await findByContact(tx, input.email, input.phone)))
      throw new DuplicateContactError();
    const [inv] = await tx
      .insert(invitation)
      .values({
        token: generateToken(),
        displayName: `${input.first} ${input.last}`.trim(),
        contactFirstName: input.first,
        contactLastName: input.last,
        email: input.email ?? null,
        phoneE164: input.phone ?? null,
        maxSeats: 1,
        addedByHand: true,
        status: 'submitted',
        respondedAt: now,
      })
      .returning({ id: invitation.id });
    const [g] = await tx
      .insert(guest)
      .values({
        invitationId: inv!.id,
        firstName: input.first,
        lastName: input.last,
        notes: input.note ?? null,
        isPrimary: true,
        position: 0,
      })
      .returning({ id: guest.id });
    return g!.id;
  });
}

/**
 * Supprime une personne ajoutée à la main (faire-part pas encore envoyé) : son invitation disparaît
 * de la liste et ses chaises sont libérées dans toutes les versions du plan (sans alerte « retirée »).
 */
export async function deleteManualGuest(db: Db, guestId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ inv: invitation })
      .from(guest)
      .innerJoin(invitation, eq(invitation.id, guest.invitationId))
      .where(eq(guest.id, guestId));
    if (!row) throw new Error('not_found');
    if (!row.inv.addedByHand || row.inv.firstSentAt) throw new NotManualError();
    await tx.delete(seatingSeat).where(eq(seatingSeat.guestId, guestId));
    await tx.delete(invitation).where(eq(invitation.id, row.inv.id));
  });
}
