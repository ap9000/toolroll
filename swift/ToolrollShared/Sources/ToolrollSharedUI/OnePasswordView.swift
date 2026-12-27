import SwiftUI
import ToolrollShared

/// 1Password's items, then the fields of one that has several. Only names, and none while the app is in the background.
struct OnePasswordView: View {
    @Bindable var list: OnePasswordList
    let waiting: String
    @Environment(\.scenePhase) private var phase
    @Environment(\.toolrollThemeColors) private var colors
    #if os(macOS)
    @State private var highlighted: String?
    @FocusState private var focus: Place?
    private enum Place { case search, list }
    #endif

    var body: some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            HStack {
                if list.item != nil && !list.busy { back }
                Text(verbatim: title).font(DesignTokens.typeTitle2).lineLimit(1).privacySensitive().accessibilityAddTraits(.isHeader)
            }
            if !list.busy && list.item == nil {
                HStack(spacing: DesignTokens.spaceSm) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                    TextField("Search 1Password", text: $list.search).textFieldStyle(.plain).focused($focus, equals: .search)
                        .onKeyPress(.downArrow) {
                            highlighted = list.matching.first?.id
                            focus = .list
                            return .handled
                        }
                }
                .padding(.horizontal, DesignTokens.spaceSm).frame(height: DesignTokens.targetDesktop)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
            }
            content.frame(maxWidth: .infinity, maxHeight: .infinity)
            HStack { Spacer(); cancel }
        }
        .padding(DesignTokens.spaceLg)
        .frame(width: 400, height: 440)
        .background(colors.surfaceWindow)
        .onChange(of: list.busy, initial: true) { _, busy in if !busy { focus = list.item == nil ? .search : .list } }
        .onChange(of: list.item) { _, _ in highlighted = nil }
        #else
        NavigationStack {
            content
                .navigationTitle(Text(verbatim: title))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { if list.item != nil && !list.busy { back } else { cancel } }
                }
                .modifier(Search(on: !list.busy && list.item == nil, text: $list.search))
                .opacity(phase == .active ? 1 : 0)
                .background(colors.surfaceWindow)
        }
        // A search field added to a bar already on screen can land at the other end of the sheet.
        .id(list.busy || list.item != nil)
        .presentationDetents([.large])
        #endif
    }

    private var title: String { list.item?.name ?? "1Password" }
    private var back: some View {
        Button { list.back() } label: { Label("Back", systemImage: "chevron.backward").labelStyle(.iconOnly) }
            #if os(macOS)
            .buttonStyle(.borderless)
            #endif
    }
    private var cancel: some View { Button("Cancel", role: .cancel) { list.close() }.keyboardShortcut(.cancelAction) }

    @ViewBuilder private var content: some View {
        let matching = list.matching
        if list.busy {
            VStack(spacing: DesignTokens.spaceMd) {
                ProgressView()
                Text(verbatim: waiting).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            .padding(DesignTokens.spaceLg)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .combine)
        } else if list.isEmpty {
            ContentUnavailableView("No items in 1Password", systemImage: "key")
        } else if matching.isEmpty {
            ContentUnavailableView.search(text: list.search).privacySensitive()
        } else {
            rows(matching)
        }
    }

    @ViewBuilder private func rows(_ matching: [DirectChatSecretChoice]) -> some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            problem
            List(matching, id: \.id, selection: $highlighted) { row($0) }
                .listStyle(.plain).scrollContentBackground(.hidden)
                .focused($focus, equals: .list)
                .onKeyPress(.return) {
                    guard let one = matching.first(where: { $0.id == highlighted }) else { return .ignored }
                    list.choose(one)
                    return .handled
                }
        }
        #else
        List {
            Group {
                problem
                ForEach(matching, id: \.id) { row($0) }
            }
            .listRowBackground(Color.clear)
        }
        .listStyle(.plain).scrollContentBackground(.hidden)
        #endif
    }

    @ViewBuilder private var problem: some View {
        if let problem = list.problem {
            Text(verbatim: problem.words).font(.callout).fixedSize(horizontal: false, vertical: true)
                .onAppear { AccessibilityNotification.Announcement(problem.words).post() }
        }
    }

    private func row(_ one: DirectChatSecretChoice) -> some View {
        Button { list.choose(one) } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: one.name).foregroundStyle(DesignTokens.textPrimary)
                if let vault = one.vault { Text(verbatim: vault).font(.footnote).foregroundStyle(.secondary) }
            }
            .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .privacySensitive()
    }
}

#if os(iOS)
/// The search field stands only over the items. A list still loading has nothing to search.
private struct Search: ViewModifier {
    let on: Bool
    @Binding var text: String

    func body(content: Content) -> some View {
        if on {
            content.searchable(text: $text, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search 1Password")
                .autocorrectionDisabled().textInputAutocapitalization(.never)
        } else {
            content
        }
    }
}
#endif
