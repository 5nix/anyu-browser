import { getDomain } from 'tldts';

/**
 * Returns the registrable domain (eTLD+1) for a hostname.
 * IPv4, IPv6, `localhost`, and single-label hosts are returned whole.
 */
export function registrableDomain(hostname: string): string {
  // Without validation: Chromium also loads hosts such as `-x.evil.example`, which must not be shown whole.
  const domain = getDomain(hostname, { allowPrivateDomains: true, validateHostname: false });
  return domain ? domain + (hostname.endsWith('.') ? '.' : '') : hostname;
}

export interface AddressDisplay {
  full: string;
  host: string;
  sub: string;
  domain: string;
  rest: string;
}

export function addressDisplay(value: string): AddressDisplay {
  if (!value || value === 'about:blank') return { full: '', host: '', sub: '', domain: '', rest: '' };
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    const full = url.href;
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const rest = `${url.pathname}${url.search}${url.hash}`;
      const reg = registrableDomain(url.hostname);
      let sub = url.hostname.length > reg.length && url.hostname.endsWith(`.${reg}`)
        ? url.hostname.slice(0, url.hostname.length - reg.length)
        : '';
      if (url.protocol === 'https:' && sub.toLowerCase().startsWith('www.')) sub = sub.slice(4);
      const port = url.port ? `:${url.port}` : '';
      const domain = `${reg}${port}`;
      return { full, host: `${sub}${domain}`, sub, domain, rest: rest === '/' ? '' : rest };
    }
    return { full, host: full, sub: '', domain: full, rest: '' };
  } catch {
    return { full: value, host: value, sub: '', domain: value, rest: '' };
  }
}
