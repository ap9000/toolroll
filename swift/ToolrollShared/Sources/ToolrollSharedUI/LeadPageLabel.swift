import SwiftUI
import ToolrollShared

public struct LeadPageLabel: View {
    let page: LeadPage
    let onOpen: (() -> Void)?
    let onSelectOption: ((CanvasPageOption) -> Void)?
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.self) private var env
    @State private var headerHovered = false

    private var items: AnyLayout {
        typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 6))
    }

    private var isInteractive: Bool { onOpen != nil || onSelectOption != nil }
    private var hasOptions: Bool { !(page.options ?? []).isEmpty }
    private var isWorkflow: Bool { page.slug == nil }

    private var accent: Color {
        env.colorScheme == .dark && env.toolrollButtonAccent == DesignTokens.tintAction
            ? ToolrollColor.mix(DesignTokens.tintAction, .white, 0.5, in: env)
            : env.toolrollButtonAccent
    }

    private var kindIcon: String {
        if isWorkflow { return "arrow.triangle.branch" }
        if hasOptions { return "square.grid.2x2" }
        return "doc.text"
    }

    public init(_ page: LeadPage, onOpen: (() -> Void)? = nil, onSelectOption: ((CanvasPageOption) -> Void)? = nil) {
        self.page = page
        self.onOpen = onOpen
        self.onSelectOption = onSelectOption
    }

    public var body: some View {
        Group {
            if page.latest == true {
                latestCard
            } else {
                compactRow
            }
        }
        .frame(maxWidth: .infinity, minHeight: page.latest == true ? 56 : 44, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var compactRow: some View {
        let content = HStack(spacing: DesignTokens.spaceSm) {
            Image(systemName: kindIcon)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(width: 22, height: 22)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .accessibilityHidden(true)
            Text(verbatim: page.title ?? "Page")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.primary)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            Spacer(minLength: DesignTokens.spaceXs)
            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, DesignTokens.spaceMd)
        .padding(.vertical, DesignTokens.spaceSm)
        .background(
            RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                .fill(headerHovered ? Color.primary.opacity(0.05) : Color.clear)
        )
        .contentShape(Rectangle())
        return Group {
            if let onOpen {
                Button(action: onOpen) { content }
                    .buttonStyle(.plain)
                    #if os(macOS)
                    .onHover { headerHovered = $0 }
                    #endif
            } else {
                content.accessibilityElement(children: .combine)
            }
        }
    }

    private var latestCard: some View {
        let card = VStack(alignment: .leading, spacing: hasOptions ? 10 : 4) {
            headerSection
            if let options = page.options, !options.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(options) { option in
                        LeadPageOptionRow(
                            option: option,
                            chosen: option.key == page.chosenOption,
                            accent: accent,
                            interactive: isInteractive,
                            onSelect: isInteractive ? {
                                if let onSelectOption { onSelectOption(option) }
                                else { onOpen?() }
                            } : nil
                        )
                    }
                }
            }
        }
        .padding(.vertical, 12)
        .padding(.horizontal, 14)
        // Standalone workflow buttons supply their own surface. Page rows share one with Undo.
        .background(
            RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                .fill(page.slug == nil ? colors.surfaceField : Color.clear)
        )
        .overlay {
            if page.slug == nil {
                RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                    .strokeBorder(Color.primary.opacity(0.09), lineWidth: 1)
            }
        }
        return Group {
            if isInteractive {
                card
            } else {
                card.accessibilityElement(children: .combine)
            }
        }
    }

    @ViewBuilder private var headerSection: some View {
        let headerContent = HStack(alignment: .top, spacing: 10) {
            Image(systemName: kindIcon)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(hasOptions && page.chosenOption == nil ? accent : .secondary)
                .frame(width: 28, height: 28)
                .background(
                    (hasOptions && page.chosenOption == nil ? accent.opacity(0.14) : Color.primary.opacity(0.07)),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: page.title ?? "Page")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    .multilineTextAlignment(.leading)
                items {
                    if let action = page.action, !action.isEmpty {
                        Text(verbatim: action).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    }
                    Text(verbatim: (typeSize.isAccessibilitySize ? "" : "· ") + (page.actor ?? "Lead"))
                    if let stamp = page.at, let time = try? Date(stamp, strategy: .iso8601.time(includingFractionalSeconds: true)) {
                        Text(time, style: .time)
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }

            Spacer(minLength: 6)

            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(headerHovered ? .primary : .tertiary)
                .padding(.top, 6)
                .accessibilityHidden(true)
        }
        .contentShape(Rectangle())

        if let onOpen {
            Button(action: onOpen) { headerContent }
                .buttonStyle(.plain)
                #if os(macOS)
                .onHover { headerHovered = $0 }
                #endif
        } else {
            headerContent
        }
    }
}

