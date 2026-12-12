import SwiftUI
import ToolrollCompanionCore
import UIKit

// MARK: - AppState Bridge

extension CompanionAppState {
    var supportsRemoteBrowser: Bool {
        if usesDemoData { return true }
        return BrowserFeature.supported(macFeatures)
    }

    func browserFetch<T: Sendable>(_ call: @escaping @Sendable (any BrowserDataSource) async throws -> T) async throws -> T {
        if usesDemoData { return try await call(DemoBrowserSource.shared) }
        return try await browserRead(call)
    }
}

// MARK: - Demo Source

actor DemoBrowserSource: BrowserDataSource {
    static let shared = DemoBrowserSource()
    private var url = "https://developer.apple.com/account"
    private var takeover = false

    func profiles() async throws -> BrowserProfilesResponse {
        BrowserProfilesResponse(
            profiles: [
                BrowserProfileInfo(
                    id: "work", label: "Work", allowedOrigins: [],
                    activeSession: BrowserSessionSummary(
                        id: "br-work", profile: "work", url: url, origin: "https://developer.apple.com",
                        title: "Apple Developer", takeover: takeover,
                        takeoverReason: takeover ? "You took over on iPhone" : nil, updatedAt: ""
                    )
                ),
                BrowserProfileInfo(id: "default", label: "Default"),
                BrowserProfileInfo(id: "personal", label: "Personal"),
            ],
            onePasswordAvailable: true
        )
    }

    func open(profile: String, url: String?) async throws -> BrowserSessionSummary {
        if let url, !url.isEmpty { self.url = url.hasPrefix("http") ? url : "https://\(url)" }
        return BrowserSessionSummary(
            id: "br-\(profile)", profile: profile, url: self.url,
            origin: URL(string: self.url).flatMap { u in u.scheme.flatMap { s in u.host.map { "\(s)://\($0)" } } } ?? "",
            title: "Sample Remote Page", takeover: takeover
        )
    }

    func frame(session: String, quality: Int) async throws -> BrowserFrame {
        let jpeg = renderSampleJpeg(url: url, takeover: takeover)
        let origin = URL(string: url).flatMap { u in u.scheme.flatMap { s in u.host.map { "\(s)://\($0)" } } } ?? ""
        return BrowserFrame(
            id: session, profile: session.replacingOccurrences(of: "br-", with: ""), url: url,
            origin: origin, title: "Sample Remote Page", width: 1280, height: 820,
            takeover: takeover, takeoverReason: takeover ? "You took over" : nil, updatedAt: "",
            mime: "image/jpeg", data: jpeg.base64EncodedString(), canGoBack: false, canGoForward: false
        )
    }

    func input(session: String, command: BrowserInputCommand) async throws -> BrowserSessionSummary {
        if case .navigate(let next) = command { url = next.hasPrefix("http") ? next : "https://\(next)" }
        return try await open(profile: session.replacingOccurrences(of: "br-", with: ""), url: nil)
    }

    func setTakeover(session: String, active: Bool, reason: String?) async throws -> BrowserSessionSummary {
        takeover = active
        return try await open(profile: session.replacingOccurrences(of: "br-", with: ""), url: nil)
    }

    func close(session: String) async throws -> Bool { true }

    func credentials(session: String) async throws -> BrowserCredentialsResponse {
        BrowserCredentialsResponse(
            origin: "https://developer.apple.com", available: true,
            items: [BrowserCredentialSummary(id: "demo-apple-id", title: "Apple Developer (Demo)", vault: "Work", domains: ["apple.com"], hasOtp: true)]
        )
    }

    func fillCredential(session: String, itemId: String, field: String) async throws -> BrowserCredentialFillResponse {
        BrowserCredentialFillResponse(ok: true, filled: field, origin: "https://developer.apple.com")
    }

    private func renderSampleJpeg(url: String, takeover: Bool) -> Data {
        let size = CGSize(width: 640, height: 410)
        let renderer = UIGraphicsImageRenderer(size: size)
        let img = renderer.image { ctx in
            UIColor(white: 0.08, alpha: 1).setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            let card = CGRect(x: 40, y: 40, width: 560, height: 330)
            UIColor(white: 0.14, alpha: 1).setFill()
            UIBezierPath(roundedRect: card, cornerRadius: 16).fill()
            let titleAttrs: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 22, weight: .bold), .foregroundColor: UIColor.white]
            let subAttrs: [NSAttributedString.Key: Any] = [.font: UIFont.monospacedSystemFont(ofSize: 13, weight: .regular), .foregroundColor: UIColor(white: 0.72, alpha: 1)]
            NSString(string: takeover ? "Live Human Takeover Active" : "Toolroll Shared Browser (Demo)").draw(at: CGPoint(x: 70, y: 80), withAttributes: titleAttrs)
            NSString(string: url).draw(at: CGPoint(x: 70, y: 120), withAttributes: subAttrs)
            NSString(string: "Tap anywhere on the page, type securely, or fill from 1Password.").draw(at: CGPoint(x: 70, y: 170), withAttributes: subAttrs)
        }
        return img.jpegData(compressionQuality: 0.72) ?? Data()
    }
}

