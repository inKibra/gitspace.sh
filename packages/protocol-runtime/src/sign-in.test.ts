import { describe, expect, test } from 'bun:test';
import { signInAnswer, signInLink, type SignInWay } from './sign-in.js';

const link = (query: Record<string, string>, more = '') => `https://login.example/authorize?${new URLSearchParams(query)}${more}`;
const redirect = 'http://127.0.0.1:8976/oauth/callback';

describe('a link a tool opens', () => {
  test('its one address on the tool’s computer is where the answer goes', () => {
    expect(signInLink(link({ client_id: 'tool', response_type: 'code', redirect_uri: redirect, state: 's t' }))).toEqual({
      url: 'https://login.example/authorize?client_id=tool&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A8976%2Foauth%2Fcallback&state=s+t', site: 'login.example',
      way: { kind: 'address', address: { host: '127.0.0.1', port: 8976, path: '/oauth/callback' }, state: 's t' },
    });
    expect(signInLink(link({ redirect_uri: 'http://localhost:8085/' }))?.way).toEqual({ kind: 'address', address: { host: 'localhost', port: 8085, path: '/' }, state: null });
    expect(signInLink(link({ redirect_uri: 'http://[::1]:8085/cb' }))?.way).toEqual({ kind: 'address', address: { host: '[::1]', port: 8085, path: '/cb' }, state: null });
  });

  test('only https pages open', () => {
    for (const text of ['http://login.example/authorize', 'http://localhost:3000', 'file:///etc/passwd', 'javascript:alert(1)', 'login.example', 'https://maya@login.example/', `https://login.example/?${'a'.repeat(9000)}`]) expect(signInLink(text)).toBeNull();
  });

  test('a link with another way back is only opened', () => {
    const none: SignInWay = { kind: 'none' };
    for (const redirect_uri of ['https://127.0.0.1:8976/cb', 'http://127.0.0.1/cb', 'http://127.0.0.1.example.com:8976/cb', 'http://maya@127.0.0.1:8976/cb', 'http://10.0.0.4:8976/cb', 'http://127.0.0.1:8976/cb?next=1', 'urn:ietf:wg:oauth:2.0:oob']) expect(signInLink(link({ redirect_uri }))?.way).toEqual(none);
    expect(signInLink('https://login.example/device')?.way).toEqual(none);
    // Several addresses or states name no one sign-in.
    expect(signInLink(link({ redirect_uri: redirect }, `&redirect_uri=${encodeURIComponent('http://127.0.0.1:1/cb')}`))?.way).toEqual(none);
    expect(signInLink(link({ redirect_uri: redirect, state: 'a' }, '&state=b'))?.way).toEqual(none);
    // Behind a `#` the answer never leaves the browser.
    expect(signInLink(link({ redirect_uri: redirect, response_type: 'token' }))?.way).toEqual(none);
    expect(signInLink(link({ redirect_uri: 'urn:ietf:wg:oauth:2.0:oob', response_mode: 'form_post' }))?.way).toEqual(none);
  });

  test('one whose page posts the answer names where to', () => {
    expect(signInLink(link({ redirect_uri: redirect, response_mode: 'form_post', state: 's' }))?.way).toEqual({ kind: 'form', address: { host: '127.0.0.1', port: 8976, path: '/oauth/callback' }, state: 's' });
  });
});

describe('an address a browser came back to', () => {
  const way = { kind: 'address', address: { host: '127.0.0.1', port: 8976, path: '/oauth/callback' }, state: 'right' } as const;

  test('goes to the tool as it is', () => {
    expect(signInAnswer(way, ' http://127.0.0.1:8976/oauth/callback?code=a%2Fb&state=right\n')).toEqual({ path: '/oauth/callback?code=a%2Fb&state=right', form: null, denied: false });
    expect(signInAnswer(way, 'http://127.0.0.1:8976/oauth/callback?error=access_denied&state=right')).toMatchObject({ denied: true });
    expect(signInAnswer({ ...way, state: null }, 'http://127.0.0.1:8976/oauth/callback?code=a')).toMatchObject({ path: '/oauth/callback?code=a' });
  });

  test('with any one part changed is refused', () => {
    const answers = [
      ['https://127.0.0.1:8976/oauth/callback?code=a&state=right', 'elsewhere'], ['http://localhost:8976/oauth/callback?code=a&state=right', 'elsewhere'],
      ['http://127.0.0.1:8977/oauth/callback?code=a&state=right', 'elsewhere'], ['http://127.0.0.1:8976/oauth/callback/x?code=a&state=right', 'elsewhere'],
      ['http://x@127.0.0.1:8976/oauth/callback?code=a&state=right', 'elsewhere'], ['http://127.0.0.1:8976/oauth/callback?code=a&state=wrong', 'another'],
      ['http://127.0.0.1:8976/oauth/callback?code=a', 'another'], ['http://127.0.0.1:8976/oauth/callback?code=a&state=wrong&state=right', 'another'],
      ['http://127.0.0.1:8976/oauth/callback', 'empty'], ['the code is 4', 'unreadable'],
    ] as const;
    for (const [text, refused] of answers) expect({ text, answer: signInAnswer(way, text) }).toEqual({ text, answer: { refused } });
  });

  test('is only half of an answer the page posts as a form', () => {
    const posts = { ...way, kind: 'form' } as const, address = 'http://127.0.0.1:8976/oauth/callback';
    expect(signInAnswer(posts, address, 'code=a%2Fb&state=right')).toEqual({ path: '/oauth/callback', form: 'code=a%2Fb&state=right', denied: false });
    expect(signInAnswer(posts, address, 'error=access_denied&state=right')).toMatchObject({ denied: true });
    expect(signInAnswer(posts, address, 'code=a&state=wrong')).toEqual({ refused: 'another' });
    expect(signInAnswer(posts, `${address}?code=a&state=right`)).toEqual({ refused: 'empty' });
    expect(signInAnswer(posts, `${address}/x`, 'code=a&state=right')).toEqual({ refused: 'elsewhere' });
    // A tool that waits for an address gets no form.
    expect(signInAnswer(way, `${address}?code=a&state=right`, 'code=b&state=right')).toEqual({ path: '/oauth/callback?code=a&state=right', form: null, denied: false });
  });
});
