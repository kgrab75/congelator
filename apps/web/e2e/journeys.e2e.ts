import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const password = 'Synthetic-password-1!';
const owner = 'owner@example.test';
const member = 'member@example.test';
const outsider = 'outsider@example.test';

async function signIn(page: Page, email: string, credential = password) {
  await page.getByLabel('Adresse e-mail').fill(email);
  await page.getByLabel('Mot de passe', { exact: true }).fill(credential);
  await page.getByRole('button', { name: 'Se connecter' }).click();
}

async function newHome(page: Page, name: string) {
  await page.getByLabel('Nom du foyer').fill(name);
  await page.getByRole('button', { name: 'Créer un foyer' }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  return page.url();
}

async function invite(page: Page, email: string) {
  await page.getByRole('button', { name: 'Membres', exact: true }).click();
  await page.getByLabel('Adresse e-mail').fill(email);
  const issued = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/invitations'));
  await page.getByRole('button', { name: 'Créer le code' }).click();
  const response = await issued;
  expect(response.status()).toBe(201);
  const { code } = await response.json() as { code: string };
  await expect(page.locator('.invitation code')).toHaveText(code);
  return code;
}

async function join(page: Page, code: string, name: string) {
  await page.getByLabel('Code d’invitation').fill(code);
  await page.getByRole('button', { name: 'Rejoindre', exact: true }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
}

async function assertNoAccessibilityViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }))).toEqual([]);
}

test('private enrollment, verification, password reset and sign-out', async ({ page }) => {
  const approved = 'enrollment@example.test';
  async function mail(kind: string) {
    const endpoint = `/__test/mailbox?kind=${kind}&to=${approved}`;
    await expect.poll(async () => (await (await page.request.get(endpoint)).json())?.url).toBeTruthy();
    return (await (await page.request.get(endpoint)).json()).url as string;
  }

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continuer avec Google' })).toHaveCount(0);
  await assertNoAccessibilityViolations(page);
  await page.getByRole('button', { name: 'Inscription privée' }).click();
  await page.getByLabel('Nom d’affichage').fill('Alix');
  await page.getByLabel('Adresse e-mail').fill('unapproved@example.test');
  await page.getByRole('button', { name: 'Créer mon compte' }).click();
  await expect(page.getByRole('alert')).toContainText('Vous n’avez pas accès');
  await page.getByLabel('Adresse e-mail').fill(approved);
  await page.getByRole('button', { name: 'Créer mon compte' }).click();
  await expect(page.getByText('Vérifiez votre boîte e-mail')).toBeVisible();
  await page.goto(await mail('verify-email'));
  await expect(page.getByText('Votre adresse est vérifiée')).toBeVisible();
  await page.getByLabel('Adresse e-mail').fill(approved);
  await page.getByRole('button', { name: 'Envoyer le lien' }).click();
  await expect(page.getByText('Si cette adresse peut recevoir un lien')).toBeVisible();
  await page.goto(await mail('reset-password'));
  await expect(page.getByRole('heading', { name: 'Choisir un mot de passe' })).toBeVisible();
  await expect(page).toHaveURL(/\/reset-password$/);
  await page.getByLabel('Mot de passe').fill(password);
  await page.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(page.getByText('Votre mot de passe est prêt')).toBeVisible();
  await page.getByRole('button', { name: 'Retour' }).click();
  await signIn(page, approved);
  await expect(page.getByRole('heading', { name: 'Mes foyers' })).toBeVisible();
  await page.getByRole('link', { name: 'Mon compte' }).click();
  await expect(page.getByText('Alix')).toBeVisible();
  await page.route('**/api/auth/sign-out', (route) => route.fulfill({
    status: 500, json: { message: 'Authentication unavailable' },
  }), { times: 1 });
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page.getByRole('alert')).toContainText('L’opération a échoué');
  await expect(page.getByText('Alix')).toHaveCount(0);
  await page.getByRole('button', { name: 'Réessayer' }).click();
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
});

