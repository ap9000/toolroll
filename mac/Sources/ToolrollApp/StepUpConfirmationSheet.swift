import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct StepUpConfirmationSheet: View {
    @Bindable var store: WorkbenchStore
    let pressed: Pressed
    let title: String
    let message: String
    let confirmLabel: String
    let onTouchID: (() async -> String?)?
    let onSubmitPassword: (String) async -> String?

    var embedded = false
    var closeReview: (() -> Void)?

    @Environment(\.dismiss) private var dismiss
    @FocusState private var passwordFocused: Bool
    @State private var passwordDraft: String = ""
    @State private var errorMessage: String? = nil
    @State private var isBusy: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Image(systemName: "lock.shield")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.tint)
                    .accessibilityHidden(true)
                Text(title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
            }

            Text(message)
                .font(.system(size: 12.5))
                .foregroundStyle(ToolrollPalette.muted)
                .fixedSize(horizontal: false, vertical: true)

            VStack(alignment: .leading, spacing: 6) {
                SecureField("Enter your Toolroll password…", text: $passwordDraft)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .focused($passwordFocused)
                    .accessibilityLabel("Toolroll password")
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    .onSubmit {
                        guard !passwordDraft.isEmpty && !isBusy else { return }
                        submitPassword()
                    }

                HStack {
                    ForgotPasswordLink()
                    Spacer()
                }
            }

            if let errorMessage, !errorMessage.isEmpty {
                Text(errorMessage)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                if store.isTouchIDEnabled, let onTouchID {
                    Button {
                        guard !isBusy else { return }
                        isBusy = true
                        errorMessage = nil
                        Task {
                            let err = store.isCurrent(pressed) ? await onTouchID() : ApprovalReply.reconnected.problem
                            isBusy = false
                            if let err, !err.isEmpty {
                                if err != "Cancelled." {
                                    errorMessage = err
                                }
                            } else {
                                close()
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: store.touchIDSystemImage)
                                .font(.system(size: 11.5))
                            Text("Confirm with \(store.touchIDLabel)").fixedSize()
                        }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(isBusy)
                }

                Spacer()

                Button("Cancel") {
                    close()
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .keyboardShortcut(.cancelAction)
                .disabled(isBusy)

                Button(isBusy ? "Confirming…" : confirmLabel) {
                    submitPassword()
                }
                .buttonStyle(KitButtonStyle(store.isTouchIDEnabled && onTouchID != nil ? .ghost : .primary, compact: true))
                .disabled(passwordDraft.isEmpty || isBusy)
            }
        }
        .padding(18)
        .frame(minWidth: embedded ? nil : 460)
        .background(ToolrollPalette.paper)
        .task {
            if embedded { await Task.yield() }
            passwordFocused = true
        }
        .onChange(of: store.isCurrent(pressed)) {
            passwordDraft = ""
            close()
        }
        .onDisappear {
            passwordDraft = ""
        }
    }

    private func close() {
        if let closeReview { closeReview() } else { dismiss() }
    }

    private func submitPassword() {
        let pw = passwordDraft
        guard !pw.isEmpty, !isBusy else { return }
        passwordDraft = ""
        isBusy = true
        errorMessage = nil
        Task {
            let err = store.isCurrent(pressed) ? await onSubmitPassword(pw) : ApprovalReply.reconnected.problem
            isBusy = false
            if let err, !err.isEmpty {
                errorMessage = err
                passwordFocused = true
            } else {
                close()
            }
        }
    }
}
