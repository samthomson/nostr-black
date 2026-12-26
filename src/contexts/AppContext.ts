import { createContext } from "react";
import type { NetworkMode } from "@/data/routing";

export type Theme = "dark" | "light" | "system";


export interface AppConfig {
  /** Current theme */
  theme: Theme;
  /** Discovery relays: the configured relay list. In outbox mode it is
   * where the user's own lists are looked up (never feed content); in
   * hybrid and set-relays mode it is the read set for everything else.
   * User-editable; defaults to DEFAULT_DISCOVERY_RELAYS. */
  discoveryRelays: string[];
  /** How this app reaches the network — see `NetworkMode`. */
  networkMode: NetworkMode;
  /** Desktop only: route egress through Tor (default) or connect directly
   * (faster; for users whose anonymity comes from a VPN). Ignored on web. */
  torEnabled: boolean;
  /** Render images and video in the feed (default on). */
  mediaEnabled: boolean;
  /** Compress images before upload (default on): downscale to 1920px and
   * re-encode as WebP. */
  imageCompression: boolean;
  /** Feed kinds shown in the follows feed. Toggled from the feed header. */
  feedKinds: number[];
  /** Desktop only: media cache budget in MB. */
  mediaCacheMaxMb: number;
  /** Max size of a single downloaded media item, in MB (default 32).
   * Oversized downloads are rejected with a visible error — a remote
   * server must never decide how much memory we allocate. */
  mediaMaxDownloadMb: number;
  /** The emoji a plain heart-click broadcasts. */
  defaultReaction: string;
  /** The long-press picker's preset row — exactly six, user-editable. */
  reactionChoices: string[];
  /** What the app stamps as the event `client` tag — published metadata,
   * so it is always a deliberate choice. `none` sends no tag at all. */
  clientTag: ClientTagConfig;
}

export interface ClientTagConfig {
  /** none: no tag · black: tag "nostr.black" · spoof: pick from a list */
  mode: 'none' | 'black' | 'spoof';
  /** Spoof pool — one entry is picked per event. */
  spoof: string[];
}

export interface AppContextType {
  /** Current application configuration */
  config: AppConfig;
  /** Update configuration using a callback that receives current config and returns new config */
  updateConfig: (updater: (currentConfig: Partial<AppConfig>) => Partial<AppConfig>) => void;
}

export const AppContext = createContext<AppContextType | undefined>(undefined);
