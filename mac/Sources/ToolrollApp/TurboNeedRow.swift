import SwiftUI
import ToolrollCore

struct TurboNeedRow: View {
    let store: WorkbenchStore
    let need: NeedRow

    var body: some View {
        if let id = need.turboThreadId {
            Button { store.openTurboChat(id) } label: {
                HStack(spacing: 8) {
                    StatusGlyph(tone: .needs)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Allow this step?").font(.headline).foregroundStyle(ToolrollPalette.ink)
                        Text(verbatim: store.turboTitle(need))
                            .font(.callout).foregroundStyle(ToolrollPalette.muted).lineLimit(2)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(store.selectedChatThreadId == id ? Color.accentColor.opacity(0.14) : .clear,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Open chat")
        }
    }
}
