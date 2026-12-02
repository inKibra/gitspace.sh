// Your Slack links on Settings › Profile (TEAMS-DESIGN §7, Q-K3): the Slack users @GitSpace answers with what you can
// see in GitSpace. A reply to a Slack user GitSpace did not know links here with `?slack-link=<token>`, a one-time link
// that works for 10 minutes. The page shows which Slack user and workspace it names, and only confirming links them, so
// opening a forwarded link links nothing.
import { Button } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import { SLACK_LINK_PARAM, slackLinkConsequence, type SlackLink, type SlackLinkOffer } from '@gitspace/protocol/slack';
import { rpcClient } from '../rpc-client.js';
import { useConfirmedChange } from './team-flows.js';
import { Facts, FlowDialog, FlowError, Row, Rows, Section, refusalOf } from './team-kit.js';

/** The link token in the address, read once and then dropped from it. */
function takeLinkToken(): string | null {
  if (typeof window === 'undefined') return null;
  const url = new URL(window.location.href);
  const token = url.searchParams.get(SLACK_LINK_PARAM);
  if (token === null) return null;
  url.searchParams.delete(SLACK_LINK_PARAM);
  window.history.replaceState(window.history.state, '', url.href);
  return token;
}

export function SlackLinkSettings() {
  const [token] = useState(takeLinkToken);
  const [links, setLinks] = useState<readonly SlackLink[] | null>(null);
  const [offer, setOffer] = useState<SlackLinkOffer | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    void rpcClient.slack.links.get({}).then((result) => {
      if (result.status === 'error') setProblem(refusalOf(result.error, 'Read your Slack links'));
      else setLinks(result.value.links);
    });
    if (token !== null) void rpcClient.slack.link.preview({ token }).then((result) => {
      if (result.status === 'error') setProblem(refusalOf(result.error, 'Read the Slack link'));
      else setOffer(result.value);
    });
  }, []);
  const unlink = async (link: SlackLink) => {
    const result = await rpcClient.slack.link.remove({ slackUserId: link.slackUserId });
    if (result.status === 'error') setProblem(refusalOf(result.error, 'Unlink the Slack account'));
    else { setProblem(null); setLinks(result.value.links); }
  };
  return <Section title="Slack" description="Slack users @GitSpace answers with what you can see in GitSpace. Mention @GitSpace or message it in Slack: when it doesn’t know you, it sends you a link to confirm here.">
    {problem ? <FlowError>{problem}</FlowError> : null}
    <Rows label="Slack links">{links?.length ? links.map((link, index) => <Row key={link.slackUserId} index={index}
      title={<span data-slack-link={link.slackUserId}>@{link.slackName}</span>}
      description={`${link.teamName} · linked ${new Date(link.linkedAt).toLocaleDateString()}`}>
      <Button variant="secondary" size="compact" onClick={() => void unlink(link)}>Unlink</Button>
    </Row>) : <Row title={links === null ? 'Loading…' : 'No Slack links'} description="@GitSpace also knows you when your Slack account’s confirmed email is your email here." />}</Rows>
    {offer && token !== null ? <SlackLinkConfirm offer={offer} token={token} onLinked={(next) => { setLinks(next); setOffer(null); }} onClose={() => setOffer(null)} /> : null}
  </Section>;
}

/** The confirm step: what linking does, and nothing is linked until Link is pressed. */
function SlackLinkConfirm({ offer, token, onLinked, onClose }: { offer: SlackLinkOffer; token: string; onLinked(links: readonly SlackLink[]): void; onClose(): void }) {
  const change = useConfirmedChange(null, async () => {
    const result = await rpcClient.slack.link.confirm({ token });
    if (result.status === 'error') return refusalOf(result.error, 'Link your Slack account');
    onLinked(result.value.links);
    return null;
  });
  return <FlowDialog id="slack-link" title={`Link @${offer.slackName} to you?`} onClose={onClose}
    footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Link</Button></>}>
    <p className="text-body text-foreground" data-slack-link-consequence="">{slackLinkConsequence(offer)}</p>
    <Facts title="Linking" items={[
      'Mentioning or messaging @GitSpace in Slack as that user answers with your Inbox and the projects and workspaces you see',
      'In a channel, only that Slack user sees the answers until they share one',
      '@GitSpace changes something only when that Slack user presses Do it on a change it suggests, with your passkey when the change needs one',
      'Unlink it here at any time',
    ]} />
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}
