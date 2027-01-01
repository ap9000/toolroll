import enum ToolrollShared.MarkdownComposerPlanner
import AppKit
import SwiftUI
import ToolrollCore
import UniformTypeIdentifiers

@MainActor
public enum ComposerClipboardHelper {
    public static func extractAttachmentsFromPasteboard(
        _ pasteboard: NSPasteboard = .general,
        forceImageCheck: Bool = false
    ) -> [ComposerAttachment] {
        let urlOptions: [NSPasteboard.ReadingOptionKey: Any] = [
            .urlReadingFileURLsOnly: true,
        ]
        if let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: urlOptions) as? [URL], !urls.isEmpty {
            let attachments = urls.compactMap { makeAttachmentWithImageMetrics(for: $0) }
            if !attachments.isEmpty {
                return attachments
            }
        }

        let types = Set(pasteboard.types ?? [])
        let hasRawImage = types.contains(.png)
            || types.contains(.tiff)
            || types.contains(NSPasteboard.PasteboardType("public.jpeg"))
            || types.contains(NSPasteboard.PasteboardType("public.heic"))

        guard hasRawImage else {
            if !forceImageCheck,
               let plainText = pasteboard.string(forType: .string),
               ComposerAttachmentStore.shouldConvertLongPaste(plainText),
               let snippet = try? ComposerAttachmentStore.savePastedTextSnippet(plainText) {
                return [snippet]
            }
            return []
        }

        if !forceImageCheck {
            let plainText = pasteboard.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let hasRichText = types.contains(.rtf) || types.contains(.html)
            if !plainText.isEmpty && hasRichText {
                return []
            }
        }

        if let pngAttachment = savePasteboardImage(pasteboard) {
            return [pngAttachment]
        }
        return []
    }

    public static func hasClipboardImage(_ pasteboard: NSPasteboard = .general) -> Bool {
        let types = Set(pasteboard.types ?? [])
        if types.contains(.png) || types.contains(.tiff) { return true }
        let urlOptions: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        if let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: urlOptions) as? [URL] {
            return urls.contains { ComposerAttachmentStore.imageExtensions.contains($0.pathExtension.lowercased()) }
        }
        return false
    }

    public static func makeAttachmentWithImageMetrics(for url: URL) -> ComposerAttachment? {
        var pixelSize: String?
        if ComposerAttachmentStore.imageExtensions.contains(url.pathExtension.lowercased()),
           let img = NSImage(contentsOf: url) {
            pixelSize = imagePixelSizeString(img)
        }
        return ComposerAttachmentStore.makeAttachment(for: url, pixelSize: pixelSize)
    }

    private static func savePasteboardImage(_ pasteboard: NSPasteboard) -> ComposerAttachment? {
        if let rawPng = pasteboard.data(forType: .png), !rawPng.isEmpty {
            let px = NSImage(data: rawPng).flatMap { imagePixelSizeString($0) }
            return try? ComposerAttachmentStore.saveImageData(rawPng, pixelSize: px)
        }

        guard let image = NSImage(pasteboard: pasteboard),
              let pngData = pngData(from: image) else {
            return nil
        }
        let px = imagePixelSizeString(image)
        return try? ComposerAttachmentStore.saveImageData(pngData, pixelSize: px)
    }

    public static func pngData(from image: NSImage) -> Data? {
        if let tiff = image.tiffRepresentation,
           let rep = NSBitmapImageRep(data: tiff),
           let png = rep.representation(using: .png, properties: [:]) {
            return png
        }
        var rect = CGRect(origin: .zero, size: image.size)
        guard let cgImage = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
            return nil
        }
        let rep = NSBitmapImageRep(cgImage: cgImage)
        return rep.representation(using: .png, properties: [:])
    }

    public static func imagePixelSizeString(_ image: NSImage) -> String? {
        if let rep = image.representations.compactMap({ $0 as? NSBitmapImageRep }).first,
           rep.pixelsWide > 0, rep.pixelsHigh > 0 {
            return "\(rep.pixelsWide)×\(rep.pixelsHigh)"
        }
        let w = Int(image.size.width.rounded())
        let h = Int(image.size.height.rounded())
        guard w > 0, h > 0 else { return nil }
        return "\(w)×\(h)"
    }
}

