import AxeBuilder from '@axe-core/playwright';
import { devices, expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

const password = 'Synthetic-password-1!';
const owner = 'owner@example.test';
const member = 'member@example.test';
const outsider = 'outsider@example.test';

async function signIn(page: Page, email: string, credential = password) {
  await page.getByLabel('Adresse e-mail').fill(email);
  await page.getByLabel('Mot de passe', { exact: true }).fill(credential);
  const signedIn = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/auth/sign-in/email');
  await page.getByRole('button', { name: 'Se connecter' }).click();
  expect((await signedIn).status()).toBe(200);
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

test('finds catalog products, retries stock commands and changes selected stock', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/');
  await signIn(page, owner);
  await newHome(page, 'Catalogue maison');
  await verifyDictation(page);
  await verifyCatalogInitialLoad(page);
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
  await verifyStockChanges(page);
  await verifyGlobalCatalog(page);
  await verifyUndo(page);
  await verifyIntegratedInventory(page, 'ordinateur', { width: 1280, height: 800 });
  const browser = page.context().browser();
  if (!browser) throw new Error('Browser required for mobile context');
  const mobile = await browser.newContext({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 },
    storageState: await page.context().storageState() });
  try {
    const mobilePage = await mobile.newPage();
    await mobilePage.goto(page.url());
    await verifyIntegratedInventory(mobilePage, 'mobile', { width: 390, height: 844 });
  } finally { await mobile.close(); }
  await verifyInventoryIsolation(page);
  await verifyAssistantJourney(page);
});

async function verifyCatalogInitialLoad(page: Page) {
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
  await page.unroute('**/api/households/*/products');
}

async function verifyGlobalCatalog(page: Page) {
  await page.getByRole('link', { name: 'Mes foyers' }).click();
  const first = await newHome(page, 'Référence première cuisine');
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByLabel('Rechercher une référence commune').fill('petits pois');
  await page.getByText('Petits pois', { exact: true }).click();
  await expect(page.getByText('Marque : Marque exemple')).toBeVisible();
  await page.getByRole('button', { name: 'Ajouter au catalogue du foyer' }).click();
  const local = page.locator('details').filter({ has: page.getByLabel('Synonymes du foyer (séparés par des virgules)') });
  await local.locator('summary').click();
  await local.getByLabel('Nom du produit').fill('Pois de la maison');
  await local.getByLabel('Synonymes du foyer (séparés par des virgules)').fill('légumes verts');
  await local.getByRole('button', { name: 'Enregistrer' }).click();
  await page.getByLabel('Rechercher un produit').fill('légumes verts');
  await expect(page.getByText('Pois de la maison', { exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'Mes foyers' }).click();
  await newHome(page, 'Référence deuxième cuisine');
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await expect(page.getByText('Pois de la maison', { exact: true })).toHaveCount(0);
  await page.getByLabel('Rechercher une référence commune').fill('1234567890123');
  await page.getByText('Petits pois', { exact: true }).click();
  await page.getByRole('button', { name: 'Ajouter au catalogue du foyer' }).click();
  await expect(page.getByText('Pois de la maison', { exact: true })).toHaveCount(0);
  await page.goto(first);
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByLabel('Rechercher un produit').fill('légumes verts');
  await expect(page.getByText('Pois de la maison', { exact: true })).toBeVisible();
  await page.getByLabel('Rechercher un produit').fill('');
  const ids: string[] = [];
  const createProduct = page.locator('form').filter({ has: page.getByRole('button', { name: 'Ajouter un produit' }) });
  for (let i = 0; i < 2; i++) {
    await createProduct.getByLabel('Nom du produit', { exact: true }).fill('Produit homonyme');
    const created = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname.endsWith('/products'));
    await page.getByRole('button', { name: 'Ajouter un produit' }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    ids.push((await response.json() as { id: string }).id);
    await expect(page.locator('summary').filter({ hasText: 'Produit homonyme' })).toHaveCount(i + 1);
  }
  for (const id of ids) await expect(page.locator('summary').filter({ hasText: id })).toBeVisible();
  await page.getByLabel('Rechercher une référence commune').fill('petits pois');
  await page.getByText('Petits pois', { exact: true }).click();
  const choice = page.getByLabel('Produit du foyer à associer');
  await expect(choice).toHaveValue('');
  for (const id of ids) await expect(choice.locator('option').filter({ hasText: id })).toHaveCount(1);
  await choice.selectOption(ids[0]);
  await page.getByRole('button', { name: 'Associer à un produit du foyer' }).click();
  await expect(choice.locator(`option[value="${ids[0]}"]`)).toHaveCount(0);
  await expect(choice.locator(`option[value="${ids[1]}"]`)).toHaveCount(1);
  await expect(choice).toHaveValue('');
  await choice.selectOption(ids[1]);
  await page.getByRole('button', { name: 'Associer à un produit du foyer' }).click();
  await expect(choice).toHaveCount(0);
  await assertNoAccessibilityViolations(page);
}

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
  const entries = page.getByRole('region', { name: 'Inventaire' }).getByRole('listitem').filter({ hasText: 'Soupe de légumes' });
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
  await page.getByRole('alertdialog').getByRole('button', { name: 'Annuler' }).click();
  await page.unroute('**/api/households/*/stock');
}

