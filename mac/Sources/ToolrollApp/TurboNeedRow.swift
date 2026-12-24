import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct TurboNeedRow: View {
    let store: WorkbenchStore
    let need: NeedRow
    @Environment(\.toolrollSecondary) private var muted

    var body: some View {
        if let id = need.turboThreadId {
            Button { store.openTurboChat(id) } label: {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Allow this step?").font(.headline).foregroundStyle(ToolrollPalette.ink)
                        Text(verbatim: store.turboTitle(need))
                            .font(.callout).foregroundStyle(muted).lineLimit(2)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(muted).accessibilityHidden(true)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(store.selectedChatThreadId == id ? ToolrollPalette.signalSoft : .clear,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Open chat")
        }
    }
}