private struct LeadPageOptionRow: View {
    let option: CanvasPageOption
    let chosen: Bool
    let accent: Color
    let interactive: Bool
    let onSelect: (() -> Void)?
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var hovered = false

    private var recommended: Bool { option.isRecommended }

    private var rowFill: Color {
        if chosen { return accent.opacity(hovered ? 0.16 : 0.11) }
        #if os(macOS)
        let base = colors.surfaceWindow
        #else
        let base = colors.surfaceCell
        #endif
        return hovered ? ToolrollColor.overlayHover(over: base) : base
    }

    private var borderColor: Color {
        if chosen { return accent.opacity(0.55) }
        if hovered { return Color.primary.opacity(0.22) }
        if recommended { return DesignTokens.statusDone.opacity(0.36) }
        return Color.primary.opacity(0.09)
    }

    private var badgeFill: Color {
        if chosen { return DesignTokens.tintAction }
        if recommended { return DesignTokens.statusDone.opacity(0.16) }
        return Color.primary.opacity(0.08)
    }

    private var badgeInk: Color {
        if chosen { return DesignTokens.statusOnFill }
        if recommended { return DesignTokens.textDone }
        return .primary
    }

    var body: some View {
        let content = HStack(alignment: .center, spacing: 10) {
            Text(verbatim: option.key)
                .font(.caption.weight(.bold))
                .monospaced()
                .foregroundStyle(badgeInk)
                .frame(width: 24, height: 24)
                .background(badgeFill, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(verbatim: option.displayTitle)
                        .font(.subheadline.weight(chosen || recommended ? .semibold : .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                        .multilineTextAlignment(.leading)
                    if recommended {
                        Text("Recommended")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(DesignTokens.textDone)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(DesignTokens.statusDone.opacity(0.14), in: Capsule())
                            .fixedSize()
                    }
                }
                if let preview = option.preview, !preview.isEmpty {
                    Text(verbatim: preview)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                        .multilineTextAlignment(.leading)
                }
            }
            .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 6)

            Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                .font(.system(size: 16, weight: chosen ? .semibold : .regular))
                .foregroundStyle(chosen ? accent : (hovered ? Color.primary.opacity(0.45) : Color.primary.opacity(0.22)))
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
        .background(rowFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(borderColor, lineWidth: chosen ? 1.25 : 1)
        )
        .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

        if interactive, let onSelect {
            Button(action: onSelect) { content }
                .buttonStyle(.plain)
                #if os(macOS)
                .onHover { hovered = $0 }
                #endif
                .accessibilityLabel(Text(verbatim: "Option \(option.key): \(option.displayTitle)\(recommended ? ", Recommended" : "")\(chosen ? ", Chosen" : "")"))
                .accessibilityAddTraits(chosen ? .isSelected : [])
        } else {
            content
        }
    }
}

private extension ToolrollColor {
    static func overlayHover(over base: Color) -> Color {
        base.opacity(0.86)
    }
}

/// Interactive option selector for Canvas decision cards and split panes, showing keycap, title, recommendation and chosen state.
public struct CanvasOptionButtons: View {
    let options: [CanvasPageOption]
    let selectedKey: String?
    let chosenKey: String?
    let disabled: Bool
    let select: (String) -> Void
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.self) private var env

    private var accent: Color {
        env.colorScheme == .dark && env.toolrollButtonAccent == DesignTokens.tintAction
            ? ToolrollColor.mix(DesignTokens.tintAction, .white, 0.5, in: env)
            : env.toolrollButtonAccent
    }

