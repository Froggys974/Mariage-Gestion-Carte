/** Espace des mariés : connexion, création, copie du lien, plan de table. */
import { randomBytes, randomInt } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { ADMIN, expect, test } from './fixtures';

async function login(page: Page): Promise<void> {
  await page.goto('/admin');
  await expect(page).toHaveURL(/\/admin\/login/);
  await page.fill('input[name="email"]', ADMIN.email);
  await page.fill('input[name="password"]', ADMIN.password);
  await page.click('button[type="submit"]');
  await expect(page).toHaveURL(/\/admin$/);
}

/**
 * Glisser-déposer au pointeur (souris ; le code gère aussi le tactile via Pointer Events).
 * Si la cible est hors de l'écran (liste longue sur mobile), on approche le bord pour déclencher
 * le défilement automatique, comme le ferait un utilisateur.
 */
async function dragTo(page: Page, source: Locator, target: Locator): Promise<void> {
  const MARGIN = 90;
  const a = (await source.boundingBox())!;
  const x0 = a.x + a.width / 2;
  await page.mouse.move(x0, a.y + a.height / 2);
  await page.mouse.down();
  const vh = page.viewportSize()!.height;
  for (let i = 0; i < 300; i++) {
    const b = (await target.boundingBox())!;
    if (b.y >= MARGIN && b.y + b.height <= vh - MARGIN) {
      // quitter d'abord la zone de bord (le défilement s'arrête), puis viser la cible à sa position finale
      await page.mouse.move(x0, vh / 2);
      const c = (await target.boundingBox())!;
      await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2, { steps: 10 });
      await page.mouse.up();
      return;
    }
    await page.mouse.move(x0, b.y < MARGIN ? 4 : vh - 4, { steps: 2 });
    await page.waitForTimeout(30);
  }
  throw new Error('cible du glisser-déposer jamais atteinte');
}

test('6. admin : se connecter, créer une invitation, copier le lien, placer une personne, enregistrer le plan', async ({
  page,
  context,
  sql,
  browserName,
}) => {
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page);

  // créer une invitation
  const last = `Admin${randomBytes(3).toString('hex')}`;
  // numéro propre à ce test : les 7 profils tournent en parallèle et un contact ne peut être invité qu'une fois
  const phone = `0692 ${[0, 0, 0].map(() => String(randomInt(10, 100))).join(' ')}`;
  await page.getByPlaceholder('Prénom', { exact: true }).fill('Jeanne');
  await page.getByPlaceholder('Nom', { exact: true }).fill(last);
  await page.getByPlaceholder('Téléphone', { exact: true }).fill(phone);
  await page.getByRole('radio', { name: '+3' }).check();
  await expect(page.getByText('4 chaises sur sa table : l’invité + 3 accompagnants')).toBeVisible();
  await page.getByRole('radio', { name: 'Autre' }).check();
  await page.getByRole('spinbutton', { name: 'Nombre d’accompagnants' }).fill('7');
  await expect(page.getByText('8 chaises sur sa table : l’invité + 7 accompagnants')).toBeVisible();
  // numéro seul : une fenêtre demande comment envoyer ; rien ne s'ouvre avant le choix
  await page.getByRole('button', { name: 'Envoyer le faire-part' }).click();
  const ask = page.getByRole('dialog', { name: /Comment envoyer le faire/ });
  await expect(ask).toBeVisible();
  // sans API WhatsApp : WhatsApp (wa.me) s'ouvre avec le message et le lien personnel
  const popup = page.waitForEvent('popup');
  await ask.getByRole('button', { name: 'WhatsApp' }).click();
  const wa = await popup;
  await expect.poll(() => wa.url(), { timeout: 15_000 }).toMatch(/wa\.me|whatsapp\.com/);
  await wa.close();
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: `Jeanne ${last}` })
      .first(),
  ).toBeVisible();
  const row = page.locator('.inv__item', { hasText: `Jeanne ${last}` });
  await expect(row).toBeVisible();
  await expect(row).toContainText(phone);
  await expect(row.locator('.a-row__seats')).toContainText('8 places');
  await expect(page.getByRole('radio', { name: '+1' })).toBeChecked();

  const token = (await sql`select token from invitation where contact_last_name = ${last}`)[0]
    ?.token as string;
  const guestPage = await context.newPage();
  await guestPage.goto(`/i/${token}?intro=0`);
  await expect(guestPage.locator('[data-seat3d]')).toHaveCount(8);
  await expect(guestPage.locator('[data-seat-count]')).toContainText('1 / 8 places');
  await guestPage.close();

  // copier le lien
  await row.getByRole('button', { name: 'Lien' }).click();
  await expect(row.getByRole('button', { name: 'Copié' })).toBeVisible();
  if (browserName === 'chromium') {
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(/\/i\/[A-Za-z0-9_-]{22}$/);
  }
  await expect
    .poll(
      async () =>
        (
          await sql`select count(*)::int as n from send_log s join invitation i on i.id = s.invitation_id where i.contact_last_name = ${last} and s.channel = 'lien'`
        )[0]?.n,
    )
    .toBe(2); // wa.me à la création + lien copié

  // plan de table : une table ronde, puis Camille (une des mariés) sur une chaise
  await page.getByRole('link', { name: 'Plan de table' }).click();
  await expect(page).toHaveURL(/tab=plan/);
  // chaque profil travaille sur sa propre version du plan (tests en parallèle)
  page.once('dialog', (d) => void d.accept(`E2E ${last}`));
  await page.getByRole('button', { name: 'Nouvelle version' }).click();
  await expect(page).toHaveURL(/plan=[0-9a-f-]{36}/);
  await expect(page.locator('.plan__version-select select')).toContainText(`E2E ${last}`);
  await page.getByRole('button', { name: '+ Table ronde' }).click();
  const person = page.locator('.plan__person', { hasText: 'Camille' });
  await person.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const seat = page.locator('[data-seat]').first();
  await seat.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
  await person.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await dragTo(page, person, seat);
  await expect(seat).toHaveText(/^C\s*Camille/);
  await expect(page.locator('.plan__status')).toHaveText('Modifications non enregistrées');
  await page.getByRole('button', { name: 'Enregistrer le plan' }).click();
  await expect(page.locator('.plan__status')).toHaveText(/Enregistré à \d{2}:\d{2}/);

  await page.reload();
  await expect(page.locator('[data-seat]').first()).toHaveText(/^C\s*Camille/);
});

