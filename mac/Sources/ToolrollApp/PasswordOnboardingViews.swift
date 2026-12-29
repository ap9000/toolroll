import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

public struct SetPasswordSheet: View {
    private enum Field {
        case password
        case again
    }

    @Bindable var store: WorkbenchStore
    @State private var password = ""
    @State private var again = ""
    @State private var saveToTouchID = false
    @FocusState private var focusedField: Field?

    public init(store: WorkbenchStore) { self.store = store }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Set a password")
                    .font(DesignTokens.typeTitle2)
                    .foregroundStyle(ToolrollPalette.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
            }
            Text("Agents can work on their own, merge and release only after you set a password. Toolroll asks for it before it approves work or changes what builds may reach.")
                .font(DesignTokens.typeCallout)
                .foregroundStyle(ToolrollPalette.muted)
                .fixedSize(horizontal: false, vertical: true)

            HairlineDivider()

            VStack(alignment: .leading, spacing: 6) {
                Text("Password").font(DesignTokens.typeHeadline).foregroundStyle(ToolrollPalette.ink)
                SecureField("At least 8 characters", text: $password)
                    .accessibilityLabel("Password")
                    .focused($focusedField, equals: .password)
                    .toolrollField()
                    .onSubmit { focusedField = .again }
                Text("Type it again").font(DesignTokens.typeHeadline).foregroundStyle(ToolrollPalette.ink)
                SecureField("Re-enter password", text: $again)
                    .accessibilityLabel("Type password again")
                    .focused($focusedField, equals: .again)
                    .toolrollField()
                    .onSubmit { submit() }
            }

            if let problem = store.setPasswordProblem {
                Text(problem)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text("Keep it in your password manager. Setting it signs out Toolroll's open browser tabs; this window reconnects by itself.")
                .font(DesignTokens.typeFootnote)
                .foregroundStyle(ToolrollPalette.muted)
                .fixedSize(horizontal: false, vertical: true)

            if store.isTouchIDAvailable && !store.usesSavedLogin {
                Toggle(isOn: $saveToTouchID) {
                    Text("Save in macOS Keychain for 1-tap \(store.touchIDLabel) approvals")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.ink)
                }
                .toggleStyle(.checkbox)
                .controlSize(.small)
            }

            HStack {
                Spacer()
                Button("Not now") {
                    password = ""
                    again = ""
                    store.snoozePasswordNudge()
                    store.isSetPasswordOpen = false
                }
                .keyboardShortcut(.cancelAction)
                .disabled(store.setPasswordBusy)
                Button(store.setPasswordBusy ? "Setting…" : "Set password") { submit() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(store.setPasswordBusy || password.isEmpty || again.isEmpty)
            }
        }
        .padding(20)
        .frame(width: 460)
        .workspaceBackground()
        .onAppear {
            focusedField = .password
        }
        .onDisappear {
            password = ""
            again = ""
        }
    }

    private func submit() {
        guard !store.setPasswordBusy else { return }
        let typed = password, repeated = again
        let enableBiometry = saveToTouchID && !store.usesSavedLogin
        Task { [pressed = store.pressed] in
            guard store.isCurrent(pressed) else { return }
            if await store.setFirstPassword(typed, again: repeated, saveToTouchID: enableBiometry) {
                password = ""
                again = ""
            }
        }
    }
}

public struct SetPasswordBanner: View {
    @Bindable var store: WorkbenchStore

    public init(store: WorkbenchStore) { self.store = store }

    public var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "key")
                .font(DesignTokens.typeHeadline)
                .foregroundStyle(ToolrollPalette.muted)
                .accessibilityHidden(true)
            Text("Set a password to approve work and change settings.")
                .font(DesignTokens.typeCallout)
                .foregroundStyle(ToolrollPalette.ink)
            Spacer()
            Button("Not now") { store.snoozePasswordNudge() }
                .buttonStyle(.plain)
                .font(DesignTokens.typeCallout)
                .foregroundStyle(ToolrollPalette.muted)
            Button("Set a password") { store.openSetPassword() }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .workspaceStrip(ToolrollPalette.raised)
    }
}

public struct ForgotPasswordLink: View {
    @State private var isOpen = false
    @State private var copied = false
    static let command = "toolroll password reset"

    public init() {}

