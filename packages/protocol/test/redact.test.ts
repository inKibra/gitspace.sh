import { expect, test } from 'bun:test';
import { redactKnown } from '../src/redact.js';

test('a delivered value in command output becomes [redacted], every copy of it', () => {
  expect(redactKnown('export KEY=orchard-key-value\nused orchard-key-value twice', ['orchard-key-value'])).toBe('export KEY=[redacted]\nused [redacted] twice');
});

test('a value containing another delivered value is redacted whole', () => {
  expect(redactKnown('url: https://orchard-key-value.example', ['orchard-key', 'https://orchard-key-value.example'])).toBe('url: [redacted]');
});

test('a value derived from a delivered one is not redacted: only exact copies are known', () => {
  const encoded = Buffer.from('orchard-key-value').toString('base64');
  expect(redactKnown(`encoded ${encoded}`, ['orchard-key-value'])).toBe(`encoded ${encoded}`);
});

test('a value under 8 characters is left alone, so it does not shred unrelated text', () => {
  expect(redactKnown('region us-east in the eastern us-east zone', ['us-east', 'orchard-key-value'])).toBe('region us-east in the eastern us-east zone');
  expect(redactKnown('eight=12345678', ['12345678'])).toBe('eight=[redacted]');
});
