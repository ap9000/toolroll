import ImageIO
import Observation
import SwiftUI
import UIKit
import ToolrollCompanionCore
import ToolrollSharedUI

/// A file in the composer before it is sent: prepared on the phone (photos re-encoded and stripped, PDFs' first pages
/// rendered), then uploaded to the Mac in the background. Send waits until every one is uploaded.
struct ComposerAttachment: Identifiable, Equatable {
    enum State: Equatable {
        /// Being prepared on the phone.
        case preparing
        /// Waiting for the Mac (offline), or for its turn (two upload at a time).
        case waiting
        case uploading(Double)
        case uploaded(ChatOutboxAttachment)
        /// Refused or interrupted, in plain words. `retry`: whether trying again can help (a refusal of the file can't).
        case failed(String, retry: Bool)
    }

    let id: UUID
    let kind: String
    let filename: String
    let mime: String
    /// The bytes as they go to the Mac (kept for the preview and for a retry).
    var prepared: PreparedAttachment?
    var state: State
    /// One idempotency key per upload, made when the file was added and reused for every retry of it.
    let uploadKey: String
    let pageKeys: [String]

    var isImage: Bool { kind == "image" }
    var isUploading: Bool {
        switch state {
        case .preparing, .waiting, .uploading: return true
        default: return false
        }
    }
    var uploaded: ChatOutboxAttachment? {
        if case .uploaded(let done) = state { return done }
        return nil
    }
}

/// Images and files of the conversation, read from the Mac in pieces (checked against its hash) and kept in memory;
/// files are written to a private temporary folder for Quick Look and Share. A send's own files are known at once.
@MainActor
@Observable
final class ChatAttachmentLoader {
    @MainActor
    @Observable
    final class ImageBox {
        var image: UIImage?
        var revision = 0
        init(image: UIImage? = nil) { self.image = image }
    }

