import Foundation
import Observation
import ToolrollCore

@MainActor
@Observable
final class MacBrowserStore {
    private(set) var isSharedBrowserSheetOpen = false
    @ObservationIgnored private var openedBy: Sender?
    var sharedBrowserState: ToolrollClient.SharedBrowserStateDTO? = nil
    private(set) var sharedBrowserFrameData: Data? = nil
    private(set) var sharedBrowserCredentials: ToolrollClient.SharedBrowserCredentialsDTO? = nil
    private(set) var sharedBrowserBusy: Bool = false
    private(set) var sharedBrowserStatus: String? = nil
    private(set) var sharedBrowserError: String? = nil

    func reset() {
        isSharedBrowserSheetOpen = false
        openedBy = nil
        sharedBrowserState = nil
        sharedBrowserFrameData = nil
        sharedBrowserCredentials = nil
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        sharedBrowserBusy = false
    }

    func setSheetOpen(_ open: Bool, from sender: Sender) {
        isSharedBrowserSheetOpen = open
        openedBy = open ? sender : nil
    }

    func dock(from sender: Sender) {
        openedBy = sender
    }

    private func client(in store: WorkbenchStore, from sender: Sender? = nil) -> ToolrollClient? {
        if let sender, store.still(sender) == nil { return nil }
        return openedBy.flatMap(store.still)?.client
    }

    func refreshSharedBrowser(_ store: WorkbenchStore, silent: Bool = false) async {
        guard !store.activeProfile.isDemo, let client = client(in: store) else { return }
        let chats = store.chats
        if !silent { sharedBrowserError = nil }
        do {
            let next = try await client.fetchSharedBrowserState()
            guard store.chats === chats else { return }
            sharedBrowserState = next
            if let active = next.activeSession {
                if let frame = try? await client.fetchSharedBrowserFrame(session: active.id), store.chats === chats {
                    sharedBrowserFrameData = frame
                }
            } else {
                sharedBrowserFrameData = nil
                sharedBrowserCredentials = nil
            }
        } catch {
            if !silent, store.chats === chats {
                sharedBrowserError = error.localizedDescription
            }
        }
    }

