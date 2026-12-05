import { useTranslation } from 'react-i18next';

export function AssistantInventory({ count }: { count: number }) {
  const { t } = useTranslation();
  return <p>{t('assistantInventoryCount', { count })}</p>;
}

export type AssistantInteractionData =
  | { kind: 'confirmation'; actionId: string; message: string }
  | { kind: 'clarification'; message: string; clarificationId?: string; slots?: number[] };

/** Only these locally defined components can be rendered from an assistant event. */
export function AssistantInteraction({ interaction, disabled, onDecision, onClarify }: {
  interaction: AssistantInteractionData;
  disabled: boolean;
  onDecision: (actionId: string, decision: 'confirm' | 'cancel') => void;
  onClarify?: (id: string, slot: number) => void;
}) {
  const { t } = useTranslation();
  switch (interaction.kind) {
    case 'clarification': return <div>
      <p>{interaction.message}</p>
      {interaction.clarificationId && interaction.slots?.map((slot) => <button key={slot} type="button"
        className="button button-secondary" disabled={disabled}
        onClick={() => onClarify?.(interaction.clarificationId!, slot)}>{t('assistantClarifyAction', { number: slot })}</button>)}
      {interaction.clarificationId && <button type="button" className="button button-secondary" disabled={disabled}
        onClick={() => onDecision(interaction.clarificationId!, 'cancel')}>{t('assistantCancelRemaining')}</button>}
    </div>;
    case 'confirmation': return <div>
      <p>{interaction.message}</p>
      <button type="button" className="button" disabled={disabled}
        onClick={() => onDecision(interaction.actionId, 'confirm')}>{t('assistantConfirmAction')}</button>
      <button type="button" className="button button-secondary" disabled={disabled}
        onClick={() => onDecision(interaction.actionId, 'cancel')}>{t('assistantCancelAction')}</button>
    </div>;
  }
}