    public init(options: [CanvasPageOption], selectedKey: String?, chosenKey: String?, disabled: Bool = false, select: @escaping (String) -> Void) {
        self.options = options
        self.selectedKey = selectedKey
        self.chosenKey = chosenKey
        self.disabled = disabled
        self.select = select
    }

    @ViewBuilder public var body: some View {
        if options.count >= 2 {
            if options.count > 5 || typeSize.isAccessibilitySize {
                Picker("Option", selection: Binding(
                    get: { selectedKey ?? "" },
                    set: { select($0) }
                )) {
                    ForEach(options) { option in
                        let suffix = (option.isRecommended ? " · Recommended" : "") + (option.key == chosenKey ? " ✓" : "")
                        Text(verbatim: "\(option.key) · \(option.displayTitle)\(suffix)").tag(option.key)
                    }
                }
                .labelsHidden()
                .pickerStyle(.menu)
                .disabled(disabled)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(options) { option in
                            CanvasOptionChip(
                                option: option,
                                selected: option.key == selectedKey,
                                chosen: option.key == chosenKey,
                                accent: accent
                            ) {
                                select(option.key)
                            }
                            .disabled(disabled)
                        }
                    }
                    .padding(.vertical, 1)
                }
            }
        }
    }
}

private struct CanvasOptionChip: View {
    let option: CanvasPageOption
    let selected: Bool
    let chosen: Bool
    let accent: Color
    let action: () -> Void
    @Environment(\.toolrollThemeColors) private var colors
    @State private var hovered = false

