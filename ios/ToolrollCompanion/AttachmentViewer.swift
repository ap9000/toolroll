import SwiftUI
import UIKit
import ToolrollCompanionCore

/// A conversation's images, full screen: swipe between them, pinch or double-tap to zoom, drag down to close, and share.
struct AttachmentViewer: View {
    let images: [PhoneChatAttachment]
    let loader: ChatAttachmentLoader
    @State var selection: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dragDown: CGFloat = 0
    @State private var zoomed = false
    @State private var chrome = true

    var body: some View {
        let _ = loader.tick
        ZStack {
            Color.black
                .opacity(1 - min(0.6, Double(abs(dragDown)) / 500))
                .ignoresSafeArea()
            TabView(selection: $selection) {
                ForEach(images) { image in
                    ZoomableAttachment(attachment: image, loader: loader, zoomed: $zoomed, onTap: { withAnimation(.easeOut(duration: 0.2)) { chrome.toggle() } })
                        .tag(image.id)
                        .ignoresSafeArea()
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .offset(y: dragDown)
            .scaleEffect(1 - min(0.15, abs(dragDown) / 2000))
            .simultaneousGesture(zoomed ? nil : DragGesture(minimumDistance: 12)
                .onChanged { value in
                    guard abs(value.translation.height) > abs(value.translation.width) else { return }
                    dragDown = value.translation.height
                }
                .onEnded { value in
                    if abs(value.translation.height) > 120 || abs(value.predictedEndTranslation.height) > 400 {
                        dismiss()
                    } else {
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.3, bounce: 0.2)) { dragDown = 0 }
                    }
                })
            if chrome { topBar.transition(.opacity) }
        }
        .statusBarHidden(!chrome)
        .preferredColorScheme(.dark)
    }

    private var current: PhoneChatAttachment? { images.first { $0.id == selection } }

    private var topBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 44, height: 44)
                        .background(.ultraThinMaterial, in: Circle())
                }
                .accessibilityLabel("Close")
                Spacer()
                if images.count > 1, let index = images.firstIndex(where: { $0.id == selection }) {
                    Text("\(index + 1) of \(images.count)")
                        .font(.subheadline.monospacedDigit().weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(.ultraThinMaterial, in: Capsule())
                }
                Spacer()
                if let current, let data = loader.cached(current.id, variant: .full), let image = UIImage(data: data) {
                    ShareLink(item: Image(uiImage: image), preview: SharePreview(current.caption ?? current.filename, image: Image(uiImage: image))) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(.white)
                            .frame(width: 44, height: 44)
                            .background(.ultraThinMaterial, in: Circle())
                    }
                    .accessibilityLabel("Share")
                } else {
                    Color.clear.frame(width: 44, height: 44)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            Spacer()
            if let caption = current?.caption, !caption.isEmpty {
                Text(caption)
                    .font(.footnote)
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 20)
                    .padding(.bottom, 24)
            }
        }
    }
}

/// One image: the thumbnail at once, the full image when it arrives; pinch to zoom (1×–5×), pan while zoomed,
/// double-tap to zoom in or back out.
private struct ZoomableAttachment: View {
    let attachment: PhoneChatAttachment
    let loader: ChatAttachmentLoader
    @Binding var zoomed: Bool
    let onTap: () -> Void
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    @State private var failed = false

    var body: some View {
        let _ = loader.tick
        GeometryReader { geometry in
            ZStack {
                if let image = loader.image(attachment, variant: .full) ?? loader.image(attachment, variant: .thumb) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .scaleEffect(scale)
                        .offset(offset)
                        .frame(width: geometry.size.width, height: geometry.size.height)
                        .accessibilityLabel(attachment.caption ?? "Image, \(attachment.filename)")
                } else if failed {
                    VStack(spacing: 8) {
                        Image(systemName: "photo").font(.largeTitle)
                        Text("This image can't be shown right now.").font(.footnote)
                    }
                    .foregroundStyle(.white.opacity(0.7))
                } else {
                    ProgressView().tint(.white)
                }
            }
            .frame(width: geometry.size.width, height: geometry.size.height)
            .contentShape(Rectangle())
            .gesture(MagnifyGesture()
                .onChanged { value in
                    scale = min(5, max(1, lastScale * value.magnification))
                    zoomed = scale > 1.01
                }
                .onEnded { _ in
                    lastScale = scale
                    if scale <= 1.01 { reset() }
                })
            .simultaneousGesture(zoomed ? DragGesture()
                .onChanged { value in offset = CGSize(width: lastOffset.width + value.translation.width, height: lastOffset.height + value.translation.height) }
                .onEnded { _ in lastOffset = offset } : nil)
            .onTapGesture(count: 2) {
                withAnimation(.spring(duration: 0.3, bounce: 0.1)) {
                    if scale > 1.01 { reset() } else { scale = 2.5; lastScale = 2.5; zoomed = true }
                }
            }
            .onTapGesture(count: 1) { onTap() }
        }
        .task(id: attachment.id) {
            guard loader.image(attachment, variant: .full) == nil else { return }
            failed = await loader.load(attachment, variant: .full) == nil && loader.image(attachment, variant: .thumb) == nil
        }
        .accessibilityAction(named: "Zoom") { withAnimation { scale = scale > 1.01 ? 1 : 2.5; lastScale = scale; zoomed = scale > 1.01 } }
    }

    private func reset() {
        scale = 1
        lastScale = 1
        offset = .zero
        lastOffset = .zero
        zoomed = false
    }
}
