import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import ToolrollCompanionCore
import CryptoKit
import LocalAuthentication
import CoreImage.CIFilterBuiltins

@MainActor @Observable
final class MacConnections {
    static let shared = MacConnections()
    private let book = CompanionPairingStore(settings: UserDefaults.standard, layout: CompanionLayoutFile.standard(), secrets: CompanionKeychainSecrets.shared)
    private(set) var devices: [PairedMac] = []
    var pairingCode: String?
    var status: [String: String] = [:]
    private var pairing: CompanionRelayClient?
    var unreadable: Bool { book.unreadable }
    private init() { devices = book.macs }

    func add(_ value: String) async throws {
        let qr = try PairingQRPayload.parse(value)
        guard pairing == nil, book.canAdd(), !devices.contains(where: { $0.record.machineId == qr.machineId }) else {
            throw ToolrollClientError.refused("Check your existing devices. Remove a pairing before replacing it.")
        }
        let client = CompanionRelayClient.live(discover: nil)
        pairing = client
        defer { pairing = nil; pairingCode = nil }
        _ = try await client.pair(qr: qr, deviceName: Host.current().localizedName ?? "Mac", macMove: true,
            onCodeReady: { code in await MainActor.run { self.pairingCode = code } },
            persist: { keys in try await self.save(keys) })
    }

    private func save(_ keys: CompanionPairingKeys) throws {
        guard keys.record.deviceId.hasPrefix("mac_") else { throw ToolrollClientError.refused("Update the receiving Mac and pair again.") }
        let mac = try book.add(keys).mac
        status[mac.id] = "Checking…"
        devices = book.macs
    }

    func cancel() async { await pairing?.cancelPairing() }

    func connect(_ mac: PairedMac) async throws -> CompanionRelayClient {
        guard case .present(let keys) = await book.loadKeys(for: mac.id), book.mac(mac.id)?.scope == mac.scope else {
            throw ToolrollClientError.refused("Unlock your keychain or pair this Mac again.")
        }
        let client = CompanionRelayClient.live(pinnedTo: CompanionMacPin(record: mac.record), discover: nil)
        do {
            let result = try await client.connect(record: mac.record, devicePsk: keys[0], phoneNoisePriv: keys[1], deviceRelayPriv: keys[2])
            guard result.hello.features?.contains("mac.move.v1") == true, book.mac(mac.id)?.scope == mac.scope else {
                throw ToolrollClientError.refused("Update the other Mac and check its pairing.")
            }
            book.updateRecord(mac.id, result.record)
            if let label = result.hello.workspaceLabel, !label.isEmpty { book.setLabel(mac.id, label) }
            devices = book.macs
            status[mac.id] = result.path.kind == .direct ? "Direct" : "Relay"
            return client
        } catch {
            await client.disconnect()
            status[mac.id] = "Unavailable"
            throw error
        }
    }

    func remove(_ mac: PairedMac) async throws {
        let client = try await connect(mac)
        defer { Task { await client.disconnect() } }
        struct Revoked: Decodable { let revoked: Bool }
        let answer: Revoked = try await client.call("device.self.revoke", params: [String:String]())
        guard answer.revoked else { throw ToolrollClientError.refused("Check access on the receiving Mac.") }
        try forget(mac)
    }

    func forget(_ mac: PairedMac) throws {
        guard book.remove(mac.id) != nil, book.mac(mac.id) == nil else { throw ToolrollClientError.refused("Couldn’t remove this pairing.") }
        devices = book.macs
    }
}

struct MacDevicesSheet: View {
    let store: WorkbenchStore
    let thread: String?
    @Environment(\.dismiss) private var dismiss
    @State private var peers = MacConnections.shared
    @State private var adding = false
    @State private var pairingPhone = false
    @State private var code = ""
    @State private var busy = false
    @State private var problem: String?
    @State private var review: Review?
    @State private var saved = false
    @State private var outcome: String?
    @State private var conversation: RemoteChat?
    @State private var draft = ""
    @State private var request = DirectChatDateParser.makeHex32RequestId()
    private struct RemoteChat: Decodable {
        let arrived: Bool
        let turns: [DirectTurn]?
        let running, earlier, readOnly, held: Bool?
    }
    @State private var removing: PairedMac?