async function verifyStockChanges(page: Page) {
  await page.getByRole('link', { name: 'Mes foyers' }).click();
  await newHome(page, 'Retraits de stock');
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByLabel('Nom du produit').fill('Compote');
  await page.getByRole('button', { name: 'Ajouter un produit' }).click();
  await expect(page.getByText('Compote', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Équipements', exact: true }).click();
  await page.getByLabel('Nom du congélateur').fill('Cuisine');
  await page.getByLabel('Modèle').selectOption('upright');
  await page.getByRole('button', { name: 'Ajouter un congélateur' }).click();
  await expect(page.getByText('Cuisine', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  const addition = page.getByRole('region', { name: 'Inventaire' });
  const entries = addition.getByRole('listitem');
  const location = addition.getByLabel('Emplacement', { exact: true });
  const changes = page.getByRole('region', { name: 'Retirer ou déplacer un stock' });
  const source = changes.getByLabel('Lot et emplacement de départ');
  const action = changes.getByLabel('Action sur le stock');
  const amount = changes.getByLabel('Quantité à retirer');

  await location.selectOption({ label: 'Cuisine › Tiroir 1' });
  await addition.getByLabel('Précision de la quantité').selectOption('EXACT');
  await addition.getByLabel('Quantité', { exact: true }).fill('2');
  await addition.getByRole('button', { name: 'Ajouter au stock' }).click();
  await expect(entries).toHaveCount(1);
  await expect(source.locator('option:checked')).toHaveText('Cuisine › Tiroir 1 · 2 pièce');
  await location.selectOption({ label: 'Cuisine › Tiroir 2' });
  await addition.getByLabel('Précision de la quantité').selectOption('UNKNOWN');
  await addition.getByRole('button', { name: 'Ajouter au stock' }).click();
  await expect(entries).toHaveCount(2);
  await expect(source).toHaveValue('');
  await expect(action).toHaveCount(0);
  const stockUrl = new URL(`/api${new URL(page.url()).pathname}/stock`, page.url());
  const initial = await page.request.get(stockUrl.href);
  expect(initial.status()).toBe(200);
  const items = await initial.json() as { positionId: string; freezerId: string; locationId: string }[];
  const movedLocation = await location.locator('option', { hasText: 'Tiroir 3' }).getAttribute('value');
  const knownPosition = await source.locator('option', { hasText: '2 pièce' }).getAttribute('value');
  const original = items.find(({ positionId }) => positionId === knownPosition);
  if (!original || !movedLocation) throw new Error('Expected the known lot and destination');
  await source.selectOption(original.positionId);
  await action.selectOption('CONSUME');
  await amount.selectOption('ALL');
  await expect(changes.getByRole('button', { name: 'Consommer' })).toBeVisible();

  const moved = await page.request.post(`${stockUrl.href}/changes`, {
    headers: { origin: stockUrl.origin },
    data: {
      commandId: crypto.randomUUID(), positionId: original.positionId,
      sourceFreezerId: original.freezerId, sourceLocationId: original.locationId,
      operation: 'MOVE', freezerId: original.freezerId, locationId: movedLocation,
    },
  });
  expect(moved.status()).toBe(204);
  await refreshInventoryInPlace(page);
  await expect(source.locator('option:checked')).toHaveText('Cuisine › Tiroir 3 · 2 pièce');
  await expect(action).toHaveValue('');
  await expect(changes.getByRole('button', { name: 'Consommer' })).toHaveCount(0);

  await action.selectOption('THAW');
  await amount.selectOption('MEASURED');
  await changes.getByLabel('Quantité retirée', { exact: true }).fill('1');
  await expect(changes.getByLabel('Unité', { exact: true })).toHaveValue('piece');
  const thawResponse = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url() === `${stockUrl.href}/changes` && response.request().postDataJSON().operation === 'THAW');
  await changes.getByRole('button', { name: 'Sortir pour décongélation' }).click();
  expect((await thawResponse).status()).toBe(204);
  await expect(entries.filter({ hasText: 'Tiroir 3' })).toContainText('1 pièce');
  await expect(changes.getByRole('status').filter({ hasText: 'Modification enregistrée' })).toBeVisible();

  const requests: unknown[] = [];
  await page.route('**/api/households/*/stock/changes', async (route) => {
    requests.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.status()).toBe(204);
    if (requests.length === 1) return route.abort('failed');
    await route.fulfill({ response });
  });

  await source.selectOption({ label: 'Cuisine › Tiroir 3 · 1 pièce' });
  await action.selectOption('CONSUME');
  await amount.selectOption('ALL');
  await changes.getByRole('button', { name: 'Consommer' }).click();
  await expect(changes.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText('Cuisine › Tiroir 2 · Quantité inconnue');
  await expect(changes.getByRole('button', { name: 'Consommer' })).toHaveCount(0);
  const retryResponse = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url() === `${stockUrl.href}/changes` && response.request().postDataJSON().operation === 'CONSUME');
  await changes.getByRole('button', { name: 'Réessayer cette action' }).click();
  expect((await retryResponse).status()).toBe(204);
  await expect(changes.getByRole('status').filter({ hasText: 'Modification enregistrée' })).toBeVisible();
  expect(requests[1]).toEqual(requests[0]);
  await expect(source.locator('option:checked')).toHaveText('Cuisine › Tiroir 2 · Quantité inconnue');

  await action.selectOption('DISCARD');
  await amount.selectOption('UNMEASURED');
  const discardResponse = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url() === `${stockUrl.href}/changes` && response.request().postDataJSON().operation === 'DISCARD');
  await changes.getByRole('button', { name: 'Jeter' }).click();
  expect((await discardResponse).status()).toBe(204);
  await expect(changes.getByRole('status').filter({ hasText: 'Modification enregistrée' })).toBeVisible();
  await expect(entries.first()).toContainText('Quantité inconnue');

  await action.selectOption('MOVE');
  await changes.getByLabel('Congélateur de destination').selectOption({ label: 'Cuisine' });
  await changes.getByLabel('Emplacement de destination').selectOption({ label: 'Cuisine › Tiroir 3' });
  const moveResponse = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url() === `${stockUrl.href}/changes` && response.request().postDataJSON().operation === 'MOVE');
  await changes.getByRole('button', { name: 'Déplacer le stock' }).click();
  expect((await moveResponse).status()).toBe(204);
  await expect(entries.first()).toContainText('Cuisine › Tiroir 3 · Quantité inconnue');
  await expect(changes.getByRole('status').filter({ hasText: 'Modification enregistrée' })).toBeVisible();

  const newStock = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url() === stockUrl.href);
  await location.selectOption({ label: 'Cuisine › Tiroir 1' });
  await addition.getByRole('button', { name: 'Ajouter au stock' }).click();
  const added = await newStock;
  expect(added.status()).toBe(201);
  const addedPosition = await added.json() as { positionId: string; freezerId: string; locationId: string };
  await expect(entries).toHaveCount(2);
  await source.selectOption(addedPosition.positionId);
  await action.selectOption('DISCARD');
  await amount.selectOption('ALL');
  await expect(changes.getByRole('button', { name: 'Jeter' })).toBeVisible();

  const exhausted = await page.request.post(`${stockUrl.href}/changes`, {
    headers: { origin: stockUrl.origin },
    data: {
      commandId: crypto.randomUUID(), positionId: addedPosition.positionId,
      sourceFreezerId: addedPosition.freezerId, sourceLocationId: addedPosition.locationId,
      operation: 'DISCARD', amount: { kind: 'ALL' },
    },
  });
  expect(exhausted.status()).toBe(204);
  await refreshInventoryInPlace(page);
  await expect(entries).toHaveCount(1);
  await expect(source.locator('option:checked')).toHaveText('Cuisine › Tiroir 3 · Quantité inconnue');
  await expect(action).toHaveValue('');
  await expect(changes.getByRole('button', { name: 'Jeter' })).toHaveCount(0);

  await page.unroute('**/api/households/*/stock/changes');
  await location.selectOption({ label: 'Cuisine › Tiroir 1' });
  await addition.getByLabel('Précision de la quantité').selectOption('ESTIMATED');
  await addition.getByLabel('Quantité', { exact: true }).fill('1');
  await addition.getByLabel('Unité', { exact: true }).selectOption('kg');
  await addition.getByRole('button', { name: 'Ajouter au stock' }).click();
  await source.selectOption({ label: 'Cuisine › Tiroir 1 · ≈ 1 kg' });
  await action.selectOption('CONSUME');
  await amount.selectOption('MEASURED');
  await changes.getByLabel('Quantité retirée', { exact: true }).fill('250');
  await changes.getByLabel('Unité', { exact: true }).selectOption('g');
  await changes.getByRole('button', { name: 'Consommer' }).click();
  await source.selectOption({ label: 'Cuisine › Tiroir 1 · ≈ 0.75 kg' });
  await action.selectOption('CONSUME');
  await amount.selectOption('FRACTION');
  await expect(changes.getByLabel('Quantité de référence')).toHaveValue('REMAINING');
  await changes.getByRole('button', { name: 'Consommer' }).click();
  const totals = page.getByRole('region', { name: 'Totaux par produit' });
  await expect(totals).toContainText('≈ 375 g · Une partie du stock est de quantité inconnue');

  const equivalences = page.getByRole('region', { name: 'Équivalences de quantité' });
  await equivalences.getByLabel('Produit ou lot concerné').selectOption({ label: 'Compote' });
  await equivalences.getByLabel('Pour une unité de').selectOption('packet');
  await equivalences.getByLabel('Quantité équivalente').fill('250');
  await equivalences.getByLabel('Unité équivalente').selectOption('g');
  await equivalences.getByRole('button', { name: 'Enregistrer l’équivalence' }).click();
  await expect(equivalences).toContainText('1 paquet = 250 g');
  await addition.getByLabel('Précision de la quantité').selectOption('EXACT');
  await addition.getByLabel('Quantité', { exact: true }).fill('2');
  await addition.getByLabel('Unité', { exact: true }).selectOption('packet');
  await addition.getByRole('button', { name: 'Ajouter au stock' }).click();
  await expect(totals).toContainText('≈ 875 g · Une partie du stock est de quantité inconnue');
  const split = page.getByRole('region', { name: 'Détailler en conditionnements' });
  await split.getByLabel('Lot et emplacement de départ').selectOption({ label: 'Compote · Cuisine · 2 paquet' });
  await split.getByLabel('Quantités (par exemple : 0,25 ; 0,75)').fill('1 ; 2');
  await split.getByRole('button', { name: 'Détailler en conditionnements' }).click();
  await expect(split.getByRole('alert')).toBeVisible();
  await expect(split.getByLabel('Quantités (par exemple : 0,25 ; 0,75)')).toHaveValue('1 ; 2');
  const splitRequests: unknown[] = [];
  await page.route('**/api/households/*/stock/split', async (route) => {
    splitRequests.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.status()).toBe(204);
    if (splitRequests.length === 1) return route.abort('failed');
    await route.fulfill({ response });
  });
  await split.getByLabel('Quantités (par exemple : 0,25 ; 0,75)').fill('1 ; 1');
  await split.getByRole('button', { name: 'Détailler en conditionnements' }).click();
  await expect(split.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  const splitRetry = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/stock/split'));
  await split.getByRole('button', { name: 'Réessayer cette action' }).click();
  expect((await splitRetry).status()).toBe(204);
  expect(splitRequests[1]).toEqual(splitRequests[0]);
  await page.unroute('**/api/households/*/stock/split');
  await expect(addition.getByText('Cuisine · 1 paquet · Conditionnement', { exact: false })).toHaveCount(2);
  await expect(totals).toContainText('≈ 875 g · Une partie du stock est de quantité inconnue');
  const containerLabel = await source.locator('option').filter({ hasText: 'Cuisine · 1 paquet · Conditionnement' }).first().textContent();
  expect(containerLabel).toBeTruthy();
  await source.selectOption({ label: containerLabel! });
  await action.selectOption('MOVE');
  await changes.getByLabel('Congélateur de destination').selectOption({ label: 'Cuisine' });
  await changes.getByLabel('Emplacement de destination').selectOption({ label: 'Cuisine › Tiroir 1' });
  await changes.getByRole('button', { name: 'Déplacer le stock' }).click();
  await expect(addition.getByText(containerLabel!.replace('Cuisine ·', 'Cuisine › Tiroir 1 ·'), { exact: false })).toHaveCount(1);
  const correction = page.getByRole('region', { name: 'Corriger le stock observé' });
  await correction.getByLabel('Lot et emplacement de départ').selectOption({ label: 'Compote · Cuisine › Tiroir 3 · Quantité inconnue' });
  await correction.getByLabel('Précision de la quantité').selectOption('ESTIMATED');
  await correction.getByLabel('Quantité', { exact: true }).fill('2');
  await correction.getByLabel('Unité', { exact: true }).selectOption('piece');
  await correction.getByRole('button', { name: 'Enregistrer la correction' }).click();
  await expect(correction.getByRole('status').filter({ hasText: 'Modification enregistrée' })).toBeVisible();
  await expect(addition).toContainText('Cuisine › Tiroir 3 · ≈ 2 pièce');
  const history = page.getByRole('region', { name: 'Historique des mouvements' });
  await expect(history).toContainText('Correction');
  await expect(history).toContainText('Quantité inconnue');
  await expect(history).toContainText('≈ 2 pièce');
  const movedLabel = containerLabel!.replace('Cuisine ·', 'Cuisine › Tiroir 1 ·');
  await correction.getByLabel('Lot et emplacement de départ').selectOption({ label: `Compote · ${movedLabel}` });
  await correction.getByLabel('Quantité', { exact: true }).fill('2');
  const correctionRequests: unknown[] = [];
  await page.route('**/api/households/*/stock/corrections', async (route) => {
    correctionRequests.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.status()).toBe(204);
    if (correctionRequests.length === 1) return route.abort('failed');
    await route.fulfill({ response });
  });
  await correction.getByRole('button', { name: 'Enregistrer la correction' }).click();
  await expect(correction.getByRole('alert').first()).toBeVisible();
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  const correctionRetry = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/stock/corrections'));
  await correction.getByRole('button', { name: 'Réessayer cette action' }).click();
  expect((await correctionRetry).status()).toBe(204);
  expect(correctionRequests[1]).toEqual(correctionRequests[0]);
  await page.unroute('**/api/households/*/stock/corrections');
  await expect(addition).toContainText('Cuisine › Tiroir 1 · 2 paquet · Conditionnement');
  const active = await (await page.request.get(stockUrl.href)).json() as Array<{ positionId: string; freezerId: string; locationId: string }>;
  const chosen = active[0];
  await correction.getByLabel('Lot et emplacement de départ').selectOption(chosen.positionId);
  await correction.getByLabel('Précision de la quantité').selectOption('UNKNOWN');
  for (const item of active) {
    const response = await page.request.post(`${stockUrl.href}/changes`, { headers: { origin: stockUrl.origin }, data: {
      commandId: crypto.randomUUID(), positionId: item.positionId, sourceFreezerId: item.freezerId,
      sourceLocationId: item.locationId, operation: 'CONSUME', amount: { kind: 'ALL' },
    } });
    expect(response.status()).toBe(204);
  }
  await correction.getByRole('button', { name: 'Enregistrer la correction' }).click();
  await expect(correction.getByRole('alert').first()).toContainText('incompatible avec l’état actuel');
  await expect(addition).toContainText('Aucun stock enregistré');
  await assertNoAccessibilityViolations(page);
}


