// Your Slack links, on Settings › Profile (TEAMS-DESIGN §7, Q-K3): the Slack users @GitSpace answers with what you can
// see in GitSpace. A reply to a Slack user GitSpace did not know links here with `?slack-link=<token>`, a one-time link
// that works for 10 minutes. The page shows which Slack user and workspace it names, and only confirming links them, so
// opening a forwarded link links nothing.
import { Button } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import { SLACK_LINK_PARAM, slackLinkConsequence, type SlackLink, type SlackLinkOffer } from '@gitspace/protocol/slack';
import { whyAccount } from '@gitspace/protocol/teams';
import { navigateProductUrl, settingsForUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { useViewer } from '../SynchronizationProvider.js';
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

/** `onSaid`: what a change did, for the page's change line. */
export function SlackLinks({ onSaid }: { onSaid(text: string): void }) {
  const [token] = useState(takeLinkToken);
  const [links, setLinks] = useState<readonly SlackLink[] | null>(null);
  // Null until read; a team whose app can't be read reads as one that has it.
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [offer, setOffer] = useState<SlackLinkOffer | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const viewer = useViewer();
  useEffect(() => {
    void rpcClient.slack.links.get({}).then((result) => {
      if (result.status === 'error') setProblem(refusalOf(result.error, 'Read your Slack links'));
      else setLinks(result.value.links);
    });
    void rpcClient.slack.get({}).then((result) => setInstalled(result.status === 'error' || Boolean(result.value.app?.installation)));
    if (token !== null) void rpcClient.slack.link.preview({ token }).then((result) => {
      if (result.status === 'error') setProblem(refusalOf(result.error, 'Read the Slack link'));
      else setOffer(result.value);
    });
  }, []);
  const unlink = async (link: SlackLink) => {
    const result = await rpcClient.slack.link.remove({ slackUserId: link.slackUserId });
    if (result.status === 'error') { setProblem(refusalOf(result.error, 'Unlink the Slack account')); return; }
    setProblem(null);
    setLinks(result.value.links);
    onSaid(`@${link.slackName} is unlinked.`);
  };
  const maySetUp = viewer !== null && whyAccount(viewer.accountRole, 'account.connections') === null;
  return <Section part="slack" title="Slack" description="Mention @GitSpace in Slack. When it doesn’t know you, it sends you a link to confirm here.">
    {problem ? <FlowError>{problem}</FlowError> : null}
    <Rows label="Slack links">{links?.length ? links.map((link) => <Row key={link.slackUserId}
      title={<span data-slack-link={link.slackUserId}>@{link.slackName}</span>}
      description={`${link.teamName} · linked ${new Date(link.linkedAt).toLocaleDateString()}`}>
      <Button variant="tertiary" size="compact" onClick={() => void unlink(link)}>Unlink</Button>
    </Row>)
      : links === null || installed === null ? <Row title="Loading…" />
      : installed ? <Row title="No Slack links" description="@GitSpace also knows you when your Slack account’s confirmed email is your email here." />
      : <Row title="Your team hasn’t connected Slack yet." description={maySetUp ? undefined : `${viewer?.owner.name ?? 'An Owner'} can set it up.`}>
        {maySetUp ? <Button variant="tertiary" size="compact" onClick={() => navigateProductUrl(settingsForUrl('team-slack', null))}>Set it up</Button> : null}
      </Row>}</Rows>
    {offer && token !== null ? <SlackLinkConfirm offer={offer} token={token} onLinked={(next) => { setLinks(next); setOffer(null); onSaid(`@${offer.slackName} is linked to you.`); }} onClose={() => setOffer(null)} /> : null}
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
      'In a channel everyone reads the answer; what is private goes to that Slack user alone',
      '@GitSpace makes the changes that Slack user asks for as you, also when an app posts as them, and asks for your passkey when a change needs one',
      'Unlink it here at any time',
    ]} />
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}
