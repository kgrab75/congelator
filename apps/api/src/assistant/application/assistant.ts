export interface InventoryFact {
  product: string;
  location: string;
  quantity: string;
}

export interface AssistantPort {
  consult(message: string, readInventory: () => Promise<InventoryFact[] | null>): Promise<void>;
}

export interface AssistantInventory {
  authorize(actor: string, householdId: string): Promise<boolean>;
  list(actor: string, householdId: string): Promise<InventoryFact[] | null>;
}

export class AssistantUnavailable extends Error {}

function parseMessage(input: unknown) {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > 1000) {
    throw new TypeError('Assistant message must contain between 1 and 1000 characters');
  }
  return input.trim();
}

const responseLimit = 8000;
const itemLimit = 50;
const truncationMessage = '\n\nAffichage limité. Consultez l’inventaire complet dans l’onglet Inventaire.';

function displayField(value: string, limit: number) {
  const clean = [...value].map((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : character;
  }).join('').trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function describeInventory(items: InventoryFact[]) {
  if (items.length === 0) return 'Le stock de ce foyer est vide.';
  let response = 'Voici le stock de ce foyer :';
  let displayed = 0;
  for (const { product, quantity, location } of items.slice(0, itemLimit)) {
    const line = `- ${displayField(product, 200)} — ${displayField(quantity, 80)} — ${displayField(location, 300)}`;
    if (response.length + line.length + 1 + truncationMessage.length > responseLimit) break;
    response += `\n${line}`;
    displayed += 1;
  }
  if (displayed < items.length) response += truncationMessage;
  return response;
}

export class Assistant {
  constructor(private readonly agent: AssistantPort, private readonly inventory: AssistantInventory) {}

  async ask(actor: string, householdId: string, input: unknown) {
    const message = parseMessage(input);
    if (!await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
    let facts: InventoryFact[] | null = null;
    let read = false;
    await this.agent.consult(message, async () => {
      facts = await this.inventory.list(actor, householdId);
      read = true;
      if (facts === null) throw new AssistantUnavailable();
      return facts;
    });
    if (!read) return 'Je peux consulter le stock de ce foyer. Que souhaites-tu savoir ?';
    if (facts === null) throw new AssistantUnavailable();
    // The provider may choose whether to call the tool, but it never authors stock facts.
    return describeInventory(facts);
  }
}
