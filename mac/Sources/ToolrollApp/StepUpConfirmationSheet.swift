import SwiftUI
import ToolrollCore

struct StepUpConfirmationSheet: View {
    @Bindable var store: WorkbenchStore
    let title: String
    let message: String
    let confirmLabel: String
    let onTouchID: (() async -> String?)?
    let onSubmitPassword: (String) async -> String?

    @Environment(\.dismiss) private var dismiss
    @State private var passwordDraft: String = ""
    @State private var errorMessage: String? = nil
    @State private var isBusy: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Image(systemName: "lock.shield")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.tint)
                Text(title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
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
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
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
                        let pressed = store.client
                        Task {
                            let err = store.client === pressed ? await onTouchID() : WorkbenchStore.reconnectedWords
                            isBusy = false
                            if let err, !err.isEmpty {
                                if err != "Cancelled." {
                                    errorMessage = err
                                }
                            } else {
                                dismiss()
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
                    dismiss()
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .disabled(isBusy)

                Button(isBusy ? "Confirming…" : confirmLabel) {
                    submitPassword()
                }
                .buttonStyle(KitButtonStyle(store.isTouchIDEnabled && onTouchID != nil ? .ghost : .primary, compact: true))
                .disabled(passwordDraft.isEmpty || isBusy)
            }
        }
        .padding(18)
        .frame(minWidth: 460)
        .background(ToolrollPalette.paper)
        .onChange(of: store.accountMark) {
            passwordDraft = ""
            dismiss()
        }
        .onDisappear {
            passwordDraft = ""
        }
    }

    private func submitPassword() {
        let pw = passwordDraft
        guard !pw.isEmpty, !isBusy else { return }
        passwordDraft = ""
        isBusy = true
        errorMessage = nil
        let pressed = store.client
        Task {
            let err = store.client === pressed ? await onSubmitPassword(pw) : WorkbenchStore.reconnectedWords
            isBusy = false
            if let err, !err.isEmpty {
                errorMessage = err
            } else {
                dismiss()
            }
        }
    }
}
