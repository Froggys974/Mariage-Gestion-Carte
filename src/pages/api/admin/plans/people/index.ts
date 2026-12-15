import type { APIRoute } from 'astro';
import { adminRoute } from '~/features/admin/admin.http';
import {
  addManualGuest,
  manualGuestBody,
  SameNameConfirmedError,
  SameNamePendingError,
} from '~/features/seating/manual-guest.service';
import { planPeople } from '~/features/seating/seating.service';
import { getDb } from '~/lib/db/client';
import { problem, readJson } from '~/lib/http';

/** Ajoute à la main une personne qui ne peut pas répondre (depuis une chaise du plan de table). */
export const POST: APIRoute = async ({ request }) => {
  const b = await readJson(request, manualGuestBody);
  if (!b.ok) return b.response;
  return adminRoute('plan-person-add', async () => {
    const db = getDb();
    try {
      const guestId = await addManualGuest(db, b.data);
      return { guestId, families: await planPeople(db) };
    } catch (err) {
      if (err instanceof SameNamePendingError) return problem(409, err.message, { existing: err.existing });
      if (err instanceof SameNameConfirmedError) return problem(409, err.message, { existing: err.existing });
      throw err;
    }
  });
};
