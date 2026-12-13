import type { Store } from "../store.js";
import type { ComputerUseTerm } from "./term.js";

type Login = { uid: number; sessionId: string };
export type VerifiedPeer = Login & { peerId: string; incarnation: string };
// Only CU-0b's live, verified relay can supply these facts. A saved pairing or an
// instance secret alone can never establish a connection. No development override.
export const connections = new WeakMap<Store, { current: () => VerifiedPeer | null; close: () => void }>();
export const connectedPeer = (store: Store): VerifiedPeer | null => connections.get(store)?.current() ?? null;
// CU-1 installs the scrubbing writer. CU-3 supplies the independent turn preference.
export const hasRetentionWriter: (provider: string) => boolean = () => false;
export const chatPermission: (store: Store, thread: string) => ComputerUseTerm | null = () => null;
