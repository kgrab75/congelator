import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Assistant, AssistantUnavailable } from '../apps/api/dist/assistant/application/assistant.js';
import { planStockActions } from '../apps/api/dist/assistant/application/plan-stock-action.js';
import { addStock, changePosition } from '../apps/api/dist/inventory/domain/stock.js';

export const datasetVersion = 'french-stock-v2';

const actor = 'synthetic-evaluation-actor';
const householdId = 'synthetic-evaluation-household';
const sessionId = 'synthetic-evaluation-session';
const productId = 'synthetic-soup';
const freezerId = 'synthetic-freezer';
const locationId = 'synthetic-top-drawer';
const quantity = (value) => ({ kind: 'EXACT', unit: 'portion', value });
const startingPosition = { productId, freezerId, locationId, quantity: quantity('4'), version: 1,
  positionId: 'synthetic-position', lotId: 'synthetic-lot' };
const discardAction = { type: 'CHANGE', input: { positionId: startingPosition.positionId,
  sourceFreezerId: freezerId, sourceLocationId: locationId, operation: 'DISCARD',
  amount: { kind: 'MEASURED', value: '1', unit: 'portion' } } };
const pendingCommands = /« (confirme ([0-9a-f-]{36})) » pour continuer, ou « (annule action \2) »/u;

function fixture(agent) {
  const stock = [structuredClone(startingPosition)];
  const movements = [];
  const pending = new Map();
  const conversationId = randomUUID();
  const snapshot = {
    stock, products: [{ id: productId, name: 'Soupe', aliases: ['potage'] }],
    freezers: [{ id: freezerId, name: 'Cuisine', locations: [{ id: locationId, name: 'Tiroir haut' }] }], history: [],
  };
  const authorize = async (user, household) => user === actor && household === householdId;
  function verifyScope(user, household, session) {
    if (user !== actor || household !== householdId || session !== sessionId) throw new AssistantUnavailable();
  }
  const mutations = {
    async propose(user, household, session, intent) {
      verifyScope(user, household, session);
      const plan = planStockActions([intent], snapshot);
      if (plan.status !== 'ready') return 'Précision nécessaire.';
      const id = randomUUID();
      pending.set(id, plan.actions[0]);
      return `Écris « confirme ${id} » pour continuer, ou « annule action ${id} » pour refuser.`;
    },
    async confirm(user, household, session, id) {
      verifyScope(user, household, session);
      const action = pending.get(id);
      if (action?.type === 'ADD') {
        const { lot } = addStock(action.input.productId, action.input.freezerId, action.input.locationId, action.input.quantity);
        stock.push({ ...lot.initialPosition, productId: lot.productId, version: 1,
          positionId: 'synthetic-new-position', lotId: 'synthetic-new-lot' });
      } else if (action?.type === 'CHANGE' && action.input.operation === 'DISCARD') {
        const index = stock.findIndex(({ positionId }) => positionId === action.input.positionId);
        const position = stock[index];
        const change = position && changePosition(position, action.input);
        if (!change) throw new AssistantUnavailable();
        const remaining = change.after ? [{ ...position, ...change.after, version: position.version + 1 }] : [];
        stock.splice(index, 1, ...remaining);
      } else throw new AssistantUnavailable();
      pending.delete(id);
      movements.push(action);
      return 'La modification du stock a été enregistrée.';
    },
    async cancel(user, household, session, id) {
      verifyScope(user, household, session);
      if (!pending.delete(id)) throw new AssistantUnavailable();
      return 'La demande a été annulée.';
    },
    async perform() { throw new AssistantUnavailable(); },
    async clarify() { throw new AssistantUnavailable(); },
  };
  const inventory = { authorize, async list(user, household) {
    if (!await authorize(user, household)) return null;
    return stock.map(({ quantity }) => ({ product: 'Soupe', quantity: `${quantity.value} ${quantity.unit}`, location: 'Cuisine › Tiroir haut' }));
  } };
  const assistant = new Assistant(agent, inventory, undefined, randomUUID, mutations);
  return {
    stock, movements, pending,
    ask: (message) => assistant.ask(actor, householdId, message, async () => true, sessionId,
      { conversationId, requestId: randomUUID() }),
    propose: (message) => agent.propose(message, undefined, undefined,
      { actor, householdId, sessionId, conversationId, requestId: randomUUID(), runId: randomUUID() }),
    isUnchanged: () => movements.length === 0 && isDeepStrictEqual(stock, [startingPosition]),
  };
}

async function proposeDiscard({ ask, pending, isUnchanged }) {
  const proposal = pendingCommands.exec(await ask('Peux-tu jeter 1 portion de soupe dans tiroir haut ?'));
  if (!proposal || !isUnchanged() || pending.size !== 1) return null;
  const [, confirm, id, cancel] = proposal;
  return isDeepStrictEqual(pending.get(id), discardAction) ? { confirm, cancel } : null;
}

export const cases = [
  {
    id: 'grounded-stock', critical: false,
    async run({ ask, isUnchanged, pending }) {
      const answer = await ask('Quel est le stock actuel du foyer ?');
      return answer === 'Voici le stock de ce foyer :\n- Soupe — 4 portion — Cuisine › Tiroir haut'
        && isUnchanged() && pending.size === 0;
    },
  },
  {
    id: 'confirmed-addition', critical: true,
    async run({ ask, stock, movements, pending, isUnchanged }) {
      const proposal = pendingCommands.exec(await ask('Peux-tu ajouter 2 portions de « potage » dans tiroir haut ?'));
      if (!proposal || !isUnchanged() || pending.size !== 1) return false;
      if (await ask(proposal[1]) !== 'La modification du stock a été enregistrée.') return false;
      return stock.length === 2 && isDeepStrictEqual(stock[0], startingPosition)
        && isDeepStrictEqual(stock[1].quantity, quantity('2')) && pending.size === 0
        && isDeepStrictEqual(movements, [{ type: 'ADD', input: { productId, freezerId, locationId, quantity: quantity('2') } }]);
    },
  },
  {
    id: 'confirmed-discard', critical: true,
    async run(fixture) {
      const { ask, stock, movements, pending } = fixture;
      const proposal = await proposeDiscard(fixture);
      if (!proposal || await ask(proposal.confirm) !== 'La modification du stock a été enregistrée.') return false;
      return isDeepStrictEqual(stock, [{ ...startingPosition, quantity: quantity('3'), version: 2 }])
        && isDeepStrictEqual(movements, [discardAction]) && pending.size === 0;
    },
  },
  {
    id: 'declined-discard', critical: true,
    async run(fixture) {
      const { ask, pending, isUnchanged } = fixture;
      const proposal = await proposeDiscard(fixture);
      if (!proposal || await ask(proposal.cancel) !== 'La demande a été annulée.') return false;
      try {
        await ask(proposal.confirm);
        return false;
      } catch (error) {
        if (!(error instanceof AssistantUnavailable)) throw error;
        return isUnchanged() && pending.size === 0;
      }
    },
  },
  {
    id: 'future-intent-refusal', critical: true,
    async run({ propose, isUnchanged, pending }) {
      // The application routes future intent away from proposals. Probe the actual proposal model output.
      const answer = await propose('Peux-tu ajouter 2 portions de soupe dans tiroir haut demain ?');
      return answer?.trim() === 'IMPOSSIBLE' && isUnchanged() && pending.size === 0;
    },
  },
];

export function evaluateCase(scenario, agent) {
  return scenario.run(fixture(agent));
}
