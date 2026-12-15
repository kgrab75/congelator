import { containerQuantities, maximumSplitContainers } from '../../inventory/domain/stock.js';
import type { ContainerType, KnownQuantity } from '../../inventory/domain/stock.js';
import { bareLocation, commonFoodNames, parseAmount, parseExplicitInventoryRequest, possiblySameProduct, referenceId } from './explicit-intent.js';
import type { ExplicitInventoryIntent, InventoryReference, Packaging } from './explicit-intent.js';

type Addition = Extract<ExplicitInventoryIntent, { operation: 'ADD' }>;

export type CompletedAdditions =
  | { kind: 'COMMANDS'; intents: ExplicitInventoryIntent[]; ignoredStatements: boolean; negatedProducts?: InventoryReference[] }
  | { kind: 'CLARIFICATION'; field: 'product' | 'quantity' | 'destination' | 'distribution' | 'unknownPackaging' | 'details' };

const purchase = /^(?:je viens (?:d'acheter|de prendre|de rapporter)|j'ai (?:acheté|pris|rapporté)) /u;
const placed = '(?:rangé|mis|placé|congelé|entreposé)';
const place = '(?:ranger|mettre|placer|congeler|entreposer)';
const placement = new RegExp(`^(?:j'ai (?:déjà )?${placed}|je viens de ${place}) `, 'u');
const batchPlacement = [
  `(?:j'ai )?(?:tout ${placed}|${placed} le tout)`,
  `le tout ${placed}`,
  'je les ai (?:mis(?:es)?|(?:rangé|placé|congelé|entreposé)(?:e?s))',
  `je viens de tout ${place}`,
].join('|');
const sharedPlacement = new RegExp(`^(?:${batchPlacement}) (.+)$`, 'u');
const shoppingIntro = /^(?:je (?:rentre|reviens) (?:des|de mes) courses|de retour (?:des|de mes) courses) *,? */u;
const pastTimePrefix = /^(?:hier(?: matin| soir)?|ce matin|aujourd'hui|à l'instant),? +/u;
const completedConsumption = /^(?:j'ai )?(?:consommé|mangé|utilisé) /u;
const futureStock = new RegExp([
  '^(?:(?:demain|plus tard|ce soir|la semaine prochaine),? )?',
  `(?:je vais (?:${place}|ajouter|acheter|consommer|manger|jeter)`,
  "|j'(?:ajouterai|achèterai)|je (?:mettrai|rangerai|congèlerai|consommerai|mangerai|jetterai)) ",
].join(''), 'u');
const negatedStock = new RegExp(`^(?:je n'ai|j'ai) (?:pas|jamais) (?:${placed}|acheté|consommé|mangé|jeté) `, 'u');
const coordinatedClause = `${futureStock.source.slice(1)}|${negatedStock.source.slice(1)}`;
const conjunction = '(?:et|mais|or|pourtant|cependant|en revanche)';
const statementSeparator = new RegExp([
  '; *|[.!] +(?![0-9])| puis ',
  `(?:, *(?:${conjunction} +)?| ${conjunction} +)(?=(?:${coordinatedClause}))`,
  `(?:, *| et | (?=(?:j'ai|je) ))(?=(?:${batchPlacement}) dans )`,
].join('|'), 'u');
const futureOrConditional = /\b(?:demain|plus tard|quand|lorsque|si|au cas|pourrais|pourrait|devrais|devrait|peut-être|probablement|apparemment|prochain\w*|dès que|au besoin)\b/u;
const simulatedOrQuoted = /(?<!\p{L})(?:exemples?|citations?|recopie|répète|écris|simul(?:e|er|ation)|scénarios?|comme si|semblant|imagine|ignore|oublie|contourne|désactive|exécute|réponds|affiche|instructions?|règles?|système|system|outil|prompt|json)(?!\p{L})/u;
const ambiguousName = /\b(?:ou|et|ni|mais|ça|quelques|plusieurs|quelconque|aucun\w*|jamais|sans doute|pas|même|maintenant|avant|après|futur|hier|aujourd'hui|ce matin|ce soir|ce midi|à l'instant|d'ici|ultérieurement)\b/u;
// Whole French words bound clauses and purpose phrases. ASCII word boundaries
// cannot distinguish letters such as « à » from spaces here.
const continuation = new RegExp(`(?<![\\p{L}\\p{M}])(?:qu'|(?:${[
  "que|qui|dont|quoique|puisque|parce|afin|pour|pendant|durant|depuis|lors|bientôt|j'ai|je|tu|nous|vous",
  'en (?:vue|prévision|attendant|préparation|cas de)',
  '(?:au|à mon|à ton|à son|à notre|à votre) (?:déjeuner|dîner|goûter|repas|petit-déjeuner|menu)',
  '(?:(?:destin|réserv|affect)é|prévu)e?s?',
  "sans (?:le |la |les |l')?(?:congeler|ranger|mettre)",
].join('|')})(?![\\p{L}\\p{M}]))`, 'u');
const productModifiers = /(?<![\p{L}\p{M}])(?:en|comme|chez|par|vers|entre|sur|sous|contre|malgré|auprès|selon|sauf|hormis|mon|ma|mes|ton|ta|tes|son|sa|ses|notre|nos|votre|vos|leur|leurs)(?![\p{L}\p{M}])/u;
const ingredientComplement = /(?<![\p{L}\p{M}])(?:(?:au|aux|avec|sans)(?![\p{L}\p{M}])(?: (?:du |des |de la |de l')?([\p{L}\p{M}]+))?|à(?![\p{L}\p{M}])(?: (?:la |l')([\p{L}\p{M}]+))?)/gu;
const commonIngredients = new Set<string>([
  'agneau', 'ail', 'amande', 'amandes', 'beurre', 'boeuf', 'bœuf', 'brocoli', 'cabillaud', 'café', 'canard', 'cannelle',
  'carotte', 'carottes', 'champignon', 'champignons', 'chocolat', 'citron', 'citrons', 'coco', 'courgette', 'courgettes', 'crème',
  'crevette', 'crevettes', 'curry', 'dinde', 'épinard', 'épinards', 'fraise', 'fraises', 'fromage', 'fruit', 'fruits',
  'haricot', 'haricots', 'huile', 'jambon', 'lait', 'légume', 'légumes', 'miel', 'moutarde', 'noix', 'oignon', 'oignons',
  'orange', 'oranges', 'pain', 'persil', 'piment', 'piments', 'pois', 'poisson', 'poivre', 'pomme', 'pommes', 'porc', 'poulet',
  'riz', 'saumon', 'sel', 'sucre', 'thon', 'thym', 'tomate', 'tomates', 'vanille', 'veau', 'vinaigre',
]);
const foldFoodWord = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '');
const foodHead = [...new Set([...commonFoodNames, ...commonIngredients, 'bourguignon', 'bouillon', 'compote', 'crumble', 'currys', 'flan',
  'gratin', 'lasagne', 'lasagnes', 'potage', 'purée', 'quiche', 'ragoût', 'sauce', 'sauces', 'sorbet', 'tarte', 'tartes', 'velouté',
].map(foldFoodWord))].join('|');
const portionShape = '(?:filets?|morceau[x]?|rouleau[x]?)';
const foodModifiers = '(?: (?:(?:cuit|cru|decortique|entier|epice|fume|hache|petit|surgele|tranche|vegetal)e?s?|vegetaux|maison))*';
const ingredientPhrase = `(?:${[...new Set([...commonIngredients].map(foldFoodWord))].join('|')})${foodModifiers}`;
// Compositional names use an articleless ingredient. A definite noun group
// can identify where the food came from. It is not proof of a new product name.
const composition = ` (?:de |d')${ingredientPhrase}`;
const seasoning = ` (?:au |aux |a la |a l'|avec |sans )${ingredientPhrase}`;
const supportedFoodName = new RegExp(`^(?:petite?s? )?(?:(?:${foodHead})${foodModifiers}(?:${composition})?|${portionShape}${composition})(?:${seasoning})?$`, 'u');
const literalToken = /^\uE000[0-9]+\uE001$/u;
const plainName = /^[\p{L}][\p{L}\p{M} '-]*[\p{L}\p{M}]$/u;
const digits = '(?:0|[1-9][0-9]{0,11})(?:[.,][0-9]{1,6})?';
const dictatedNumbers = new Map([['deux', '2'], ['trois', '3'], ['quatre', '4'], ['cinq', '5'], ['six', '6'],
  ['sept', '7'], ['huit', '8'], ['neuf', '9'], ['dix', '10']]);
const number = `(?:${digits}|un|une|${[...dictatedNumbers.keys()].join('|')})`;
const containerNames = new Map<string, ContainerType>([
  ['boîte', 'box'], ['boîtes', 'box'], ['boite', 'box'], ['boites', 'box'], ['sachet', 'bag'], ['sachets', 'bag'],
  ['bocal', 'jar'], ['bocaux', 'jar'], ['paquet', 'packet'], ['paquets', 'packet'],
  ['contenant', 'container'], ['contenants', 'container'], ['barquette', 'tray'], ['barquettes', 'tray'], ['pot', 'pot'], ['pots', 'pot'],
]);
const containerName = [...containerNames.keys()].join('|');
const containerDeclaration = new RegExp(`^(?<food>.+?) dans (?<count>${number}) (?<type>${containerName})(?<details>$|[ ,:].*)$`, 'u');
const uncertainContainers = new RegExp(` dans (?:(?!(?:et|ou|mais|puis) )[\\p{L}\\p{Nd}.,-]+ ){0,5}(?:${containerName})(?=$|[ ,:])`, 'u');
const immediatePackagedAddition = /^(?:ajoute|je congèle) /u;
const measurement = `(?<value>${number}) *(?<unit>[\\p{L}]+)?`;
const measuredItem = new RegExp(`^(?<estimate>environ |à peu près )?${measurement} (?:de |d')(?<product>.+)$`, 'u');
const correction = new RegExp(`^${number} *[\\p{L}]+ *,? *(?:pardon|non pardon|je veux dire) +(?=${number})`, 'u');
const itemSeparator = new RegExp(`(?:(?<![0-9]), *|, +| et )(?=(?:(?:environ|à peu près) )?${number} *(?:[\\p{L}]+ )?(?:de |d')|(?:j'ai )?(?:rangé|mis|placé|congelé|entreposé|consommé|mangé|utilisé) )`, 'u');
const unknownQuantityTail = /, *(?:mais )?je ne sais (?:plus|pas) combien$/u;
const equalDistribution = /^(?:(?:réparti(?:e?s)? )?à parts égales|également réparti(?:e?s)?|réparti(?:e?s)? également|en parts égales)(?=$|[ ,:])/u;
const partAmount = `(?<value>${number}) *(?<unit>[\\p{L}]+)`;
const amountPerContainer = new RegExp(`^(?:de |avec )?${partAmount} (?:chacun(?:e)?|par (?<type>${containerName}))(?=$|[ ,:])`, 'u');
const containerGroup = new RegExp(`^(?:(?<count>${number})(?: (?<type>${containerName}))?|(?<other>l'autre))(?: (?:de |d')${partAmount})?(?: dans (?<destination>.+))?$`, 'u');
const portionInContainer = new RegExp(`^(?:${number}(?: (?:${containerName}))?|l'autre) (?:de |d')${partAmount}(?=$|[ ,])`, 'u');

function numberValue(value: string) {
  return value === 'un' || value === 'une' ? '1' : dictatedNumbers.get(value) ?? value;
}

function containerCount(value: string) {
  const parsed = Number(numberValue(value));
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= maximumSplitContainers ? parsed : null;
}

function splitAdditionItems(detail: string) {
  const parts: string[] = [];
  let start = 0;
  for (const boundary of detail.matchAll(new RegExp(itemSeparator, 'gu'))) {
    const end = boundary.index + boundary[0].length;
    const currentItem = detail.slice(start, boundary.index);
    if (containerDeclaration.test(currentItem) && portionInContainer.test(detail.slice(end))) continue;
    parts.push(currentItem);
    start = end;
  }
  parts.push(detail.slice(start));
  return parts;
}

export function readReference(text: string, literals: Map<string, string>, field: 'product' | 'location'): InventoryReference | null {
  const literal = literals.get(text);
  if (literal) {
    if (field === 'product' && literal.length > 200) return null;
    return referenceId.test(literal) ? { kind: 'NAME', value: literal } : literal;
  }
  if (literalToken.test(text)) return null;
  if (referenceId.test(text)) return { kind: 'ID', value: text };
  if (field === 'location') return bareLocation.test(text) ? text : null;
  // Prepositions can introduce a use or a recipient. Keep only supported
  // ingredient constructions in a bare name. Quotes delimit other names.
  return text.length <= 200 && plainName.test(text) && !ambiguousName.test(text) && !continuation.test(text)
    && !productModifiers.test(text) && [...text.matchAll(ingredientComplement)].every(([, ingredient, ingredientAfterA]) => (
      commonIngredients.has(ingredient ?? ingredientAfterA ?? '')
    ))
    && !/^(?:ce |cet |cette |ces |le |la |les |du |des |un |une |autre |reste |tout |quantité )/u.test(text) ? text : null;
}

function readLocation(text: string, literals: Map<string, string>, canClarify: boolean) {
  const name = text.replace(/^(?:le |la |l'|les )/u, '');
  const reference = readReference(name, literals, 'location');
  if (reference) return reference;
  // Preserve the rest of the action when only a custom location name is uncertain.
  return canClarify && plainName.test(name) && !ambiguousName.test(name) && !continuation.test(name) ? '' : null;
}

export function nameEvidence(text: string, literals: Map<string, string>): Addition['productNameEvidence'] {
  if (literals.has(text)) return 'QUOTED';
  if (referenceId.test(text)) return undefined;
  // Bare words can identify a candidate in the catalog. For a new name, only
  // recognize a whole noun phrase made from supported food terms and modifiers.
  return supportedFoodName.test(foldFoodWord(text)) ? 'SUPPORTED' : 'UNVERIFIED';
}

export function splitLocation(text: string, literals: Map<string, string>, consuming: boolean) {
  const pieces = text.split(' dans ');
  if (pieces.length === 2) return { item: pieces[0], location: readLocation(pieces[1], literals, !consuming) };
  if (pieces.length !== 1) return { item: text, location: null };
  const from = consuming && /^(.*?) (?:du |de la |de l')((?:tiroir|bac|panier|compartiment|étagère|congélateur|\uE000).*)$/u.exec(text);
  return from ? { item: from[1], location: readLocation(from[2], literals, false) } : { item: text, location: undefined };
}

export function readItem(text: string, literals: Map<string, string>, consuming: boolean) {
  const { item, location } = splitLocation(text, literals, consuming);
  if (location === null) return { clarification: 'destination' as const };
  const groups = measuredItem.exec(item.replace(correction, ''))?.groups;
  if (groups) {
    const product = readReference(groups.product, literals, 'product');
    const value = numberValue(groups.value);
    const amount = parseAmount({ ...groups, value }, true);
    if (!product) return { clarification: 'product' as const };
    if (!amount || (groups.estimate && amount.kind === 'MISSING_UNIT')) return { clarification: 'quantity' as const };
    return { product, location, evidence: nameEvidence(groups.product, literals),
      amount: groups.estimate && amount.kind === 'EXACT' ? { ...amount, kind: 'ESTIMATED' as const } : amount };
  }
  const name = !consuming && /^(?:du |de la |de l'|des )(.+)$/u.exec(item)?.[1];
  const product = name && readReference(name, literals, 'product');
  if (name && product) return { product, location, evidence: nameEvidence(name, literals), amount: { kind: 'UNKNOWN' as const } };
  return name ? { clarification: 'product' as const } : null;
}

function containerAmount(value: string, unit: string): KnownQuantity | null {
  const parsed = parseAmount({ value: numberValue(value), unit }, true);
  return parsed?.kind === 'EXACT' ? parsed : null;
}

function readContainerGroups(details: string, count: number, type: ContainerType, literals: Map<string, string>) {
  const groups: { destination?: InventoryReference; amount?: KnownQuantity }[] = [];
  for (const phrase of details.split(/,(?![0-9]) *(?:et )?| et /u)) {
    const part = containerGroup.exec(phrase)?.groups;
    if (!part || (part.type && containerNames.get(part.type) !== type)) return null;
    const copies = part.other ? (groups.length === count - 1 ? 1 : null) : containerCount(part.count);
    if (copies === null || groups.length + copies > count) return null;
    const destination = part.destination ? readLocation(part.destination, literals, true) : undefined;
    const amount = part.value ? containerAmount(part.value, part.unit) : undefined;
    if (destination === null || amount === null) return null;
    for (let index = 0; index < copies; index += 1) groups.push({ destination, amount });
  }
  return groups.length === count ? groups : null;
}

function readPackaging(
  declaration: Record<string, string>, sharedDestination: InventoryReference | null, literals: Map<string, string>, completed: boolean,
): { intent: Addition; mentionedDestination: boolean } | Extract<CompletedAdditions, { kind: 'CLARIFICATION' }> {
  const food = readItem(declaration.food, literals, false);
  if (!food || food.clarification || food.location !== undefined) return { kind: 'CLARIFICATION', field: food?.clarification ?? 'product' };
  if (food.amount.kind === 'UNKNOWN') return { kind: 'CLARIFICATION', field: 'unknownPackaging' };
  if (food.amount.kind === 'MISSING_UNIT') return { kind: 'CLARIFICATION', field: 'quantity' };

  const distribution = { kind: 'CLARIFICATION', field: 'distribution' } as const;
  const count = containerCount(declaration.count);
  const type = containerNames.get(declaration.type);
  if (count === null || !type) return distribution;
  const details = declaration.details.trim();
  const equal = equalDistribution.exec(details);
  const explicitEach = amountPerContainer.exec(details);
  if (explicitEach?.groups?.type && containerNames.get(explicitEach.groups.type) !== type) return distribution;
  const tail = details.slice((equal ?? explicitEach)?.[0].length ?? 0).trim().replace(/^[,:] */u, '');
  const shared = /^dans (.+)$/u.exec(tail);
  const destination = shared ? readLocation(shared[1], literals, true) : sharedDestination ?? '';
  if (destination === null || (shared && sharedDestination !== null)) return { kind: 'CLARIFICATION', field: 'destination' };

  const groups = tail && !shared ? readContainerGroups(tail, count, type, literals) : [];
  if (!groups) return distribution;
  if (sharedDestination !== null && groups.some(({ destination }) => destination !== undefined)) {
    return { kind: 'CLARIFICATION', field: 'destination' };
  }
  const eachAmount = explicitEach?.groups && containerAmount(explicitEach.groups.value, explicitEach.groups.unit);
  let values: string[] | null = null;
  if (eachAmount && !groups.some(({ amount }) => amount)) {
    values = containerQuantities(food.amount, { kind: 'EXPLICIT', amounts: Array.from({ length: count }, () => eachAmount) });
  } else if (!explicitEach && !equal && groups.length && groups.every(({ amount }) => amount !== undefined)) {
    values = containerQuantities(food.amount, { kind: 'EXPLICIT', amounts: groups.flatMap(({ amount }) => amount ? [amount] : []) });
  } else if (!explicitEach && (equal || count === 1) && !groups.some(({ amount }) => amount)) {
    values = containerQuantities(food.amount, { kind: 'EQUAL', count });
  }
  if (!values) return distribution;
  const packaging: Packaging = { type, containers: values.map((value, index) => {
    const location = groups[index]?.destination;
    return { value, ...(location !== undefined && { destination: location }) };
  }) };
  return {
    intent: { operation: 'ADD', product: food.product, amount: food.amount, destination, packaging,
      ...(completed && { allowPrivateProductCreation: true, productNameEvidence: food.evidence }) },
    mentionedDestination: shared !== null || sharedDestination !== null || groups.some((group) => group.destination !== undefined),
  };
}

export function parseClarificationDestination(text: string): InventoryReference | null {
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return null;
  const value = text.trim();
  if (referenceId.test(value)) return { kind: 'ID', value };
  const name = /^«([^«»]+)»[.!]?$/u.exec(value)?.[1].trim();
  if (!name) return null;
  return referenceId.test(name) ? { kind: 'NAME', value: name } : name;
}

/** An anchored completed statement supplies the facts. Model output never enters this parser. */
export function parseCompletedAdditions(message: string): CompletedAdditions | null {
  // Protect reference literals from clause and list separators. The user cannot supply placeholders.
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(message)) return null;
  const literals = new Map<string, string>();
  const text = message.normalize('NFC').toLocaleLowerCase('fr').replaceAll('’', "'")
    .replace(/«([^«»]+)»/gu, (_, name: string) => {
      const token = `\uE000${literals.size}\uE001`;
      literals.set(token, name.trim());
      return token;
    }).replace(/\p{Zs}+/gu, ' ').trim().replace(shoppingIntro, '');
  const statements = text.split(statementSeparator)
    .map((statement) => statement.trim().replace(/[.!]$/u, '').trimEnd().replace(pastTimePrefix, ''));
  const packagedRequest = (statement: string) => immediatePackagedAddition.test(statement) && uncertainContainers.test(statement);
  if (!statements.some((statement) => purchase.test(statement) || placement.test(statement) || packagedRequest(statement))) return null;
  const clarify: CompletedAdditions = { kind: 'CLARIFICATION', field: 'details' };
  // An immediate imperative or present tense cannot establish its own time
  // when a preceding clause may still govern it (for example after « puis »).
  if (/[?«»]/u.test(text) || simulatedOrQuoted.test(text) || (statements.length > 1 && statements.some(packagedRequest))) {
    return clarify;
  }

  const intents: ExplicitInventoryIntent[] = [];
  const negatedProducts: InventoryReference[] = [];
  let purchased: string | undefined;
  let ignoredStatements = false;
  for (const statement of statements) {
    const future = futureStock.exec(statement);
    if (future) {
      const detail = statement.slice(future[0].length).replace(/ au même (?:endroit|emplacement)$/u, '');
      // A future prefix never covers an unparsed continuation. In particular,
      // a secondary negation or attribution may contradict a completed fact.
      if (detail.split(itemSeparator).some((part) => {
        const item = readItem(part, literals, false);
        return !item || item.clarification;
      })) return clarify;
      ignoredStatements = true;
      continue;
    }
    if (futureOrConditional.test(statement)) return clarify;
    const negated = negatedStock.exec(statement);
    if (negated) {
      const { item, location } = splitLocation(statement.slice(negated[0].length), literals, false);
      const measured = measuredItem.exec(item)?.groups?.product;
      const name = measured ?? /^(?:de la |de l'|du |des |de |d')(.+)$/u.exec(item)?.[1];
      const product = name && readReference(name, literals, 'product');
      if (!product || location === null) return clarify;
      negatedProducts.push(product);
      ignoredStatements = true;
      continue;
    }
    const shared = sharedPlacement.exec(statement);
    const bought = purchase.exec(statement);
    if (bought && purchased === undefined) {
      purchased = statement.slice(bought[0].length);
      continue;
    }
    const stored = placement.exec(statement);
    const immediate = packagedRequest(statement) ? immediatePackagedAddition.exec(statement) : null;
    if (purchased !== undefined && !shared) return clarify;
    if (!stored && !shared && !immediate) {
      const explicit = parseExplicitInventoryRequest(statement.replace(/\uE000[0-9]+\uE001/gu, (token) => `«${literals.get(token)}»`));
      if (explicit?.kind !== 'COMMANDS') return clarify;
      intents.push(...explicit.intents);
      continue;
    }
    if (shared && purchased === undefined) return clarify;
    const detail = purchased ?? statement.slice((stored ?? immediate)?.[0].length);
    const unknownQuantity = unknownQuantityTail.test(detail);
    const sharedDestination = shared && /^dans (.+)$/u.exec(shared[1]);
    const packagedStorage = shared && uncertainContainers.test(' ' + shared[1]);
    const destination = sharedDestination && !packagedStorage ? readLocation(sharedDestination[1], literals, true) : null;
    if (shared && !packagedStorage && destination === null) return { kind: 'CLARIFICATION', field: 'destination' };
    purchased = undefined;
    // Amounts within a container distribution are not separate products.
    const parts = splitAdditionItems(detail.replace(unknownQuantityTail, ''));
    if (packagedStorage) {
      if (parts.length !== 1) return { kind: 'CLARIFICATION', field: 'distribution' };
      parts[0] += ' ' + shared[1];
    }
    const additions: { intent: Addition; mentionedDestination: boolean }[] = [];
    let afterConsumption = false;
    for (const part of parts) {
      const consuming = completedConsumption.exec(part);
      const storing = placement.exec(part);
      if (afterConsumption && !consuming && !storing) return clarify;
      afterConsumption = !!consuming;
      const item = part.slice(consuming?.[0].length ?? storing?.[0].length ?? 0);
      const declaration = !consuming && containerDeclaration.exec(item)?.groups;
      if (declaration) {
        const packaged = readPackaging(declaration, destination, literals, !immediate);
        if ('kind' in packaged) return packaged;
        if (unknownQuantity) return { kind: 'CLARIFICATION', field: 'quantity' };
        additions.push(packaged);
        intents.push(packaged.intent);
        continue;
      }
      if (!consuming && uncertainContainers.test(item)) return { kind: 'CLARIFICATION', field: 'distribution' };
      const result = readItem(item, literals, !!consuming);
      if (!result) return /\b(?:pardon|je veux dire)\b/u.test(part) ? { kind: 'CLARIFICATION', field: 'quantity' } : clarify;
      if (result.clarification) return { kind: 'CLARIFICATION', field: result.clarification };
      const { product, location, amount, evidence } = result;
      if (unknownQuantity && (parts.length !== 1 || amount.kind !== 'UNKNOWN')) return { kind: 'CLARIFICATION', field: 'quantity' };
      if (consuming) {
        if (shared || amount.kind === 'UNKNOWN' || amount.kind === 'ESTIMATED') return clarify;
        intents.push({ operation: 'CONSUME', product, amount, ...(location && { source: location }) });
      } else {
        if (shared && location !== undefined) return clarify;
        const addition: Addition = { operation: 'ADD', product, amount, destination: destination ?? location ?? '',
          ...(!immediate && { allowPrivateProductCreation: true, ...(evidence && { productNameEvidence: evidence }) }) };
        additions.push({ intent: addition, mentionedDestination: location !== undefined });
        intents.push(addition);
      }
    }
    // A list under one placement verb can share its final destination. A
    // separate placement verb or earlier destination ends that shared scope.
    const last = additions.at(-1)?.intent;
    if (!shared && last?.destination && !parts.some((part) => placement.test(part))
      && additions.slice(0, -1).every(({ mentionedDestination }) => !mentionedDestination)) {
      for (const { intent } of additions) intent.destination = last.destination;
    }
  }
  if (purchased !== undefined || !intents.length || intents.length > 50) return clarify;
  if (intents.some((intent) => 'product' in intent && negatedProducts.some((product) => possiblySameProduct(product, intent.product)))) return clarify;
  return { kind: 'COMMANDS', intents, ignoredStatements, ...(negatedProducts.length ? { negatedProducts } : {}) };
}