async function refreshInventoryInPlace(page: Page) {
  const refreshed = page.waitForResponse((response) =>
    response.request().method() === 'GET' && new URL(response.url()).pathname.endsWith('/stock'));
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    window.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');
    window.dispatchEvent(new Event('visibilitychange'));
  });
  expect((await refreshed).status()).toBe(200);
}

async function verifyUndo(page: Page) {
  await page.getByRole('link', { name: 'Mes foyers' }).click();
  await newHome(page, 'Annulations');
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByLabel('Nom du produit').fill('Soupe');
  await page.getByRole('button', { name: 'Ajouter un produit' }).click();
  await page.getByRole('button', { name: 'Équipements', exact: true }).click();
  await page.getByLabel('Nom du congélateur').fill('Cuisine');
  await page.getByLabel('Modèle').selectOption('upright');
  await page.getByRole('button', { name: 'Ajouter un congélateur' }).click();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  const inventory = page.getByRole('region', { name: 'Inventaire' });
  await inventory.getByLabel('Précision de la quantité').selectOption('EXACT');
  await inventory.getByLabel('Quantité', { exact: true }).fill('2');
  await inventory.getByRole('button', { name: 'Ajouter au stock' }).click();
  const changes = page.getByRole('region', { name: 'Retirer ou déplacer un stock' });
  await changes.getByLabel('Action sur le stock').selectOption('CONSUME');
  await changes.getByLabel('Quantité à retirer').selectOption('MEASURED');
  await changes.getByLabel('Quantité retirée').fill('1');
  await changes.getByRole('button', { name: 'Consommer' }).click();
  await expect(inventory).toContainText('1 pièce');
  const history = page.getByRole('region', { name: 'Historique des mouvements' });
  const consumption = history.getByRole('listitem').filter({ hasText: 'Consommation' });
  const requests: unknown[] = [];
  await page.route('**/api/households/*/stock/undo', async (route) => {
    requests.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.status()).toBe(204);
    if (requests.length === 1) return route.abort('failed');
    await route.fulfill({ response });
  });
  await consumption.getByRole('button', { name: 'Annuler ce mouvement' }).click();
  await expect(history.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  const retryResponse = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/stock/undo'));
  await history.getByRole('button', { name: 'Réessayer cette action' }).click();
  expect((await retryResponse).status()).toBe(204);
  expect(requests[1]).toEqual(requests[0]);
  await page.unroute('**/api/households/*/stock/undo');
  await expect(inventory).toContainText('2 pièce');
  await expect(consumption).toContainText('Mouvement annulé');
  await expect(history).toContainText('Annulation du mouvement');
  await changes.getByLabel('Action sur le stock').selectOption('CONSUME');
  await changes.getByLabel('Quantité à retirer').selectOption('ALL');
  await changes.getByRole('button', { name: 'Consommer' }).click();
  await expect(inventory).toContainText('Aucun stock enregistré');
  const fullRemoval = history.getByRole('listitem').filter({ hasText: 'Consommation' }).first();
  await fullRemoval.getByRole('button', { name: 'Corriger ce stock absent' }).click();
  await history.getByRole('combobox', { name: 'Congélateur', exact: true }).selectOption({ label: 'Cuisine' });
  await history.getByLabel('Précision de la quantité').selectOption('ESTIMATED');
  await history.getByLabel('Quantité', { exact: true }).fill('3');
  await history.getByRole('button', { name: 'Enregistrer la correction' }).click();
  await expect(inventory).toContainText('≈ 3 pièce');
  await expect(history).toContainText('Correction liée au mouvement');
  await assertNoAccessibilityViolations(page);
}

