// An agent needs a site in somebody's Chrome that their list or the project's lacks (`ask_site`). It is a plain question
// that also names the site: GitSpace's card for it changes the lists as the person who answers, before the agent hears the
// answer (`projects.sites.answer`). Anywhere else it takes `SITE_CHOICES`, which change nothing.
import { BrowserSiteLevelSchema } from '@gitspace/protocol-environment';
import { z } from 'zod';
import { RuntimeBrowserOwnerSchema } from './browser.js';

export const RuntimeAskSiteArgumentsSchema = z.strictObject({
  pairingId: z.string().uuid().optional().describe('The Chrome, as for web_browser.'),
  url: z.url({ protocol: /^https?$/u }).max(2_000).describe('The page you need on the user\'s Chrome.'),
  level: BrowserSiteLevelSchema.describe('What you need to do there. read: open, observe and screenshot; interact: also click and type; full: also scripts.'),
  reason: z.string().trim().min(1).max(300).describe('Why it takes the user\'s own login, in one sentence they read.'),
});
export type RuntimeAskSiteArguments = z.infer<typeof RuntimeAskSiteArgumentsSchema>;

/** `host`: the site as the lists would name it. `browser`: the Chrome it is for, and `owner` whose that is (null: the
 * team's), who alone lets agents open a site there. */
export const RuntimeSiteQuestionSchema = z.strictObject({
  host: z.string().min(1).max(253), level: BrowserSiteLevelSchema, reason: z.string().max(300), callId: z.string().min(1),
  browser: z.string().min(1).max(128), owner: RuntimeBrowserOwnerSchema,
});
export type RuntimeSiteQuestion = z.infer<typeof RuntimeSiteQuestionSchema>;

export const SITE_CHOICES = { cloud: 'Use the cloud browser', no: 'No' } as const;
/** The answer once the lists allow the site: `answer` holds one of these three texts, in an array as any `ask`'s. */
export const SITE_OPENED = 'Open in Chrome';
