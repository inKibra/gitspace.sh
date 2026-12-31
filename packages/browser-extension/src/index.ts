import { createHash } from 'node:crypto';
import { BACKGROUND_SOURCE, OFFSCREEN_SOURCE, POPUP_FONT_ORIGIN, POPUP_SOURCE, POPUP_STYLES } from './bundle.generated.js';
import { PAGE_SCRIPT } from './page.js';
import { SIGN_IN_CARD_SCRIPT, SIGN_IN_PAGE, SIGN_IN_PAGE_HTML, SIGN_IN_PAGE_SCRIPT } from './sign-in.js';

export { relayCommandAllowed, SCRIPT_TAKEN_REFUSAL, TAB_HELD_REFUSAL } from './commands.js';
export { verifyRelayAuthorization } from './authorization.js';
export { NAMED_KEYS } from './activity.js';
export { browserCaptureRecorderFunction, CaptureTrackRecorder, captureTrackEvent } from './capture-tracks.js';

/** The popup's page: `popup.js` (React, `popup.tsx`) renders into it with `popup.css`, GitSpace's theme, light or
 * dark with Chrome. */
const POPUP_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>GitSpace</title><link rel="stylesheet" href="popup.css"></head><body><div id="root"></div><script src="popup.js"></script></body></html>';

/** The file naming the build of the files beside it. The service worker runs with its build stamped in
 * (`GITSPACE_EXTENSION_BUILD`); a folder written after it started names another, and the worker reloads into it
 * (`reloadIfReplaced`). Writers put it last. */
export const EXTENSION_BUILD_FILE = 'build.txt';
/** A pairing `gitspace browser install` leaves beside the files (`{ "code": "<short code>" }`, from the machine's
 * `browser.pair`): an extension with no pairing redeems it once (`pairFromFolder`), as if you had typed the code. */
export const EXTENSION_PAIRING_FILE = 'pairing.json';

/** The unpacked extension for one account: the service worker reaches the account it was downloaded from; the
 * offscreen document records the tabs you capture; the page script draws GitSpace's UI in the tabs it is on; the
 * popup's font comes from the account; the card script serves the account's own pages, and `signed-in.html` is what a
 * tab shows after a sign-in (`sign-in.ts`). Its build is a hash of every file. */
export function extensionFiles(accountUrl: string): Record<string, string> {
  const { origin, protocol, hostname } = new URL(accountUrl);
  const files: Record<string, string> = {
    'background.js': `const GITSPACE_ACCOUNT_URL = ${JSON.stringify(accountUrl)};\n${BACKGROUND_SOURCE}`,
    'popup.js': POPUP_SOURCE,
    'popup.css': POPUP_STYLES.replaceAll(POPUP_FONT_ORIGIN, origin),
    'popup.html': POPUP_HTML,
    'offscreen.js': OFFSCREEN_SOURCE,
    'page.js': PAGE_SCRIPT,
    'offscreen.html': '<!doctype html><html><head><meta charset="utf-8"><title>GitSpace recorder</title></head><body><script src="offscreen.js"></script></body></html>',
    'sign-in-card.js': SIGN_IN_CARD_SCRIPT,
    [SIGN_IN_PAGE]: SIGN_IN_PAGE_HTML,
    'signed-in.js': SIGN_IN_PAGE_SCRIPT,
    'manifest.json': JSON.stringify({ manifest_version: 3, name: 'GitSpace Browser Relay', version: '5.17.1', minimum_chrome_version: '124', permissions: ['debugger', 'scripting', 'tabs', 'tabGroups', 'alarms', 'storage', 'downloads', 'tabCapture', 'offscreen', 'favicon', 'declarativeNetRequestWithHostAccess', 'webRequest', 'cookies'], host_permissions: ['<all_urls>', `${origin}/*`], background: { service_worker: 'background.js' }, content_scripts: [{ matches: [`${protocol}//${hostname}/*`], js: ['sign-in-card.js'], run_at: 'document_start' }], action: { default_popup: 'popup.html', default_title: 'GitSpace' } }),
  };
  const build = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 32);
  files['background.js'] = `const GITSPACE_EXTENSION_BUILD = ${JSON.stringify(build)};\n${files['background.js']}`;
  files[EXTENSION_BUILD_FILE] = build;
  return files;
}