async function verifyIntegratedInventory(page: Page, device: string, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await page.getByRole('link', { name: 'Mes foyers' }).click();
  await newHome(page, `Inventaire intégré ${device}`);
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByLabel('Nom du produit').fill('Ratatouille');
  await page.getByRole('button', { name: 'Ajouter un produit' }).click();
  await page.getByLabel('Rechercher un produit').fill('ratat');
  await expect(page.getByText('Ratatouille', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Équipements', exact: true }).click();
  await page.getByLabel('Nom du congélateur').fill('Cuisine');
  await page.getByLabel('Modèle').selectOption('upright');
  await page.getByRole('button', { name: 'Ajouter un congélateur' }).click();
  await expect(page.getByRole('region', { name: 'Cuisine' })).toBeVisible();
  const freezerForm = page.getByRole('region', { name: 'Congélateurs' });
  await freezerForm.getByLabel('Nom du congélateur').fill('Réserve vide');
  await freezerForm.getByLabel('Modèle').selectOption('upright');
  await freezerForm.getByRole('button', { name: 'Ajouter un congélateur' }).click();
  await expect(page.getByRole('region', { name: 'Réserve vide' })).toBeVisible();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  const inventory = page.getByRole('region', { name: 'Inventaire' });
  await inventory.getByLabel('Emplacement', { exact: true }).selectOption({ label: 'Cuisine › Tiroir 1' });
  await inventory.getByLabel('Précision de la quantité').selectOption('EXACT');
  await inventory.getByLabel('Quantité', { exact: true }).fill('4');
  await inventory.getByRole('button', { name: 'Ajouter au stock' }).click();
  const totals = page.getByRole('region', { name: 'Totaux par produit' });
  await expect(totals).toContainText('4 pièce');
  await inventory.getByLabel('Rechercher dans le stock').fill('RATAT');
  await expect(inventory.locator('strong').filter({ hasText: 'Ratatouille' })).toBeVisible();
  await inventory.getByLabel('Rechercher dans le stock').fill('absent');
  await expect(inventory).toContainText('Aucun stock ne correspond aux filtres.');
  await expect(totals).toContainText('4 pièce');
  await inventory.getByLabel('Rechercher dans le stock').fill('');
  await inventory.getByLabel('Filtrer par congélateur').selectOption({ label: 'Réserve vide' });
  await expect(inventory).toContainText('Aucun stock ne correspond aux filtres.');
  await inventory.getByLabel('Filtrer par congélateur').selectOption({ label: 'Tous les congélateurs' });
  await expect(inventory.locator('strong').filter({ hasText: 'Ratatouille' })).toBeVisible();
  const split = page.getByRole('region', { name: 'Détailler en conditionnements' });
  await split.getByLabel('Lot et emplacement de départ').selectOption({ label: 'Ratatouille · Cuisine › Tiroir 1 · 4 pièce' });
  await split.getByLabel('Quantités (par exemple : 0,25 ; 0,75)').fill('2 ; 2');
  await split.getByRole('button', { name: 'Détailler en conditionnements' }).click();
  await expect(inventory.getByText('2 pièce · Conditionnement', { exact: false })).toHaveCount(2);
  await expect(totals).toContainText('4 pièce');
  const stockUrl = new URL(`/api${new URL(page.url()).pathname}/stock`, page.url());
  const stockResponse = await page.request.get(stockUrl.href);
  expect(stockResponse.status()).toBe(200);
  const positions = await stockResponse.json() as Array<{ positionId: string }>;
  expect(positions).toHaveLength(2);
  const target = positions[0].positionId;
  const changes = page.getByRole('region', { name: 'Retirer ou déplacer un stock' });
  const source = changes.getByLabel('Lot et emplacement de départ');
  await source.selectOption(target);
  await changes.getByLabel('Action sur le stock').selectOption('MOVE');
  await changes.getByLabel('Congélateur de destination').selectOption({ label: 'Cuisine' });
  await changes.getByLabel('Emplacement de destination').selectOption({ label: 'Cuisine › Tiroir 2' });
  await changes.getByRole('button', { name: 'Déplacer le stock' }).click();
  await expect(inventory).toContainText(`Cuisine › Tiroir 2 · 2 pièce · Conditionnement ${target}`);
  await source.selectOption(target);
  await changes.getByLabel('Action sur le stock').selectOption('CONSUME');
  await changes.getByLabel('Quantité à retirer').selectOption('MEASURED');
  await changes.getByLabel('Quantité retirée').fill('1');
  await changes.getByRole('button', { name: 'Consommer' }).click();
  await expect(totals).toContainText('3 pièce');
  const history = page.getByRole('region', { name: 'Historique des mouvements' });
  const consumption = history.getByRole('listitem').filter({ hasText: 'Consommation' }).first();
  await consumption.getByRole('button', { name: 'Annuler ce mouvement' }).click();
  await expect(consumption).toContainText('Mouvement annulé');
  await expect(totals).toContainText('4 pièce');
  const correction = page.getByRole('region', { name: 'Corriger le stock observé' });
  await correction.getByLabel('Lot et emplacement de départ').selectOption(target);
  await correction.getByLabel('Quantité', { exact: true }).fill('3');
  await correction.getByRole('button', { name: 'Enregistrer la correction' }).click();
  await expect(totals).toContainText('5 pièce');
  await expect(history).toContainText('Correction');
  await expect(history).toContainText('Annulation du mouvement');
  await assertNoAccessibilityViolations(page);
}

async function verifyInventoryIsolation(page: Page) {
  const stockedHome = page.url();
  await page.getByRole('link', { name: 'Mes foyers' }).click();
  await newHome(page, 'Inventaire isolé');
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Inventaire' })).toContainText('Aucun stock enregistré');
  await expect(page.getByText('Ratatouille')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Totaux par produit' })).toHaveCount(0);
  await expect(page.getByText('Annulation du mouvement')).toHaveCount(0);
  await page.getByLabel('Changer de foyer').selectOption({ label: 'Inventaire intégré ordinateur' });
  await expect(page).toHaveURL(stockedHome);
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Totaux par produit' })).toContainText('5 pièce');
  await expect(page.getByText('Annulation du mouvement')).toBeVisible();
  await page.getByRole('link', { name: 'Mon compte' }).click();
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await signIn(page, outsider);
  await newHome(page, 'Inventaire autre compte');
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Inventaire' })).toContainText('Aucun stock enregistré');
  await expect(page.getByText('Ratatouille')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Totaux par produit' })).toHaveCount(0);
  await expect(page.getByText('Annulation du mouvement')).toHaveCount(0);
  await page.goto(stockedHome);
  await expect(page.getByRole('alert')).toContainText('Ce foyer n’est plus accessible');
  await expect(page.getByText('Ratatouille')).toHaveCount(0);
}

async function verifyDictation(page: Page) {
  await page.evaluate(() => {
    class Recognition {
      lang = ''; continuous = false;
      onresult: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() { this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'soupe' } }] }); }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    Object.defineProperty(window, 'SpeechRecognition', { value: Recognition, configurable: true });
  });
  await page.getByRole('button', { name: 'Assistant', exact: true }).click();
  const input = page.getByLabel('Votre question');
  await expect(input).toBeEnabled();
  await page.getByRole('button', { name: 'Démarrer la dictée' }).focus();
  await page.keyboard.press('Enter');
  await expect(input).toHaveValue('soupe');
  await expect(page.getByRole('button', { name: 'Envoyer' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Arrêter la dictée' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Démarrer la dictée' })).toBeFocused();
  await expect(page.getByRole('status')).toContainText('Dictée terminée');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Annuler la dictée' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Démarrer la dictée' })).toBeFocused();
  await input.fill('soupe corrigée');
  await expect(page.getByRole('button', { name: 'Envoyer' })).toBeEnabled();
  await assertNoAccessibilityViolations(page);
  await page.getByRole('button', { name: 'Équipements', exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(window, 'SpeechRecognition', { value: undefined, configurable: true });
    Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined, configurable: true });
  });
  await page.getByRole('button', { name: 'Assistant', exact: true }).click();
  await expect(page.getByText(/dictée est indisponible/)).toBeVisible();
  await page.getByLabel('Votre question').focus();
  await page.keyboard.type('Texte manuel');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Envoyer' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Envoyer' })).toBeEnabled();
  await assertNoAccessibilityViolations(page);
}