// MARK: - Remote Browser Home

struct BrowserHomeView: View {
    @Bindable var appState: CompanionAppState
    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance
    @State private var profiles: [BrowserProfileInfo] = []
    @State private var onePasswordAvailable = false
    @State private var loading = true
    @State private var error: String?
    @State private var quickUrl = ""
    @State private var activeSession: BrowserSessionSummary?
    @State private var openingProfile: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if !appState.supportsRemoteBrowser && !appState.isOffline {
                        VStack(spacing: 10) {
                            Image(systemName: "globe")
                                .font(.title2)
                                .foregroundStyle(ToolrollTheme.muted)
                            Text("Update Toolroll on your Mac")
                                .font(.headline)
                                .foregroundStyle(ToolrollTheme.ink)
                            Text("Restart Toolroll on your Mac with the latest build to open and take over shared browser sessions from your \(CompanionDeviceName.current).")
                                .font(.subheadline)
                                .foregroundStyle(ToolrollTheme.muted)
                                .multilineTextAlignment(.center)
                        }
                        .padding(24)
                        .frame(maxWidth: .infinity)
                        .card()
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            SectionLabel("Open URL on your Mac")
                            HStack(spacing: 8) {
                                TextField("https://developer.apple.com", text: $quickUrl)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .keyboardType(.URL)
                                    .submitLabel(.go)
                                    .onSubmit { openProfile("work", url: quickUrl) }
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 42)
                                    .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
                                Button("Go") { openProfile("work", url: quickUrl) }
                                    .buttonStyle(PillButtonStyle(filled: true))
                                    .disabled(quickUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || openingProfile != nil)
                            }
                            Text("Persistent isolated Chrome profiles on your Mac — cookies stay logged in without touching your daily browser.")
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.muted)
                        }

                        if let error {
                            Text(error)
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.danger)
                        }

                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                SectionLabel("Browser profiles")
                                Spacer()
                                if onePasswordAvailable {
                                    Label("1Password ready", systemImage: "key.fill")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(ToolrollTheme.success)
                                }
                            }
                            if loading && profiles.isEmpty {
                                HStack { Spacer(); ProgressView(); Spacer() }.padding(24).card()
                            } else {
                                VStack(spacing: 0) {
                                    ForEach(Array(profiles.enumerated()), id: \.element.id) { index, profile in
                                        if index > 0 { Divider().overlay(ToolrollTheme.hairline).padding(.leading, 16) }
                                        Button {
                                            if let live = profile.activeSession {
                                                activeSession = live
                                            } else {
                                                openProfile(profile.id, url: nil)
                                            }
                                        } label: {
                                            HStack(spacing: 12) {
                                                Image(systemName: profile.activeSession != nil ? "globe.badge.chevron.backward" : "globe")
                                                    .font(.body)
                                                    .foregroundStyle(profile.activeSession != nil ? appearance.signalText : ToolrollTheme.muted)
                                                VStack(alignment: .leading, spacing: 2) {
                                                    HStack(spacing: 6) {
                                                        Text(profile.label)
                                                            .font(.body.weight(.medium))
                                                            .foregroundStyle(ToolrollTheme.ink)
                                                        if profile.activeSession?.takeover == true {
                                                            StatusLabel(word: "Takeover", tone: .needs)
                                                        } else if profile.activeSession != nil {
                                                            Text("Live")
                                                                .font(.caption.weight(.semibold))
                                                                .foregroundStyle(ToolrollTheme.info)
                                                        }
                                                    }
                                                    Text(profile.activeSession.map { $0.origin.isEmpty ? $0.url : $0.origin } ?? "Asleep (0 MB RAM) · tap to open")
                                                        .font(.footnote)
                                                        .foregroundStyle(ToolrollTheme.muted)
                                                        .lineLimit(1)
                                                }
                                                Spacer(minLength: 8)
                                                if openingProfile == profile.id {
                                                    ProgressView()
                                                } else {
                                                    Image(systemName: "chevron.right")
                                                        .font(.footnote.weight(.semibold))
                                                        .foregroundStyle(ToolrollTheme.subtle)
                                                }
                                            }
                                            .padding(.horizontal, 16)
                                            .padding(.vertical, 14)
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(openingProfile != nil)
                                    }
                                }
                                .card()
                            }
                        }
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle("Browser")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                        .foregroundStyle(appearance.signalText)
                }
            }
            .task { await loadProfiles() }
            .refreshable { await loadProfiles() }
            .fullScreenCover(item: $activeSession, onDismiss: { Task { await loadProfiles() } }) { session in
                BrowserSessionView(appState: appState, initialSession: session, onePasswordAvailable: onePasswordAvailable)
            }
        }
    }

    private func loadProfiles() async {
        guard appState.supportsRemoteBrowser else { loading = false; return }
        error = nil
        do {
            let res = try await appState.browserFetch { try await $0.profiles() }
            profiles = res.profiles
            onePasswordAvailable = res.onePasswordAvailable
        } catch {
            self.error = loadFailureMessage(error)
        }
        loading = false
    }

    private func openProfile(_ profileId: String, url: String?) {
        let target = url?.trimmingCharacters(in: .whitespacesAndNewlines)
        openingProfile = profileId
        error = nil
        Task {
            defer { openingProfile = nil }
            do {
                let url = target?.isEmpty == true ? nil : target
                // Sending a live session somewhere new is controlling it: take it over first, which pauses its agent.
                if url != nil, let live = profiles.first(where: { $0.id == profileId })?.activeSession, !live.takeover {
                    _ = try await appState.browserFetch { try await $0.setTakeover(session: live.id, active: true, reason: "Human takeover from \(CompanionDeviceName.current)") }
                }
                let session = try await appState.browserFetch { try await $0.open(profile: profileId, url: url) }
                activeSession = session
            } catch {
                self.error = loadFailureMessage(error)
            }
        }
    }
}

