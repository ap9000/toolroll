import AppKit
import SwiftUI
import ToolrollCore

public struct SharedBrowserSheet: View {
    @Bindable var store: WorkbenchStore
    var embedded: Bool = false
    @Environment(\.dismiss) private var dismiss

    @State private var selectedProfile: String = "default"
    @State private var urlDraft: String = ""
    @State private var textDraft: String = ""
    @State private var secureDraft: Bool = false

    public init(store: WorkbenchStore, embedded: Bool = false) {
        self.store = store
        self.embedded = embedded
    }

    private var activeSession: ToolrollClient.SharedBrowserSessionDTO? {
        store.sharedBrowserState?.activeSession
    }

    private var profiles: [ToolrollClient.SharedBrowserProfileDTO] {
        let fetched = store.sharedBrowserState?.profiles ?? []
        if !fetched.isEmpty { return fetched }
        return [
            ToolrollClient.SharedBrowserProfileDTO(id: "default", label: "Default", allowedOrigins: [], activeSession: nil),
            ToolrollClient.SharedBrowserProfileDTO(id: "work", label: "Work", allowedOrigins: [], activeSession: nil),
            ToolrollClient.SharedBrowserProfileDTO(id: "personal", label: "Personal", allowedOrigins: [], activeSession: nil),
        ]
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            HairlineDivider()
            navigationBar
            statusBanners
            viewportSection
            if activeSession?.takeover == true {
                HairlineDivider()
                inputBar
            }
        }
        .frame(
            minWidth: embedded ? 280 : 880,
            idealWidth: embedded ? nil : 960,
            maxWidth: embedded ? .infinity : nil,
            minHeight: embedded ? 240 : 620,
            idealHeight: embedded ? nil : 700,
            maxHeight: embedded ? .infinity : nil
        )
        .background(ToolrollPalette.paper)
        .task {
            await store.refreshSharedBrowser()
            if let active = store.sharedBrowserState?.activeSession {
                selectedProfile = active.profile
                if urlDraft.isEmpty { urlDraft = active.url }
                if active.takeover {
                    await store.loadSharedBrowserCredentials()
                }
            }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                if Task.isCancelled { break }
                if store.sharedBrowserState?.activeSession != nil {
                    await store.refreshSharedBrowser(silent: true)
                }
            }
        }
        .onChange(of: store.sharedBrowserState?.activeSession?.url) { _, newURL in
            if let newURL, !newURL.isEmpty, urlDraft.isEmpty {
                urlDraft = newURL
            }
        }
        .onChange(of: store.sharedBrowserState?.activeSession?.origin) { _, _ in
            if store.sharedBrowserState?.activeSession?.takeover == true {
                Task { await store.loadSharedBrowserCredentials() }
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "globe")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.tint)

            Text("Shared Browser")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)

            ownerBadge

            Spacer(minLength: 8)

            if let session = activeSession {
                Button {
                    Task { [sender = store.sender] in await store.toggleSharedBrowserTakeover(from: sender) }
                } label: {
                    Text(session.takeover ? "Hand back" : "Take over")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(session.takeover ? ToolrollPalette.onTint : ToolrollPalette.ink)
                        .padding(.horizontal, 11)
                        .frame(height: 28)
                        .background(
                            session.takeover ? ToolrollPalette.tint : ToolrollPalette.raised,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(session.takeover ? ToolrollPalette.tint : ToolrollPalette.inputLine, lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)
                .disabled(store.sharedBrowserBusy)

                onePasswordMenu(session: session)

                Button {
                    Task { [sender = store.sender] in await store.closeSharedBrowserSession(from: sender) }
                } label: {
                    Text("End Session")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(ToolrollPalette.danger)
                        .padding(.horizontal, 10)
                        .frame(height: 28)
                        .background(ToolrollPalette.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(ToolrollPalette.danger.opacity(0.35), lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)
                .disabled(store.sharedBrowserBusy)
            }

            if !embedded {
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(width: 26, height: 26)
                        .background(ToolrollPalette.raised, in: Circle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }
        }
        .padding(.horizontal, embedded ? 12 : 16)
        .padding(.vertical, embedded ? 8 : 12)
    }

    @ViewBuilder
    private var ownerBadge: some View {
        if let session = activeSession {
            HStack(spacing: 5) {
                Circle()
                    .fill(session.takeover ? ToolrollPalette.tint : ToolrollPalette.success)
                    .frame(width: 6, height: 6)
                Text(session.takeover ? "Human control" : "Agent control")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(session.takeover ? ToolrollPalette.tint : ToolrollPalette.muted)
            }
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(
                session.takeover ? ToolrollPalette.tintSoft : ToolrollPalette.raised,
                in: Capsule()
            )
            .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
        } else {
            Text("Idle")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ToolrollPalette.muted)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(ToolrollPalette.raised, in: Capsule())
        }
    }

    @ViewBuilder
    private func onePasswordMenu(session: ToolrollClient.SharedBrowserSessionDTO) -> some View {
        Menu {
            if let creds = store.sharedBrowserCredentials {
                if !creds.available {
                    Text("1Password CLI (op) is not available on this host.")
                } else if creds.items.isEmpty {
                    Text("No logins match \(creds.origin.isEmpty ? "this page" : creds.origin)")
                } else {
                    Section("Domain-matched logins (\(creds.origin))") {
                        ForEach(creds.items) { item in
                            Menu("\(item.title) · \(item.vault)") {
                                Button("Fill Username") {
                                    Task { [sender = store.sender] in
                                        await store.fillSharedBrowserCredential(
                                            itemId: item.id,
                                            itemTitle: item.title,
                                            field: "username",
                                            from: sender
                                        )
                                    }
                                }
                                Button("Fill Password") {
                                    Task { [sender = store.sender] in
                                        await store.fillSharedBrowserCredential(
                                            itemId: item.id,
                                            itemTitle: item.title,
                                            field: "password",
                                            from: sender
                                        )
                                    }
                                }
                                if item.hasOtp {
                                    Button("Fill One-Time Code") {
                                        Task { [sender = store.sender] in
                                            await store.fillSharedBrowserCredential(
                                                itemId: item.id,
                                                itemTitle: item.title,
                                                field: "otp",
                                                from: sender
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                Text("Select Refresh to load matching logins")
            }

            Divider()

            Button("Refresh Matches") {
                Task { await store.loadSharedBrowserCredentials() }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "key.fill")
                    .font(.system(size: 10.5, weight: .semibold))
                Text("1Password Fill")
                    .font(.system(size: 12, weight: .medium))
            }
            .foregroundStyle(session.takeover ? ToolrollPalette.ink : ToolrollPalette.muted)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .disabled(!session.takeover || store.sharedBrowserBusy)
        .help(session.takeover ? "Fill a domain-matched 1Password credential into the focused field (zero raw secrets)" : "Take over first to use 1Password Fill")
    }

    private var navigationBar: some View {
        HStack(spacing: 8) {
            Picker("Profile", selection: $selectedProfile) {
                ForEach(profiles) { item in
                    Text(item.label).tag(item.id)
                }
            }
            .labelsHidden()
            .frame(width: 110)

            if let session = activeSession {
                HStack(spacing: 4) {
                    navButton("chevron.left", disabled: !session.takeover) {
                        await store.sendSharedBrowserInput(kind: "back", from: $0)
                    }
                    navButton("chevron.right", disabled: !session.takeover) {
                        await store.sendSharedBrowserInput(kind: "forward", from: $0)
                    }
                    navButton("arrow.clockwise", disabled: !session.takeover) {
                        await store.sendSharedBrowserInput(kind: "reload", from: $0)
                    }
                }
            }

            TextField("https://example.com", text: $urlDraft)
                .textFieldStyle(.plain)
                .font(.system(size: 12.5, design: .monospaced))
                .foregroundStyle(ToolrollPalette.ink)
                .padding(.horizontal, 10)
                .frame(height: 28)
                .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .onSubmit {
                    Task { [sender = store.sender] in await store.openSharedBrowser(profile: selectedProfile, url: urlDraft, from: sender) }
                }

            Button {
                Task { [sender = store.sender] in await store.openSharedBrowser(profile: selectedProfile, url: urlDraft, from: sender) }
            } label: {
                Text(activeSession == nil ? "Open" : "Go")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.onTint)
                    .padding(.horizontal, 12)
                    .frame(height: 28)
                    .background(ToolrollPalette.tint, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(store.sharedBrowserBusy || urlDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func navButton(_ systemName: String, disabled: Bool, action: @escaping (Sender) async -> Void) -> some View {
        Button {
            Task { [sender = store.sender] in await action(sender) }
        } label: {
            Image(systemName: systemName)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(disabled ? ToolrollPalette.muted.opacity(0.45) : ToolrollPalette.ink)
                .frame(width: 26, height: 28)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(disabled || store.sharedBrowserBusy)
    }

    @ViewBuilder
    private var statusBanners: some View {
        if let reason = activeSession?.takeoverReason, activeSession?.takeover == true {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.tint)
                Text("Takeover active: \(reason)")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(ToolrollPalette.tintSoft)
        }

        if let status = store.sharedBrowserStatus {
            HStack {
                Text(status)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
        }

        if let error = store.sharedBrowserError {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.danger)
                Text(error)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(ToolrollPalette.danger)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(ToolrollPalette.danger.opacity(0.12))
        }
    }

    private var viewportSection: some View {
        ZStack {
            ToolrollPalette.ground

            if let data = store.sharedBrowserFrameData, let nsImage = NSImage(data: data) {
                GeometryReader { proxy in
                    let fitted = Self.aspectFitRect(imageSize: nsImage.size, containerSize: proxy.size)
                    ZStack(alignment: .topLeading) {
                        Image(nsImage: nsImage)
                            .resizable()
                            .interpolation(.high)
                            .frame(width: fitted.width, height: fitted.height)
                            .position(x: fitted.midX, y: fitted.midY)
                            .contentShape(Rectangle())
                            .gesture(
                                SpatialTapGesture()
                                    .onEnded { value in
                                        guard activeSession?.takeover == true else { return }
                                        guard fitted.width > 0, fitted.height > 0 else { return }
                                        let normX = min(1, max(0, (value.location.x - fitted.minX) / fitted.width))
                                        let normY = min(1, max(0, (value.location.y - fitted.minY) / fitted.height))
                                        Task { [sender = store.sender] in
                                            await store.sendSharedBrowserInput(kind: "click", x: normX, y: normY, from: sender)
                                        }
                                    }
                            )
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .padding(12)
            } else {
                VStack(spacing: 8) {
                    Image(systemName: "macwindow")
                        .font(.system(size: 28, weight: .light))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("No active shared browser session")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                    Text("Enter a URL above to launch an isolated Chrome profile, or take over when an agent requests login.")
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.muted)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 360)
                }
                .padding(24)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var inputBar: some View {
        HStack(spacing: 8) {
            Group {
                if secureDraft {
                    SecureField("Type securely (masked from agents)…", text: $textDraft)
                } else {
                    TextField("Type into focused browser field…", text: $textDraft)
                }
            }
            .textFieldStyle(.plain)
            .font(.system(size: 12.5))
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .onSubmit { sendTypedText() }

            Toggle("Mask", isOn: $secureDraft)
                .toggleStyle(.checkbox)
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.muted)

            Button("Send") { sendTypedText() }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(textDraft.isEmpty || store.sharedBrowserBusy)

            Button("Enter") {
                Task { [sender = store.sender] in await store.sendSharedBrowserInput(kind: "key", key: "Enter", from: sender) }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(store.sharedBrowserBusy)

            Button("Tab") {
                Task { [sender = store.sender] in await store.sendSharedBrowserInput(kind: "key", key: "Tab", from: sender) }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(store.sharedBrowserBusy)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func sendTypedText() {
        let value = textDraft
        guard !value.isEmpty else { return }
        let isSecure = secureDraft
        textDraft = ""
        Task { [sender = store.sender] in
            await store.sendSharedBrowserInput(kind: "type", text: value, secure: isSecure, from: sender)
        }
    }

    private static func aspectFitRect(imageSize: CGSize, containerSize: CGSize) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0, containerSize.width > 0, containerSize.height > 0 else {
            return CGRect(origin: .zero, size: containerSize)
        }
        let scale = min(containerSize.width / imageSize.width, containerSize.height / imageSize.height)
        let w = imageSize.width * scale
        let h = imageSize.height * scale
        let x = (containerSize.width - w) / 2
        let y = (containerSize.height - h) / 2
        return CGRect(x: x, y: y, width: w, height: h)
    }
}