async function verifyInterruptedClarification(page: Page) {
  type RecoveryIdentity = { requestId: string; conversationId: string };
  const identity = Promise.withResolvers<RecoveryIdentity>();
  const fixture = ({ requestId, conversationId }: RecoveryIdentity) =>
    `/__test/assistant-clarification-crash?requestId=${requestId}&conversationId=${conversationId}`;
  const requests: string[] = [];
  const resumptions: RecoveryIdentity[] = [];
  const recordRequest = (request: Request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/assistant/runs')) requests.push((request.postDataJSON() as RecoveryIdentity).requestId);
    if (path.endsWith('/assistant/requests/resume')) resumptions.push(request.postDataJSON() as RecoveryIdentity);
  };
  page.on('request', recordRequest);
  await page.route('**/assistant/runs', async (route) => {
    const { requestId, conversationId } = route.request().postDataJSON() as RecoveryIdentity;
    const original = { requestId, conversationId };
    expect((await page.request.post(fixture(original))).status()).toBe(204);
    identity.resolve(original);
    await route.continue();
  }, { times: 1 });
  await page.route('**/assistant/runs/*/events?*', async (route) => {
    const original = await identity.promise;
    const stream = new URL(route.request().url());
    expect(stream.pathname.endsWith(`/assistant/runs/${original.requestId}/events`)).toBe(true);
    expect(stream.searchParams.get('conversationId')).toBe(original.conversationId);
    await expect.poll(async () => (await page.request.put(fixture(original))).status()).toBe(204);
    await route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' });
  }, { times: 1 });

  await page.getByLabel('Votre question').fill('Consomme 1 pièce de « Ratatouille »');
  await page.getByRole('button', { name: 'Envoyer', exact: true }).click();
  const resume = page.getByRole('button', { name: 'Reprendre la demande' });
  await expect(resume).toBeEnabled();
  const original = await identity.promise;
  const interrupted = await page.request.get(fixture(original));
  expect(interrupted.status()).toBe(200);
  const before = await interrupted.json() as { receipt: string; attemptId: string };
  expect(before).toMatchObject({ ...original, receipt: expect.stringMatching(/Enregistré : consommer/iu), finalAnswer: null,
    conversationLeaseExpired: true, streamLeaseExpired: true, finalizedTurns: 0, assistantMovements: 1 });
  await expect(page.getByText(before.receipt, { exact: true })).toHaveCount(0);

  const snapshotResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname.endsWith(`/assistant/runs/${original.requestId}`)
      && url.searchParams.get('conversationId') === original.conversationId;
  });
  await resume.click();
  const snapshot = await snapshotResponse;
  expect(snapshot.status()).toBe(200);
  expect(await snapshot.json()).toMatchObject({ status: 'completed', events: expect.arrayContaining([
    expect.objectContaining({ type: 'completed', payload: { message: before.receipt } }),
  ]) });
  await expect(page.getByText(before.receipt, { exact: true }).first()).toBeVisible();

  await expect.poll(async () => {
    const completed = await page.request.get(fixture(original));
    expect(completed.status()).toBe(200);
    return completed.json();
  }).toMatchObject({ ...original, receipt: before.receipt, finalAnswer: before.receipt, finalizedTurns: 1, assistantMovements: 1,
    attemptId: expect.not.stringMatching(before.attemptId) });
  await expect(page.getByRole('listitem').getByText(before.receipt, { exact: true })).toBeVisible();
  page.off('request', recordRequest);
  expect(requests).toEqual([original.requestId]);
  expect(resumptions).toEqual([original]);
}