    public var body: some View {
        Button("Forgot password?") { isOpen = true }
            .buttonStyle(.plain)
            .font(DesignTokens.typeFootnote)
            .foregroundStyle(ToolrollPalette.muted)
            .popover(isPresented: $isOpen, arrowEdge: .bottom) {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Reset it in Terminal on this Mac")
                        .font(DesignTokens.typeHeadline)
                        .accessibilityAddTraits(.isHeader)
                    Text("Paste this in Terminal and type a new password twice. It signs out your other Toolroll sessions.")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(Self.command)
                        .font(DesignTokens.typeMono)
                        .textSelection(.enabled)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                    HStack {
                        Button(copied ? "Copied" : "Copy command") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(Self.command, forType: .string)
                            copied = true
                        }
                        .accessibilityLabel(copied ? "Reset command copied" : "Copy reset command")
                        Button("Open Terminal") {
                            if let terminal = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Terminal") {
                                NSWorkspace.shared.openApplication(at: terminal, configuration: NSWorkspace.OpenConfiguration())
                            }
                        }
                    }
                }
                .padding(14)
                .frame(width: 320)
                .workspaceBackground()
            }
            .onChange(of: isOpen) { _, open in
                if !open { copied = false }
            }
    }
}

public struct SignInPasswordSheet: View {
    @Bindable var store: WorkbenchStore
    @State private var password = ""
    @State private var saveToTouchID = false
    @FocusState private var passwordFocused: Bool

    private let finished: ((Bool) -> Void)?

    public init(store: WorkbenchStore, finished: ((Bool) -> Void)? = nil) {
        self.store = store
        self.finished = finished
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Image(systemName: "lock.shield")
                    .font(DesignTokens.typeTitle2)
                    .foregroundStyle(ToolrollPalette.ink)
                    .accessibilityHidden(true)
                Text("Sign in as \(store.activeProfile.account)")
                    .font(DesignTokens.typeTitle2)
                    .foregroundStyle(ToolrollPalette.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
            }

            HairlineDivider()

            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Toolroll password")
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(ToolrollPalette.ink)
                    Spacer()
                    ForgotPasswordLink()
                }
                SecureField("Password", text: $password)
                    .accessibilityLabel("Toolroll password")
                    .focused($passwordFocused)
                    .toolrollField()
                    .onSubmit { submit() }
            }

            if let problem = store.signInProblem {
                Text(problem)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if store.isTouchIDAvailable && !store.isTouchIDEnabled && store.signInProblem == nil {
                Toggle(isOn: $saveToTouchID) {
                    Text("Save in macOS Keychain for 1-tap \(store.touchIDLabel) approvals")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.ink)
                }
                .toggleStyle(.checkbox)
                .controlSize(.small)
            }

            HStack(spacing: 8) {
                if store.isTouchIDEnabled {
                    Button {
                        Task { [pressed = store.pressed] in
                            guard store.isCurrent(pressed) else { return }
                            if await store.signInWithTouchID() {
                                password = ""
                                finished?(true)
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: store.touchIDSystemImage)
                                .font(DesignTokens.typeCallout)
                                .accessibilityHidden(true)
                            Text("Sign in with \(store.touchIDLabel)")
                        }
                    }
                    .disabled(store.signInBusy)
                }

                Spacer()

                Button("Cancel") {
                    password = ""
                    store.isSignInSheetOpen = false
                    store.signInProblem = nil
                    finished?(false)
                }
                .keyboardShortcut(.cancelAction)
                .disabled(store.signInBusy)

                Button(store.signInBusy ? "Signing in…" : "Sign in") { submit() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(store.signInBusy || password.isEmpty)
            }
        }
        .padding(20)
        .frame(width: 460)
        .workspaceBackground()
        .onAppear {
            passwordFocused = true
        }
        .onDisappear {
            password = ""
        }
    }

    private func submit() {
        guard !store.signInBusy, !password.isEmpty else { return }
        let typed = password
        let enableBiometry = saveToTouchID && !store.isTouchIDEnabled && store.signInProblem == nil
        Task { [pressed = store.pressed] in
            guard store.isCurrent(pressed) else { return }
            if await store.signInWithPassword(typed, saveToTouchID: enableBiometry) {
                password = ""
                finished?(true)
            }
        }
    }
}