test('7. admin : ajouter à la main une personne sur une chaise, la retrouver dans la liste, la supprimer', async ({
  page,
  sql,
}) => {
  await login(page);
  const last = `Main${randomBytes(3).toString('hex')}`;
  await page.getByRole('link', { name: 'Plan de table' }).click();
  page.once('dialog', (d) => void d.accept(`E2E ${last}`));
  await page.getByRole('button', { name: 'Nouvelle version' }).click();
  await expect(page).toHaveURL(/plan=[0-9a-f-]{36}/);
  const planUrl = page.url();
  await page.getByRole('button', { name: '+ Table ronde' }).click();

  // toucher une chaise vide → fenêtre de la chaise → ajout à la main
  const seat = page.locator('[data-seat]').nth(1);
  await seat.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
  await seat.click();
  const dlg = page.locator('[data-seat-dialog]');
  await expect(dlg.getByRole('heading')).toHaveText(/Table 1 · chaise 2/);
  await dlg.getByRole('button', { name: '+ Ajouter quelqu’un à la main' }).click();
  await dlg.getByLabel('Prénom').fill('Mamie');
  await dlg.getByLabel('Nom (facultatif)').fill(last);
  await dlg.getByLabel('Allergies / remarques (facultatif)').fill('sans sel');
  await dlg.getByRole('button', { name: 'Ajouter et placer' }).click();
  await expect(dlg).toBeHidden();

  // assise, marquée ✎, et enregistrée tout de suite
  await expect(seat).toHaveClass(/is-hand/);
  await expect(seat).toContainText('Mamie');
  await expect(page.locator('.plan__status')).toHaveText(/Enregistré à \d{2}:\d{2}/);
  await expect(page.locator('.plan__legend', { hasText: 'Ajouté à la main' })).toBeVisible();
  const [row] = await sql<
    Array<{ status: string; added_by_hand: boolean; n: number }>
  >`select i.status, i.added_by_hand, (select count(*)::int from guest g where g.invitation_id = i.id) as n from invitation i where i.contact_last_name = ${last}`;
  expect(row).toEqual({ status: 'submitted', added_by_hand: true, n: 1 });

  // visible dans la liste des invitations avec le badge ✎
  await page.getByRole('link', { name: 'Invitations' }).click();
  await page.getByPlaceholder('Rechercher un nom, un email, un téléphone').fill(last);
  await expect(page.getByText('✎ ajouté à la main')).toBeVisible();

  // toucher la chaise occupée ouvre la fenêtre (la personne ne quitte pas sa chaise), puis suppression
  await page.goto(planUrl);
  const again = page.locator('[data-seat]').nth(1);
  await again.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
  await again.click();
  await expect(dlg).toContainText(`Mamie ${last}`);
  await expect(again).toHaveClass(/is-filled/);
  await dlg.getByRole('button', { name: 'Supprimer cette personne' }).click();
  await dlg.getByRole('button', { name: 'Oui, supprimer' }).click();
  await expect(dlg).toBeHidden();
  await expect(again).not.toHaveClass(/is-filled/);
  await expect(page.locator('.plan__status')).toHaveText(/Enregistré à \d{2}:\d{2}/);
  expect((await sql`select count(*)::int as n from invitation where contact_last_name = ${last}`)[0]?.n).toBe(
    0,
  );
});
