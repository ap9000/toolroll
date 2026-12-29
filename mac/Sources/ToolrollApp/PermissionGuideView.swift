import ToolrollSharedUI
import SwiftUI

struct PermissionGuideView: View {
    let guide: PermissionGuide
    let introduction: Bool
    let grant: (MacPermission) -> Void
    let back: () -> Void
    let close: () -> Void
    @State private var info: MacPermission?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                icon
                Text("Manage permissions")
                    .font(DesignTokens.typeTitle2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let permission = guide.selected {
                        instructions(permission)
                    } else {
                        ForEach(Array(guide.permissions.enumerated()), id: \.element.id) { index, permission in
                            if index > 0 {
                                HairlineDivider()
                                    .padding(.leading, 50)
                            }
                            row(permission)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup))
            }
            .scrollBounceBehavior(.basedOnSize)
            HStack {
                if guide.selected != nil {
                    Button(action: back) { Label("All permissions", systemImage: Vocabulary.Symbols.back) }
                        .buttonStyle(.borderless)
                        .keyboardShortcut(.leftArrow, modifiers: .command)
                }
                Spacer()
                Button(introduction && guide.selected == nil && guide.granted.count < guide.permissions.count ? "Later" : "Done",
                       action: close)
                    .keyboardShortcut(.cancelAction)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, guide.selected == nil ? 20 : 14)
        .padding(.top, 4)
        .padding(.bottom, 16)
        .workspaceBackground()
    }

    private func iconImage(_ url: URL) -> NSImage {
        if url == Bundle.main.bundleURL { return NSApp.applicationIconImage }
        if !FileManager.default.fileExists(atPath: url.path) {
            return NSImage(systemSymbolName: Vocabulary.Symbols.terminal, accessibilityDescription: nil) ?? NSApp.applicationIconImage
        }
        return NSWorkspace.shared.icon(forFile: url.path)
    }

    @ViewBuilder private var icon: some View {
        if let url = guide.dragItem {
            Image(nsImage: iconImage(url))
                .resizable().frame(width: 48, height: 48)
                .onDrag {
                    guard guide.dragItem == url, url.resolvingSymlinksInPath().path == url.path,
                          FileManager.default.fileExists(atPath: url.path) else { return NSItemProvider() }
                    return NSItemProvider(object: url as NSURL)
                }
                .help("Drag \(url.lastPathComponent) into System Settings")
                .accessibilityLabel("Drag \(url.lastPathComponent)")
        } else {
            Image(nsImage: NSApplication.shared.applicationIconImage)
                .resizable().frame(width: 48, height: 48).accessibilityHidden(true)
        }
    }

    private func reason(_ permission: MacPermission) -> String {
        if guide.computerUse {
            return permission == .screen ? "Shows local previews and shares the window you allow." :
                "Reads window text and pauses when you use the Mac."
        }
        if permission == .network && guide.granted.contains(.network) { return "Last connected over your local network." }
        return permission.reason
    }

    private func row(_ permission: MacPermission) -> some View {
        HStack(spacing: 12) {
            Image(systemName: permission.symbol)
                .font(.title2).frame(width: 24).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 4) {
                    Text(permission.rawValue).font(DesignTokens.typeHeadline)
                    Button { info = permission } label: {
                        Image(systemName: Vocabulary.Symbols.info).foregroundStyle(DesignTokens.textSecondary)
                            .frame(width: 20, height: 20).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("About \(permission.rawValue)")
                    .popover(isPresented: Binding(get: { info == permission }, set: { if !$0 { info = nil } })) {
                        Text(permission.detail).fixedSize(horizontal: false, vertical: true)
                            .frame(width: 245, alignment: .leading).padding()
                            .workspaceBackground()
                    }
                }
                Text(reason(permission)).foregroundStyle(DesignTokens.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            if guide.checking {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityLabel("Checking \(permission.rawValue)")
            } else if guide.granted.contains(permission) {
                granted(permission)
            } else {
                Button("Grant…") { grant(permission) }
                    .accessibilityLabel("Grant \(permission.rawValue)")
                    .fixedSize()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(minHeight: 64)
    }

    private func granted(_ permission: MacPermission) -> some View {
        HStack(spacing: 6) {
            StatusGlyph(.done, animate: false)
            Text("Granted")
                .font(DesignTokens.typeCallout)
                .foregroundStyle(ToolrollPalette.ink)
        }
        .fixedSize()
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(permission.rawValue) granted")
        .help(permission == .network ? "Last local pairing reached the other device." : permission.rawValue)
    }

    private func instructions(_ permission: MacPermission) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(permission.rawValue, systemImage: permission.symbol)
                .font(DesignTokens.typeHeadline)
                .accessibilityAddTraits(.isHeader)
            if guide.serviceChanged {
                Label("The program running Toolroll changed. Choose Full Disk Access again.", systemImage: "exclamationmark.triangle")
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
            } else if guide.granted.contains(permission) {
                granted(permission)
            } else {
                if guide.openFailed || guide.notificationError {
                    Label(
                        guide.openFailed ? "Couldn’t open System Settings. Open it manually or try again." : "Couldn’t request alerts. Try again.",
                        systemImage: "xmark.circle.fill"
                    )
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    Button("Try again") { grant(permission) }
                }
                if permission == .disk, let item = guide.dragItem, item != Bundle.main.bundleURL {
                    Text("Other programs run by \(item.lastPathComponent) will also have access to private files.")
                        .font(DesignTokens.typeCallout.weight(.medium))
                        .foregroundStyle(ToolrollPalette.cautionText)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(item.path).font(DesignTokens.typeMono).textSelection(.enabled)
                } else if permission == .disk, guide.dragItem != nil {
                    Text("This gives Toolroll access to private files across your Mac.")
                        .font(DesignTokens.typeCallout)
                        .fixedSize(horizontal: false, vertical: true)
                }
                ForEach(Array(guide.steps.enumerated()), id: \.offset) { index, step in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(index + 1)").monospacedDigit().fontWeight(.semibold).foregroundStyle(DesignTokens.textSecondary)
                        Text(step).fixedSize(horizontal: false, vertical: true)
                    }
                }
                if permission == .disk, guide.service?.granted == nil, guide.service?.item != nil {
                    Text("Check the switch in System Settings. Toolroll can’t verify access.").foregroundStyle(DesignTokens.textSecondary)
                }
            }
        }
        .padding(14)
    }
}
