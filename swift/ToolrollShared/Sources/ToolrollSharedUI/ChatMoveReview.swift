import SwiftUI

/// Keep the destination, project and snapshot identical on both review screens.
public struct ChatMoveDestination: View {
    let destination: String
    let project: String
    let busy: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(_ destination: String, project: String, busy: Bool = false) {
        self.destination = destination
        self.project = project
        self.busy = busy
    }

    public static func symbol(for name: String) -> String {
        if name.localizedCaseInsensitiveContains("book") { return "laptopcomputer" }
        if name.localizedCaseInsensitiveContains("studio") { return "macstudio" }
        if name.localizedCaseInsensitiveContains("mini") { return "macmini" }
        return "desktopcomputer"
    }

    public var body: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "bubble.left.and.text.bubble.right")
                    .foregroundStyle(DesignTokens.textSecondaryOpaque)
                HStack(spacing: 0) {
                    Path { path in
                        path.move(to: CGPoint(x: 0, y: 1))
                        path.addLine(to: CGPoint(x: 78, y: 1))
                    }
                    .stroke(style: StrokeStyle(lineWidth: 2, lineCap: .round, dash: [1, 6]))
                    .frame(width: 78, height: 2)
                    .opacity(0.55)
                    .overlay {
                        Image(systemName: "arrow.right.circle.fill")
                            .font(.title2)
                            .background(DesignTokens.surfaceWindow, in: Circle())
                            .symbolEffect(.pulse, isActive: busy && !reduceMotion)
                    }
                }
                Image(systemName: Self.symbol(for: destination))
                    .symbolRenderingMode(.hierarchical)
                    .font(.system(size: 42, weight: .medium))
            }
            .font(.system(size: 32, weight: .regular))
            .foregroundStyle(DesignTokens.tintAction)
            .frame(height: 54)
            .accessibilityHidden(true)
            Text(verbatim: destination).font(.title2.bold()).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("Destination, \(destination)")
            Label(project, systemImage: "folder")
                .font(.subheadline).foregroundStyle(DesignTokens.textSecondaryOpaque)
                .multilineTextAlignment(.center)
        }.frame(maxWidth: .infinity)
    }
}

public struct ChatMoveDetails: View {
    let provider: String
    let model: String
    let base: String
    let turns: Int
    let commits: Int
    let files: [String]
    @Environment(\.dynamicTypeSize) private var size

    public init(provider: String, model: String, base: String, turns: Int, commits: Int, files: [String]) {
        self.provider = provider
        self.model = model
        self.base = base
        self.turns = turns
        self.commits = commits
        self.files = files
    }

    private func line(_ title: String, icon: String, value: String, code: Bool = false) -> some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 16))
        return layout {
            Label(title, systemImage: icon).foregroundStyle(DesignTokens.textSecondaryOpaque).fixedSize()
            if !size.isAccessibilitySize { Spacer(minLength: 0) }
            Text(verbatim: value)
                .font(code ? .callout.monospaced() : .body.weight(.medium))
                .multilineTextAlignment(size.isAccessibilitySize ? .leading : .trailing)
                .fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading).accessibilityElement(children: .combine)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            line("Agent", icon: "sparkle", value: provider + " · " + model)
            line("Chat", icon: "text.bubble", value: turns == 1 ? "1 turn" : "\(turns) turns")
            Divider()
            line("Base commit", icon: "point.topleft.down.to.point.bottomright.curvepath", value: String(base.prefix(12)), code: true)
            line("Local commits", icon: "arrow.triangle.branch", value: String(commits))
            if !files.isEmpty {
                Divider()
                DisclosureGroup {
                    #if os(macOS)
                    ScrollView { fileList }.frame(maxHeight: 110)
                    #else
                    fileList
                    #endif
                } label: {
                    Label(files.count == 1 ? "1 changed file" : "\(files.count) changed files", systemImage: "doc.on.doc")
                        .font(.body.weight(.medium))
                        .foregroundStyle(DesignTokens.tintAction)
                        #if os(iOS)
                        .frame(minHeight: 44)
                        #endif
                }
            }
        }
        .padding(16)
        .background(DesignTokens.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusXl, style: .continuous))
    }

    private var fileList: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(files, id: \.self) { file in
                Text(verbatim: file).font(.footnote.monospaced()).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }.padding(.top, 8).frame(maxWidth: .infinity, alignment: .leading)
    }
}