    @ObservationIgnored private weak var app: CompanionAppState?
    @ObservationIgnored private var data: [String: Data] = [:]
    @ObservationIgnored private var budget = ByteBudget<String>(limit: 32 * 1024 * 1024)
    @ObservationIgnored private var unsent: Set<String> = []
    @ObservationIgnored private var viewers: [UUID: String] = [:]
    private let files = DispatchQueue(label: "dev.toolroll.attachment-files", qos: .userInitiated)
    private let inFlight = AttachmentReads()
    @ObservationIgnored private var decoding: [String: Task<UIImage?, Never>] = [:]
    // Only visible controls and the evictable cache own decoded pixels.
    @ObservationIgnored private let imageBoxes = NSMapTable<NSString, ImageBox>.strongToWeakObjects()
    @ObservationIgnored private let decoded: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 48
        cache.totalCostLimit = 48 * 1024 * 1024
        return cache
    }()
    private(set) var generation = 0
    private(set) var reachable = 0

    nonisolated static func decodeForDisplay(_ data: Data) -> UIImage? {
        guard !Task.isCancelled, let image = UIImage(data: data) else { return nil }
        return image.preparingForDisplay() ?? image
    }

    nonisolated static func preview(_ bytes: Data, pixels: Int) async -> UIImage? {
        guard !Task.isCancelled, let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
            kCGImageSourceShouldCacheImmediately: true
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    func pinUnsent(_ ids: Set<String>) {
        unsent = Set(ids.map { key($0, .full) })
        trim()
    }

    func viewing(_ id: String?, owner: UUID) {
        viewers[owner] = id.map { key($0, .full) }
        trim()
    }

    func trim(pressure: Bool = false) {
        for slot in budget.trim(pinned: unsent.union(viewers.values), pressure: pressure) { data[slot] = nil }
        if pressure { decoded.removeAllObjects() }
    }

    private func store(_ bytes: Data?, in slot: String) {
        data[slot] = bytes
        budget.record(slot, cost: bytes.map { max(1, $0.count) } ?? 0)
        trim()
    }

    func macReachable() { reachable += 1 }

    func attach(_ app: CompanionAppState) { self.app = app }

    /// Keyed by the Mac's pairing too: two Macs may use the same attachment id for different bytes.
    private func key(_ id: String, _ variant: ChatAttachmentVariant) -> String { "\(app?.chatScope ?? "-")|\(variant.rawValue):\(id)" }

    /// The bytes of one of this phone's own sends (shown before the Mac's copy comes back).
    func remember(_ id: String, data bytes: Data) {
        store(bytes, in: key(id, .full))
        store(nil, in: key(id, .thumb))
        for variant in [ChatAttachmentVariant.full, .thumb] {
            let slot = key(id, variant)
            inFlight.cancel(slot)
            decoding.removeValue(forKey: slot)?.cancel()
            decoded.removeObject(forKey: slot as NSString)
            if let box = imageBoxes.object(forKey: slot as NSString) {
                box.image = nil
                box.revision += 1
            }
        }
    }

    func cached(_ id: String, variant: ChatAttachmentVariant) -> Data? {
        var slot = key(id, variant)
        if data[slot] == nil, variant == .thumb { slot = key(id, .full) }
        budget.touch(slot)
        return data[slot]
    }

    func imageBox(_ id: String, variant: ChatAttachmentVariant) -> ImageBox {
        let slot = key(id, variant) as NSString
        if let existing = imageBoxes.object(forKey: slot) { return existing }
        let image = decoded.object(forKey: slot)
        let box = ImageBox(image: image)
        imageBoxes.setObject(box, forKey: slot)
        return box
    }

    func loadImage(_ attachment: PhoneChatAttachment, variant: ChatAttachmentVariant, into box: ImageBox, thumbPixels: Int? = nil) async {
        guard box.image == nil else { return }
        let id = attachment.id
        let slot = key(id, variant)
        let started = generation, revision = box.revision
        guard imageBoxes.object(forKey: slot as NSString) === box,
              let bytes = await load(attachment, variant: variant),
              started == generation, revision == box.revision, slot == key(id, variant), !Task.isCancelled else { return }
        if box.image != nil { return }
        let task: Task<UIImage?, Never>
        if let existing = decoding[slot] {
            task = existing
        } else {
            task = Task.detached(priority: .userInitiated) {
                if let thumbPixels { return await Self.preview(bytes, pixels: thumbPixels) }
                return Self.decodeForDisplay(bytes)
            }
            decoding[slot] = task
        }
        let image = await task.value
        guard started == generation, decoding[slot] == task else { return }
        decoding[slot] = nil
        guard !task.isCancelled, slot == key(id, variant) else { return }
        guard let image else {
            // A retry must fetch fresh bytes if the full image couldn't be decoded.
            if variant == .full { store(nil, in: slot) }
            return
        }
        let cost = image.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
        decoded.setObject(image, forKey: slot as NSString, cost: cost)
        box.image = image
        if variant == .full, let thumb = imageBoxes.object(forKey: key(id, .thumb) as NSString), thumb.image == nil {
            thumb.revision += 1
        }
    }

    /// Reads it from the Mac (once at a time per file), or nil when it can't be read now.
    private func load(_ attachment: PhoneChatAttachment, variant: ChatAttachmentVariant) async -> Data? {
        if let have = cached(attachment.id, variant: variant) { return have }
        guard let app, !attachment.unavailable else { return nil }
        let slot = key(attachment.id, variant)
        let started = generation
        let id = attachment.id
        let scope = app.chatScope
        let read = await inFlight.load(slot) {
            do {
                return try await PictureReads.shared.load(opened: variant == .full) {
                    try await ChatAttachmentDownload.read(id: id, variant: variant) { offset in
                        try await CompanionRelayClient.$speculative.withValue(variant == .thumb) {
                            try await app.picturePiece(scope: scope) { try await $0.chatAttachmentRead(id: id, offset: offset, variant: variant) }
                        }
                    }.data
                }
            } catch {
                return nil
            }
        }
        guard started == generation, !Task.isCancelled, slot == key(id, variant) else { return nil }
        if let remembered = cached(id, variant: variant) { return remembered }
        if let read { store(read, in: slot) }
        return read
    }

    /// A file on disk for Quick Look or Share, written only inside the private ChatFiles folder (ChatAttachmentFiles:
    /// the Mac's hash and name are never trusted as a path, and the bytes must match the attachment's hash).
    func fileURL(_ attachment: PhoneChatAttachment) async -> URL? {
        let started = generation, owner = UUID()
        viewing(attachment.id, owner: owner)
        defer { viewing(nil, owner: owner) }
        guard let bytes = await load(attachment, variant: .full) else { return nil }
        // Forgotten meanwhile: ChatFiles was deleted and must not come back (checked with no await before the write).
        guard started == generation else { return nil }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("ChatFiles", isDirectory: true)
        let url: URL? = await withCheckedContinuation { continuation in
            files.async {
                continuation.resume(returning: try? ChatAttachmentFiles.write(bytes, sha256: attachment.sha256,
                    filename: attachment.filename, mime: attachment.mime, root: root))
            }
        }
        guard started == generation, !Task.isCancelled else { return nil }
        return url
    }

    func clearMemory() {
        generation += 1
        inFlight.cancelAll()
        for task in decoding.values { task.cancel() }
        decoding = [:]
        decoded.removeAllObjects()
        for box in imageBoxes.dictionaryRepresentation().values { box.image = nil }
        imageBoxes.removeAllObjects()
        data = [:]
        viewers.removeAll()
        unsent.removeAll()
        budget = ByteBudget(limit: 32 * 1024 * 1024)
    }

    func forget() {
        clearMemory()
        files.sync {
            try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appendingPathComponent("ChatFiles", isDirectory: true))
        }
    }
}