    private struct Route: Decodable { let destination: String }
    private struct Ready: Decodable { let ready: Bool }
    private struct Receipt: Decodable { let threadId: String; let started: Bool; let held: Bool? }
    private struct Review {
        let source: ToolrollClient
        let target: PairedMac
        let route: String
        let info: ToolrollClient.MoveReview
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                if review != nil || adding {
                    Button {
                        adding = false
                        review = nil
                        conversation = nil
                        code = ""
                        problem = nil
                        outcome = nil
                    } label: { Image(systemName: "chevron.backward").frame(width: 24, height: 24) }
                    .buttonStyle(.borderless).accessibilityLabel("Back").disabled(busy || !draft.isEmpty)
                }
                Text(adding ? "Add Mac" : thread == nil ? "Devices" : conversation == nil ? "Move chat" : "Remote chat").font(.title2.bold())
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                if !busy && !adding && review == nil && !peers.devices.isEmpty {
                    Button { perform { await refresh() } } label: {
                        Image(systemName: "arrow.clockwise").frame(width: 24, height: 24)
                    }.buttonStyle(.borderless).help("Refresh devices").accessibilityLabel("Refresh devices")
                }
                Button {
                    if busy { Task { await peers.cancel() } } else { dismiss() }
                } label: {
                    Image(systemName: "xmark.circle.fill").symbolRenderingMode(.hierarchical).font(.title2)
                        .foregroundStyle(DesignTokens.textSecondaryOpaque).frame(width: 26, height: 26)
                }.buttonStyle(.plain).keyboardShortcut(.cancelAction).accessibilityLabel(busy && adding ? "Cancel pairing" : "Close")
                    .disabled((busy && !adding) || !draft.isEmpty)
            }
            if let outcome { Label(outcome, systemImage: "arrow.right.circle") }
            if let r = review, let conversation {
                remotePanel(r, conversation)
            } else if let r = review {
                reviewPanel(r)
            } else if peers.unreadable {
                Text("Can’t read saved devices. Check access to Application Support and reopen Toolroll.")
            } else if adding {
                if let match = peers.pairingCode {
                    Text(match).font(.largeTitle.monospaced().bold()).tracking(4).textSelection(.enabled).frame(maxWidth: .infinity).padding(.vertical, 16)
                    Text("Match this code on the receiving Mac, then choose the project and allow moves.")
                } else {
                    Image(systemName: "laptopcomputer.and.arrow.down").font(.system(size: 42))
                        .foregroundStyle(DesignTokens.tintAction).frame(maxWidth: .infinity).accessibilityHidden(true)
                    Text("On the receiving Mac, open **Devices → Receive chats**. Get a pairing code and paste it here.")
                        .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                    SecureField("Private pairing code", text: $code).controlSize(.large).disabled(busy)
                    Button {
                        let value = code
                        code = ""
                        perform {
                            try await peers.add(value)
                            adding = false
                            await refresh()
                        }
                    } label: { Label("Connect", systemImage: "link").frame(maxWidth: .infinity) }
                    .buttonStyle(ThemeButtonStyle(.primary, compact: false)).disabled(code.isEmpty || busy).keyboardShortcut(.defaultAction)
                }
            } else {
                if peers.devices.isEmpty {
                    VStack(spacing: 10) {
                        Image(systemName: "desktopcomputer").font(.system(size: 46)).foregroundStyle(DesignTokens.tintAction)
                        Text("Connect another Mac").font(.title3.bold())
                        Text("Send a chat and its Git changes between Macs.").foregroundStyle(DesignTokens.textSecondaryOpaque)
                    }.frame(maxWidth: .infinity).padding(.vertical, 18)
                } else {
                    ScrollView {
                        VStack(spacing: 0) {
                            ForEach(peers.devices) { mac in
                                if mac.id != peers.devices.first?.id { Divider().padding(.leading, 62) }
                                deviceRow(mac)
                            }
                        }
                    }.frame(height: min(CGFloat(peers.devices.count) * 82, 290))
                        .background(DesignTokens.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusXl))
                }
                HStack(spacing: 12) {
                    if thread == nil {
                        if store.isLocalSession, !store.activeProfile.isDemo {
                            Button("Pair iPhone", systemImage: "iphone") { pairingPhone = true }
                                .buttonStyle(.borderless).fixedSize()
                        }
                        Button("Receive chats…", systemImage: "arrow.down.to.line") { store.openInBrowser(path: "/settings/phone#phone-pair") }
                            .buttonStyle(.borderless)
                    }
                    Spacer()
                    if thread == nil || peers.devices.isEmpty {
                        Button("Add Mac", systemImage: "plus") { adding = true; problem = nil }
                            .buttonStyle(ThemeButtonStyle(.primary, compact: false))
                    } else {
                        Button("Add Mac", systemImage: "plus") { adding = true; problem = nil }.buttonStyle(.borderless)
                    }
                }
            }
            if let problem { Label(problem, systemImage: "exclamationmark.triangle").textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
        }
        .fixedSize(horizontal: false, vertical: true).padding(24).frame(width: 480)
        .disabled(busy && !adding)
        .interactiveDismissDisabled(busy || !draft.isEmpty)
        .task { if !peers.devices.isEmpty { busy = true; await refresh(); busy = false } }
        .sheet(isPresented: $pairingPhone) {
            if let client = store.client {
                PhoneQRSheet(store: store, client: client, generation: store.terminalStore.sessionGeneration)
            }
        }
        .confirmationDialog("Disconnect this Mac?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { mac in
            Button("Revoke access", role: .destructive) { perform { try await peers.remove(mac) } }
            Button("Forget locally", role: .destructive) { perform { try peers.forget(mac) } }
        } message: { mac in Text("Forgetting only deletes keys here. Revoke access on \(mac.displayLabel) to end the grant.") }
    }

    private func deviceRow(_ mac: PairedMac) -> some View {
        let status = peers.status[mac.id] ?? "Checking…"
        return HStack(spacing: 14) {
            Image(systemName: ChatMoveDestination.symbol(for: mac.displayLabel))
                .font(.system(size: 29)).symbolRenderingMode(.hierarchical)
                .foregroundStyle(DesignTokens.tintAction).frame(width: 38).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: mac.displayLabel).font(.headline).lineLimit(2).help(mac.displayLabel)
                Label(status, systemImage: status == "Direct" ? "network" : status == "Relay" ? "globe" : status == "Unavailable" ? "wifi.slash" : "clock")
                    .font(.subheadline).foregroundStyle(DesignTokens.textSecondaryOpaque)
            }
            Spacer(minLength: 0)
            if let thread {
                Button(store.selectedChatThread?.moveSaved == true ? "Open or retry" : "Review move") { perform { try await prepare(mac, thread) } }
                    .buttonStyle(ThemeButtonStyle(peers.devices.count == 1 ? .primary : .secondary, compact: false)).fixedSize()
            } else {
                Menu {
                    Button("Disconnect…", role: .destructive) { removing = mac }
                } label: { Image(systemName: "ellipsis").frame(width: 28, height: 28) }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("Options for " + mac.displayLabel)
            }
        }.padding(.horizontal, 16).frame(height: 81)
    }

    @ViewBuilder private func reviewPanel(_ r: Review) -> some View {
        let info = r.info
        ChatMoveDestination(r.target.displayLabel, project: info.project, busy: busy)
        ChatMoveDetails(provider: info.provider, model: info.model, base: info.base, turns: info.turns,
                        commits: info.commits, files: info.files)
        Label(saved ? "The original is read-only. Retry to finish the move." : "The original becomes read-only. The agent starts using the other Mac’s account. Approvals stay here.", systemImage: "lock")
            .foregroundStyle(DesignTokens.textSecondaryOpaque).fixedSize(horizontal: false, vertical: true)
        Button {
            perform { try await deliver(r) }
        } label: {
            Label(saved ? "Retry move" : "Move and continue", systemImage: saved ? "arrow.clockwise" : "arrow.right")
                .font(.headline).frame(maxWidth: .infinity, minHeight: 24)
        }.buttonStyle(ThemeButtonStyle(.primary, compact: false)).keyboardShortcut(.defaultAction)
    }

    @ViewBuilder private func remotePanel(_ r: Review, _ chat: RemoteChat) -> some View {
        HStack {
            Label(r.target.displayLabel, systemImage: ChatMoveDestination.symbol(for: r.target.displayLabel)).font(.headline).lineLimit(2)
            Spacer()
            if chat.running == true { Text("Working…").foregroundStyle(DesignTokens.textSecondaryOpaque) }
            Button("Refresh", systemImage: "arrow.clockwise") { perform { try await update(r) } }.buttonStyle(.borderless)
        }
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if chat.earlier == true { Text("Earlier messages are on the receiving Mac.") }
                ForEach(chat.turns ?? []) { turn in
                    Text(verbatim: turn.prompt).padding(.horizontal, 12).padding(.vertical, 9)
                        .background(DesignTokens.messageSent, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
                        .frame(maxWidth: .infinity, alignment: .trailing)
                    if !turn.reply.isEmpty { Text(verbatim: turn.reply) }
                    if let issue = turn.problem { Text(verbatim: issue) }
                    if turn.truncated { Text("Open the receiving Mac for the full message.") }
                }
            }.padding(.vertical, 6).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
        }.frame(height: 280).defaultScrollAnchor(.bottom)
        if chat.held == true {
            Label("Waiting for a file review on \(r.target.displayLabel).", systemImage: "doc.text.magnifyingglass")
        } else if chat.readOnly == true {
            Text("This chat is read-only.")
        } else {
            HStack {
                TextField("Message the agent", text: $draft, axis: .vertical).lineLimit(1...5).textFieldStyle(.plain).padding(.leading, 8)
                if !draft.isEmpty { Button("Clear") { draft = "" } }
                Button("Send", systemImage: "arrow.up") { perform { try await update(r, message: draft) } }
                    .labelStyle(.iconOnly).buttonStyle(.borderedProminent).buttonBorderShape(.circle).controlSize(.large)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(chat.running == true || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }.padding(6).background(DesignTokens.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusComposer))
        }
    }

    private func update(_ r: Review, message: String? = nil) async throws {
        let remote = try await peers.connect(r.target)
        defer { Task { await remote.disconnect() } }
        try await load(remote, r, message)
    }

    private func load(_ remote: CompanionRelayClient, _ r: Review, _ message: String? = nil) async throws {
        guard let thread else { return }
        _ = try current(r.source, thread)
        var fields = ["source": thread, "snapshot": r.info.snapshot, "project": r.info.project]
        if let message { fields["message"] = message; fields["request"] = request }
        let chat: RemoteChat = try await remote.call(message == nil ? "chat.direct.move.read" : "chat.direct.move.reply", params: fields)
        guard store.client === r.source else { throw CancellationError() }
        if !chat.arrived {
            if conversation != nil { throw ToolrollClientError.refused("This chat is no longer available on the receiving Mac.") }
            return
        }
        if message != nil { draft = ""; request = DirectChatDateParser.makeHex32RequestId() }
        conversation = chat
        outcome = nil
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        problem = nil
        Task {
            defer { busy = false }
            do { try await action() }
            catch let error as CompanionRPCError { problem = error.message }
            catch ToolrollClientError.refused(let message) { problem = message }
            catch { problem = "Couldn’t connect. Check both Macs are awake and paired, then try again." }
        }
    }

    private func refresh() async {
        for mac in peers.devices {
            guard !Task.isCancelled else { return }
            if let client = try? await peers.connect(mac) { await client.disconnect() }
        }
    }

    private func current(_ source: ToolrollClient, _ id: String) throws -> AgentChatThread {
        guard store.isLocalSession, store.client === source, let chat = store.selectedChatThread, chat.id == id else {
            throw ToolrollClientError.refused("Reopen the original chat and try again.")
        }
        if let draft = store.chats.drafts[id], !draft.isEmpty || draft.isQueued || draft.isSending {
            throw ToolrollClientError.refused("Send or clear the draft before moving.")
        }
        return chat
    }

    private func prepare(_ mac: PairedMac, _ id: String) async throws {
        guard let source = store.client else { throw ToolrollClientError.unauthenticated }
        let chat = try current(source, id)
        let remote = try await peers.connect(mac)
        defer { Task { await remote.disconnect() } }
        let route: Route = try await remote.call("chat.direct.move.target", params: ["project": chat.projectName])
        let info = try await source.reviewMacMove(thread: id, receiver: mac.record.workspaceId, destination: route.destination)
        let r = Review(source: source, target: mac, route: route.destination, info: info)
        try await check(remote, id, r)
        saved = info.sealed
        review = r
        if saved { try await load(remote, r) }
    }

    private func check(_ remote: CompanionRelayClient, _ id: String, _ r: Review) async throws {
        let i = r.info
        let result: Ready = try await remote.call("chat.direct.move.check", params: ["project": i.project, "destination": r.route,
            "base": i.base, "provider": i.provider, "model": i.model, "source": id])
        guard result.ready else { throw ToolrollClientError.refused("The receiving Mac isn’t ready.") }
        _ = try current(r.source, id)
    }

    private func deliver(_ r: Review) async throws {
        guard let thread else { return }
        let remote = try await peers.connect(r.target)
        defer { Task { await remote.disconnect() } }
        try await check(remote, thread, r)
        let data = try await r.source.sealMacMove(thread: thread, receiver: r.target.record.workspaceId,
                                                 destination: r.route, digest: r.info.digest)
        saved = true
        Task { if store.client === r.source { await store.refreshDirectChats() } }
        guard SHA256.hash(data: Data(data.utf8)).map({ String(format: "%02x", $0) }).joined() == r.info.digest else {
            throw ToolrollClientError.refused("The saved chat changed. Review the move again.")
        }
        let received: Receipt = try await remote.call("chat.direct.move.receive",
            params: ["digest": r.info.digest, "data": data], timeout: .seconds(90))
        outcome = received.held == true ? "Moved. Review its files in Toolroll on \(r.target.displayLabel) to start the agent." : received.started ? "Moved to \(r.target.displayLabel)." : "Chat restored. Open it on \(r.target.displayLabel) to retry the agent."
        try await load(remote, r)
    }
}

