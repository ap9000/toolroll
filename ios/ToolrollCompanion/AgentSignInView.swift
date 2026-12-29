import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI
import SwiftUI

/// Signs an agent in on the Mac after one passkey. Codex gives a code to enter on OpenAI's own page; Claude's page gives
/// one to bring back. The login never leaves the Mac.
struct AgentSignInView: View {
    let appState: CompanionAppState
    let provider: String
    let name: String
    /// The agent finished signing in.
    let finished: () -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var read: AgentSignIn?
    @State private var problem: String?
    @State private var copied = 0
    @State private var attempt = 0
    /// Claude's code, only while it's being entered.
    @State private var pasted = ""
    @State private var sending = false
    @State private var sent = false
    @State private var codeProblem: String?
    /// The Mac that was on screen when this opened: nothing here ever acts on another one.
    @State private var pairing: String?

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    if let problem {
                        Section {
                            Text(problem)
                            Button("Try again") { self.problem = nil; read = nil; sent = false; pasted = ""; codeProblem = nil; attempt += 1 }
                                .accessibilityIdentifier("signin.retry")
                        }
                    } else if read?.state == .done {
                        Section {
                            Label("\(name) is signed in", systemImage: "checkmark.circle.fill")
                        } footer: {
                            Text("Tasks that were waiting for \(name) continue on their own.")
                        }
                    } else if read?.state == .waiting, let code = read?.code {
                        waiting(code)
                    } else if read?.state == .waiting, let link = read?.claudeLink {
                        claude(link)
                    } else {
                        Section {
                            working(read?.state == .checking ? "Checking…" : provider == "claude" ? "Getting your link…" : "Getting a code…")
                        }
                    }
                }
                .themedRowSurface()
            }
            .themedGroupedSurface()
            .phoneTitle("Sign in to \(name)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if read?.state == .done {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                } else {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) }
                }
            }
        }
        .themedSheetBackground()
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(read?.isOpen == true)
        .sensoryFeedback(.success, trigger: copied)
        .sensoryFeedback(.success, trigger: read?.state == .done)
        .task(id: attempt) { await run() }
    }

    @ViewBuilder private func waiting(_ code: String) -> some View {
        Section {
            HStack {
                Text(code)
                    .font(.title.monospaced().weight(.semibold))
                    .minimumScaleFactor(0.6)
                    .lineLimit(1)
                    .textSelection(.enabled)
                    .accessibilityLabel(code.map(String.init).joined(separator: " "))
                    .accessibilityIdentifier("signin.code")
                Spacer()
                Button(copied > 0 ? "Copied" : "Copy", systemImage: copied > 0 ? "checkmark" : "doc.on.doc") { copy(code) }
                    .buttonStyle(.borderless)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("signin.copy")
            }
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
            Button {
                copy(code)
                openURL(AgentSignIn.codexAddress)
            } label: { row { Label("Copy code and open OpenAI", systemImage: "arrow.up.right.square") } }
            .accessibilityIdentifier("signin.open")
        } header: {
            Text("Your code").textCase(nil)
        } footer: {
            Text("Enter it on OpenAI’s page within 15 minutes. Don’t share it. If OpenAI refuses the code, turn on device code login in ChatGPT’s security settings.")
        }
        Section {
            working("Waiting for you to finish…")
        }
    }

    /// The whole row answers a tap, not only its words.
    private func row(_ label: () -> some View) -> some View {
        label().frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
    }

    @ViewBuilder private func claude(_ link: URL) -> some View {
        Section {
            Button { openURL(link) } label: { row { Label("Open Claude", systemImage: "arrow.up.right.square") } }
                .accessibilityIdentifier("signin.open")
        } footer: {
            Text("Sign in there, then copy the code it shows.")
        }
        Section {
            HStack {
                TextField("Paste the code", text: $pasted)
                    .font(.body.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textContentType(.oneTimeCode)
                    .submitLabel(.continue)
                    .onSubmit(send)
                    .accessibilityIdentifier("signin.paste")
                if pasted.isEmpty {
                    PasteButton(payloadType: String.self) { words in pasted = words.first ?? "" }
                        .labelStyle(.titleOnly)
                        .buttonBorderShape(.capsule)
                }
            }
            .frame(minHeight: 44)
            .disabled(sending)
            if let codeProblem {
                Text(codeProblem).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                    .accessibilityIdentifier("signin.problem")
            }
            if sending {
                working("Sending…")
            } else {
                Button(action: send) { row { Text("Continue") } }
                    // A row that starts out disabled goes on ignoring taps; a button with its own style doesn't.
                    .buttonStyle(.borderless)
                    .disabled(AgentSignIn.claudeCode(pasted) == nil)
                    .accessibilityIdentifier("signin.continue")
            }
        } header: {
            Text("Claude’s code").textCase(nil)
        } footer: {
            Text("It works once, only for this sign-in, and goes only to your Mac.")
        }
    }

    private func send() {
        guard !sending, let id = read?.id, let code = AgentSignIn.claudeCode(pasted) else { return }
        sending = true
        codeProblem = nil
        let pairing = pairing
        Task {
            defer { sending = false }
            do {
                let next = try await appState.sendAgentSignInCode(provider, id: id, code: code, pairing: pairing)
                guard next.id == read?.id else { return }
                sent = true
                pasted = ""
                read = next
            } catch {
                codeProblem = words(error)
            }
        }
    }

    private func working(_ words: String) -> some View {
        HStack(spacing: 12) {
            ProgressView()
            Text(words).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func copy(_ code: String) {
        // The code works for 15 minutes and stays on this iPhone.
        UIPasteboard.general.setItems([["public.utf8-plain-text": code]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(15 * 60)])
        copied += 1
    }

    private func cancel() {
        let open = read
        dismiss()
        guard let open, open.isOpen, let id = open.id else { return }
        stop(id)
    }

    private func stop(_ id: String) {
        let pairing = pairing
        Task { _ = try? await appState.cancelAgentSignIn(provider, id: id, pairing: pairing) }
    }

    private func run() async {
        pairing = appState.chatScope
        do {
            let now = try await appState.agentSignIn(provider)
            guard pairing == appState.chatScope, !Task.isCancelled else { return dismiss() }
            if now.state == .busy {
                problem = "Another sign-in is still open. Finish or cancel it, then try again."
                return
            }
            if now.isOpen {
                read = now
            } else {
                let started = try await appState.startAgentSignIn(provider, pairing: pairing)
                if Task.isCancelled {
                    if let id = started.id { stop(id) }
                    return
                }
                read = started
            }
        } catch is CancellationError {
            dismiss()
            return
        } catch {
            problem = words(error)
            return
        }
        while !Task.isCancelled, let open = read, open.isOpen {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            guard pairing == appState.chatScope else { return dismiss() }
            // While the person is in Safari there is nobody to show anything to.
            guard appState.appIsActive else { continue }
            let next: AgentSignIn
            do {
                next = try await appState.agentSignIn(provider)
            } catch let error as CompanionRPCError where AgentSignIn.ends(error) {
                problem = error.message
                return
            } catch {
                if appState.isTerminal { problem = "This iPhone’s access to your Mac changed."; return }
                // The Mac decides when a code is over. Only without an answer does the phone go by its own clock.
                if let ends = open.expires, Date.now > ends { problem = "The code expired. Try again."; return }
                // A dropped connection keeps the code on screen; the Mac is asked again.
                continue
            }
            guard next.id == open.id else { problem = "This sign-in ended. Try again."; return }
            // An answer asked for before the code went out would show the field again.
            if sent, next.state == .waiting { continue }
            read = next
        }
        if read?.state == .failed { problem = read?.message ?? "\(name) didn’t finish signing in. Try again." }
        if read?.state == .done { finished() }
    }

    private func words(_ error: Error) -> String {
        (error as? CompanionRPCError)?.message ?? (error as? ApprovalLocalRefusal)?.message ?? "Couldn’t reach your Mac."
    }
}
