// The windows of a workspace's cloud browser that belong to test people: each a browser context of its own, so that Maya's
// login and Theo's stand side by side in one app. They last as long as the browser. The workspace's pretend sign-ins know
// whose window they are in by a cookie there (`PRETEND_PERSON_COOKIE`).
import { z } from 'zod';
import type { BrowserChannel } from './browser-cdp.js';
import type { CdpShimOptions } from './browser-shim.js';
import { PRETEND_PERSON_COOKIE } from './pretend-sign-ins.js';

export class PeopleWindows {
  private readonly opened = new Map<string, Promise<string>>();
  /** Whose each context is. */
  private readonly people = new Map<string, string>();
  /** `signIns`: what the workspace's pretend sign-ins are below (`pretendRoot`). */
  constructor(private readonly upstream: BrowserChannel, private readonly signIns: string) {}

  /** The browser context of `person`, made at its first use. */
  of(person: string): Promise<string> {
    const open = this.opened.get(person);
    if (open) return open;
    const made = (async () => {
      const { browserContextId } = z.object({ browserContextId: z.string() }).parse(await this.upstream.send('Target.createBrowserContext'));
      this.people.set(browserContextId, person);
      await this.upstream.send('Storage.setCookies', { browserContextId, cookies: [{ name: PRETEND_PERSON_COOKIE, value: person, url: this.signIns, path: new URL(this.signIns).pathname, secure: true, httpOnly: true, sameSite: 'Lax' }] });
      return browserContextId;
    })();
    this.opened.set(person, made);
    made.catch(() => { if (this.opened.get(person) === made) this.opened.delete(person); });
    return made;
  }

  /** Whose window a page is in; undefined in the browser's own. */
  personIn(context: string | undefined): string | undefined {
    return context === undefined ? undefined : this.people.get(context);
  }

  /** What a script works in: the window of `person`, or the browser's own, without those of test people. */
  async view(person: string | undefined): Promise<NonNullable<CdpShimOptions['window']>> {
    if (person === undefined) return { id: undefined, shows: (context) => this.personIn(context) === undefined };
    const id = await this.of(person);
    return { id, shows: (context) => context === id };
  }
}