test('households and freezer structure, role changes and removal of private data', async ({ browser, page }) => {
  test.setTimeout(60_000);
  const other = await browser.newContext();
  try {
    const guest = await other.newPage();
    await guest.goto('/');
    await signIn(guest, member);
    await expect(guest.getByRole('heading', { name: 'Mes foyers' })).toBeVisible();

    await page.goto('/');
    await signIn(page, owner);
    const shared = await newHome(page, 'Cuisine des Tilleuls');
    await page.getByRole('link', { name: 'Mes foyers' }).click();
    const privateUrl = await newHome(page, 'Cave privée');
    const chosen = page.getByLabel('Changer de foyer');
    await chosen.selectOption({ label: 'Cuisine des Tilleuls' });
    await expect(page).toHaveURL(shared);
    await page.getByLabel('Nom du congélateur').fill('Congélateur bleu');
    await page.getByLabel('Modèle').selectOption('chest');
    await page.getByRole('button', { name: 'Ajouter un congélateur' }).click();
    const freezer = page.getByRole('region', { name: 'Congélateur bleu' });
    await expect(freezer).toBeVisible();
    await freezer.locator('summary').filter({ hasText: 'Renommer le congélateur' }).click();
    await freezer.getByLabel('Nom du congélateur').fill('Coffre bleu');
    await freezer.getByRole('button', { name: 'Renommer le congélateur' }).click();
    const renamed = page.getByRole('region', { name: 'Coffre bleu' });
    const add = renamed.locator('details').filter({ has: page.locator('summary', { hasText: 'Ajouter un emplacement' }) });
    await add.locator('summary').click();
    await add.getByLabel('Nom de l’emplacement').fill('Bac fruits');
    await add.getByRole('button', { name: 'Ajouter un emplacement' }).click();
    await expect(renamed.getByRole('button', { name: 'Bac fruits', exact: true })).toBeVisible();
    await expect(add.getByLabel('Emplacement parent').locator('option:checked')).toHaveText('Bac fruits');
    await add.getByLabel('Nom de l’emplacement').fill('Sachet');
    await add.getByRole('button', { name: 'Ajouter un emplacement' }).click();
    const locations = renamed.locator('.locations').first();
    await expect(locations.locator(':scope > li > ul > li > ul > li > button', { hasText: 'Sachet' })).toBeVisible();
    await renamed.locator('summary').filter({ hasText: 'Déplacer l’emplacement' }).click();
    const move = renamed.locator('details').filter({ has: page.getByRole('button', { name: 'Déplacer l’emplacement' }) });
    await move.getByLabel('Emplacement parent').selectOption({ label: 'Coffre bleu' });
    await move.getByRole('button', { name: 'Déplacer l’emplacement' }).click();
    const item = renamed.getByRole('button', { name: 'Sachet', exact: true });
    await expect(locations.locator(':scope > li > ul > li > button', { hasText: 'Sachet' })).toBeVisible();
    await renamed.getByRole('button', { name: 'Supprimer l’emplacement' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Supprimer l’emplacement' }).click();
    await expect(item).toHaveCount(0);

    const code = await invite(page, member);
    await join(guest, code, 'Cuisine des Tilleuls');
    await expect(guest.getByRole('button', { name: 'Membres', exact: true })).toHaveCount(0);
    await guest.goto(privateUrl);
    await expect(guest.getByRole('alert')).toContainText('Ce foyer n’est plus accessible');
    await expect(guest.getByText('Cave privée')).toHaveCount(0);
    await guest.getByRole('link', { name: /Cuisine des Tilleuls/ }).click();
    await expect(guest.getByRole('heading', { name: 'Cuisine des Tilleuls' })).toBeVisible();
    const chooser = await other.newPage();
    await chooser.goto('/');
    const revokedLink = chooser.getByRole('link', { name: /Cuisine des Tilleuls/ });
    await expect(revokedLink).toBeVisible();

    const detailUrl = new URL(shared);
    detailUrl.pathname = `/api${detailUrl.pathname}`;
    const heldDetail = Promise.withResolvers<void>();
    let heldStatus: number | undefined;
    await guest.route(detailUrl.href, async (route) => {
      const stale = await route.fetch();
      heldStatus = stale.status();
      await heldDetail.promise;
      // The application may already have canceled this superseded request.
      await route.fulfill({ response: stale }).catch(() => undefined);
    }, { times: 1 });
    const picker = page.getByLabel('Membre du foyer');
    try {
      await expect.poll(() => heldStatus, { timeout: 10_000 }).toBe(200);
      await picker.selectOption({ label: 'Camille' }, { timeout: 12_000 });
      await page.getByRole('button', { name: 'Retirer le membre' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Retirer le membre' }).click();
      await expect(guest.getByRole('alert')).toContainText('Ce foyer n’est plus accessible', { timeout: 10_000 });
      await expect(guest.getByText('Coffre bleu')).toHaveCount(0);
      await expect(guest.getByRole('heading', { name: 'Mes foyers' })).toBeVisible();
      await expect(revokedLink).toHaveCount(0, { timeout: 10_000 });
    } finally {
      heldDetail.resolve();
    }
    await expect(guest.getByText('Coffre bleu')).toHaveCount(0);
    await chooser.close();

    const replacement = await invite(page, member);
    await join(guest, replacement, 'Cuisine des Tilleuls');
    await picker.selectOption({ label: 'Camille' }, { timeout: 12_000 });
    await page.getByRole('button', { name: 'Transférer la propriété' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Transférer la propriété' }).click();
    await expect(page.getByRole('button', { name: 'Membres', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Paramètres', exact: true }).click();
    await page.getByRole('button', { name: 'Quitter le foyer' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Quitter le foyer' }).click();
    await expect(page.getByRole('heading', { name: 'Mes foyers' })).toBeVisible();

    await guest.getByRole('button', { name: 'Paramètres', exact: true }).click();
    const removeHome = guest.getByRole('button', { name: 'Supprimer le foyer', exact: true });
    await removeHome.focus();
    await guest.keyboard.press('Enter');
    const dialog = guest.getByRole('alertdialog', { name: 'Supprimer le foyer « Cuisine des Tilleuls » ?' });
    await expect(dialog.getByRole('button', { name: 'Annuler' })).toBeFocused();
    await assertNoAccessibilityViolations(guest);
    await guest.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(removeHome).toBeFocused();
    await guest.keyboard.press('Enter');
    await dialog.getByRole('button', { name: 'Supprimer définitivement' }).click();
    await expect(guest.getByRole('heading', { name: 'Mes foyers' })).toBeVisible();

    await page.goto(privateUrl);
    await expect(page.getByRole('heading', { name: 'Cave privée' })).toBeVisible();
    const observer = await page.context().newPage();
    await observer.goto(privateUrl);
    await expect(observer.getByRole('heading', { name: 'Cave privée' })).toBeVisible();
    await page.getByRole('link', { name: 'Mon compte' }).click();
    await page.getByRole('button', { name: 'Se déconnecter' }).click();
    await expect(observer.getByRole('button', { name: 'Se connecter' })).toBeVisible();
    await signIn(page, outsider);
    await expect(page.getByRole('heading', { name: 'Mes foyers' })).toBeVisible();
    await expect(observer.getByRole('alert')).toContainText('Ce foyer n’est plus accessible');
    await expect(observer.getByText('Cave privée')).toHaveCount(0);
    const stale = await page.request.get('/api/households', { headers: { 'X-Congelator-Expected-Actor': 'owner' } });
    expect(stale.status()).toBe(401);
  } finally {
    await other.close();
  }
});

test('disambiguates members with the same display name before removing access', async ({ browser, page }) => {
  const memberContext = await browser.newContext();
  const homonymContext = await browser.newContext();
  try {
    const first = await memberContext.newPage();
    const second = await homonymContext.newPage();
    await page.goto('/');
    await signIn(page, owner);
    await newHome(page, 'Foyer des homonymes');
    await first.goto('/');
    await signIn(first, member);
    await join(first, await invite(page, member), 'Foyer des homonymes');
    await second.goto('/');
    await signIn(second, 'homonym@example.test');
    await join(second, await invite(page, 'homonym@example.test'), 'Foyer des homonymes');
    await second.getByRole('link', { name: 'Mon compte' }).click();
    await expect(second.getByText('Identifiant du compte')).toContainText('homonym');

    const picker = page.getByLabel('Membre du foyer');
    await expect(picker.locator('option', { hasText: 'Camille · member' })).toHaveCount(1, { timeout: 10_000 });
    await picker.selectOption({ label: 'Camille · homonym' }, { timeout: 10_000 });
    await page.getByRole('button', { name: 'Retirer le membre' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Retirer le membre · Camille · homonym' });
    await dialog.getByRole('button', { name: 'Retirer le membre' }).click();
    await expect(picker.locator('option', { hasText: 'Camille · homonym' })).toHaveCount(0);

    await first.reload();
    await expect(first.getByRole('heading', { name: 'Foyer des homonymes' })).toBeVisible();
    await second.getByRole('link', { name: 'Mes foyers' }).click();
    await expect(second.getByRole('link', { name: /Foyer des homonymes/ })).toHaveCount(0);
  } finally {
    await Promise.all([memberContext.close(), homonymContext.close()]);
  }
});

test('installable mobile shell caches static assets while private API and deep links stay network-gated', async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.goto('/');
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await expect.poll(async () => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Aller au contenu' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('main')).toBeFocused();
  await signIn(page, outsider);
  const privateUrl = await newHome(page, 'Foyer hors ligne');
  await expect(page.getByRole('heading', { name: 'Foyer hors ligne' })).toBeVisible();
  await assertNoAccessibilityViolations(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  const cdp = await context.newCDPSession(page);
  const { manifest, errors } = await cdp.send('Page.getAppManifest');
  expect(errors).toEqual([]);
  expect(manifest.display).toBe('kStandalone');
  expect(manifest.icons?.map(({ sizes }) => sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  expect(installabilityErrors).toEqual([]);

  async function cachePaths() {
    return await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async (key) =>
      (await (await caches.open(key)).keys()).map((request) => new URL(request.url).pathname)))).flat());
  }
  expect(await cachePaths()).toEqual(expect.arrayContaining(['/index.html', '/icon-192.png', '/icon-512.png']));
  expect((await cachePaths()).every((path) => !path.startsWith('/api/'))).toBe(true);
  await context.setOffline(true);
  const offline = await page.evaluate(async () => fetch('/api/auth/session-state')
    .then(() => false, () => true));
  expect(offline).toBe(true);
  await page.goto(privateUrl);
  await expect(page.getByRole('alert')).toContainText('Connexion indisponible');
  await expect(page.getByText('Foyer hors ligne')).toHaveCount(0);
});

test('private catalog and inventory support finding products and retrying an addition', async ({ page }) => {
  await page.goto('/');
  await signIn(page, owner);
  await newHome(page, 'Catalogue maison');
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByLabel('Nom du produit').fill('Soupe maison');
  await page.getByRole('button', { name: 'Ajouter un produit' }).click();
  await expect(page.getByText('Soupe maison', { exact: true })).toBeVisible();
  await page.getByLabel('Rechercher un produit').fill('absent');
  await expect(page.getByText('Aucun produit trouvé.')).toBeVisible();
  await page.getByLabel('Rechercher un produit').fill('soupe');
  await page.getByText('Soupe maison', { exact: true }).click();
  await page.locator('details').filter({ hasText: 'Soupe maison' }).getByLabel('Nom du produit').fill('Soupe de légumes');
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByText('Soupe de légumes', { exact: true })).toBeVisible();
  await assertNoAccessibilityViolations(page);
  await verifyStockRetry(page);
});

test('catalog waits for its first list before allowing product creation', async ({ page }) => {
  await page.goto('/');
  await signIn(page, owner);
  await newHome(page, 'Chargement du catalogue');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let observed!: () => void;
  const requested = new Promise<void>((resolve) => { observed = resolve; });
  await page.route('**/api/households/*/products', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    observed();
    await held;
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await requested;
  try { await expect(page.getByRole('button', { name: 'Ajouter un produit' })).toHaveCount(0); }
  finally { release(); }
  await expect(page.getByRole('button', { name: 'Ajouter un produit' })).toBeVisible();
});

async function verifyStockRetry(page: Page) {
  await page.getByRole('button', { name: 'Équipements', exact: true }).click();
  await page.getByLabel('Nom du congélateur').fill('Cuisine');
  await page.getByLabel('Modèle').selectOption('upright');
  const freezerCreated = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).pathname.endsWith('/freezers'));
  await page.getByRole('button', { name: 'Ajouter un congélateur' }).click();
  const freezerResponse = await freezerCreated;
  expect(freezerResponse.status()).toBe(201);
  const freezer = await freezerResponse.json() as { id: string; locations: { id: string; name: string }[] };
  for (const [name, newName] of [['Tiroir 1', 'Tiroir'], ['Tiroir 2', 'Tiroir'], ['Tiroir 3', 'Tiroir [2]']]) {
    const parent = freezer.locations.find((location) => location.name === name);
    expect(parent).toBeDefined();
    const locationUrl = `${freezerResponse.url()}/${freezer.id}/locations`;
    const headers = { origin: new URL(page.url()).origin };
    const renamed = await page.request.patch(`${locationUrl}/${parent?.id}`, { headers, data: { name: newName } });
    expect(renamed.status()).toBe(204);
    const response = await page.request.post(locationUrl, { headers, data: { parentId: parent?.id, name: 'Panier' } });
    expect(response.status()).toBe(201);
  }
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  const location = page.getByLabel('Emplacement', { exact: true });
  for (const name of ['Tiroir [1]', 'Tiroir [2]', '"Tiroir [2]"']) {
    await expect(location.locator('option').filter({ hasText: `Cuisine › ${name} › Panier` })).toHaveCount(1);
  }
  async function fillAddition(amount: string) {
    await location.selectOption({ label: 'Cuisine › Tiroir [2] › Panier' });
    await page.getByLabel('Précision de la quantité').selectOption('EXACT');
    await page.getByLabel('Quantité', { exact: true }).fill(amount);
    await page.getByLabel('Unité', { exact: true }).selectOption('kg');
  }
  const original = Promise.withResolvers<void>();
  const latest = Promise.withResolvers<void>();
  const releaseOriginal = Promise.withResolvers<void>();
  const abortLatest = Promise.withResolvers<void>();
  const commands: string[] = [];
  await page.route('**/api/households/*/stock', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const { commandId } = route.request().postDataJSON() as { commandId: string };
    commands.push(commandId);
    const send = commands.length;
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    if (send === 1) {
      original.resolve();
      await releaseOriginal.promise;
    } else if (send === 3) {
      latest.resolve();
      await abortLatest.promise;
      return route.abort('failed');
    }
    await route.fulfill({ response });
  });
  const add = page.getByRole('button', { name: 'Ajouter au stock' });
  const entries = page.getByRole('listitem').filter({ hasText: 'Soupe de légumes' });
  const stockResponse = (method: string) => page.waitForResponse((response) => response.request().method() === method
    && new URL(response.url()).pathname.endsWith('/stock'));
  try {
    await fillAddition('1,5');
    await add.click();
    await original.promise;
    await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
    await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
    await fillAddition('1,50');
    const retried = stockResponse('POST');
    await add.click();
    expect((await retried).status()).toBe(201);
    await expect(add).toBeEnabled();
    await expect(entries).toHaveCount(1);
    await expect(entries.first()).toContainText('Cuisine › Tiroir [2] › Panier');
    await expect(entries.first()).toContainText('1.5 kg');
    expect(commands[1]).toBe(commands[0]);

    await fillAddition('1,5');
    await add.click();
    await latest.promise;
    expect(commands[2]).not.toBe(commands[0]);
    const refreshed = stockResponse('GET');
    releaseOriginal.resolve();
    await refreshed;
    abortLatest.resolve();
    await expect(page.getByRole('alert')).toBeVisible();
    await add.click();
    await expect(add).toBeEnabled();
    expect(commands[3]).toBe(commands[2]);
    await expect(entries).toHaveCount(2);
  } finally {
    releaseOriginal.resolve();
    abortLatest.resolve();
  }
  await location.selectOption({ label: 'Cuisine › "Tiroir [2]" › Panier' });
  await page.getByLabel('Précision de la quantité').selectOption('UNKNOWN');
  await add.click();
  await expect(entries).toHaveCount(3);
  await expect(entries.filter({ hasText: 'Quantité inconnue' })).toContainText('Cuisine › "Tiroir [2]" › Panier');
  await assertNoAccessibilityViolations(page);
  await page.getByRole('button', { name: 'Paramètres', exact: true }).click();
  await page.getByRole('button', { name: 'Supprimer le foyer', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toContainText('stocks et leur historique seront définitivement supprimés');
}
