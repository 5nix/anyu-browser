// What the internal pages (settings, history, bookmarks, the error page) are made of. Their look is in ui.css.
import type { ComponentChildren } from 'preact';
import { platformClass } from '../bridge.ts';
import { t } from '../../shared/i18n/index.ts';
import { Icon } from './index.tsx';

/** One column with its heading. `section` makes it a category of the settings page, which has the h1 in its navigation. */
export function Page({ title, section, hidden, class: className = '', children }: { title: ComponentChildren; section?: string; hidden?: boolean; class?: string; children?: ComponentChildren }) {
  return section
    ? <section data-section={section} class={`page ${className}`} hidden={hidden}><h2 class="page-title">{title}</h2>{children}</section>
    : <main class={`page ${className}`}><h1 class="page-title">{title}</h1>{children}</main>;
}

type RowProps = {
  title: ComponentChildren; hint?: ComponentChildren;
  /** An icon or dot in front of the text. */
  lead?: ComponentChildren;
  /** Makes the text a button that opens the entry. */
  onOpen?: (e: MouseEvent) => void;
  /** Stands in front of everything and outside that button, such as a checkbox. */
  before?: ComponentChildren;
  /** The whole line belongs to its one control. */
  label?: boolean;
  class?: string; id?: string; children?: ComponentChildren;
};
/** One line of a list or card: what it is on the left, its controls on the right. */
export function Row({ title, hint, lead, onOpen, before, label, class: className = '', id, children }: RowProps) {
  const text = <>{lead}<span class="label"><b>{title}</b>{hint && <small>{hint}</small>}</span></>;
  const content = <>{before}{onOpen ? <button type="button" class="visit" onClick={onOpen}>{text}</button> : text}{children}</>;
  return label ? <label class={`row ${className}`} id={id}>{content}</label> : <div class={`row ${className}`} id={id}>{content}</div>;
}

/** Stands where a list would: nothing yet, nothing found, or it could not be read. */
export function Empty({ icon, title, hint, children }: { icon: string; title: string; hint?: string; children?: ComponentChildren }) {
  return <div class="empty" role="status"><Icon name={icon} /><b>{title}</b>{hint && <p>{hint}</p>}{children}</div>;
}

/** The buttons that end a dialog or form. macOS has the main one last, Windows first; the DOM follows, so Tab does too. */
export function Actions({ primary, children, class: className = '' }: { primary: ComponentChildren; children?: ComponentChildren; class?: string }) {
  return <div class={`actions ${className}`}>{platformClass === 'mac' ? <>{children}{primary}</> : <>{primary}{children}</>}</div>;
}

/** A line about something that happened. `sticky` keeps it in sight however far the page is scrolled. */
export function Notice({ tone = 'warn', icon = tone === 'info' ? 'info' : 'triangle-alert', sticky, onClose, children, actions, id }: { tone?: 'danger' | 'warn' | 'info'; icon?: string; sticky?: boolean; onClose?: () => void; actions?: ComponentChildren; id?: string; children: ComponentChildren }) {
  return <div id={id} class={`notice ${tone}${sticky ? ' sticky' : ''}`} role={tone === 'danger' ? 'alert' : 'status'}>
    <Icon name={icon} /><span>{children}</span>{actions}
    {onClose && <button type="button" class="icon-btn sm" title={t('set.nodes.close')} aria-label={t('set.nodes.close')} onClick={onClose}><Icon name="x" /></button>}
  </div>;
}
