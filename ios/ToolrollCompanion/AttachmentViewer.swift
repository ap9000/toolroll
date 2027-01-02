import SwiftUI
import UIKit
import ToolrollCompanionCore
import ToolrollSharedUI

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
        ZStack {
            Color.black
                .opacity(1 - min(0.6, Double(abs(dragDown)) / 500))
                .ignoresSafeArea()
            TabView(selection: $selection) {
                ForEach(images) { image in
                    ZoomableAttachment(
                        attachment: image,
                        loader: loader,
                        isSelected: image.id == selection,
                        zoomed: $zoomed,
                        onTap: {
                            withAnimation(ToolrollMotion.fast(reduceMotion: reduceMotion)) {
                                chrome.toggle()
                            }
                        }
                    )
                    .tag(image.id)
                    .ignoresSafeArea()
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .offset(y: dragDown)
            .simultaneousGesture(zoomed ? nil : DragGesture(minimumDistance: 12)
                .onChanged { value in
                    guard abs(value.translation.height) > abs(value.translation.width) else { return }
                    dragDown = value.translation.height
                }
                .onEnded { value in
                    if abs(value.translation.height) > abs(value.translation.width),
                       abs(value.translation.height) > 120 || abs(value.predictedEndTranslation.height) > 400 {
                        dismiss()
                    } else {
                        withAnimation(ToolrollMotion.page(reduceMotion: reduceMotion)) { dragDown = 0 }
                    }
                })
            if chrome { topBar.transition(.opacity) }
        }
        .onChange(of: selection) { _, _ in
            zoomed = false
            chrome = true
            dragDown = 0
        }
        .accessibilityAction(.escape) { dismiss() }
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
                        .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                        .modifier(FloatingChromeShape(shape: Circle()))
                }
                .accessibilityLabel("Close")
                Spacer()
                if images.count > 1, let index = images.firstIndex(where: { $0.id == selection }) {
                    Text("\(index + 1) of \(images.count)")
                        .font(.subheadline.monospacedDigit().weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .modifier(FloatingChromeShape(shape: Capsule()))
                }
                Spacer()
                if let current {
                    AttachmentShareButton(attachment: current, full: loader.imageBox(current.id, variant: .full),
                                          thumb: loader.imageBox(current.id, variant: .thumb))
                } else {
                    Color.clear.frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            Spacer()
            if let caption = current?.caption, !caption.isEmpty {
                let label = Text(verbatim: caption).font(.footnote).foregroundStyle(.white)
                    .multilineTextAlignment(.center)
                ViewThatFits(in: .vertical) {
                    label.fixedSize(horizontal: false, vertical: true).padding(12)
                        .modifier(FloatingChromeShape(shape: RoundedRectangle(cornerRadius: DesignTokens.radiusCard)))
                    ScrollView { label }.id(selection).padding(12)
                        .modifier(FloatingChromeShape(shape: RoundedRectangle(cornerRadius: DesignTokens.radiusCard)))
                }
                .frame(maxHeight: 120, alignment: .bottom)
                .padding(.horizontal, 20)
                .padding(.bottom, 24)
            }
        }
    }
}

private struct AttachmentShareButton: View {
    let attachment: PhoneChatAttachment
    let full: ChatAttachmentLoader.ImageBox
    let thumb: ChatAttachmentLoader.ImageBox

    var body: some View {
        if let image = full.image ?? thumb.image {
            ShareLink(item: Image(uiImage: image), preview: SharePreview(attachment.caption ?? attachment.filename, image: Image(uiImage: image))) {
                Image(systemName: "square.and.arrow.up")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                    .modifier(FloatingChromeShape(shape: Circle()))
            }
            .accessibilityLabel(full.image == nil ? "Share preview" : "Share image")
        } else {
            Color.clear.frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
        }
    }
}

func boundedImageOffset(_ proposed: CGSize, scale: CGFloat, fitted: CGSize, in container: CGSize) -> CGSize {
    let maxX = max(0, (fitted.width * scale - container.width) / 2)
    let maxY = max(0, (fitted.height * scale - container.height) / 2)
    return CGSize(
        width: min(maxX, max(-maxX, proposed.width)),
        height: min(maxY, max(-maxY, proposed.height))
    )
}

struct FloatingChromeShape<S: Shape>: ViewModifier {
    let shape: S
    @Environment(\.toolrollInterface) private var style
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    @ViewBuilder func body(content: Content) -> some View {
        if reduceTransparency || style == .classic {
            content.background(ToolrollTheme.surface, in: shape)
        } else if #available(iOS 26, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            content.background(style.floating(reduceTransparency: reduceTransparency), in: shape)
        }
    }
}

/// One image: the thumbnail at once, the full image when it arrives; pinch to zoom (1×–5×), pan while zoomed,
/// double-tap to zoom in or back out.
private struct ZoomableAttachment: View {
    let attachment: PhoneChatAttachment
    let loader: ChatAttachmentLoader
    let isSelected: Bool
    @Binding var zoomed: Bool
    @Environment(\.displayScale) private var displayScale
    let onTap: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    @State private var failed = false
    @State private var reloadTick = 0
    @State private var viewerID = UUID()

