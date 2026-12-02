import { beforeEach, describe, expect, it } from 'vitest';
import { clearAliasCache, loadCachedAliases, rememberAliases } from './aliasCache';

const ME = 'e'.repeat(64);
const OTHER = 'f'.repeat(64);
const alias = (n: number) => `alias-${n}`;

beforeEach(() => {
  localStorage.clear();
});

describe('aliasCache', () => {
  it('round-trips aliases', () => {
    rememberAliases(ME, [alias(1), alias(2)]);

    expect(loadCachedAliases(ME)).toEqual([alias(1), alias(2)]);
  });

  it('merges instead of replacing, so in-flight fetches never lose coverage', () => {
    rememberAliases(ME, [alias(1)]);
    rememberAliases(ME, [alias(2)]);

    expect(loadCachedAliases(ME)).toEqual([alias(1), alias(2)]);
  });

  it('dedupes', () => {
    rememberAliases(ME, [alias(1)]);
    rememberAliases(ME, [alias(1), alias(2)]);

    expect(loadCachedAliases(ME)).toEqual([alias(1), alias(2)]);
  });

  it('an empty remember is a no-op — never erases coverage', () => {
    rememberAliases(ME, [alias(1)]);
    rememberAliases(ME, []);

    expect(loadCachedAliases(ME)).toEqual([alias(1)]);
  });

  it('caps and keeps the newest aliases', () => {
    rememberAliases(ME, [alias(1), alias(2)], 2);
    rememberAliases(ME, [alias(3)], 2);

    expect(loadCachedAliases(ME)).toEqual([alias(2), alias(3)]);
  });

  it('isolates accounts', () => {
    rememberAliases(ME, [alias(1)]);

    expect(loadCachedAliases(OTHER)).toHaveLength(0);
    expect(loadCachedAliases(ME)).toHaveLength(1);
  });

  it('clears one account without touching another', () => {
    rememberAliases(ME, [alias(1)]);
    rememberAliases(OTHER, [alias(2)]);

    clearAliasCache(ME);

    expect(loadCachedAliases(ME)).toHaveLength(0);
    expect(loadCachedAliases(OTHER)).toEqual([alias(2)]);
  });

  it('treats a corrupt cache as a miss', () => {
    localStorage.setItem('nostr:connection-aliases', '{oops');

    expect(loadCachedAliases(ME)).toHaveLength(0);
  });
});