// MARK: - Live Interactive Remote Browser & Takeover

struct BrowserSessionView: View {
    @Bindable var appState: CompanionAppState
    let initialSession: BrowserSessionSummary
    let onePasswordAvailable: Bool

    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance

    @State private var session: BrowserSessionSummary
    @State private var image: UIImage?
    @State private var urlDraft: String
    @State private var canGoBack = false
    @State private var canGoForward = false
    @State private var inputText = ""
    @State private var secureInput = false
    @State private var showCredentials = false
    @State private var notice: String?
    @State private var sending = false
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1

    init(appState: CompanionAppState, initialSession: BrowserSessionSummary, onePasswordAvailable: Bool) {
        self.appState = appState
        self.initialSession = initialSession
        self.onePasswordAvailable = onePasswordAvailable
        _session = State(initialValue: initialSession)
        _urlDraft = State(initialValue: initialSession.url == "about:blank" ? "" : initialSession.url)
    }

    var body: some View {
        VStack(spacing: 0) {
            topControls
            Divider().overlay(ToolrollTheme.hairline)
            viewport
            Divider().overlay(ToolrollTheme.hairline)
            bottomInputBar
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .task { await streamFrames() }
        .sheet(isPresented: $showCredentials) {
            BrowserCredentialsSheet(appState: appState, sessionId: session.id) { filled in
                notice = "Filled \(filled) on your Mac"
                Task { await fetchOneFrame() }
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    private var topControls: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(RoundIconButtonStyle())
                    .accessibilityLabel("Close browser")

                HStack(spacing: 6) {
                    Image(systemName: session.origin.hasPrefix("https://") ? "lock.fill" : "globe")
                        .font(.caption)
                        .foregroundStyle(session.origin.hasPrefix("https://") ? ToolrollTheme.success : ToolrollTheme.muted)
                    TextField("Enter URL…", text: $urlDraft)
                        .font(.subheadline)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .submitLabel(.go)
                        .onSubmit { send(.navigate(urlDraft)) }
                }
                .padding(.horizontal, 10)
                .frame(minHeight: 38)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))

                Button {
                    Task { await toggleTakeover() }
                } label: {
                    Text(session.takeover ? "Hand back" : "Take over")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(PillButtonStyle(filled: session.takeover))
                .accessibilityLabel(session.takeover ? "Hand browser back to agent" : "Take over browser from agent")
            }

            HStack(spacing: 14) {
                Button { send(.back) } label: { Image(systemName: "chevron.left") }
                    .disabled(!canGoBack)
                Button { send(.forward) } label: { Image(systemName: "chevron.right") }
                    .disabled(!canGoForward)
                Button { send(.reload) } label: { Image(systemName: "arrow.clockwise") }
                Spacer()
                if let notice {
                    Text(notice)
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                } else if !session.origin.isEmpty {
                    Text(session.origin.replacingOccurrences(of: "https://", with: ""))
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                }
                Spacer()
                Button { send(.scroll(x: 0.5, y: 0.5, deltaY: -360)) } label: { Image(systemName: "arrow.up") }
                    .accessibilityLabel("Scroll up")
                Button { send(.scroll(x: 0.5, y: 0.5, deltaY: 360)) } label: { Image(systemName: "arrow.down") }
                    .accessibilityLabel("Scroll down")
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ToolrollTheme.ink)
            .padding(.horizontal, 6)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    private var viewport: some View {
        GeometryReader { proxy in
            let aspect = CGFloat(max(1, session.width)) / CGFloat(max(1, session.height))
            let fitW = min(proxy.size.width, proxy.size.height * aspect)
            let fitH = fitW / aspect
            ZStack {
                ToolrollTheme.terminalBg
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: fitW, height: fitH)
                        .contentShape(Rectangle())
                        .highPriorityGesture(
                            SpatialTapGesture(coordinateSpace: .local).onEnded { value in
                                let nx = min(1, max(0, Double(value.location.x / max(1, fitW))))
                                let ny = min(1, max(0, Double(value.location.y / max(1, fitH))))
                                send(.tap(x: nx, y: ny))
                            }
                        )
                        .scaleEffect(scale)
                        .gesture(
                            MagnifyGesture()
                                .onChanged { v in scale = min(4, max(1, lastScale * v.magnification)) }
                                .onEnded { _ in lastScale = scale; if scale < 1.05 { scale = 1; lastScale = 1 } }
                        )
                } else {
                    VStack(spacing: 10) {
                        ProgressView().tint(.white)
                        Text("Connecting to \(session.profile) browser…")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.terminalMuted)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var bottomInputBar: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Button { secureInput.toggle() } label: {
                    Image(systemName: secureInput ? "lock.fill" : "lock.open")
                        .font(.subheadline)
                        .foregroundStyle(secureInput ? appearance.signalText : ToolrollTheme.muted)
                        .frame(width: 34, height: 34)
                }
                .accessibilityLabel(secureInput ? "Secure password input on" : "Switch to secure password input")

                Group {
                    if secureInput {
                        SecureField("Type secret or use AutoFill…", text: $inputText)
                            .textContentType(.password)
                    } else {
                        TextField("Type into focused field…", text: $inputText)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                }
                .font(.subheadline)
                .submitLabel(.send)
                .onSubmit { sendTypedText() }
                .padding(.horizontal, 10)
                .frame(minHeight: 38)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))

                if onePasswordAvailable {
                    Button { Task { if await takeOverIfNeeded() { showCredentials = true } } } label: {
                        Image(systemName: "key.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(appearance.signalText)
                            .frame(width: 38, height: 38)
                            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
                    }
                    .accessibilityLabel("Fill from 1Password on your Mac")
                }

                Button("Send") { sendTypedText() }
                    .buttonStyle(PillButtonStyle(filled: true))
                    .disabled(inputText.isEmpty || sending)
            }

            HStack(spacing: 8) {
                keyPill("Enter ↵", "Enter")
                keyPill("Tab ⇥", "Tab")
                keyPill("⌫", "Backspace")
                keyPill("Esc", "Escape")
                Spacer()
                Button("Close tab") {
                    Task {
                        _ = try? await appState.browserFetch { try await $0.close(session: session.id) }
                        dismiss()
                    }
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(ToolrollTheme.danger)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    private func keyPill(_ label: String, _ key: String) -> some View {
        Button(label) { send(.key(key)) }
            .font(.caption.weight(.medium))
            .foregroundStyle(ToolrollTheme.ink)
            .padding(.horizontal, 10)
            .frame(minHeight: 28)
            .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
    }

    private func sendTypedText() {
        let value = inputText
        guard !value.isEmpty else { return }
        inputText = ""
        send(.text(value, secure: secureInput))
    }

    /// The Mac takes a person's input only while they have taken the session over: the first touch takes it over
    /// (pausing the agent), as the Take over button would.
    private func takeOverIfNeeded() async -> Bool {
        guard !session.takeover else { return true }
        await toggleTakeover()
        return session.takeover
    }

    private func send(_ command: BrowserInputCommand) {
        sending = true
        Task {
            defer { sending = false }
            guard await takeOverIfNeeded() else { return }
            do {
                session = try await appState.browserFetch { try await $0.input(session: session.id, command: command) }
                if case .navigate = command { urlDraft = session.url }
                try? await Task.sleep(for: .milliseconds(180))
                await fetchOneFrame()
            } catch {
                notice = loadFailureMessage(error)
            }
        }
    }

    private func toggleTakeover() async {
        do {
            session = try await appState.browserFetch { try await $0.setTakeover(session: session.id, active: !session.takeover, reason: "Human takeover from \(CompanionDeviceName.current)") }
            notice = session.takeover ? "Agent paused — you're in control" : "Handed back to agent"
        } catch {
            notice = loadFailureMessage(error)
        }
    }

    private func fetchOneFrame() async {
        do {
            let f = try await appState.browserFetch { try await $0.frame(session: session.id, quality: 58) }
            canGoBack = f.canGoBack
            canGoForward = f.canGoForward
            if urlDraft.isEmpty || (!f.url.isEmpty && f.url != session.url && f.url != "about:blank") {
                urlDraft = f.url
            }
            session = BrowserSessionSummary(
                id: f.id, profile: f.profile, url: f.url, origin: f.origin, title: f.title,
                width: f.width, height: f.height, takeover: f.takeover, takeoverReason: f.takeoverReason, updatedAt: f.updatedAt
            )
            if let data = Data(base64Encoded: f.data), let ui = UIImage(data: data) {
                image = ui
            }
        } catch {
            // Keep last frame during transient blip.
        }
    }

    private func streamFrames() async {
        while !Task.isCancelled {
            await fetchOneFrame()
            try? await Task.sleep(for: .milliseconds(450))
        }
    }
}

// MARK: - Host-Side 1Password Fill Sheet (Zero Secrets Over Wire)

private struct BrowserCredentialsSheet: View {
    @Bindable var appState: CompanionAppState
    let sessionId: String
    let onFilled: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance
    @State private var response: BrowserCredentialsResponse?
    @State private var loading = true
    @State private var error: String?
    @State private var filling = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if loading {
                        HStack { Spacer(); ProgressView(); Spacer() }.padding(24)
                    } else if let error {
                        Text(error).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                    } else if let response {
                        Text("Matching logins for \(response.origin.isEmpty ? "this site" : response.origin). Secrets inject directly on your Mac and never leave 1Password to an agent.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)

                        if response.items.isEmpty {
                            Text("No 1Password logins match this site's domain.")
                                .font(.subheadline)
                                .foregroundStyle(ToolrollTheme.muted)
                                .padding(16)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .card()
                        } else {
                            ForEach(response.items) { item in
                                VStack(alignment: .leading, spacing: 10) {
                                    HStack {
                                        Text(item.title).font(.subheadline.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
                                        Spacer()
                                        Text(item.vault).font(.caption).foregroundStyle(ToolrollTheme.muted)
                                    }
                                    HStack(spacing: 8) {
                                        Button("Username") { fill(item.id, field: "username") }
                                            .buttonStyle(PillButtonStyle())
                                        Button("Password") { fill(item.id, field: "password") }
                                            .buttonStyle(PillButtonStyle(filled: true))
                                        if item.hasOtp {
                                            Button("2FA Code") { fill(item.id, field: "otp") }
                                                .buttonStyle(PillButtonStyle())
                                        }
                                    }
                                    .disabled(filling)
                                }
                                .padding(14)
                                .card(radius: 12)
                            }
                        }
                    }
                }
                .padding(20)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle("1Password on Mac")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }.foregroundStyle(ToolrollTheme.ink)
                }
            }
            .task { await load() }
        }
    }

    private func load() async {
        defer { loading = false }
        do {
            response = try await appState.browserFetch { try await $0.credentials(session: sessionId) }
        } catch {
            self.error = loadFailureMessage(error)
        }
    }

    private func fill(_ itemId: String, field: String) {
        filling = true
        error = nil
        Task {
            defer { filling = false }
            do {
                let res = try await appState.browserFetch { try await $0.fillCredential(session: sessionId, itemId: itemId, field: field) }
                onFilled(res.filled)
                dismiss()
            } catch {
                self.error = loadFailureMessage(error)
            }
        }
    }
}
