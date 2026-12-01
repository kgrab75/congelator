import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { useForm } from '@tanstack/react-form';
import { CircleAlert, LoaderCircle } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { requestError } from '../api/request';

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <div className={error ? 'notice notice-error' : 'notice'} role={error ? 'alert' : 'status'}>
    {error && <CircleAlert aria-hidden="true" size={18} />}{children}
  </div>;
}

export function Loading() {
  const { t } = useTranslation();
  return <div className="loading" role="status"><LoaderCircle aria-hidden="true" size={21} />{t('loading')}</div>;
}

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return <section className="panel" aria-labelledby={id}><h2 id={id}>{title}</h2>{children}</section>;
}

export type FormField = {
  name: string;
  label: string;
  type?: 'text' | 'password' | 'email';
  autoComplete?: string;
  value?: string;
  optional?: boolean;
  options?: { value: string; label: string }[];
};

export function ActionForm({
  fields, submit, onSubmit, reset = true, disabled = false, secondary = false, danger = false,
}: {
  fields: FormField[];
  submit: string;
  onSubmit(values: Record<string, string>): Promise<void>;
  reset?: boolean;
  disabled?: boolean;
  secondary?: boolean;
  danger?: boolean;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [error, setError] = useState('');
  const form = useForm({
    defaultValues: Object.fromEntries(fields.map(({ name, value }) => [name, value ?? ''])),
    onSubmit: async ({ value, formApi }) => {
      setError('');
      try {
        await onSubmit(value);
        if (reset) formApi.reset();
      } catch (error) {
        setError(requestError(error));
      }
    },
  });
  return <form className="form" onSubmit={(event) => {
    event.preventDefault();
    void form.handleSubmit();
  }}>
    {fields.map((definition) => {
      const id = `${formId}-${definition.name}`;
      return <form.Field key={definition.name} name={definition.name}>{(field) =>
        <div className="field">
          <label htmlFor={id}>{definition.label}</label>
          {definition.options
            ? <select id={id} value={field.state.value} onBlur={field.handleBlur}
              onChange={(event) => field.handleChange(event.target.value)} required={!definition.optional} disabled={disabled}>
              {definition.options.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
            : <input id={id} type={definition.type ?? 'text'} autoComplete={definition.autoComplete}
              required={!definition.optional} value={field.state.value} onBlur={field.handleBlur}
              onChange={(event) => field.handleChange(event.target.value)} disabled={disabled} />}
        </div>
      }</form.Field>;
    })}
    {error && <Notice error>{error}</Notice>}
    <form.Subscribe selector={(state) => state.isSubmitting}>{(pending) =>
      <button className={`button ${danger ? 'button-danger' : secondary ? 'button-secondary' : ''}`}
        type="submit" disabled={pending || disabled}>{pending ? t('loading') : submit}</button>
    }</form.Subscribe>
  </form>;
}

export function ConfirmDialog({
  title, description, label, open, onOpenChange, onConfirm,
}: {
  title: string;
  description: string;
  label: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  onConfirm(): Promise<void>;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const initiator = useRef<HTMLElement | null>(null);
  async function confirm() {
    setBusy(true);
    setError('');
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (error) {
      setError(requestError(error));
    } finally {
      setBusy(false);
    }
  }
  return <AlertDialog.Root open={open} onOpenChange={(value) => {
    if (!busy) {
      setError('');
      onOpenChange(value);
    }
  }}>
    <AlertDialog.Portal>
      <AlertDialog.Overlay className="dialog-overlay" />
      <AlertDialog.Content className="dialog" onOpenAutoFocus={() => {
        initiator.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }} onCloseAutoFocus={(event) => {
        if (initiator.current?.isConnected) {
          event.preventDefault();
          initiator.current.focus();
        }
      }}>
        <AlertDialog.Title>{title}</AlertDialog.Title>
        <AlertDialog.Description>{description}</AlertDialog.Description>
        {error && <Notice error>{error}</Notice>}
        <div className="dialog-actions">
          <AlertDialog.Cancel asChild><button type="button" className="button button-secondary" disabled={busy}>{t('cancel')}</button></AlertDialog.Cancel>
          <button type="button" className="button button-danger" disabled={busy} onClick={() => void confirm()}>
            {busy ? t('loading') : label}
          </button>
        </div>
      </AlertDialog.Content>
    </AlertDialog.Portal>
  </AlertDialog.Root>;
}