@MainActor
public enum ComposerPanelPicker {
    public static func pickFolders() -> [ComposerAttachment] {
        let panel = NSOpenPanel()
        panel.title = "Add Folder as Context"
        panel.prompt = "Add Context"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = true
        panel.canCreateDirectories = false
        guard panel.runModal() == .OK else { return [] }
        return panel.urls.compactMap { ComposerAttachmentStore.makeAttachment(for: $0) }
    }

    public static func pickImagesOrFiles() -> [ComposerAttachment] {
        let panel = NSOpenPanel()
        panel.title = "Attach Image or File"
        panel.prompt = "Attach"
        panel.canChooseDirectories = true
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = true
        panel.canCreateDirectories = false
        guard panel.runModal() == .OK else { return [] }
        return panel.urls.compactMap { ComposerClipboardHelper.makeAttachmentWithImageMetrics(for: $0) }
    }
}

public enum ComposerDropHelper {
    public static let acceptedTypes: [UTType] = [.fileURL, .png, .tiff, .image]

    @MainActor
    public static func handleDrop(
        providers: [NSItemProvider],
        onFolderDropped: (@MainActor (URL) -> Void)? = nil,
        onAttachments: @escaping @MainActor ([ComposerAttachment]) -> Void
    ) -> Bool {
        var accepted = false
        for provider in providers {
            if provider.canLoadObject(ofClass: URL.self) {
                accepted = true
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    guard let url else { return }
                    Task { @MainActor in
                        if let onFolderDropped, isDirectoryURL(url) {
                            onFolderDropped(url.standardizedFileURL)
                            return
                        }
                        if let att = ComposerClipboardHelper.makeAttachmentWithImageMetrics(for: url) {
                            onAttachments([att])
                        }
                    }
                }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                accepted = true
                provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                    guard let data, !data.isEmpty else { return }
                    Task { @MainActor in
                        guard let image = NSImage(data: data),
                              let png = ComposerClipboardHelper.pngData(from: image) else { return }
                        let px = ComposerClipboardHelper.imagePixelSizeString(image)
                        if let att = try? ComposerAttachmentStore.saveImageData(png, pixelSize: px) {
                            onAttachments([att])
                        }
                    }
                }
            }
        }
        return accepted
    }

    public static func isDirectoryURL(_ url: URL) -> Bool {
        guard url.isFileURL else { return false }
        if url.hasDirectoryPath { return true }
        var isDir: ObjCBool = false
        return FileManager.default.fileExists(atPath: url.standardizedFileURL.path, isDirectory: &isDir) && isDir.boolValue
    }
}

final class ComposerPasteMonitorBox: @unchecked Sendable {
    var monitor: Any?
    var isActive: Bool = false
    var onAttachments: (@MainActor ([ComposerAttachment]) -> Void)?

    func installIfNeeded() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            nonisolated(unsafe) let pressed = event
            guard let self, MainActor.assumeIsolated({ self.takes(pressed, from: .general) }) else { return event }
            return nil
        }
    }

    @MainActor func takes(_ event: NSEvent, from pasteboard: NSPasteboard) -> Bool {
        guard isActive, event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
              event.characters?.lowercased() == "v" else { return false }
        let attachments = ComposerClipboardHelper.extractAttachmentsFromPasteboard(pasteboard)
        guard !attachments.isEmpty else { return false }
        onAttachments?(attachments)
        return true
    }

    func remove() {
        if let monitor {
            NSEvent.removeMonitor(monitor)
            self.monitor = nil
        }
    }

    deinit {
        remove()
    }
}

private struct ComposerPasteModifier: ViewModifier {
    let isActive: Bool
    let onAttachments: @MainActor ([ComposerAttachment]) -> Void
    @State private var box = ComposerPasteMonitorBox()

