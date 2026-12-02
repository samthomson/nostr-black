import { beforeEach, describe, expect, it } from 'vitest';
import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import type { NostrEvent } from '@nostrify/nostrify';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { TestApp } from '@/test/TestApp';
import { useKeystore } from '@/auth/useKeystore';
import type { KeystoreContextType } from '@/auth/keystoreContext';
import { rememberBurner, resetBurners } from '@/auth/burners';
import { loadCachedRelayLists, rememberRelayLists } from '@/lib/relayCache';
import { loadCachedAliases, rememberAliases } from '@/lib/aliasCache';
import { lock } from './keystore';

const relayList = (pubkey: string): NostrEvent => ({
  id: pubkey.slice(0, 62) + '00',
  pubkey,
  created_at: 100,
  kind: 10002,
  tags: [['r', 'wss://one/', 'write']],
  content: '',
  sig: 'c'.repeat(128),
});

/** Captures the keystore context imperatively — login/logout are stable
 * callbacks, so the first render's handle drives the whole test. */
let ks: KeystoreContextType | undefined;
const Probe = () => {
  const keystore = useKeystore();
  useEffect(() => { ks = keystore; }, [keystore]);
  return null;
};

const mount = () =>
  render(
    <TestApp>
      <Probe />
    </TestApp>,
  );

beforeEach(() => {
  lock();
  resetBurners();
  localStorage.clear();
});

describe('KeystoreProvider', () => {
  it("logout flushes the logged-out identity's burners", () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    mount();
    act(() => { ks!.login(nip19.nsecEncode(sk)); });
    rememberBurner(pk, 'a'.repeat(64));
    rememberRelayLists(pk, [relayList(pk)]);
    rememberAliases(pk, [`${pk.slice(0, 8)}-peer`]);
    expect(localStorage.getItem(`burners.${pk}`)).toBeTruthy();

    act(() => { ks!.logout(); });
    // the identity is captured before lock() zeroes it — the wipe must
    // still name it, or logout flushes no one
    expect(localStorage.getItem(`burners.${pk}`)).toBeNull();
    // the same wipe drops the identity's caches, not just its burners
    expect(loadCachedRelayLists(pk)).toHaveLength(0);
    expect(loadCachedAliases(pk)).toHaveLength(0);
  });

  it("switching identities flushes the previous identity's burners, not the new one's", () => {
    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);
    mount();
    act(() => { ks!.login(nip19.nsecEncode(aliceSk)); });
    rememberBurner(alicePk, 'b'.repeat(64));
    rememberRelayLists(alicePk, [relayList(alicePk)]);
    rememberAliases(alicePk, [`${alicePk.slice(0, 8)}-peer`]);

    act(() => { ks!.login(nip19.nsecEncode(bobSk)); });
    rememberBurner(bobPk, 'c'.repeat(64));
    rememberRelayLists(bobPk, [relayList(bobPk)]);
    rememberAliases(bobPk, [`${bobPk.slice(0, 8)}-peer`]);

    // the wipe targets the identity being left, not the one arriving
    expect(localStorage.getItem(`burners.${alicePk}`)).toBeNull();
    expect(localStorage.getItem(`burners.${bobPk}`)).toBeTruthy();
    expect(loadCachedRelayLists(alicePk)).toHaveLength(0);
    expect(loadCachedAliases(alicePk)).toHaveLength(0);
    expect(loadCachedRelayLists(bobPk)).toHaveLength(1);
    expect(loadCachedAliases(bobPk)).toHaveLength(1);
  });
});