async function verifyAssistantJourney(page: Page) {
  await page.goto('/');
  await newHome(page, 'Assistant synthétique');
  await page.getByRole('button', { name: 'Assistant', exact: true }).click();
  let attachments = 0;
  await page.route('**/assistant/runs/*/events?*', async (route) => {
    attachments += 1;
    if (attachments === 1) await route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' });
    else await route.continue();
  });
  await page.evaluate(() => {
    class Recognition {
      lang = ''; continuous = false;
      onresult: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() { this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Quel est mon stock ?' } }] }); }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    Object.defineProperty(window, 'SpeechRecognition', { value: Recognition, configurable: true });
  });
  await page.getByRole('button', { name: 'Démarrer la dictée' }).click();
  await page.getByRole('button', { name: 'Arrêter la dictée' }).click();
  await expect(page.getByLabel('Votre question')).toHaveValue('Quel est mon stock ?');
  await page.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await page.getByRole('button', { name: 'Reprendre la demande' }).click();
  await expect(page.getByText('Le stock de ce foyer est vide.')).toBeVisible();
  expect(attachments).toBe(2);
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Inventaire' })).toContainText('Aucun stock enregistré');
  await page.getByRole('button', { name: 'Assistant', exact: true }).click();
  await expect(page.getByText('Quel est mon stock ?')).toBeVisible();
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Supprimer la conversation' }).click();
  await expect(page.getByText('Quel est mon stock ?')).toHaveCount(0);
  await expect(page.getByText('Le stock de ce foyer est vide.')).toHaveCount(0);
  await page.route('**/assistant/runs/*/events?*', async (route) => {
    const stream = new URL(route.request().url());
    const requestId = stream.pathname.split('/').at(-2);
    const conversationId = stream.searchParams.get('conversationId');
    const expired = await page.request.post(`/__test/expire-assistant-run?requestId=${requestId}&conversationId=${conversationId}`);
    expect(expired.status()).toBe(204);
    await route.continue();
  }, { times: 1 });
  await page.getByLabel('Votre question').fill('Quel est le stock après interruption ?');
  await page.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await page.getByRole('button', { name: 'Reprendre la demande' }).click();
  await expect(page.getByText(/Le quota de l’assistant est indisponible pour le moment/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Catalogue', exact: true }).click();
  await page.getByLabel('Nom du produit').fill('Ratatouille');
  await page.getByRole('button', { name: 'Ajouter un produit' }).click();
  await expect(page.getByText('Ratatouille', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Équipements', exact: true }).click();
  await page.getByLabel('Nom du congélateur').fill('Cuisine');
  await page.getByLabel('Modèle').selectOption('upright');
  await page.getByRole('button', { name: 'Ajouter un congélateur' }).click();
  await expect(page.getByRole('region', { name: 'Cuisine' })).toBeVisible();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  const inventory = page.getByRole('region', { name: 'Inventaire' });
  await inventory.getByLabel('Emplacement', { exact: true }).selectOption({ label: 'Cuisine › Tiroir 1' });
  await inventory.getByLabel('Précision de la quantité').selectOption('EXACT');
  await inventory.getByLabel('Quantité', { exact: true }).fill('4');
  await inventory.getByRole('button', { name: 'Ajouter au stock' }).click();
  await expect(page.getByRole('region', { name: 'Totaux par produit' })).toContainText('4 pièce');
  await page.getByRole('button', { name: 'Assistant', exact: true }).click();
  await page.getByLabel('Votre question').fill('Consomme 1 de « Ratatouille »');
  await page.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await page.getByRole('button', { name: 'Préciser l’action 1' }).click();
  await verifyInterruptedClarification(page);
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Totaux par produit' })).toContainText('3 pièce');
  await expect(page.getByRole('region', { name: 'Historique des mouvements' }).getByRole('listitem').filter({ hasText: 'Consommation' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Assistant', exact: true }).click();
  await page.getByLabel('Votre question').fill('Jette 1 pièce de « Ratatouille »');
  await page.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Refuser l’action' })).toBeVisible();
  await page.getByRole('button', { name: 'Refuser l’action' }).click();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Totaux par produit' })).toContainText('3 pièce');
  await page.getByRole('button', { name: 'Assistant', exact: true }).click();
  await page.getByLabel('Votre question').fill('Jette 1 pièce de « Ratatouille »');
  await page.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmer l’action' }).click();
  await expect(page.getByText(/Enregistré : jeter/i).first()).toBeVisible();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Totaux par produit' })).toContainText('2 pièce');
  await page.getByRole('button', { name: 'Préférences', exact: true }).click();
  await page.getByLabel('Habitude').fill('Je range les soupes dans le tiroir haut');
  await page.getByRole('button', { name: 'Proposer', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmer l’action' }).click();
  await expect(page.getByRole('region', { name: 'Préférences' })).toContainText('Je range les soupes dans le tiroir haut');
  await page.getByRole('button', { name: 'Assistant', exact: true }).click();
  await page.getByLabel('Votre question').fill('Quel est mon stock maintenant ?');
  await page.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(page.getByText(/La limite quotidienne de l’assistant est atteinte/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Inventaire', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Totaux par produit' })).toContainText('2 pièce');
}