    func openSharedBrowser(_ store: WorkbenchStore, profile: String, url: String, from sender: Sender) async {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let client = client(in: store, from: sender) else { return }
        let chats = store.chats
        sharedBrowserBusy = true
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        defer { if store.chats === chats { sharedBrowserBusy = false } }
        do {
            _ = try await client.openSharedBrowser(profile: profile, url: trimmed, takeover: true)
            guard store.chats === chats else { return }
            sharedBrowserStatus = "Opened page in shared browser."
            await refreshSharedBrowser(store, silent: true)
        } catch {
            if store.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func toggleSharedBrowserTakeover(_ store: WorkbenchStore, from sender: Sender) async {
        guard let client = client(in: store, from: sender), let active = sharedBrowserState?.activeSession else { return }
        let chats = store.chats
        let nextTakeover = !active.takeover
        sharedBrowserBusy = true
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        defer { if store.chats === chats { sharedBrowserBusy = false } }
        do {
            _ = try await client.setSharedBrowserTakeover(
                session: active.id,
                active: nextTakeover,
                reason: nextTakeover ? "Human took over from Mac" : nil
            )
            guard store.chats === chats else { return }
            sharedBrowserStatus = nextTakeover
                ? "You have control. Agents are paused on this browser."
                : "Handed back to agent."
            await refreshSharedBrowser(store, silent: true)
            guard store.chats === chats else { return }
            if nextTakeover {
                await loadSharedBrowserCredentials(store)
            } else {
                sharedBrowserCredentials = nil
            }
        } catch {
            if store.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func sendSharedBrowserInput(
        _ store: WorkbenchStore,
        kind: String,
        x: Double? = nil,
        y: Double? = nil,
        deltaY: Double? = nil,
        text: String? = nil,
        secure: Bool = false,
        key: String? = nil,
        url: String? = nil,
        from sender: Sender
    ) async {
        guard let client = client(in: store, from: sender), let active = sharedBrowserState?.activeSession else { return }
        let chats = store.chats
        guard active.takeover else {
            sharedBrowserError = "Take over the browser first before interacting."
            return
        }
        sharedBrowserBusy = true
        sharedBrowserError = nil
        defer { if store.chats === chats { sharedBrowserBusy = false } }
        do {
            _ = try await client.sendSharedBrowserInput(
                session: active.id,
                kind: kind,
                x: x,
                y: y,
                deltaY: deltaY,
                text: text,
                secure: secure,
                key: key,
                url: url
            )
            guard store.chats === chats else { return }
            await refreshSharedBrowser(store, silent: true)
        } catch {
            if store.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func loadSharedBrowserCredentials(_ store: WorkbenchStore) async {
        guard let client = client(in: store), let active = sharedBrowserState?.activeSession else {
            sharedBrowserCredentials = nil
            return
        }
        let chats = store.chats
        do {
            let items = try await client.fetchSharedBrowserCredentials(session: active.id)
            if store.chats === chats, sharedBrowserState?.activeSession?.id == active.id { sharedBrowserCredentials = items }
        } catch {
            if store.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func fillSharedBrowserCredential(_ store: WorkbenchStore, itemId: String, itemTitle: String, field: String, from sender: Sender) async {
        guard let client = client(in: store, from: sender), let active = sharedBrowserState?.activeSession else { return }
        let chats = store.chats
        sharedBrowserBusy = true
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        defer { if store.chats === chats { sharedBrowserBusy = false } }
        do {
            let res = try await client.fillSharedBrowserCredential(session: active.id, itemId: itemId, field: field)
            guard store.chats === chats else { return }
            sharedBrowserStatus = "Filled \(res.filled) from \(itemTitle) on \(res.origin)."
            await refreshSharedBrowser(store, silent: true)
        } catch {
            if store.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }

    func closeSharedBrowserSession(_ store: WorkbenchStore, from sender: Sender) async {
        guard let client = client(in: store, from: sender), let active = sharedBrowserState?.activeSession else { return }
        let chats = store.chats
        sharedBrowserBusy = true
        sharedBrowserError = nil
        sharedBrowserStatus = nil
        defer { if store.chats === chats { sharedBrowserBusy = false } }
        do {
            _ = try await client.closeSharedBrowser(session: active.id)
            guard store.chats === chats else { return }
            sharedBrowserFrameData = nil
            sharedBrowserCredentials = nil
            sharedBrowserStatus = "Closed shared browser session."
            await refreshSharedBrowser(store, silent: true)
        } catch {
            if store.chats === chats { sharedBrowserError = error.localizedDescription }
        }
    }
}

extension WorkbenchStore {
    public var isSharedBrowserSheetOpen: Bool {
        get { browser.isSharedBrowserSheetOpen }
        set {
            browser.setSheetOpen(newValue, from: sender)
            if newValue { notifier.discardTap() }
        }
    }
    public internal(set) var sharedBrowserState: ToolrollClient.SharedBrowserStateDTO? {
        get { browser.sharedBrowserState }
        set { browser.sharedBrowserState = newValue }
    }
    public var sharedBrowserFrameData: Data? { browser.sharedBrowserFrameData }
    public var sharedBrowserCredentials: ToolrollClient.SharedBrowserCredentialsDTO? { browser.sharedBrowserCredentials }
    public var sharedBrowserBusy: Bool { browser.sharedBrowserBusy }
    public var sharedBrowserStatus: String? { browser.sharedBrowserStatus }
    public var sharedBrowserError: String? { browser.sharedBrowserError }

    public func refreshSharedBrowser(silent: Bool = false) async {
        await browser.refreshSharedBrowser(self, silent: silent)
    }

    func openSharedBrowser(profile: String, url: String, from sender: Sender) async {
        await browser.openSharedBrowser(self, profile: profile, url: url, from: sender)
    }

    func toggleSharedBrowserTakeover(from sender: Sender) async {
        await browser.toggleSharedBrowserTakeover(self, from: sender)
    }

    func sendSharedBrowserInput(
        kind: String,
        x: Double? = nil,
        y: Double? = nil,
        deltaY: Double? = nil,
        text: String? = nil,
        secure: Bool = false,
        key: String? = nil,
        url: String? = nil,
        from sender: Sender
    ) async {
        await browser.sendSharedBrowserInput(self, kind: kind, x: x, y: y, deltaY: deltaY,
                                             text: text, secure: secure, key: key, url: url, from: sender)
    }

    public func loadSharedBrowserCredentials() async { await browser.loadSharedBrowserCredentials(self) }
    func fillSharedBrowserCredential(itemId: String, itemTitle: String, field: String, from sender: Sender) async {
        await browser.fillSharedBrowserCredential(self, itemId: itemId, itemTitle: itemTitle, field: field, from: sender)
    }

    func closeSharedBrowserSession(from sender: Sender) async {
        await browser.closeSharedBrowserSession(self, from: sender)
    }
}