// MARK: - Showing attachments

/// One image of a message, loaded as a thumbnail (the full image opens in the viewer).
struct ChatAttachmentThumb: View {
    let attachment: PhoneChatAttachment
    let loader: ChatAttachmentLoader
    var width: CGFloat
    var height: CGFloat
    @Environment(\.displayScale) private var displayScale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var failed = false
    @State private var retry = 0

    var body: some View {
        let box = loader.imageBox(attachment.id, variant: .thumb)
        let image = box.image
        ZStack {
            Rectangle().fill(ToolrollTheme.raised)
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: width, height: height)
                    .clipped()
                    .transition(.opacity)
            } else if failed || attachment.unavailable {
                Image(systemName: "photo")
                    .font(.title3)
                    .foregroundStyle(ToolrollTheme.subtle)
            } else {
                Rectangle()
                    .fill(ToolrollTheme.raised)
                    .toolrollShimmer()
            }
        }
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 0.5))
        .animation(reduceMotion ? nil : .smooth(duration: 0.16), value: image == nil)
        .onChange(of: loader.reachable) { if failed { retry += 1 } }
        .task(id: "\(attachment.id)#\(box.revision)#\(retry)") {
            guard box.image == nil else { return }
            failed = false
            await loader.loadImage(attachment, variant: .thumb, into: box, thumbPixels: Int(220 * displayScale))
            if !Task.isCancelled { failed = box.image == nil }
        }
        .accessibilityElement()
        .accessibilityLabel(attachment.caption ?? "Image, \(attachment.filename)")
        .accessibilityAddTraits(.isButton)
        .accessibilityHint("Opens it full screen")
    }
}

/// A file on a message: its kind, name and size. Tap opens Quick Look.
struct ChatFileChip: View {
    let filename: String
    let mime: String
    let bytes: Int
    var unavailable = false
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: iconName)
                .font(.callout.weight(.semibold))
                .foregroundStyle(unavailable ? ToolrollTheme.muted : colors.tint)
                .frame(width: 36, height: 36)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
                )
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(filename)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(unavailable ? "No longer available" : "\(kindWord) · \(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
            }
            Spacer(minLength: 4)
            if !unavailable {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.subtle)
                    .accessibilityHidden(true)
            }
        }
        .padding(10)
        .frame(maxWidth: 280, alignment: .leading)
        .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
        )
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(kindWord), \(filename)")
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(unavailable ? "" : "Opens a preview")
    }

    private var iconName: String {
        switch mime {
        case "application/pdf": return "doc.richtext"
        case "application/json": return "curlybraces"
        case "text/markdown": return "doc.text"
        default: return (filename as NSString).pathExtension.lowercased() == "log" ? "terminal" : "doc.plaintext"
        }
    }

    private var kindWord: String {
        switch mime {
        case "application/pdf": return "PDF"
        case "application/json": return "JSON"
        case "text/markdown": return "Markdown"
        default: return (filename as NSString).pathExtension.lowercased() == "log" ? "Log" : "Text"
        }
    }
}

/// A message's attachments: images as a grid (one large, or up to four as squares), files as chips.
struct ChatAttachmentGroup: View {
    let attachments: [PhoneChatAttachment]
    let loader: ChatAttachmentLoader
    let alignment: HorizontalAlignment
    let onOpen: (PhoneChatAttachment) -> Void

    var body: some View {
        let images = attachments.filter(\.isImage)
        let files = attachments.filter { !$0.isImage }
        VStack(alignment: alignment, spacing: 6) {
            if images.count == 1, let only = images.first {
                tile(only, width: 220, height: 220 * 0.75)
            } else if !images.isEmpty {
                LazyVGrid(columns: [GridItem(.fixed(108), spacing: 4), GridItem(.fixed(108), spacing: 4)], spacing: 4) {
                    ForEach(images) { tile($0, width: 108, height: 108) }
                }
                .frame(width: 220)
            }
            ForEach(files) { file in
                Button { onOpen(file) } label: {
                    ChatFileChip(filename: file.filename, mime: file.mime, bytes: file.bytes, unavailable: file.unavailable)
                }
                .buttonStyle(.plain)
                .disabled(file.unavailable)
            }
        }
    }

