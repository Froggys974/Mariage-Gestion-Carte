import type { APIRoute } from 'astro';
import { z } from 'zod';
import { adminRoute } from '~/features/admin/admin.http';
import { deleteManualGuest, NotManualError } from '~/features/seating/manual-guest.service';
import { planPeople } from '~/features/seating/seating.service';
import { getDb } from '~/lib/db/client';
import { problem } from '~/lib/http';

/** Supprime une personne ajoutée à la main (seulement tant que le faire-part ne lui a pas été envoyé). */
export const DELETE: APIRoute = ({ params }) => {
  if (!z.uuid().safeParse(params.id).success) return problem(404, 'not_found');
  return adminRoute('plan-person-delete', async () => {
    const db = getDb();
    try {
      await deleteManualGuest(db, params.id!);
    } catch (err) {
      if (err instanceof NotManualError) return problem(400, 'not_manual');
      throw err;
    }
    return { families: await planPeople(db) };
  });
};
