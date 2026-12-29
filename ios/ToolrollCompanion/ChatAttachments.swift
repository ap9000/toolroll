import Observation
import SwiftUI
import UIKit
import ToolrollCompanionCore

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
    @ObservationIgnored private weak var app: CompanionAppState?
    @ObservationIgnored private var data: [String: Data] = [:]
    @ObservationIgnored private var inFlight: [String: Task<Data?, Never>] = [:]
    /// Bumped by `forget` (the Mac on screen changed or was removed): a read that began before never lands.
    @ObservationIgnored private var generation = 0
    /// Bumped when something new can be shown (views re-read).
    private(set) var tick = 0
    /// Bumped when the Mac can be reached again: images that couldn't load try again.
    private(set) var reachable = 0

    func macReachable() { reachable += 1 }

    func attach(_ app: CompanionAppState) { self.app = app }

    /// Keyed by the Mac's pairing too: two Macs may use the same attachment id for different bytes.
    private func key(_ id: String, _ variant: ChatAttachmentVariant) -> String { "\(app?.chatScope ?? "-")|\(variant.rawValue):\(id)" }

    /// The bytes of one of this phone's own sends (shown before the Mac's copy comes back).
    func remember(_ id: String, data bytes: Data) {
        data[key(id, .full)] = bytes
        tick += 1
    }

    func cached(_ id: String, variant: ChatAttachmentVariant) -> Data? {
        data[key(id, variant)] ?? (variant == .thumb ? data[key(id, .full)] : nil)
    }

    func image(_ attachment: PhoneChatAttachment, variant: ChatAttachmentVariant) -> UIImage? {
        cached(attachment.id, variant: variant).flatMap(UIImage.init(data:))
    }

    /// Reads it from the Mac (once at a time per file), or nil when it can't be read now.
    func load(_ attachment: PhoneChatAttachment, variant: ChatAttachmentVariant) async -> Data? {
        if let have = cached(attachment.id, variant: variant) { return have }
        guard let app, !attachment.unavailable else { return nil }
        let slot = key(attachment.id, variant)
        let started = generation
        if let running = inFlight[slot] {
            let shared = await running.value
            // Forgotten while waiting on the shared read: nothing of it is returned.
            return started == generation ? shared : nil
        }
        let id = attachment.id
        let scope = app.chatScope
        let task = Task<Data?, Never> {
            do {
                return try await PictureReads.shared.load(opened: variant == .full) {
                    try await ChatAttachmentDownload.read(id: id, variant: variant) { offset in
                        try await app.picturePiece(scope: scope) { try await $0.chatAttachmentRead(id: id, offset: offset, variant: variant) }
                    }.data
                }
            } catch {
                return nil
            }
        }
        inFlight[slot] = task
        let read = await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
        // Forgotten meanwhile (another Mac, or this one removed): nothing is kept or shown.
        guard started == generation else { return nil }
        inFlight[slot] = nil
        if let read {
            data[slot] = read
            tick += 1
        }
        return read
    }

    /// A file on disk for Quick Look or Share, written only inside the private ChatFiles folder (ChatAttachmentFiles:
    /// the Mac's hash and name are never trusted as a path, and the bytes must match the attachment's hash).
    func fileURL(_ attachment: PhoneChatAttachment) async -> URL? {
        let started = generation
        guard let bytes = await load(attachment, variant: .full) else { return nil }
        // Forgotten meanwhile: ChatFiles was deleted and must not come back (checked with no await before the write).
        guard started == generation else { return nil }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("ChatFiles", isDirectory: true)
        return try? ChatAttachmentFiles.write(bytes, sha256: attachment.sha256, filename: attachment.filename, mime: attachment.mime, root: root)
    }

    /// The pairing went: nothing stays.
    func forget() {
        generation += 1
        for task in inFlight.values { task.cancel() }
        inFlight = [:]
        data = [:]
        try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appendingPathComponent("ChatFiles", isDirectory: true))
        tick += 1
    }
}

// MARK: - Showing attachments

/// One image of a message, loaded as a thumbnail (the full image opens in the viewer).
struct ChatAttachmentThumb: View {
    let attachment: PhoneChatAttachment
    let loader: ChatAttachmentLoader
    var width: CGFloat
    var height: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var failed = false

    var body: some View {
        let _ = loader.tick
        let image = loader.image(attachment, variant: .thumb)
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
                ProgressView().controlSize(.small)
            }
        }
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 0.5))
        .animation(reduceMotion ? nil : .smooth(duration: 0.16), value: image == nil)
        .task(id: "\(attachment.id)#\(loader.reachable)") {
            guard loader.image(attachment, variant: .thumb) == nil else { return }
            failed = await loader.load(attachment, variant: .thumb) == nil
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

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: mime == "application/pdf" ? "doc.richtext" : "doc.plaintext")
                .font(.title3)
                .foregroundStyle(ToolrollTheme.ink)
                .frame(width: 36, height: 36)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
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
            Spacer(minLength: 0)
        }
        .padding(10)
        .frame(maxWidth: 280, alignment: .leading)
        .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(kindWord), \(filename)")
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(unavailable ? "" : "Opens a preview")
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
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
            .padding(.bottom, 2)
        }
        .animation(interactionSpring, value: attachments.map(\.id))
    }
}

private struct ComposerAttachmentTile: View {
    let item: ComposerAttachment
    let onRemove: () -> Void
    let onRetry: () -> Void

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
    }

    private var failed: Bool {
        if case .failed = item.state { return true }
        return false
    }

    @ViewBuilder
    private var preview: some View {
        if let data = item.prepared?.data, item.isImage, let image = UIImage(data: data) {
            Image(uiImage: image).resizable().scaledToFill()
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
            .animation(interactionSpring, value: fraction)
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