    private func tile(_ image: PhoneChatAttachment, width: CGFloat, height: CGFloat) -> some View {
        Button { onOpen(image) } label: {
            ChatAttachmentThumb(attachment: image, loader: loader, width: width, height: height)
        }
        .buttonStyle(.plain)
    }
}

// MARK: - The composer's tray

/// The files waiting in the composer: thumbnails with their upload progress, a remove button, and Retry on a failure.
struct ComposerAttachmentTray: View {
    let attachments: [ComposerAttachment]
    let onRemove: (UUID) -> Void
    let onRetry: (UUID) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { item in
                    ComposerAttachmentTile(item: item, onRemove: { onRemove(item.id) }, onRetry: { onRetry(item.id) })
                        .transition(.opacity)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
            .padding(.bottom, 2)
        }
    }
}

private struct ComposerAttachmentTile: View {
    let item: ComposerAttachment
    let onRemove: () -> Void
    let onRetry: () -> Void
    @State private var previewImage: UIImage?
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if item.isImage {
                    preview
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                } else {
                    fileFace
                }
            }
            .overlay { progressOverlay }
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(failed ? ToolrollTheme.danger : ToolrollTheme.border, lineWidth: failed ? 1 : 0.5))
            .onTapGesture { if case .failed(_, true) = item.state { onRetry() } }

            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(ToolrollTheme.onInk)
                    .frame(width: 20, height: 20)
                    .background(Circle().fill(ToolrollTheme.ink))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .offset(x: 16, y: -16)
            .accessibilityLabel("Remove \(item.filename)")
        }
        .padding(.top, 4)
        .padding(.trailing, 4)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(item.isImage ? "Photo" : "File") \(item.filename), \(stateWords)")
        .task(id: item.prepared?.sha256) {
            previewImage = nil
            guard item.isImage, let data = item.prepared?.data else { return }
            let decoded = await ChatAttachmentLoader.preview(data, pixels: Int(64 * displayScale))
            guard !Task.isCancelled else { return }
            previewImage = decoded
        }
    }

    private var failed: Bool {
        if case .failed = item.state { return true }
        return false
    }

    @ViewBuilder
    private var preview: some View {
        if let previewImage {
            Image(uiImage: previewImage).resizable().scaledToFill()
        } else {
            Rectangle().fill(ToolrollTheme.raised)
        }
    }

    private var fileFace: some View {
        VStack(alignment: .leading, spacing: 4) {
            Image(systemName: item.mime == "application/pdf" ? "doc.richtext" : "doc.plaintext")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
            Text(item.filename)
                .font(.caption2.weight(.medium))
                .foregroundStyle(ToolrollTheme.body)
                .lineLimit(2)
                .truncationMode(.middle)
        }
        .padding(8)
        .frame(width: 120, height: 64, alignment: .topLeading)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder
    private var progressOverlay: some View {
        switch item.state {
        case .preparing, .waiting:
            RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.black.opacity(0.28))
            ProgressView().tint(.white).controlSize(.small)
        case .uploading(let fraction):
            RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.black.opacity(0.28))
            ZStack {
                Circle().stroke(.white.opacity(0.35), lineWidth: 3)
                Circle().trim(from: 0, to: max(0.04, fraction)).stroke(.white, style: StrokeStyle(lineWidth: 3, lineCap: .round)).rotationEffect(.degrees(-90))
            }
            .frame(width: 24, height: 24)
        case .failed(_, let retry):
            RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.black.opacity(0.45))
            Image(systemName: retry ? "arrow.clockwise" : "exclamationmark.triangle.fill")
                .font(.headline)
                .foregroundStyle(.white)
        case .uploaded:
            EmptyView()
        }
    }

    private var stateWords: String {
        switch item.state {
        case .preparing: return "preparing"
        case .waiting: return "waiting for your Mac"
        case .uploading(let fraction): return "uploading, \(Int(fraction * 100)) percent"
        case .uploaded: return "ready to send"
        case .failed(let why, let retry): return retry ? "didn't upload. \(why) Tap to try again." : "can't be sent. \(why)"
        }
    }
}

// MARK: - Camera

/// The camera, for a photo to send (shown only where there is one). The photo is prepared like any other: re-encoded,
/// downscaled and stripped.
struct CameraPicker: UIViewControllerRepresentable {
    let onImage: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    static var available: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.onImage(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}
