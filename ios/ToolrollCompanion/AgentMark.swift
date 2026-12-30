import SwiftUI
import struct ToolrollShared.LeadModel
import ToolrollSharedUI

struct AgentMark: View {
    let id: String?
    var size: CGFloat = 24

    var body: some View {
        let key = id.map { LeadModel.logo(for: $0) }
        Group {
            if let key, let mark = UIImage(named: "Agent-" + key) {
                Image(uiImage: mark).resizable().scaledToFit()
            } else {
                Image(systemName: Vocabulary.Symbols.agents).resizable().scaledToFit()
            }
        }
        .frame(width: size, height: size)
        .foregroundStyle(key.flatMap { DesignTokens.brands[$0] } ?? DesignTokens.textPrimary)
        .accessibilityHidden(true)
    }
}
