// The team's Slack bot (TEAMS-DESIGN §7, step 13): one Slack app per account. An Admin creates it in Slack from the
// manifest GitSpace generates, pastes back its client id, client secret and signing secret, then installs it. Channels
// added to it receive a fixed list of events (phase moves, merged pull requests, failed automations) plus opt-in
// completed review posts carrying the review's extracted verdict line.
// Mentioned, it answers the asker alone, and sent a direct message, it answers there, with what they can see in
// GitSpace: a Slack user is that person by the verified email both share, or by a link the person confirmed from the
// reply's one-time link.
import { z } from 'zod';
import { wire } from './json-wire.js';

/** What a channel can receive or opt into: workspace phase moves, completed review automations with their verdict, merged pull requests, failed automation runs,
 * explicit workspace updates, Slack ↔ Project Chatter ingestion, and ghost-backed threaded updates (pulse). */
export const SLACK_POST_KINDS = ['phase', 'review', 'merged', 'failed', 'updates', 'chatter', 'pulse'] as const;
export const SlackPostKindSchema = z.enum(SLACK_POST_KINDS);
export type SlackPostKind = z.infer<typeof SlackPostKindSchema>;
export const SLACK_POST_LABEL: Readonly<Record<SlackPostKind, string>> = {
  phase: 'Phase moves',
  review: 'Completed reviews',
  merged: 'Merged pull requests',
  failed: 'Failed automation runs',
  updates: 'Workspace updates',
  chatter: 'Slack → Project Chatter',
  pulse: 'Ghost thread updates',
};
/** A Slack channel name as Slack allows it: lowercase letters, digits, hyphens and underscores, at most 80; a leading
 * `#` is dropped. */