    func body(content: Content) -> some View {
        content
            .onAppear {
                box.isActive = isActive
                box.onAttachments = onAttachments
                box.installIfNeeded()
            }
            .onChange(of: isActive) { _, active in
                box.isActive = active
            }
            .onDisappear {
                box.remove()
            }
    }
}

extension View {
    public func onComposerPaste(
        isActive: Bool,
        perform onAttachments: @escaping @MainActor ([ComposerAttachment]) -> Void
    ) -> some View {
        modifier(ComposerPasteModifier(isActive: isActive, onAttachments: onAttachments))
    }
}

public struct ComposerAttachmentStrip: View {
    let attachments: [ComposerAttachment]
    let onRemove: (UUID) -> Void

    @State private var previewedImageId: UUID? = nil

    public init(attachments: [ComposerAttachment], onRemove: @escaping (UUID) -> Void) {
        self.attachments = attachments
        self.onRemove = onRemove
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { item in
                    switch item.kind {
                    case .image:
                        imageThumbnailCard(item)
                    case .folder:
                        folderContextChip(item)
                    case .file:
                        fileContextChip(item)
                    }
                }
            }
            .padding(.horizontal, 2)
            .padding(.top, 2)
            .padding(.bottom, 2)
        }
    }

    private func imageThumbnailCard(_ item: ComposerAttachment) -> some View {
        let isPreviewOpen = Binding<Bool>(
            get: { previewedImageId == item.id },
            set: { open in
                if !open && previewedImageId == item.id {
                    previewedImageId = nil
                }
            }
        )

        return ZStack(alignment: .topTrailing) {
            Button {
                previewedImageId = item.id
            } label: {
                Group {
                    if let nsImage = NSImage(contentsOfFile: item.path) {
                        Image(nsImage: nsImage)
                            .resizable()
                            .aspectRatio(contentMode: .fill)
                    } else {
                        ZStack {
                            ToolrollPalette.raised
                            Image(systemName: "photo")
                                .font(.system(size: 16))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                }
                .frame(width: 58, height: 58)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(ToolrollPalette.inputLine, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .help(item.pixelSize.map { "\(item.displayName) · \($0) — click to preview" } ?? "\(item.displayName) — click to preview")
            .popover(isPresented: isPreviewOpen, attachmentAnchor: .rect(.bounds), arrowEdge: .bottom) {
                imagePreviewPopover(item)
                    .workspaceBackground()
            }

            Button {
                onRemove(item.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .frame(width: 17, height: 17)
                    .background(ToolrollPalette.paper.opacity(0.92), in: Circle())
                    .overlay(Circle().strokeBorder(ToolrollPalette.inputLine, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .offset(x: 4, y: -4)
            .help("Remove image")
        }
        .padding(.top, 4)
        .padding(.trailing, 4)
    }

    private func imagePreviewPopover(_ item: ComposerAttachment) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let nsImage = NSImage(contentsOfFile: item.path) {
                Image(nsImage: nsImage)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: 420, maxHeight: 320)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(ToolrollPalette.line, lineWidth: 1)
                    )
            }
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.displayName)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                    Text(ComposerAttachmentStore.abbreviateHomePath(item.path))
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer(minLength: 8)
                Button("Reveal") {
                    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: item.path)])
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .padding(12)
        .frame(minWidth: 260, maxWidth: 448)
        .background(ToolrollPalette.paper)
    }

    private func folderContextChip(_ item: ComposerAttachment) -> some View {
        HStack(spacing: 7) {
            Image(systemName: "folder.fill")
                .font(.system(size: 12))
                .foregroundStyle(ToolrollPalette.ink.opacity(0.8))

            VStack(alignment: .leading, spacing: 1) {
                Text(item.displayName)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                if let sub = item.subtitle, !sub.isEmpty {
                    Text(sub)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(maxWidth: 160, alignment: .leading)
                }
            }

            Button {
                onRemove(item.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 18, height: 18)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help("Remove folder context")
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .help("Folder context: \(item.path)")
    }

    private func fileContextChip(_ item: ComposerAttachment) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "doc.text")
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.muted)

            VStack(alignment: .leading, spacing: 1) {
                Text(item.displayName)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .frame(maxWidth: 160, alignment: .leading)
                if let sub = item.subtitle, !sub.isEmpty {
                    Text(sub)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
            }

            Button {
                onRemove(item.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 16, height: 16)
            }
            .buttonStyle(.plain)
            .help("Remove attachment")
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .help(item.subtitle.map { "\(item.displayName) · \($0)" } ?? item.path)
    }
}

public struct DroppedFolderProjectBar: View {
    let folderURL: URL
    let existingProjectName: String?
    let onConfirm: () -> Void
    let onAttachAsContext: () -> Void
    let onDismiss: () -> Void

    private var folderName: String {
        let last = folderURL.lastPathComponent
        return last.isEmpty ? folderURL.path : last
    }

    public var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "folder.badge.plus")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(ToolrollPalette.tint)

            VStack(alignment: .leading, spacing: 1) {
                Text(existingProjectName != nil
                    ? "Switch project to \(existingProjectName!)?"
                    : "Add / switch project to \(folderName)?")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                Text(ComposerAttachmentStore.abbreviateHomePath(folderURL.path))
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer(minLength: 4)

            Button(existingProjectName != nil ? "Switch" : "Add & switch") {
                onConfirm()
            }
            .buttonStyle(KitButtonStyle(.primary, compact: true))

            Button("Attach") {
                onAttachAsContext()
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
            .help("Attach folder path as context instead")

            Button {
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 18, height: 18)
            }
            .buttonStyle(.plain)
            .help("Dismiss")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(ToolrollPalette.tintSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(ToolrollPalette.tint.opacity(0.45), lineWidth: 1)
        )
    }
}

