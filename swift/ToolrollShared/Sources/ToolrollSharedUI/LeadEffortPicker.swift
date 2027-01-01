import SwiftUI
import ToolrollShared

public struct LeadEffortPicker: View {
    let model: LeadModel?
    @Binding var effort: String
    let unavailable: Bool

    public init(model: LeadModel?, effort: Binding<String>, unavailable: Bool) {
        self.model = model
        _effort = effort
        self.unavailable = unavailable
    }

    public var body: some View {
        if let levels = model?.efforts, !levels.isEmpty {
            Picker("Effort", selection: $effort) {
                Text("Auto").tag("auto")
                ForEach(levels, id: \.self) { level in
                    Text(LeadModel.label(for: level)).tag(level)
                }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("lead.effort")
        }
        if effort == "persistent" || unavailable {
            Text(effort == "persistent" ? LeadModel.warning : LeadModel.unavailable)
                .font(.footnote).foregroundStyle(DesignTokens.textSecondaryOpaque)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

public struct LeadModelMenu: View, Equatable {
    public nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.current == rhs.current && lhs.warning == rhs.warning && lhs.working == rhs.working &&
            lhs.digest == rhs.digest && lhs.groups == rhs.groups && lhs.failure == rhs.failure && lhs.short == rhs.short &&
            lhs.pending == rhs.pending && lhs.ready == rhs.ready && lhs.needsReload == rhs.needsReload &&
            (lhs.reload == nil) == (rhs.reload == nil) &&
            (lhs.presented == nil) == (rhs.presented == nil) && lhs.mark == rhs.mark
    }

    public typealias Subscription = LeadModelGroup

    @State private var showing = false
    private var open: Binding<Bool> { presented ?? $showing }
    @Environment(\.isEnabled) private var enabled
    let digest: String?
    let groups: [Subscription]
    let current: LeadSelection?
    let warning: Bool
    let working: Bool
    let presented: Binding<Bool>?
    let failure: String?
    let pending: LeadSelection?
    let ready: Bool
    let needsReload: Bool
    let reload: (@MainActor () -> Void)?
    let mark: Image?
    /// Beside the live shelf: the provider's logo and the model's short name.
    let short: Bool
    let pick: (LeadSelection) -> Void
    @Environment(\.dynamicTypeSize) private var size

    /// `presented`: opens as a sheet of its own, which can be opened before the choices are read. `mark`: shown instead of the
    /// name where the row has other controls.
    public init(_ groups: [Subscription], digest: String?, current: LeadSelection?, unavailable: Bool, working: Bool,
                presented: Binding<Bool>? = nil, failure: String? = nil, mark: Image? = nil, short: Bool = false,
                pending: LeadSelection? = nil, ready: Bool = true, needsReload: Bool = false,
                reload: (@MainActor () -> Void)? = nil, pick: @escaping (LeadSelection) -> Void) {
        self.digest = digest
        self.groups = groups
        self.current = current
        warning = unavailable
        self.working = working
        self.presented = presented
        let offline = presented != nil && !ready && reload == nil
        self.failure = failure ?? (offline ? "Offline. Reconnect to reload models." : nil)
        self.pending = pending
        self.ready = ready
        self.needsReload = needsReload
        self.reload = reload
        self.mark = mark
        self.short = short
        self.pick = pick
    }

    fileprivate static func logoLimit(_ size: DynamicTypeSize) -> CGFloat {
        size.isAccessibilitySize ? DesignTokens.space2xl + DesignTokens.spaceXs : .infinity
    }

    private var displayed: LeadSelection? { pending ?? current }

    private var caution: String? {
        displayed?.effort == "persistent" ? LeadModel.warning : warning && pending == nil ? LeadModel.unavailable : nil
    }

    private var value: String {
        if short, displayed?.model.isEmpty != false { return readStatus ?? "No model selected" }
        return name + (effort.map { ", " + $0 } ?? "")
    }

    private var spokenValue: String {
        if let failure, short { return value + ". " + failure }
        return pending == nil ? value : "Saving " + value
    }

    private var readStatus: String? {
        if failure != nil { return "Unavailable" }
        if presented != nil && current == nil && digest == nil && groups.isEmpty { return "Loading…" }
        return nil
    }

    private var effort: String? {
        guard let current = displayed, name != "Choose model" else { return nil }
        return LeadModel.label(for: current.effort)
    }

    private var name: String {
        guard let current = displayed else { return presented == nil ? "Lead model" : "Model & effort" }
        let group = groups.first { $0.provider == current.provider }
        let options = group?.options ?? []
        let label = options.firstIndex { $0.value == current.model }.map { LeadModel.titles(options)[$0] } ?? current.model
        let name = current.model == "default" ? "\(group?.label ?? current.provider) default" : label
        return name.isEmpty ? "Choose model" : name
    }

    @Environment(\.toolrollThemeColors) private var colors
    @ViewBuilder private var chip: some View {
        if short { shortChip } else if let mark {
            HStack(spacing: 3) {
                if caution != nil {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.caption2)
                        .accessibilityHidden(true)
                }
                mark.resizable().scaledToFit().frame(width: 18, height: 18).accessibilityHidden(true)
            }
            .foregroundStyle(DesignTokens.textPrimary)
            .frame(width: 34, height: 34)
            .background(colors.surfaceRaised, in: Circle())
            .frame(minWidth: homeTarget, minHeight: homeTarget)
            .contentShape(Circle())
            .homeControlSize("Lead model: " + value)
        } else { wholeChip }
    }

    @Environment(\.shelfCompactPill) private var compactPill

    private var shortName: String {
        guard let choice = displayed, !choice.model.isEmpty else { return readStatus ?? "No model" }
        return pending == nil ? LeadModel.short(name) : "Saving"
    }

    @ViewBuilder
    private var shortChip: some View {
        if compactPill {
            HStack(spacing: DesignTokens.spaceSm) {
                if pending == nil && (failure != nil || caution != nil) {
                    Image(systemName: "exclamationmark.triangle").font(DesignTokens.typeFootnote).accessibilityHidden(true)
                }
                if let choice = displayed, !choice.model.isEmpty, !choice.provider.isEmpty {
                    CrewFace(id: choice.provider, size: DesignTokens.spaceLg, maximum: Self.logoLimit(size))
                        .layoutPriority(1)
                }
                Text(verbatim: shortName).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.up.chevron.down")
                    .font(DesignTokens.typeCaption.weight(.semibold))
                    .foregroundStyle(DesignTokens.textSecondaryOpaque)
                    .accessibilityHidden(true)
            }
            .font(DesignTokens.typeCallout.weight(.medium))
            .foregroundStyle(DesignTokens.textPrimary)
            .padding(.horizontal, DesignTokens.spaceMd)
            .frame(height: DesignTokens.space3xl)
            .shelfPillSurface()
            .contentShape(Capsule())
            .accessibilityShowsLargeContentViewer { Text(verbatim: spokenValue) }
        } else {
            HStack(spacing: DesignTokens.spaceXs + 2) {
                if pending == nil && (failure != nil || caution != nil) {
                    Image(systemName: "exclamationmark.triangle").accessibilityHidden(true)
                }
                if let choice = displayed, !choice.model.isEmpty, !choice.provider.isEmpty {
                    CrewFace(id: choice.provider, size: DesignTokens.spaceLg, maximum: Self.logoLimit(size))
                        .layoutPriority(1)
                }
                ViewThatFits(in: .horizontal) {
                    Text(verbatim: shortName).fixedSize()
                    Text("Model").fixedSize()
                    Image(systemName: "chevron.down").accessibilityHidden(true)
                }
            }
            .font(DesignTokens.typeFootnote.weight(.medium))
            .foregroundStyle(DesignTokens.textPrimary)
            .padding(.horizontal, DesignTokens.spaceSm)
            .padding(.vertical, size.isAccessibilitySize ? DesignTokens.spaceSm : 0)
            .frame(maxWidth: .infinity, minHeight: shelfTarget, maxHeight: .infinity)
            .shelfSurface()
            .contentShape(Rectangle())
            .accessibilityShowsLargeContentViewer { Text(verbatim: spokenValue) }
        }
    }

    #if os(iOS)
    private let shelfTarget = DesignTokens.targetTouch
    #else
    private let shelfTarget: CGFloat = 40
    #endif

    private var wholeChip: some View {
        HStack(spacing: DesignTokens.spaceXs + 2) {
            if caution != nil { Image(systemName: "exclamationmark.triangle").accessibilityHidden(true) }
            if let current = displayed, !current.provider.isEmpty {
                CrewFace(id: current.provider, size: DesignTokens.spaceLg, maximum: Self.logoLimit(size))
            }
            #if os(iOS)
            if size.isAccessibilitySize {
                Text(verbatim: value).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            } else {
                HStack(spacing: 4) {
                    Text(verbatim: name).lineLimit(1)
                    if let effort {
                        Text(verbatim: effort)
                            .foregroundStyle(DesignTokens.textSecondaryOpaque)
                            .lineLimit(1)
                            .layoutPriority(1)
                    }
                }
            }
            #else
            HStack(spacing: 5) {
                Text(verbatim: name)
                    .foregroundStyle(DesignTokens.textPrimary)
                    .lineLimit(size.isAccessibilitySize ? 2 : 1, reservesSpace: true)
                if let effort {
                    Text(verbatim: effort)
                        .foregroundStyle(DesignTokens.textSecondaryOpaque)
                        .lineLimit(1)
                }
            }
            #endif
        }
        .font(DesignTokens.typeCallout.weight(.medium))
        .padding(.horizontal, DesignTokens.spaceSm)
        .frame(minHeight: homeTarget)
        #if os(iOS)
        .background(DesignTokens.surfaceRaised, in: Capsule())
        #else
        .background(open.wrappedValue ? DesignTokens.surfaceRaised : Color.clear, in: Capsule())
        #endif
        .contentShape(Capsule())
        .accessibilityShowsLargeContentViewer { Text("Lead model: " + value) }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            Button {
                if !short || failure == nil { reload?() }
                open.wrappedValue = true
            } label: { chip }
            .buttonStyle(.plain)
            #if os(macOS)
            .frame(minHeight: homeTarget)
            #endif
            .disabled(pending != nil || (presented == nil && groups.isEmpty && current == nil))
            .accessibilityLabel("Lead model")
            .accessibilityValue(spokenValue)
            .accessibilityIdentifier("lead.model")
            .accessibilityHint(short ? caution ?? "" : failure ?? caution ?? "")
            .padding(.bottom, short && !compactPill ? 2 : 0)
            #if os(iOS)
            .sheet(isPresented: open) { panel.presentationDragIndicator(.visible) }
            #else
            .popover(isPresented: open, attachmentAnchor: .rect(.bounds), arrowEdge: compactPill ? .top : .bottom) { panel }
            #endif
            if working && !noteInPanel { note }
        }
    }

    private var panel: some View {
        LeadChoices(menu: self, enabled: enabled && ready && pending == nil) { open.wrappedValue = false }
    }

    fileprivate var noteInPanel: Bool { short || mark != nil }

    fileprivate var note: some View {
        Text("Changes apply to the next reply.").font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondaryOpaque)
    }
}

