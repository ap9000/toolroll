import SwiftUI
import ToolrollCore

public struct CommandPaletteView: View {
    @Bindable var store: WorkbenchStore
    @State private var query: String = ""
    @State private var selectedIndex: Int = 0
    @FocusState private var searchFocused: Bool

    public init(store: WorkbenchStore) {
        self.store = store
    }

    private var results: [PaletteItem] {
        CommandPaletteEngine.filter(items: store.paletteItems(), query: query, preferredGroups: store.paletteGroups)
    }

    public var body: some View {
        let results = results
        ZStack {
            Color.black.opacity(0.22)
                .ignoresSafeArea()
                .onTapGesture {
                    store.isCommandPaletteOpen = false
                }

            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 13))
                        .foregroundStyle(ToolrollPalette.muted)

                    TextField("Search actions, tasks and roadmap items…", text: $query)
                        .textFieldStyle(.plain)
                        .font(.system(size: 14))
                        .foregroundStyle(ToolrollPalette.ink)
                        .focused($searchFocused)
                        .onSubmit { executeSelected() }

                    Text("ESC")
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 3))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)

                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 2) {
                            if results.isEmpty {
                                Text("No matches")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .padding(20)
                            } else {
                                ForEach(Array(results.enumerated()), id: \.element.id) { idx, item in
                                    if idx == 0 || item.group != results[idx - 1].group {
                                        Text(item.group.rawValue)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(.primary)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .padding(.horizontal, 10)
                                            .padding(.top, 6)
                                            .accessibilityAddTraits(.isHeader)
                                    }
                                    paletteRow(item, isSelected: idx == selectedIndex)
                                        .id(idx)
                                        .onTapGesture {
                                            Task { [sender = store.sender] in await store.executePaletteAction(item.action, from: sender) }
                                        }
                                }
                            }
                        }
                        .padding(6)
                    }
                    .frame(maxHeight: 340)
                    .onChange(of: selectedIndex) { _, next in
                        proxy.scrollTo(next, anchor: .center)
                    }
                }
            }
            .frame(width: 560)
            .toolrollGlassPanel(cornerRadius: 12)
            .padding(.top, 70)
            .frame(maxHeight: .infinity, alignment: .top)
        }
        .onAppear {
            selectedIndex = 0
            searchFocused = true
        }
        .onChange(of: query) { _, _ in
            selectedIndex = 0
        }
        .onKeyPress(.upArrow) {
            guard !results.isEmpty else { return .ignored }
            selectedIndex = (selectedIndex - 1 + results.count) % results.count
            return .handled
        }
        .onKeyPress(.downArrow) {
            guard !results.isEmpty else { return .ignored }
            selectedIndex = (selectedIndex + 1) % results.count
            return .handled
        }
        .onKeyPress(.escape) {
            store.isCommandPaletteOpen = false
            return .handled
        }
    }

    private func paletteRow(_ item: PaletteItem, isSelected: Bool) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                    .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                if !item.subtitle.isEmpty {
                    Text(item.subtitle)
                        .font(.callout)
                        .foregroundStyle(.primary)
                        .lineLimit(isSelected ? 2 : 1)
                        .help(item.subtitle)
                }
            }

            Spacer()

            if let hint = shortcutHint(for: item) {
                Text(hint)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 3))
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            isSelected ? ToolrollPalette.selection : Color.clear,
            in: RoundedRectangle(cornerRadius: 5, style: .continuous)
        )
        .contentShape(Rectangle())
    }

    private func shortcutHint(for item: PaletteItem) -> String? {
        let command: CommandKey
        switch item.action {
        case .toggleInspector: command = .inspector
        case .toggleRoadmapLayout: command = .sidebar
        case .newRoadmapItem, .filterRoadmap, .turnRoadmapItemIntoTask:
            return store.workspaceMode == .roadmap ? item.shortcutHint : nil
        default: return item.shortcutHint
        }
        let key = store.alternative(command)
        return key.isEmpty ? "⌘\(command.definition.key.uppercased())" : "⌃⌘\(key)"
    }

    private func executeSelected() {
        let results = results
        guard results.indices.contains(selectedIndex) else { return }
        let action = results[selectedIndex].action
        Task { [sender = store.sender] in await store.executePaletteAction(action, from: sender) }
    }
}
