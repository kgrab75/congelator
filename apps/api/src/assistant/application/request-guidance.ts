export const manualStockGuidance = 'Ouvre l’inventaire et l’historique du stock pour vérifier la situation. Tu peux enregistrer un mouvement dans l’inventaire.';

export const checkStockBeforeRepeating = 'Consulte le stock et l’historique avant de répéter une action.';

export const quotaConfigurationUnavailable = 'La configuration des quotas de l’assistant est indisponible.';

const relativeWithdrawal = /^(?:(?:consomme|mange|utilise|retire|jette)|j'ai (?:consommé|mangé|utilisé|retiré|jeté)|je viens (?:de (?:consommer|manger|retirer|jeter)|d'utiliser)|(?:peux-tu|pouvez-vous) (?:consommer|manger|utiliser|retirer|jeter)) +(?:(?:la moitié|le quart|les trois quarts|le tiers|les deux tiers|le reste|la totalité|[0-9]{1,3} *%) +(?:de |d'|du |des )|tout le |toute la |tous les |toutes les )\S/u;
const recipeRequest = /^(?:(?:donne|propose|suggère)-moi|(?:peux-tu|pouvez-vous) (?:me )?(?:donner|proposer|suggérer)) +(?:une recette|des recettes)(?:[.!?]?$| +)/u;

export function unsupportedRequestGuidance(message: string): string | undefined {
  const wording = message.normalize('NFC').toLocaleLowerCase('fr').replaceAll('’', "'").replace(/[\p{Zs}]+/gu, ' ');
  if (relativeWithdrawal.test(wording)) {
    return `L’assistant ne sait pas encore enregistrer un retrait exprimé en fraction ou en totalité du stock. Aucun retrait n’a été enregistré pour cette demande. ${manualStockGuidance}`;
  }
  if (recipeRequest.test(wording)) return `L’assistant ne peut pas proposer de recettes. ${manualStockGuidance}`;
  return undefined;
}