private struct LeadChoices: View {
    typealias D = DesignTokens
    let menu: LeadModelMenu
    let enabled: Bool
    let close: () -> Void
    @State private var expanded = false
    @State private var choosingEffort = false
    @State private var fellBack: LeadSelection?
    @State private var highlighted: String?
    @Environment(\.dynamicTypeSize) private var size
    @ScaledMetric(relativeTo: .body) private var markSize = DesignTokens.spaceXl

    #if os(iOS)
    // A floating sheet scales its content down, including the touch targets.
    private let rowTarget = D.targetTouch + D.spaceXs
    #else
    private let rowTarget = D.space3xl
    #endif

    #if os(macOS)
    private static let rowGap: CGFloat = 0
    private static let edge = D.spaceXs
    private static let rowFont = D.typeBody
    #else
    private static let rowGap: CGFloat = 2
    private static let edge = D.spaceLg
    private static let rowFont = D.typeCallout
    #endif

    private var current: LeadSelection? { menu.pending ?? menu.current }
    private var rowPadding: CGFloat { size.isAccessibilitySize ? D.spaceSm : 0 }
    private var hasChoices: Bool { !menu.groups.isEmpty || current?.model.isEmpty == false }
    private var warning: String? {
        if current?.effort == "persistent" { return LeadModel.warning }
        if (menu.pending == nil && menu.warning) || (fellBack != nil && fellBack == current) { return LeadModel.unavailable }
        return nil
    }