public struct ComposerAttachMenuButton: View {
    @AppStorage("toolroll.fullResolution") private var fullResolution = false
    let demoMode: Bool
    let compact: Bool
    let onAddAttachments: ([ComposerAttachment]) -> Void
    let onNoClipboardImage: (() -> Void)?

    public init(
        demoMode: Bool,
        compact: Bool = false,
        onAddAttachments: @escaping ([ComposerAttachment]) -> Void,
        onNoClipboardImage: (() -> Void)? = nil
    ) {
        self.demoMode = demoMode
        self.compact = compact
        self.onAddAttachments = onAddAttachments
        self.onNoClipboardImage = onNoClipboardImage
    }

    public var body: some View {
        Menu {
            if demoMode {
                Section("Sample folders") {
                    ForEach(DemoFixtures.folders) { folder in
                        Button { onAddAttachments([folder]) } label: {
                            Label(folder.displayName, systemImage: "folder")
                        }
                    }
                }
            } else {
                Button {
                    let picked = ComposerPanelPicker.pickFolders()
                    if !picked.isEmpty { onAddAttachments(picked) }
                } label: {
                    Label("Add Folder as Context…", systemImage: "folder.badge.plus")
                }

                Button {
                    let picked = ComposerPanelPicker.pickImagesOrFiles()
                    if !picked.isEmpty { onAddAttachments(picked) }
                } label: {
                    Label("Attach Image or File…", systemImage: "photo.badge.plus")
                }
                Toggle("Keep images at full resolution", isOn: $fullResolution)

                Divider()

                Button {
                    let pasted = ComposerClipboardHelper.extractAttachmentsFromPasteboard(forceImageCheck: true)
                    if !pasted.isEmpty {
                        onAddAttachments(pasted)
                    } else {
                        onNoClipboardImage?()
                    }
                } label: {
                    Label("Paste Image from Clipboard (⌘V)", systemImage: "doc.on.clipboard")
                }
            }
        } label: {
            Color.clear
                .frame(width: compact ? 24 : 26, height: compact ? 24 : 26)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(width: compact ? 24 : 26, height: compact ? 24 : 26)
        .background(ToolrollPalette.raised.opacity(0.65), in: Circle())
        .overlay {
            Image(systemName: "plus")
                .font(.system(size: compact ? 11.5 : 12, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)
                .allowsHitTesting(false)
        }
        .overlay(Circle().strokeBorder(ToolrollPalette.line.opacity(0.55), lineWidth: 0.75))
        .contentShape(Circle())
        .fixedSize()
        .accessibilityIdentifier("composer.attach")
        .help(demoMode ? "Attach a sample folder" : "Add folder as context, attach image, or paste screenshot (⌘V)")
    }
}

public func appendUniqueAttachments(
    _ incoming: [ComposerAttachment],
    to existing: inout [ComposerAttachment]
) {
    var seen = Set(existing.map(\.path))
    for item in incoming where !seen.contains(item.path) {
        existing.append(item)
        seen.insert(item.path)
    }
}

private struct DraftPlace: Equatable {
    let key: String?, account: UUID
}

extension WorkbenchStore {
    static func draftHistoryStart(_ place: String, _ account: String) -> String {
        ComposerDraft.savedPrefix + [place, account].map { "\($0.utf8.count):\($0)" }.joined()
    }

    var savesDrafts: Bool { client != nil && !activeProfile.isDemo && activeProfile != ProfileStore.disconnectedLocalProfile() }

    func draftHistoryKey(_ thread: String) -> String {
        Self.draftHistoryStart(localDatabasePath ?? activeProfile.workspaceId ?? activeProfile.origin, activeProfile.account) + "\(thread.utf8.count):\(thread)"
    }
}

extension View {
    @MainActor
    func draftHistory(store: WorkbenchStore, thread: String, focused: Bool, draft: Binding<ComposerDraft>) -> some View {
        let key = store.savesDrafts ? store.draftHistoryKey(thread) : nil
        let place = DraftPlace(key: key, account: store.accountMark)
        return self
            .onKeyPress(keys: [.return, .tab]) { press in
                guard focused, press.modifiers.intersection([.command, .option, .control]).isEmpty,
                      let editor = NSApp.keyWindow?.firstResponder as? NSTextView,
                      editor.isEditable, !editor.hasMarkedText(), editor.string == draft.wrappedValue.text else { return .ignored }
                let key: MarkdownComposerPlanner.Key = press.key == .return ? .newline :
                    (press.modifiers.contains(.shift) ? .outdent : .indent)
                guard let edit = MarkdownComposerPlanner.plan(editor.string, editor.selectedRange(), key) else { return .ignored }
                let next = (editor.string as NSString).replacingCharacters(in: edit.range, with: edit.insert)
                guard editor.shouldChangeText(in: edit.range, replacementString: edit.insert),
                      let storage = editor.textStorage else { return .handled }
                storage.replaceCharacters(in: edit.range, with: edit.insert)
                editor.setSelectedRange(edit.selection)
                editor.didChangeText()
                if draft.wrappedValue.text != next { draft.wrappedValue.write(next, held: false) }
                return .handled
            }
            .onChange(of: place, initial: true) { _, place in
                if let key = place.key { draft.wrappedValue.restoreHistory(key: key) }
            }
            .background {
                if focused {
                    UndoKeys(place: place) { draft.wrappedValue.stepHistory(redo: $0) }.frame(width: 0, height: 0).accessibilityHidden(true)
                }
            }
    }
}

private struct UndoKeys: NSViewRepresentable {
    let place: DraftPlace
    let step: (_ redo: Bool) -> Void

    final class Keys: NSView {
        var place: DraftPlace?
        var step: (Bool) -> Void = { _ in }

        func forgetTyping() { (window?.firstResponder as? NSTextView)?.undoManager?.removeAllActions() }

        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            let flags = event.modifierFlags.intersection([.command, .shift, .option, .control])
            guard event.characters?.lowercased() == "z", flags == .command || flags == [.command, .shift] else { return false }
            if (window?.firstResponder as? NSTextInputClient)?.hasMarkedText() != true { step(flags.contains(.shift)) }
            return true
        }
    }

    func makeNSView(context: Context) -> Keys { Keys() }
    func updateNSView(_ keys: Keys, context: Context) {
        keys.step = step
        if let earlier = keys.place, earlier != place { keys.forgetTyping() }
        keys.place = place
    }
}
