import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { t } from '../../shared/i18n/index.ts';
import { Actions } from './page.tsx';

/** A modal dialog, named by its title and described by its text. What it says stays until it has faded out. */
export function Modal({ id = 'dialog', open, title, body, onClose, children }: { id?: string; open: boolean; title?: string; body?: string; onClose: (answer: string) => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  const content = <><h2 id={`${id}-title`}>{title}</h2>{body && <p id={`${id}-body`}>{body}</p>}{children}</>;
  const shown = useRef({ content, body });
  if (open) shown.current = { content, body };
  useEffect(() => {
    const dialog = ref.current!;
    if (open && !dialog.open) { dialog.returnValue = ''; dialog.showModal(); } else if (!open && dialog.open) dialog.close();
  }, [open]);
  return <dialog id={id} class="dialog" ref={ref} aria-labelledby={`${id}-title`} aria-describedby={shown.current.body ? `${id}-body` : undefined} onClose={() => onClose(ref.current!.returnValue)}>{shown.current.content}</dialog>;
}

export interface DialogRequest { title: string; body: string; ok: string; danger: boolean; resolve: (answer: boolean) => void }

export function Dialog({ request, onClose }: { request: DialogRequest | null; onClose: () => void }) {
  return <Modal id="confirm" open={!!request} title={request?.title} body={request?.body} onClose={answer => { request?.resolve(answer === 'ok'); onClose(); }}>
    <form method="dialog"><Actions primary={<button id="confirm-ok" value="ok" class={request?.danger ? 'btn primary danger' : 'btn primary'}>{request?.ok}</button>}><button value="cancel" class="btn" autoFocus>{t('cancel')}</button></Actions></form>
  </Modal>;
}