    private var spring: Animation? {
        reduceMotion ? nil : .spring(duration: DesignTokens.motionQuick, bounce: 0)
    }

    var body: some View {
        let fullBox = loader.imageBox(attachment.id, variant: .full)
        let thumbBox = loader.imageBox(attachment.id, variant: .thumb)
        let shown = fullBox.image ?? thumbBox.image
        GeometryReader { geometry in
            ZStack {
                if let image = shown {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .scaleEffect(scale)
                        .offset(offset)
                        .frame(width: geometry.size.width, height: geometry.size.height)
                        .contentShape(Rectangle())
                        .accessibilityLabel(attachment.caption ?? "Image, \(attachment.filename)")
                        .onTapGesture(count: 2, perform: toggleZoom)
                        .onTapGesture(perform: onTap)
                        .accessibilityAction(named: Text(scale > 1 ? "Zoom out" : "Zoom in")) { toggleZoom() }
                        .accessibilityAction(named: "Toggle controls") { onTap() }
                } else if !failed {
                    ProgressView().tint(.white)
                }
                if failed {
                    VStack(spacing: 4) {
                        Text(shown == nil ? "Image unavailable" : "Preview only").font(.callout)
                        if !attachment.unavailable {
                            Button {
                                failed = false
                                reloadTick += 1
                            } label: {
                                Text("Try again").frame(minHeight: DesignTokens.targetTouch)
                            }
                        }
                    }
                    .padding(12)
                    .modifier(FloatingChromeShape(shape: RoundedRectangle(cornerRadius: DesignTokens.radiusCard)))
                }
            }
            .frame(width: geometry.size.width, height: geometry.size.height)
            .contentShape(Rectangle())
            .gesture(MagnifyGesture()
                .onChanged { value in
                    guard shown != nil else { return }
                    let next = min(5, max(1, lastScale * value.magnification))
                    scale = next
                    offset = clampedOffset(offset, scale: next, image: shown?.size, in: geometry.size)
                    if isSelected { zoomed = next > 1.01 }
                }
                .onEnded { _ in
                    lastScale = scale
                    if scale <= 1.01 {
                        reset()
                    } else {
                        offset = clampedOffset(offset, scale: scale, image: shown?.size, in: geometry.size)
                        lastOffset = offset
                    }
                })
            .simultaneousGesture(scale > 1.01 ? DragGesture()
                .onChanged { value in
                    let proposed = CGSize(width: lastOffset.width + value.translation.width, height: lastOffset.height + value.translation.height)
                    offset = clampedOffset(proposed, scale: scale, image: shown?.size, in: geometry.size)
                }
                .onEnded { _ in
                    offset = clampedOffset(offset, scale: scale, image: shown?.size, in: geometry.size)
                    lastOffset = offset
                } : nil)
            .onChange(of: geometry.size) { reset() }
            .onChange(of: shown?.size) { reset() }
        }
        .onDisappear { loader.viewing(nil, owner: viewerID) }
        .onChange(of: isSelected ? attachment.id : nil, initial: true) { _, id in
            loader.viewing(id, owner: viewerID)
        }
        .onChange(of: isSelected) { _, active in
            if !active { reset(notifyParent: false) }
        }
        .task(id: "\(attachment.id)#\(fullBox.revision)#\(isSelected)#\(reloadTick)#\(loader.reachable)") {
            guard isSelected else { return }
            failed = false
            await loader.loadImage(attachment, variant: .full, into: fullBox)
            guard !Task.isCancelled else { return }
            if fullBox.image == nil, thumbBox.image == nil,
               loader.cached(attachment.id, variant: .thumb) != nil {
                await loader.loadImage(attachment, variant: .thumb, into: thumbBox, thumbPixels: Int(220 * displayScale))
            }
            if !Task.isCancelled { failed = fullBox.image == nil }
        }
    }

    private func toggleZoom() {
        withAnimation(spring) {
            if scale > 1.01 { reset() }
            else {
                scale = 2.5
                lastScale = scale
                if isSelected { zoomed = true }
            }
        }
    }

    private func clampedOffset(_ proposed: CGSize, scale: CGFloat, image: CGSize?, in container: CGSize) -> CGSize {
        guard scale > 1, container.width > 0, container.height > 0 else { return .zero }
        let fitted: CGSize
        if let image, image.width > 0, image.height > 0 {
            let factor = min(container.width / image.width, container.height / image.height)
            fitted = CGSize(width: image.width * factor, height: image.height * factor)
        } else {
            fitted = container
        }
        return boundedImageOffset(proposed, scale: scale, fitted: fitted, in: container)
    }

    private func reset(notifyParent: Bool = true) {
        scale = 1
        lastScale = 1
        offset = .zero
        lastOffset = .zero
        if notifyParent && isSelected { zoomed = false }
    }
}
