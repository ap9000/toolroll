import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct TurboNeedRow: View {
    let store: WorkbenchStore
    let need: NeedRow

    var body: some View {
        if let id = need.turboThreadId {
            Button { store.openTurboChat(id) } label: {
                SidebarInsetRow(
                    title: "Allow this step?",
                    age: need.age,
                    project: need.project,
                    preview: store.turboTitle(need),
                    host: nil,
                    tone: .needs,
                    provider: store.chatThreads.first { $0.id == id }?.provider.rawValue,
                    isSelected: store.selectedChatThreadId == id,
                    emphasized: true
                )
            }
            .buttonStyle(.plain)
            .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
            .accessibilityHint("Open chat")
        }
    }
}