private struct PhoneQRSheet: View {
    let store: WorkbenchStore
    let client: ToolrollClient
    let generation: UInt64
    @Environment(\.dismiss) private var dismiss
    @State private var session: ClientTransport?
    @State private var password = ""
    @State private var typing = false
    @State private var passwordError: String?
    @State private var busy = false
    @State private var problem: String?
    @State private var image: NSImage?
    @State private var pairing: String?
    @State private var setup = false
    @State private var progress: ToolrollClient.PhoneProgress?
    @State private var confirmed = false
    @FocusState private var focused: Bool

    private var current: Bool {
        store.client === client && store.terminalStore.sessionGeneration == generation
    }

    var body: some View {
        VStack(spacing: 16) {
            Text("Pair iPhone").font(.title2.bold())
            if let problem {
                Text(problem).multilineTextAlignment(.center)
                Button("Phone settings") { store.openInBrowser(path: "/settings/phone#phone-pair") }
            } else if progress?.status == "paired" {
                Text(setup ? "Paired. Set up approvals on your iPhone." : "iPhone paired.")
            } else if confirmed || progress?.status == "finishing" {
                ProgressView("Finishing on your iPhone…")
            } else if let progress, progress.status == "awaiting_confirm", let code = progress.confirmCode {
                Text(code).font(.largeTitle.monospaced().bold()).tracking(4)
                Text("Only allow access if this code matches the one on your iPhone.")
                Text(verbatim: progress.deviceName ?? "iPhone").lineLimit(2)
                if setup { Text("This also lets this iPhone set up a passkey for approvals.") }
                Button("Allow this iPhone") { finish(confirm: true) }.buttonStyle(.borderedProminent)
            } else if let image {
                Image(nsImage: image).interpolation(.none).resizable().frame(width: 310, height: 310)
                    .padding(16).background(.white).privacySensitive().accessibilityLabel("Private pairing code")
                Text("Scan with your iPhone camera.")
            } else if pairing != nil {
                ProgressView("Waiting for your iPhone…")
            } else if typing {
                if let passwordError { Text(passwordError) }
                SecureField("Toolroll password", text: $password).focused($focused).onSubmit { submit() }
                Button("Show QR code") { submit() }.disabled(password.isEmpty).buttonStyle(.borderedProminent)
            } else {
                ProgressView("Unlocking pairing…")
            }
            Button(confirmed || problem != nil ? "Close" : "Cancel") { finish(confirm: false) }
                .keyboardShortcut(.cancelAction)
        }
        .multilineTextAlignment(.center).padding(24).frame(width: 410)
        .disabled(busy).interactiveDismissDisabled()
        .onChange(of: store.terminalStore.sessionGeneration) { dismiss() }
        .task {
            let initial = await client.transport
            guard case .localSession = initial, current else { dismiss(); return }
            session = initial
            var error: NSError?
            let context = LAContext()
            if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error),
               context.biometryType == .touchID,
               let value = await store.unlockPasswordWithTouchID(reason: "Show a one-time iPhone pairing code for " + initial.account) {
                guard current, !Task.isCancelled else { return }
                await reveal(value, initial)
            } else {
                typing = true
                focused = true
            }
        }
        .task(id: pairing) {
            guard let pairing, let session else { return }
            do {
                while !Task.isCancelled && current {
                    let state = try await client.phoneProgress(id: pairing, session: session)
                    guard current, !Task.isCancelled else { return }
                    guard state.macMove != true else { throw ToolrollClientError.refused("Use Receive chats to pair another Mac.") }
                    progress = state
                    if state.status != "awaiting_scan" { image = nil }
                    switch state.status {
                    case "paired": confirmed = true; return
                    case "awaiting_scan", "awaiting_ready", "awaiting_confirm", "confirming", "finishing": break
                    default: throw ToolrollClientError.refused("Pairing ended. Open Pair iPhone for a fresh code.")
                    }
                    try await Task.sleep(for: .seconds(1))
                }
            } catch {
                guard !Task.isCancelled else { return }
                image = nil
                problem = (error as? ToolrollClientError)?.errorDescription ?? "Check the connection and try pairing again."
            }
        }
    }

    private func submit() {
        guard !busy, let session, !password.isEmpty else { return }
        let value = password
        password = ""
        typing = false
        Task { await reveal(value, session) }
    }

    private func reveal(_ value: String, _ session: ClientTransport) async {
        guard current else { dismiss(); return }
        busy = true
        defer { busy = false }
        do {
            let answer = try await client.phoneCode(password: value, session: session)
            let link = PairingQRPayload.linkPrefix + CompanionRelayAuth.base64UrlEncode(Data(answer.payload.utf8))
            let qr = try PairingQRPayload.parseLink(link)
            guard current, !Task.isCancelled else { return }
            let filter = CIFilter.qrCodeGenerator()
            filter.message = Data(link.utf8)
            filter.correctionLevel = "M"
            guard let output = filter.outputImage, let cg = CIContext().createCGImage(output, from: output.extent) else {
                throw ToolrollClientError.refused("Can’t draw this code. Pair in Phone settings.")
            }
            setup = answer.setup
            image = NSImage(cgImage: cg, size: output.extent.size)
            pairing = qr.pairSessionId
        } catch {
            if case ToolrollClientError.passwordRequired(let message) = error {
                passwordError = message
                typing = true
                focused = true
            } else {
                problem = (error as? ToolrollClientError)?.errorDescription ?? "Couldn’t show the code. Pair in Phone settings."
            }
        }
    }

    private func finish(confirm: Bool) {
        guard !busy else { return }
        guard !confirmed, let pairing, let session, current else { dismiss(); return }
        busy = true
        Task {
            defer { busy = false }
            do {
                try await client.finishPhonePairing(id: pairing, session: session, confirm: confirm, setup: setup)
                if confirm { confirmed = true } else { dismiss() }
            } catch {
                if !confirm { dismiss(); return }
                problem = "Couldn’t confirm. Check Devices before trying again."
            }
        }
    }
}
