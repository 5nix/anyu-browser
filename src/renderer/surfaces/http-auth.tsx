import { useLayoutEffect, useRef } from 'preact/hooks';
import { t } from '../../shared/i18n/index.ts';
import type { ShellState } from '../../shared/ipc.ts';
import { cave } from '../bridge.ts';
import { Icon, Surface } from '../ui/index.tsx';
import { Actions } from '../ui/page.tsx';

export function HttpAuthPrompt({ state, open }: { state: ShellState; open: boolean }) {
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const prompt = state.httpAuthPrompt;
  useLayoutEffect(() => {
    const user = username.current, secret = password.current;
    if (open) { if (user) user.value = ''; if (secret) secret.value = ''; user?.focus(); }
    return () => { if (user) user.value = ''; if (secret) secret.value = ''; };
  }, [prompt?.id, open]);
  if (!prompt) return null;
  return <Surface name="httpAuth" anchor={state.surface!.anchor} placement="center" open={open} label={`${t('auth_title')} · ${prompt.origin}`}>
    <h2 class="card-title prompt-heading"><Icon name="key-round" /><span>{prompt.origin}</span></h2>
    <p>{t('auth_title')}</p>
    {prompt.realm && <p>{t('auth_realm', { realm: prompt.realm })}</p>}
    {prompt.origin.startsWith('http:') && <p class="auth-warning"><Icon name="triangle-alert" />{t('auth_insecure')}</p>}
    {prompt.error && <p role="alert">{t('auth_invalid')}</p>}
    <form onSubmit={e => { e.preventDefault(); void cave.respondHttpAuth(prompt.id, { username: username.current!.value, password: password.current!.value }); }}>
      <label>{t('auth_username')}<input ref={username} autoComplete="off" /></label>
      <label>{t('auth_password')}<input ref={password} type="password" autoComplete="off" /></label>
      <Actions primary={<button class="btn primary" type="submit">{t('auth_submit')}</button>}><button type="button" class="btn" onClick={() => cave.respondHttpAuth(prompt.id, null)}>{t('auth_cancel')}</button></Actions>
    </form>
  </Surface>;
}
