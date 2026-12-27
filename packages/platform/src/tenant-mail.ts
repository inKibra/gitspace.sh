import { accountUrl, domainsFromSettings } from '@gitspace/protocol-environment/domains';
import { tenantIdSchema } from '@gitspace/protocol/deployment';
import { parseSubaddressedEmail, PlatformMailReplySchema } from '@gitspace/protocol/mail-contract';

/** The team a mail address is of, `<workspace>.<team>[+tag]@<mail domain>`; null for any other address. Cloudflare's
 * catch-all rule covers a zone's own domain only, not its subdomains, so the team is in the part before the `@`. */
function teamOfAddress(address: string, mailDomain: string | undefined): string | null {
  const parsed = parseSubaddressedEmail(address);
  if (!mailDomain || parsed?.domain !== mailDomain) return null;
  const team = tenantIdSchema.safeParse(/^.+\.([^.]+)$/u.exec(parsed.baseLocal)?.[1]);
  return team.success ? team.data : null;
}

/** Hands a message Email Routing received to the team it is for, whose account Worker stores or refuses it. A failure
 * throws: Cloudflare answers it as temporary, so the sender tries again. */
export async function deliverTenantMail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const team = teamOfAddress(message.to, env.MAIL_DOMAIN);
  if (team === null || await env.DEPLOYMENTS.getByName(team).tenantConfig() === null) { message.setReject('Unknown recipient'); return; }
  if ((await env.TENANT_CONTROL.getByName(team).get()).status !== 'active') { message.setReject('This team receives no mail now'); return; }
  const url = new URL('/__platform/mail', accountUrl(domainsFromSettings(env), team));
  url.search = new URLSearchParams({ from: message.from, to: message.to, size: String(message.rawSize) }).toString();
  const response = await env.DISPATCHER.get(`${env.DISPATCH_NAMESPACE}-tenant-${team}`).fetch(new Request(url, {
    method: 'POST', body: message.raw,
    headers: { authorization: `Bearer ${await env.DEPLOYMENTS.getByName(team).providerToken()}`, 'content-type': 'message/rfc822' },
  }));
  if (!response.ok) throw new Error(`Team ${team} answered ${response.status} to a message`);
  const { rejected } = PlatformMailReplySchema.parse(await response.json());
  if (rejected !== null) message.setReject(rejected);
}
