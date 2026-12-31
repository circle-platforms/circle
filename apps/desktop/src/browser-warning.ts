import pageCss from 'circle-design/page-css';
import { btnClass } from 'circle-design/components/button';
import { KV_PARTS, kvClass } from 'circle-design/components/description-list';
import { ERROR_PARTS, errorClass } from 'circle-design/components/error-state';
import { linkClass } from 'circle-design/components/link';
import type { BrowserCertificate } from './contracts';
export { privateHost } from '../../../src/browser/hosts.js';

// The scheme of the certificate warning Circle shows inside a tab, as Chrome does. Pages
// cannot reach it: navigations to it are refused unless they are the warning's own buttons.
export const WARNING_SCHEME = 'circle-warning';

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]!,
  );

export interface WarningPage {
  token: string;
  certificate: BrowserCertificate;
  dark: boolean;
  text: (english: string) => string;
  lang: string;
  nonce: string;
}

/** Chrome's privacy error, in Circle's design-library styles (light and dark): one page the user
 *  and the model both use. */
export function warningPage({
  token,
  certificate,
  dark,
  text,
  lang,
  nonce,
}: WarningPage): string {
  const host = escape(certificate.host);
  const fill = (value: string) => escape(text(value)).replace('{host}', host);
  const date = (seconds: number) =>
    escape(new Date(seconds * 1000).toISOString().slice(0, 10));
  const code =
    'NET::' +
    (certificate.error.match(/ERR_[A-Z0-9_]+/i)?.[0].toUpperCase() ??
      certificate.error);
  const fact = (label: string, value: string) =>
    `<div><dt>${escape(text(label))}</dt><dd>${value}</dd></div>`;
  return `<!doctype html><html lang="${escape(lang)}" data-theme="${dark ? 'dark' : 'light'}"><head><meta charset="utf-8"><title>${escape(text('Privacy error'))}</title>
<style>${pageCss}</style></head><body><main class="${errorClass({ page: true })}">
<span class="${ERROR_PARTS.art}" aria-hidden="true"><svg width="44" height="44" viewBox="0 0 48 48"><path d="M24 3 47 43H1Z" fill="currentColor"/><path d="M22 16h4v13h-4zm0 18h4v4h-4z" fill="var(--surface-0)"/></svg></span>
<h1 class="${ERROR_PARTS.title}">${escape(text('Your connection is not private'))}</h1>
<p class="${ERROR_PARTS.text}">${fill('Attackers might be trying to steal your information from {host} (for example, passwords, messages or credit cards).')}</p>
<code class="${ERROR_PARTS.code}">${escape(code)}</code>
<div class="${ERROR_PARTS.actions} ${ERROR_PARTS.ends}">
<button type="button" id="advanced" class="${btnClass({ variant: 'secondary' })}" aria-expanded="false" data-circle-action="advanced">${escape(text('Advanced'))}</button>
<button type="button" id="back" class="${btnClass({ variant: 'primary' })}" data-circle-action="back">${escape(text('Back to safety'))}</button>
</div>
<section id="details" class="${ERROR_PARTS.details}" hidden>
<p class="${ERROR_PARTS.text}">${fill('This server could not prove that it is {host}; its security certificate is not trusted by your device. This may be caused by a misconfiguration or an attacker intercepting your connection.')}</p>
<p class="${ERROR_PARTS.text}"><a id="proceed" class="${linkClass()}" data-circle-action="proceed" href="${WARNING_SCHEME}://${token}/proceed">${fill('Proceed to {host} (unsafe)')}</a></p>
<dl class="${kvClass({ wide: true })}">
${fact('Issued to', escape(certificate.subject))}
${fact('Issued by', escape(certificate.issuer))}
${fact('Valid from', date(certificate.validStart))}
${fact('Valid until', date(certificate.validExpiry))}
${fact('SHA-256 fingerprint', `<code class="${KV_PARTS.mono}">${escape(certificate.fingerprint)}</code>`)}
</dl>
</section>
</main>
<script nonce="${nonce}">
const advanced = document.getElementById('advanced');
const details = document.getElementById('details');
advanced.addEventListener('click', () => {
  details.hidden = !details.hidden;
  advanced.setAttribute('aria-expanded', String(!details.hidden));
  advanced.textContent = details.hidden ? ${JSON.stringify(text('Advanced'))} : ${JSON.stringify(text('Hide advanced'))};
});
document.getElementById('back').addEventListener('click', () => {
  location.href = ${JSON.stringify(`${WARNING_SCHEME}://${token}/back`)};
});
</script></body></html>`;
}