export const SlackChannelNameSchema = z.string().trim().transform((value) => value.replace(/^#/u, ''))
  .pipe(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/u, 'A Slack channel name has lowercase letters, digits, hyphens and underscores'));

/** The three values Slack shows under Basic Information › App Credentials. */
export const SlackCredentialsSchema = z.object({
  clientId: z.string().trim().regex(/^[0-9]+\.[0-9]+$/u, 'The client ID is two numbers joined by a dot'),
  clientSecret: z.string().trim().regex(/^[0-9a-f]{32}$/u, 'The client secret is 32 hexadecimal characters'),
  signingSecret: z.string().trim().regex(/^[0-9a-f]{32}$/u, 'The signing secret is 32 hexadecimal characters'),
}).strict();
export type SlackCredentials = z.infer<typeof SlackCredentialsSchema>;

export const SlackChannelSetSchema = z.object({
  channel: SlackChannelNameSchema,
  projectIds: z.array(z.string().min(1)).min(1, 'Pick at least one project'),
  kinds: z.array(SlackPostKindSchema).min(1, 'Pick at least one kind of post'),
  description: z.string().trim().max(300).optional(),
}).strict();
export type SlackChannelSet = z.infer<typeof SlackChannelSetSchema>;

/** A channel the bot posts to, for `projectIds`, the `kinds` it receives, and an optional description of what it is for. */
export const SlackChannelViewSchema = z.object({
  channelId: z.string().min(1), name: z.string().min(1), projectIds: z.array(z.string()), kinds: z.array(SlackPostKindSchema),
  description: z.string().optional(),
  addedBy: z.string(), addedAt: z.string(),
});
export type SlackChannelView = z.infer<typeof SlackChannelViewSchema>;

/** The scopes the assistant needs beyond the first app's: reading the conversation it is asked in (public and private
 * channels, direct messages, group DMs) and seeing group DMs. An install without every one answers as before: mentions
 * only, in fixed sentences, with no Slack messages read and no direct messages. */
export const SLACK_ASSISTANT_SCOPES = ['channels:history', 'groups:history', 'im:history', 'mpim:history', 'mpim:read'] as const;
/** The events the assistant needs beyond `app_mention`: a direct message to the bot and a group DM message. */
export const SLACK_ASSISTANT_EVENTS = ['message.im', 'message.mpim'] as const;
/** Channel message events used for opt-in Slack → Project Chatter and ghost-backed thread updates (`chatter`/`pulse`). */
export const SLACK_CHANNEL_EVENTS = ['message.channels', 'message.groups'] as const;
/** What Slack's Agents & AI Apps surface adds, only while an Admin turns it on (`assistantView`): the scope that sets an
 * assistant thread's suggested prompts, status and title, and the events of a person opening an assistant thread and
 * changing the channel it is about. */
export const SLACK_ASSISTANT_VIEW_SCOPES = ['assistant:write'] as const;
export const SLACK_ASSISTANT_VIEW_EVENTS = ['assistant_thread_started', 'assistant_thread_context_changed'] as const;

/** Turns Slack's Agents & AI Apps surface on or off for the team's app. */
export const SlackAssistantViewSetSchema = z.object({ enabled: z.boolean() }).strict();
export type SlackAssistantViewSet = z.infer<typeof SlackAssistantViewSetSchema>;

/** Selects an explicit model for Slack's @GitSpace assistant from the team's Default inference providers (null: use Default profile roles). */
export const SlackAssistantModelSetSchema = z.object({ model: z.string().trim().min(1).max(200).nullable() }).strict();
export type SlackAssistantModelSet = z.infer<typeof SlackAssistantModelSetSchema>;

/** The account's Slack app. `manifestUrl` opens Slack's Create app page with GitSpace's manifest filled in; `manifest`
 * is that manifest as JSON, to paste into an existing app. `app` is null until credentials are saved; its
 * `installation` is null until the install finishes. `assistantView`: whether an Admin turned on Slack's Agents & AI
 * Apps surface, which the manifest then asks for. `scopes`: what the install granted, null until read. `update`: what
 * the install lacks of the manifest (scopes, and the events that come with them), null when it has every scope. No
 * secret is ever in it. */
export const SlackStateSchema = z.object({
  manifestUrl: z.string().url(),
  manifest: z.string(),
  app: z.object({
    clientId: z.string(), credentialsBy: z.string(), credentialsAt: z.string(), assistantView: z.boolean(),
    assistantModel: z.string().nullable().optional(),
    installation: z.object({
      teamName: z.string(), appId: z.string(), installedBy: z.string(), installedAt: z.string(),
      scopes: z.array(z.string()).nullable(), update: z.object({ scopes: z.array(z.string()), events: z.array(z.string()) }).nullable(),
    }).nullable(),
  }).nullable(),
  channels: z.array(SlackChannelViewSchema),
});
export type SlackState = z.infer<typeof SlackStateSchema>;

export const SlackStateCodec = wire.serializable((value): value is SlackState => SlackStateSchema.safeParse(value).success, { id: 'gitspace/slack-state/v1', jsonSchema: SlackStateSchema });
export const SlackCredentialsCodec = wire.serializable((value): value is SlackCredentials => SlackCredentialsSchema.safeParse(value).success, { id: 'gitspace/slack-credentials/v1', jsonSchema: SlackCredentialsSchema });
export const SlackChannelSetCodec = wire.serializable((value): value is SlackChannelSet => SlackChannelSetSchema.safeParse(value).success, { id: 'gitspace/slack-channel-set/v1', jsonSchema: SlackChannelSetSchema });
export const SlackAssistantViewSetCodec = wire.serializable((value): value is SlackAssistantViewSet => SlackAssistantViewSetSchema.safeParse(value).success, { id: 'gitspace/slack-assistant-view-set/v1', jsonSchema: SlackAssistantViewSetSchema });
export const SlackAssistantModelSetCodec = wire.serializable((value): value is SlackAssistantModelSet => SlackAssistantModelSetSchema.safeParse(value).success, { id: 'gitspace/slack-assistant-model-set/v1', jsonSchema: SlackAssistantModelSetSchema });

/** The settings URL parameter carrying the one-time token of a link an @GitSpace reply offers. */
export const SLACK_LINK_PARAM = 'slack-link';
/** How long a link an @GitSpace reply offers works; it works once. */
export const SLACK_LINK_TTL_MS = 10 * 60_000;
/** A Slack user a person linked to themselves: @GitSpace answers that Slack user with what the person sees. */
export const SlackLinkSchema = z.object({ slackUserId: z.string().min(1), slackName: z.string(), teamName: z.string(), linkedAt: z.string() });
export type SlackLink = z.infer<typeof SlackLinkSchema>;
/** The caller's own Slack links. */
export const SlackLinksSchema = z.object({ links: z.array(SlackLinkSchema) });
export type SlackLinks = z.infer<typeof SlackLinksSchema>;
/** A link an @GitSpace reply offered, as the page that confirms it shows it; reading it binds nothing. */
export const SlackLinkOfferSchema = z.object({ slackUserId: z.string().min(1), slackName: z.string(), teamName: z.string(), expiresAt: z.string() });
export type SlackLinkOffer = z.infer<typeof SlackLinkOfferSchema>;
/** What confirming a link does, as the confirm step says it. */
export function slackLinkConsequence(offer: Pick<SlackLinkOffer, 'slackName' | 'teamName'>): string {
  return `Slack user @${offer.slackName} in ${offer.teamName} will see what you can see in GitSpace.`;
}
export const SlackLinksCodec = wire.serializable((value): value is SlackLinks => SlackLinksSchema.safeParse(value).success, { id: 'gitspace/slack-links/v1', jsonSchema: SlackLinksSchema });
export const SlackLinkOfferCodec = wire.serializable((value): value is SlackLinkOffer => SlackLinkOfferSchema.safeParse(value).success, { id: 'gitspace/slack-link-offer/v1', jsonSchema: SlackLinkOfferSchema });
