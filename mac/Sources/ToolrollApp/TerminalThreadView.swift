import SwiftUI
import ToolrollCore

struct StandaloneTerminalThreadView: View {
    @Bindable var store: WorkbenchStore
    let terminalId: String?

    var body: some View {
        let primarySession = terminalId.flatMap { store.terminalStore.session(for: $0) }
        let primarySummary = store.terminalSummary(forId: terminalId)

        VStack(spacing: 0) {
            if let notice = store.notice {
                HStack(alignment: .top, spacing: 8) {
                    Text(notice.message)
                        .font(.system(size: 12))
                        .foregroundStyle(notice.kind == .refusal ? ToolrollPalette.danger : ToolrollPalette.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Button {
                        store.notice = nil
                    } label: {
                        Image(systemName: "xmark")
                            .foregroundStyle(ToolrollPalette.muted)
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(ToolrollPalette.raised)
                HairlineDivider()
            }

            if store.isTerminalSplitOpen {
                HSplitView {
                    LiveTerminalPaneView(
                        store: store,
                        session: primarySession,
                        summary: primarySummary,
                        inMainPane: true,
                        projectOverride: store.terminalDraftProject ?? primarySummary?.repo ?? primarySession?.project
                    )
                    .frame(minWidth: 280, maxWidth: .infinity, maxHeight: .infinity)

                    LiveTerminalPaneView(
                        store: store,
                        session: store.terminalStore.splitSession,
                        summary: store.terminalSummary(forId: store.terminalStore.splitTerminalId),
                        inMainPane: true,
                        isSplitSecondary: true,
                        projectOverride: store.terminalDraftProject ?? primarySummary?.repo ?? primarySession?.project,
                        onCloseSplit: {
                            store.closeTerminalSplit()
                        }
                    )
                    .frame(minWidth: 280, maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                LiveTerminalPaneView(
                    store: store,
                    session: primarySession,
                    summary: primarySummary,
                    inMainPane: true,
                    projectOverride: store.terminalDraftProject ?? primarySummary?.repo ?? primarySession?.project
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(ToolrollPalette.ground)
    }
}