    private var recommended: Bool { option.isRecommended }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(verbatim: option.key)
                    .font(.caption2.weight(.bold))
                    .monospaced()
                    .foregroundStyle(selected ? DesignTokens.statusOnFill : (recommended ? DesignTokens.textDone : .primary))
                    .frame(width: 20, height: 20)
                    .background(
                        selected ? DesignTokens.tintAction : (recommended ? DesignTokens.statusDone.opacity(0.16) : Color.primary.opacity(0.08)),
                        in: RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                    )
                Text(verbatim: option.displayTitle)
                    .font(.footnote.weight(selected ? .semibold : .medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                if recommended {
                    Text("Recommended")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(DesignTokens.textDone)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(DesignTokens.statusDone.opacity(0.14), in: Capsule())
                        .fixedSize()
                }
                if chosen {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(accent)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            #if os(iOS)
            .frame(minHeight: DesignTokens.targetTouch)
            #else
            .frame(minHeight: 32)
            #endif
            .background(
                selected ? accent.opacity(0.12) : (hovered ? Color.primary.opacity(0.06) : colors.surfaceCell),
                in: RoundedRectangle(cornerRadius: 9, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(
                        selected ? accent.opacity(0.55) : (recommended ? DesignTokens.statusDone.opacity(0.35) : Color.primary.opacity(hovered ? 0.2 : 0.1)),
                        lineWidth: selected ? 1.25 : 1
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        #if os(macOS)
        .onHover { hovered = $0 }
        #endif
        .accessibilityLabel(Text(verbatim: "Option \(option.key) \(option.displayTitle)\(recommended ? ", Recommended" : "")\(chosen ? ", Chosen" : "")"))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

public struct LeadPageWindow: Sendable {
    public var cards: [LeadPage] = []
    fileprivate var read: Set<Int> = []
    fileprivate var visible: Set<Int> = []

    public func requested(_ refs: [LeadPageRef]) -> [LeadPageRef] {
        if refs.count <= 48 { return refs }
        return Array(refs.filter { visible.contains($0.id) }.suffix(48))
    }
    public var failed = false
    public var canEdit = false
    public var revision = 0
    public init() {}

    @MainActor public static func load(_ refs: [LeadPageRef], into window: Binding<Self>,
        disconnected: (Error) -> Bool = { _ in false },
        fetch: ([Int]) async throws -> LeadPageBatch) async {
        let ids = refs.map(\.id)
        guard !ids.isEmpty else { return }
        do {
            await Task.yield()
            try Task.checkCancellation()
            let batch = try await fetch(ids)
            try Task.checkCancellation()
            window.wrappedValue.cards = batch.cards
            window.wrappedValue.read = Set(ids)
            window.wrappedValue.failed = false
            window.wrappedValue.canEdit = batch.canEdit == true
        } catch {
            guard !Task.isCancelled else { return }
            window.wrappedValue.failed = true
            window.wrappedValue.canEdit = false
            if !(error is URLError) && !disconnected(error) { window.wrappedValue.cards = [] }
        }
    }
}

public struct LeadPageRows<Row: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let refs: [LeadPageRef]
    @Binding var window: LeadPageWindow
    let row: (LeadPage) -> Row
    let inactive: Bool
    let undo: (@MainActor (LeadPage) async throws -> Void)?
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.self) private var env
    @State private var pending: Int?
    @State private var failure: String?
    @State private var expanded = false

    public init(_ refs: [LeadPageRef], window: Binding<LeadPageWindow>, inactive: Bool = false,
                undo: (@MainActor (LeadPage) async throws -> Void)? = nil, @ViewBuilder row: @escaping (LeadPage) -> Row) {
        self.refs = refs
        _window = window
        self.row = row
        self.inactive = inactive
        self.undo = undo
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(refs.prefix(expanded ? refs.count : 3)) { ref in
                let page = window.cards.first { $0.id == ref.id }
                Group {
                    if page?.deleted == true { Text("This page was deleted.").foregroundStyle(.secondary) }
                    else if let page, page.slug != nil, page.project != nil {
                        let hasFooter = page.undone == true || (undo != nil && window.canEdit && page.undoFields != nil)
                        if page.latest == true {
                            VStack(alignment: .leading, spacing: 0) {
                                row(page)
                                if hasFooter {
                                    Divider()
                                        .overlay(DesignTokens.separator.opacity(0.5))
                                        .padding(.horizontal, 14)
                                    HStack(spacing: 8) {
                                        Spacer(minLength: 0)
                                        undoControl(for: page)
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 2)
                                }
                            }
                            .font(.subheadline).fixedSize(horizontal: false, vertical: true)
                            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                                    .strokeBorder(Color.primary.opacity(0.09), lineWidth: 1)
                            }
                        } else {
                            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
                            layout {
                                row(page)
                                if hasFooter {
                                    undoControl(for: page)
                                        .padding(.horizontal, 10)
                                }
                            }
                            .font(.subheadline).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    else if window.failed || page != nil { Button("Retry page") { window.revision += 1 } }
                    else if window.read.contains(ref.id) { Text("Page unavailable").foregroundStyle(.secondary) }
                    else { Color.clear.accessibilityHidden(true) }
                }.frame(maxWidth: .infinity, minHeight: !ref.latest ? 44 : ref.options ? 96 : 72, alignment: .leading)
                .onAppear { window.visible.insert(ref.id) }
                .onDisappear { window.visible.remove(ref.id) }
            }
            if !expanded, refs.count > 3 {
                Button("\(refs.count - 3) more") { expanded = true }.frame(minHeight: 44)
            }
        }
        .alert(Text(verbatim: failure ?? ""), isPresented: Binding(
            get: { failure != nil }, set: { if !$0 { failure = nil } }
        )) { Button("OK", role: .cancel) {} }
    }

    @ViewBuilder
    private func undoControl(for page: LeadPage) -> some View {
        if page.undone == true {
            Text("Undone")
                .font(.footnote.weight(.medium))
                .foregroundStyle(DesignTokens.textSecondaryOpaque)
                .fixedSize()
                .frame(minHeight: 36)
        } else if let undo, window.canEdit, page.undoFields != nil {
            Button {
                pending = page.id
                Task { @MainActor in
                    defer { pending = nil; window.revision += 1 }
                    do {
                        try await undo(page)
                        if let i = window.cards.firstIndex(where: { $0.id == page.id && $0.undo == page.undo }) {
                            window.cards[i].undone = true
                        }
                    } catch is CanvasPageConflict {
                        failure = "This part of the page has changed since the Lead edited it."
                    } catch { failure = "Couldn’t undo this edit. Try again." }
                }
            } label: {
                Label("Undo", systemImage: "arrow.uturn.backward")
                    .labelStyle(.titleAndIcon)
                    .font(.footnote.weight(.semibold))
                    .fixedSize()
                    .foregroundStyle(DesignTokens.textSecondaryOpaque)
                    .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(inactive || pending != nil)
            .accessibilityIdentifier("lead.undo.\(page.id)")
        }
    }
}
