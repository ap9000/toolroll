import { SecretStoreError, type SecretBackend } from "../src/tool-secret-store.js";

/** A keychain kept in memory, with a fault to inject. */
export function memoryKeychain(fault: { read?: (value: string) => string; fail?: boolean } = {}): SecretBackend & { items: Map<string, string> } {
  const items = new Map<string, string>();
  const key = (item: { service: string; account: string }) => `${item.service}/${item.account}`;
  return {
    kind: "macos-keychain", limit: 3_000, items,
    get: item => { if (fault.fail) throw new SecretStoreError("The macOS Keychain refused to read a tool's secrets. Unlock it and try again."); const value = items.get(key(item)); return value === undefined ? null : fault.read?.(value) ?? value; },
    set: (item, value, options = {}) => { if (fault.fail) throw new SecretStoreError("The macOS Keychain refused to save a tool's secrets. Unlock it and try again."); if (options.create && items.has(key(item))) return "exists"; items.set(key(item), value); return "ok"; },
    remove: item => { items.delete(key(item)); },
  };
}