    private var chosenModel: LeadModel? {
        guard let current else { return nil }
        let group = menu.groups.first { $0.provider == current.provider }
        return group?.options.first { $0.value == current.model }
    }

    private var levels: [String] {
        (chosenModel?.efforts ?? []).filter { $0 != "auto" }
    }

    private var extraRows: Int {
        let note = menu.working && menu.noteInPanel ? 1 : 0
        let missing = current?.model.isEmpty == false && chosenModel == nil ? 1 : 0
        return note + missing + (menu.failure == nil ? 0 : 1) + (warning != nil || choosingEffort ? 2 : 0)
    }

    private var height: CGFloat {
        let list = LeadModelList(menu.groups, current: menu.current, pending: menu.pending, expanded: expanded)
        let count = choosingEffort ? levels.count + 1 : list.rows.count + (list.more ? 1 : 0)
        #if os(iOS)
        let header = 2 * rowTarget + D.spaceSm + 2 * D.spaceMd
        #else
        let header = CGFloat(menu.short ? 2 : 1) * (rowTarget + Self.rowGap)
        #endif
        return CGFloat(max(3, count + extraRows)) * (rowTarget + Self.rowGap) + header + D.space4xl + Self.edge
    }

    var body: some View {
        VStack(spacing: 0) {
            // Every line starts at the same place; only a row's fill reaches past it.
            Group {
                #if os(iOS)
                phoneHeader
                Divider().padding(.vertical, D.spaceMd)
                #else
                header
                Divider().opacity(0.6).padding(.bottom, D.spaceXs)
                #endif
            }
            .padding(.horizontal, D.spaceSm)
            GeometryReader { space in
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: Self.rowGap) {
                            if menu.working && menu.noteInPanel { menu.note.padding(.horizontal, D.spaceSm) }
                            if let failure = menu.failure { problem(failure) }
                            choices(height: space.size.height).disabled(!enabled)
                        }
                        .choiceKeys(keys(space.size.height), highlighted: $highlighted)
                        .padding(.bottom, D.spaceXs)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .id(current)
                    .onChange(of: highlighted) { _, key in if let key { proxy.scrollTo(key) } }
                }
            }
        }
        .buttonStyle(.plain)
        .font(D.typeBody)
        .foregroundStyle(D.textPrimary)
        .padding(.horizontal, D.spaceMd - D.spaceSm)
        .padding(.vertical, D.spaceSm)
        #if os(macOS)
        .frame(width: 280, height: min(height, 360))
        #else
        .padding(.top, D.spaceSm)
        .presentationBackground(D.surfaceContent)
        .presentationDetents(size.isAccessibilitySize || expanded ? [.large] : [.height(height), .large])
        #endif
    }

    @ViewBuilder private func problem(_ failure: String) -> some View {
        explanation(failure).accessibilityIdentifier("lead.failure")
        if menu.needsReload || !hasChoices, let reload = menu.reload {
            Button(action: reload) {
                Text("Reload").frame(minHeight: rowTarget).contentShape(Rectangle())
            }
            .padding(.horizontal, D.spaceSm)
            .buttonStyle(ThemeButtonStyle(.secondary, expand: false, floating: true))
            .accessibilityIdentifier("lead.reload")
        } else if menu.needsReload && menu.reload == nil {
            explanation("Offline")
        }
    }

    @ViewBuilder private func choices(height: CGFloat) -> some View {
        if hasChoices {
            if choosingEffort, let current, !levels.isEmpty {
                efforts(current)
            } else {
                models(height: height)
            }
        } else if menu.failure == nil {
            Group {
                if menu.digest == nil { ProgressView("Loading models…") }
                else { Text("No Lead models available.") }
            }
            .padding(.horizontal, D.spaceSm)
        }
    }

    private var effortValue: String? {
        guard let current, !current.model.isEmpty, !levels.isEmpty || warning == nil else { return nil }
        return LeadModel.label(for: current.effort)
    }

    #if os(iOS)
    private var phoneHeader: some View {
        VStack(alignment: .leading, spacing: D.spaceSm) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: D.spaceMd) {
                    phoneHeading.fixedSize()
                    Spacer(minLength: 0)
                    phoneDone
                }
                VStack(alignment: .leading, spacing: D.spaceSm) {
                    phoneDone.frame(maxWidth: .infinity, alignment: .trailing)
                    phoneHeading.fixedSize(horizontal: false, vertical: true)
                }
            }
            if let effortValue {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: D.spaceMd) {
                        effortName.fixedSize()
                        Spacer(minLength: 0)
                        effortPill(effortValue).fixedSize()
                    }
                    VStack(alignment: .leading, spacing: D.spaceXs) {
                        effortName
                        effortPill(effortValue)
                    }
                }
            }
        }
    }

    private var phoneHeading: some View {
        Text(verbatim: "Lead's model").font(D.typeTitle2).accessibilityAddTraits(.isHeader)
    }

    private var phoneDone: some View {
        Button(action: close) { Text("Done").fixedSize().padding(.horizontal, D.spaceXs).frame(minHeight: rowTarget) }
            .buttonStyle(ThemeButtonStyle(.primary, expand: false, floating: true))
            .keyboardShortcut(.cancelAction)
            .accessibilityIdentifier("lead.done")
    }

    private var effortName: some View {
        Text("Effort").font(Self.rowFont).accessibilityHidden(true)
    }

    @ViewBuilder private func effortPill(_ value: String) -> some View {
        if levels.isEmpty {
            Text(verbatim: value).font(Self.rowFont).foregroundStyle(D.textSecondaryOpaque)
                .frame(minHeight: rowTarget)
                .accessibilityLabel("Effort " + value)
        } else {
            Button { choosingEffort.toggle() } label: {
                HStack(spacing: D.spaceSm) {
                    Text(verbatim: value).font(Self.rowFont.weight(.medium))
                        .lineLimit(1).minimumScaleFactor(0.75)
                    Image(systemName: "chevron.up.chevron.down").font(D.typeCaption.weight(.semibold))
                        .foregroundStyle(D.textSecondaryOpaque).accessibilityHidden(true)
                }
                .padding(.horizontal, D.spaceMd)
                .frame(minHeight: rowTarget)
                .background { Capsule().fill(D.surfaceRaised).padding(.vertical, D.spaceXs) }
                .contentShape(Capsule())
            }
            .disabled(!enabled)
            .accessibilityLabel("Effort")
            .accessibilityValue(value)
            .accessibilityIdentifier("lead.effort")
        }
    }
    #endif

    #if os(macOS)
    @ViewBuilder private var header: some View {
        if menu.short {
            VStack(alignment: .leading, spacing: 0) {
                ViewThatFits(in: .horizontal) {
                    HStack {
                        modelHeading.fixedSize()
                        Spacer(minLength: D.spaceSm)
                        done
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        done.frame(maxWidth: .infinity, alignment: .trailing)
                        modelHeading
                    }
                }
                if let effortValue {
                    if size >= .xLarge { Text("Effort").accessibilityHidden(true) }
                    effort(effortValue, inline: size < .xLarge)
                }
            }
        } else if let value = effortValue {
            ViewThatFits(in: .horizontal) {
                if !size.isAccessibilitySize {
                    HStack(spacing: D.spaceSm) {
                        effort(value, inline: true).fixedSize()
                        Spacer(minLength: 0)
                        done
                    }
                }
                VStack(alignment: .leading, spacing: 0) {
                    done.frame(maxWidth: .infinity, alignment: .trailing)
                    Text("Effort").accessibilityHidden(true)
                    effort(value, inline: false)
                }
            }
        } else {
            done.frame(maxWidth: .infinity, alignment: .trailing)
        }
    }

    private var modelHeading: some View {
        Text(verbatim: "Lead's model").font(D.typeHeadline)
            .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
    }

    private var done: some View {
        Button(action: close) {
            Text("Done").fixedSize()
                .frame(minWidth: rowTarget, minHeight: rowTarget, alignment: .trailing)
                .contentShape(Rectangle())
        }
        .keyboardShortcut(.cancelAction)
        .accessibilityIdentifier("lead.done")
    }

    @ViewBuilder private func effort(_ value: String, inline: Bool) -> some View {
        if levels.isEmpty {
            Text(verbatim: inline ? "Effort " + value : value)
                .accessibilityLabel("Effort " + value)
        } else {
            Button { choosingEffort.toggle() } label: {
                HStack(spacing: D.spaceSm) {
                    if inline { Text("Effort").fixedSize() }
                    HStack(spacing: D.spaceXs) {
                        Text(verbatim: value).font(D.typeHeadline)
                            .lineLimit(size >= .xLarge && value.contains(" ") ? 2 : 1)
                            .minimumScaleFactor(0.75)
                            .fixedSize(horizontal: false, vertical: true)
                        Image(systemName: choosingEffort ? "chevron.up" : "chevron.down").font(D.typeHeadline).accessibilityHidden(true)
                    }
                }
                .frame(minHeight: rowTarget, alignment: .leading)
                .contentShape(Rectangle())
            }
            .disabled(!enabled)
            .accessibilityLabel("Effort")
            .accessibilityValue(value)
            .accessibilityIdentifier("lead.effort")
        }
    }
    #endif

    private func list(_ height: CGFloat) -> LeadModelList {
        let logo = min(markSize, LeadModelMenu.logoLimit(size))
        let limit = Int(height / (max(logo + D.spaceSm, rowTarget) + 2 * rowPadding)) - extraRows
        return LeadModelList(menu.groups, current: menu.current, pending: menu.pending, expanded: expanded, limit: limit)
    }

    private static func key(_ row: LeadModelList.Row) -> String { "lead.pick.\(row.provider).\(row.model.value)" }

    /// What the arrow keys go through, top to bottom.
    private func keys(_ height: CGFloat) -> [ChoiceKey] {
        guard enabled, hasChoices else { return [] }
        if choosingEffort, let current, !levels.isEmpty {
            return (["auto"] + levels).map { level in ChoiceKey("lead.effort." + level) { pick(level, from: current) } }
        }
        let list = list(height)
        return list.rows.filter(\.available).map { row in ChoiceKey(Self.key(row)) { pick(row) } }
            + (list.more ? [ChoiceKey("lead.more") { expanded = true }] : [])
    }

    private func pick(_ row: LeadModelList.Row) {
        var choice = current ?? LeadSelection(provider: nil, model: nil, effort: nil)
        choice.select(row.provider, row.model)
        choose(choice)
    }

    private func pick(_ level: String, from selection: LeadSelection) {
        var next = selection
        next.effort = level
        choose(next)
    }

    @ViewBuilder private func models(height: CGFloat) -> some View {
        let list = list(height)
        if let warning { explanation(warning) }
        if list.rows.isEmpty { Text("No Lead models available.").padding(.horizontal, D.spaceSm) }
        ForEach(list.rows) { row in model(row) }
        if list.more {
            LeadChoiceRow(selected: false, highlighted: highlighted == "lead.more", height: rowTarget, padding: rowPadding, spoken: "More models") {
                expanded = true
            } label: {
                HStack(spacing: D.spaceSm) {
                    Text("More models")
                    Spacer()
                    Image(systemName: "chevron.down").font(D.typeHeadline).accessibilityHidden(true)
                }
            }
            .id("lead.more")
            .accessibilityIdentifier("lead.more")
        }
    }

    @ViewBuilder private func model(_ row: LeadModelList.Row) -> some View {
        LeadChoiceRow(selected: row.selected, highlighted: highlighted == Self.key(row), height: rowTarget, padding: rowPadding, spoken: row.spoken) {
            pick(row)
        } label: {
            HStack(spacing: D.spaceSm) {
                CrewFace(id: row.provider, size: D.spaceLg, maximum: LeadModelMenu.logoLimit(size))
                Text(verbatim: row.title)
                    .font(Self.rowFont.weight(row.selected ? .semibold : .regular))
                    .lineLimit(size >= .xLarge ? nil : 1)
                    .truncationMode(.middle)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: D.spaceXs)
                if row.saving {
                    Text("Saving")
                        .font(D.typeFootnote)
                        .foregroundStyle(D.textSecondaryOpaque)
                } else if row.selected {
                    Image(systemName: "checkmark")
                        .font(D.typeFootnote.weight(.semibold))
                        .foregroundStyle(D.tint)
                        .accessibilityHidden(true)
                }
            }
        }
        .accessibilityValue(row.saving ? "Saving" : "")
        .accessibilityAddTraits(row.selected ? .isSelected : [])
        .accessibilityIdentifier(Self.key(row))
        .id(Self.key(row))
        .disabled(!row.available)
        .help(row.title)
        if !row.available { explanation("This model isn’t available here.") }
    }

    private func efforts(_ selection: LeadSelection) -> some View {
        ForEach(["auto"] + levels, id: \.self) { level in
            let isSelected = level == selection.effort
            LeadChoiceRow(selected: isSelected, highlighted: highlighted == "lead.effort." + level, height: rowTarget, padding: rowPadding, spoken: LeadModel.label(for: level)) {
                pick(level, from: selection)
            } label: {
                HStack(spacing: D.spaceSm) {
                    Text(verbatim: LeadModel.label(for: level)).font(D.typeBody.weight(isSelected ? .semibold : .regular))
                    Spacer(minLength: D.spaceXs)
                    if isSelected {
                        Image(systemName: "checkmark")
                            .font(D.typeFootnote.weight(.semibold))
                            .foregroundStyle(D.tint)
                            .accessibilityHidden(true)
                    }
                }
            }
            .accessibilityAddTraits(isSelected ? .isSelected : [])
            .accessibilityIdentifier("lead.effort." + level)
            .id("lead.effort." + level)
            if level == "persistent" { explanation(LeadModel.warning) }
        }
    }

    private func explanation(_ text: String) -> some View {
        Text(verbatim: text).font(D.typeFootnote).foregroundStyle(DesignTokens.textSecondaryOpaque)
            .fixedSize(horizontal: false, vertical: true).padding(.horizontal, D.spaceSm).padding(.bottom, D.spaceSm)
    }

    private func choose(_ choice: LeadSelection) {
        guard enabled else { return }
        let notice = choice.notice(previous: current)
        fellBack = notice != nil && choice.effort == "auto" ? choice : nil
        choosingEffort = false
        if !menu.short && notice == nil { close() }
        menu.pick(choice)
    }
}

private struct LeadChoiceRow<Label: View>: View {
    let selected: Bool
    var highlighted = false
    let height: CGFloat
    let padding: CGFloat
    let spoken: String
    let action: () -> Void
    @ViewBuilder let label: () -> Label

    var body: some View {
        Button(action: action) {
            label()
                .padding(.horizontal, DesignTokens.spaceSm)
                .frame(minHeight: height)
                .choiceFill(selected: selected, highlighted: highlighted)
                .choiceLabel(spoken, height: height, padding: padding)
        }
    }
}

private extension View {
    // The button speaks the choice once. Its logo, disclosure and selection mark are visual only.
    func choiceLabel(_ name: String, height: CGFloat, padding: CGFloat) -> some View {
        frame(minHeight: height)
            .padding(.vertical, padding)
            .contentShape(Rectangle())
            .accessibilityRepresentation { Text(verbatim: name) }
    }
}

public extension View {
    func afterLeadFrame(_ ready: Binding<Bool>) -> some View {
        background {
            if !ready.wrappedValue {
                TimelineView(.animation) { frame in
                    Color.clear.onChange(of: frame.date) { ready.wrappedValue = true }
                }
            }
        }
    }
}
