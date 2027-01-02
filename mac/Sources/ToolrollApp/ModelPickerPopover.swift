import SwiftUI
import ToolrollCore
import struct ToolrollShared.LeadModel

extension ModelRoleSummary {
    var isPrimaryRole: Bool { ["plan", "build", "review"].contains(key) }

    func pickerChoices(gemini: [DirectChatModelOption]) -> [ModelChoice] {
        choices.compactMap { group in
            if !group.models.isEmpty { return group }
            guard group.provider == "antigravity", key == "build" || key.hasPrefix("build-") || key == "repair" else { return nil }
            let models = gemini.filter { $0.provider == .gemini }.map { ModelOption(value: $0.modelId, label: $0.label) }
            return models.isEmpty ? nil : ModelChoice(provider: group.provider, label: group.label, models: models)
        }
    }

    var selectedName: String {
        guard let providerID, let choice = choices.first(where: { $0.provider == providerID }) else { return LeadModel.shortName(words) }
        if let index = choice.models.firstIndex(where: { $0.formValue(forProvider: providerID) == current }) {
            return choice.titles(showPrices: false)[index]
        }
        let prefix = choice.label + " · "
        return LeadModel.shortName(words.hasPrefix(prefix) ? String(words.dropFirst(prefix.count)) : words)
    }

    var actionTitle: String {
        switch key {
        case "plan": "Planning"
        case "build": "Building"
        case "review": "Review"
        default: label
        }
    }

    var providerID: String? {
        if let split = current.firstIndex(of: "|") { return String(current[..<split]) }
        return choices.first { $0.models.contains { $0.value == current } }?.provider
    }
}

extension WorkbenchStore {
    func modelChoices(for key: String, taskId: String?) -> [ModelChoice] {
        let role = modelsRead.roles.first { $0.key == (key == "all" ? "build" : key) }
        if let taskId, let choices = taskStepsForPicker(taskId)?.agentChoices {
            let groups = Dictionary(grouping: choices.forRole(key), by: \.provider)
            return groups.keys.sorted().map { id in
                let provider = AgentChatProvider(rawValue: id)
                let options = role?.choices.first { $0.provider == id }?.models ?? []
                let models = (groups[id] ?? []).map { item in
                    let match = options.first { $0.formValue(forProvider: id) == item.formValue }
                    return ModelOption(value: item.formValue, label: match?.label ?? provider.label(for: item.model), name: match?.name)
                }
                return ModelChoice(provider: id, label: agentName(for: provider), models: models)
            }
        }

        let signedIn = agentsRead.agents.contains { $0.id == "antigravity" && ($0.ready || $0.state == "signed-in") }
        var list = role?.pickerChoices(gemini: signedIn ? directChatModels(for: .gemini) : []) ?? []
        guard !activeProfile.isDemo else { return list }
        if isLocalSession {
            for id in ["claude", "codex"] where !list.contains(where: { $0.provider == id }) {
                let provider = AgentChatProvider(rawValue: id)
                var options = id == "codex" ? Self.loadLocalCodexModels() : []
                if options.isEmpty {
                    options = directChatModels(for: provider).map { ModelOption(value: $0.modelId, label: $0.label) }
                }
                list.append(ModelChoice(provider: id, label: agentName(for: provider), models: options))
            }
        }
        return list.filter { !$0.models.isEmpty && agentsRead.offersBuild(provider: $0.provider, roleKey: key) }
    }

    private static func loadLocalCodexModels() -> [ModelOption] {
        let path = (NSHomeDirectory() as NSString).appendingPathComponent(".codex/models_cache.json")
        guard let data = FileManager.default.contents(atPath: path),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let models = raw["models"] as? [[String: Any]]
        else { return [] }
        return models.compactMap { item -> ModelOption? in
            guard let slug = (item["slug"] as? String) ?? (item["id"] as? String), !slug.isEmpty else { return nil }
            let name = (item["display_name"] as? String) ?? (item["name"] as? String) ?? slug
            return ModelOption(value: slug, label: name)
        }
    }

}

struct ChatModelMenu: View {
    @Bindable var store: WorkbenchStore
    var thread: AgentChatThread?

    var body: some View {
        let selected = thread?.pickerChoice ?? store.defaultChatProvider
        let label = store.directChatModelLabel(provider: selected, modelId: thread?.modelId ?? store.defaultChatModelId)
        Menu {
            ForEach(store.agentsRead.chatOffers) { offer in
                let provider = offer.provider
                Menu(offer.title) {
                    if !offer.ready || store.directChatModels(for: provider).isEmpty {
                        Button {
                            store.showSettings(.agents)
                        } label: {
                            ModelMenuLabel(provider: provider.id, title: "Set up \(offer.label)…")
                        }
                    }
                    if offer.ready {
                        ForEach(store.directChatModels(for: provider)) { option in
                            Button {
                                if let thread {
                                    store.updateChatThreadModel(threadId: thread.id, provider: provider, modelId: option.modelId)
                                } else {
                                    store.setDefaultChatModel(provider: provider, modelId: option.modelId)
                                }
                            } label: {
                                ModelMenuLabel(provider: provider.id, title: option.menuTitle)
                            }
                        }
                    }
                }
            }
            if !store.activeProfile.isDemo { Button("Add a provider…") { store.addProvider() } }
        } label: {
            ModelMenuLabel(provider: selected.id, title: label)
                .labelStyle(.titleAndIcon)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .menuStyle(.borderlessButton)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: 190)
        .accessibilityLabel("Chat model")
        .accessibilityValue(label)
        .help(label)
    }
}

struct ModelRoleMenu: View {
    @Bindable var store: WorkbenchStore
    let role: ModelRoleSummary
    let taskId: String?
    var showPrices = false
    var onSuccess: () -> Void = {}
    let search: () -> Void

    private var taskModel: TaskStepModel? {
        taskId.flatMap { store.taskStepsForPicker($0)?.models?.first { $0.phase == role.key } }
    }

    var body: some View {
        let provider = taskModel?.provider ?? role.providerID
        let name = taskModel.map { task in
            if let group = role.choices.first(where: { $0.provider == task.provider }),
               let index = group.models.firstIndex(where: { $0.value == task.model || $0.value == task.provider + "|" + task.model }) {
                return group.titles(showPrices: false)[index]
            }
            return AgentChatProvider(rawValue: task.provider).label(for: task.model)
        } ?? role.selectedName
        HStack {
            Text(role.actionTitle)
            Spacer(minLength: 8)
            Menu {
                ForEach(store.modelChoices(for: role.key, taskId: taskId)) { choice in
                    Menu(choice.provider == "antigravity" ? "Gemini (Antigravity)" : choice.label) {
                        let titles = choice.titles(showPrices: showPrices)
                        ForEach(Array(choice.models.enumerated()), id: \.element.value) { index, option in
                            let title = titles[index]
                            Button {
                                let value = option.formValue(forProvider: choice.provider)
                                Task { [sender = store.sender] in
                                    if let taskId {
                                        await store.setTaskModel(taskId: taskId, roleKey: role.key, value: value, label: title, from: sender)
                                    } else {
                                        await store.selectModel(value: value, label: title, forRoleKey: role.key, from: sender)
                                    }
                                    if store.modelPasswordPrompt == nil && store.modelChangeError == nil { onSuccess() }
                                }
                            } label: {
                                ModelMenuLabel(provider: choice.provider, title: title)
                            }
                        }
                    }
                }
                Divider()
                Button("Search models…", action: search)
                if !store.activeProfile.isDemo { Button("Add a provider…") { onSuccess(); store.addProvider() } }
            } label: {
                HStack(spacing: 6) {
                    if let provider { ProviderBrandGlyph(provider: provider, size: 20) }
                    Text(name.isEmpty ? "Choose model" : name).lineLimit(1).truncationMode(.middle)
                }
            }
            .menuStyle(.borderlessButton)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 260, alignment: .trailing)
            .disabled((taskId == nil && !store.modelsRead.canChange) || store.modelPasswordPrompt != nil)
            .accessibilityLabel(role.actionTitle)
            .accessibilityValue(name)
            .help(name)
        }
    }
}

struct ModelChangeFeedback: View {
    @Bindable var store: WorkbenchStore
    var onSuccess: () -> Void = {}
    @State private var password = ""

    var body: some View {
        if let error = store.modelChangeError {
            Label(error, systemImage: "xmark.circle.fill").foregroundStyle(.red)
                .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        if let prompt = store.modelPasswordPrompt {
            VStack(alignment: .leading) {
                Text(prompt)
                HStack {
                    SecureField("Password", text: $password).onSubmit(confirm)
                    ForgotPasswordLink()
                    Button("Cancel") {
                        password = ""
                        store.cancelModelChange()
                    }
                    Button("Confirm", action: confirm).disabled(password.isEmpty)
                }
                .disabled(store.busyLabel != nil)
                .onChange(of: store.pendingModelID) { password = "" }
                .onDisappear { password = "" }
            }
        }
    }

    private func confirm() {
        guard !password.isEmpty else { return }
        let input = password
        password = ""
        Task { [request = store.pendingModelID] in
            guard let request, request == store.pendingModelID, store.busyLabel == nil else { return }
            if await store.retryPendingModelChange(password: input) { onSuccess() }
        }
    }
}

public struct ModelPickerPopover: View {
    @Bindable var store: WorkbenchStore
    let initialRoleKey: String
    let showPrices: Bool
    let onDismiss: () -> Void
    let taskId: String?

    @State private var selectedProvider: String? = nil
    @State private var targetRoleKey: String = "all"
    @State private var query: String = ""
    @State private var highlightedIndex: Int? = nil
    @FocusState private var searchFocused: Bool

    public init(store: WorkbenchStore, initialRoleKey: String = "all", taskId: String? = nil, showPrices: Bool = false, onDismiss: @escaping () -> Void) {
        self.store = store
        self.taskId = taskId
        self.initialRoleKey = initialRoleKey
        self.showPrices = showPrices
        self.onDismiss = onDismiss
    }

    private struct FlatModelEntry: Identifiable, Equatable {
        var formValue: String {
            option.formValue(forProvider: provider)
        }
        var id: String { formValue }
        let provider: String
        let providerLabel: String
        let option: ModelOption
        let title: String
    }

    private var activeRole: ModelRoleSummary? {
        if targetRoleKey == "all" {
            return store.modelsRead.roles.first(where: { $0.key == "build" }) ?? store.modelsRead.roles.first
        }
        return store.modelsRead.roles.first(where: { $0.key == targetRoleKey }) ?? store.modelsRead.roles.first
    }

    private func allEntries(_ providers: [ModelChoice]) -> [FlatModelEntry] {
        var list: [FlatModelEntry] = []
        for choice in providers {
            if let filter = selectedProvider, choice.provider != filter { continue }
            for (opt, title) in zip(choice.models, choice.titles(showPrices: showPrices)) {
                list.append(FlatModelEntry(provider: choice.provider, providerLabel: choice.label, option: opt, title: title))
            }
        }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return list }
        return list.filter {
            $0.title.lowercased().contains(q)
                || $0.option.value.lowercased().contains(q)
                || $0.providerLabel.lowercased().contains(q)
        }
    }

    private func displayedEntries(_ providers: [ModelChoice]) -> [FlatModelEntry] {
        let cur = currentValueForScope
        if selectedProvider == nil && query.isEmpty && !cur.isEmpty {
            let currentProvider = cur.split(separator: "|").first.map(String.init) ?? ""
            let entries = allEntries(providers)
            let prioritized = entries.filter { $0.provider == currentProvider }
            let others = entries.filter { $0.provider != currentProvider }
            return prioritized + others
        }
        return allEntries(providers)
    }

    private var currentValueForScope: String {
        if let taskId, let role = activeRole,
           let taskModel = store.taskStepsForPicker(taskId)?.models?.first(where: { $0.phase == role.key }) {
            return "\(taskModel.provider)|\(taskModel.model)"
        }
        return activeRole?.current ?? ""
    }

    private var roles: [ModelRoleSummary] {
        store.modelsRead.roles.filter { taskId == nil || $0.key == "plan" || $0.key == "build" }
    }

    public var body: some View {
        let providers = store.modelChoices(for: targetRoleKey, taskId: taskId)
        let entries = displayedEntries(providers)
        VStack(alignment: .leading, spacing: 12) {
            if taskId != nil { Text("Models for this task only").font(.headline) }
            ForEach(roles.filter(\.isPrimaryRole)) { role in
                ModelRoleMenu(store: store, role: role, taskId: taskId, showPrices: showPrices, onSuccess: onDismiss) {
                    targetRoleKey = role.key
                    searchFocused = true
                }
            }
            Divider()
            Picker("Apply to", selection: $targetRoleKey) {
                Text("All roles").tag("all")
                ForEach(roles) { role in Text(role.label).tag(role.key) }
            }
            .pickerStyle(.menu)
            .fixedSize()
            HStack {
                TextField("Search models", text: $query)
                    .focused($searchFocused)
                Menu {
                    Button("All agents") { selectedProvider = nil }
                    ForEach(providers) { choice in
                        Button { selectedProvider = choice.provider } label: {
                            ModelMenuLabel(provider: choice.provider, title: choice.label)
                        }
                    }
                } label: {
                    Text(providers.first { $0.provider == selectedProvider }?.label ?? "All agents")
                }
                .fixedSize()
                if !store.activeProfile.isDemo {
                    Button { Task { await store.refreshModelCatalog() } } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .help("Check installed agents and models")
                    .disabled(store.isCheckingModelCatalog)
                }
            }
            ScrollViewReader { proxy in
                List {
                    if store.versionsUnavailable {
                        Text("Couldn’t check CLI versions. Refresh to try again.").foregroundStyle(.secondary)
                    }
                    ForEach(store.runtimeInventory.filter { $0.needsAttention }) { runtime in
                        DisclosureGroup {
                            Text(verbatim: runtime.guidance).textSelection(.enabled).font(.callout)
                            if let checked = runtime.checkedAt { Text("Checked \(checked)").font(.caption).foregroundStyle(.secondary) }
                        } label: {
                            let name = runtime.name ?? runtime.tool
                            Label(runtime.outdated ? "\(name) update · \(runtime.installed ?? "unknown") → \(runtime.latest ?? "unknown")"
                                  : "\(name) version needs checking", systemImage: "exclamationmark.triangle")
                        }
                    }
                    if !store.activeProfile.isDemo {
                        Button("Add a provider…") { onDismiss(); store.addProvider() }
                    }
                    if entries.isEmpty {
                        Text(query.isEmpty ? "No models available" : "No matching models")
                            .foregroundStyle(.secondary)
                        let custom = query.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !custom.isEmpty && !custom.contains("|") && taskId == nil {
                            Menu("Use custom model ID") {
                                ForEach(["claude", "codex", "antigravity"], id: \.self) { id in
                                    let title = store.agentName(for: AgentChatProvider(rawValue: id))
                                    Button {
                                        applyModelEntry(FlatModelEntry(provider: id, providerLabel: title, option: ModelOption(value: custom, label: custom), title: custom))
                                    } label: {
                                        ModelMenuLabel(provider: id, title: title)
                                    }
                                }
                            }
                        }
                    }
                    ForEach(Array(entries.enumerated()), id: \.element.id) { idx, entry in
                        let title = entry.title
                        Button { applyModelEntry(entry) } label: {
                            HStack {
                                ProviderBrandGlyph(provider: entry.provider, size: 22)
                                Text(title).lineLimit(showPrices ? nil : 1).truncationMode(.middle)
                                Spacer()
                                if entry.formValue == currentValueForScope {
                                    Image(systemName: "checkmark").accessibilityHidden(true)
                                } else if idx < 6 {
                                    Text("⌘\(idx + 1)").foregroundStyle(.secondary)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(entry.providerLabel + ", " + title)
                        .accessibilityAddTraits(entry.formValue == currentValueForScope ? .isSelected : [])
                        .help(title)
                        .id(idx)
                        .listRowBackground(highlightedIndex == idx ? Color.accentColor.opacity(0.15) : Color.clear)
                    }
                }
                .listStyle(.inset)
                .workspaceList()
                .frame(height: 206)
                .onChange(of: highlightedIndex) { _, index in
                    if let index { proxy.scrollTo(index) }
                }
            }
            if taskId == nil, store.modelsRead.canChange, !store.modelsRead.presets.isEmpty {
                Menu("Set all roles from a preset") {
                    ForEach(store.modelsRead.presets) { preset in
                        Button {
                            Task { [sender = store.sender] in
                                await store.applyModelPreset(preset, from: sender)
                                if store.modelPasswordPrompt == nil && store.modelChangeError == nil { onDismiss() }
                            }
                        } label: {
                            ModelMenuLabel(provider: preset.agent, title: "\(preset.name) · \(preset.words)")
                        }
                    }
                }
                .disabled(store.modelPasswordPrompt != nil)
            }
            ModelChangeFeedback(store: store, onSuccess: onDismiss)
        }
        .padding(16)
        .frame(width: 460)
        .workspaceBackground()
        .onChange(of: targetRoleKey) { _, _ in
            selectedProvider = nil
            highlightedIndex = nil
        }
        .onChange(of: selectedProvider) { _, _ in highlightedIndex = nil }
        .task {
            if store.modelsRead.roles.isEmpty {
                await store.refreshModelCatalog()
            } else { await store.loadRuntimeInventory() }
            if let taskId {
                await store.loadPickerChoices(taskId: taskId)
            }
        }
        .onAppear {
            targetRoleKey = taskId != nil && initialRoleKey == "review" ? "build" : initialRoleKey
            highlightedIndex = nil
            store.modelChangeError = nil
            searchFocused = true
        }
        .onChange(of: query) { _, next in
            highlightedIndex = next.isEmpty ? nil : 0
        }
        .onKeyPress(.downArrow) {
            guard !entries.isEmpty else { return .ignored }
            if let cur = highlightedIndex {
                highlightedIndex = min(entries.count - 1, cur + 1)
            } else {
                highlightedIndex = 0
            }
            return .handled
        }
        .onKeyPress(.upArrow) {
            guard !entries.isEmpty else { return .ignored }
            if let cur = highlightedIndex {
                highlightedIndex = max(0, cur - 1)
            } else {
                highlightedIndex = entries.count - 1
            }
            return .handled
        }
        .onKeyPress(.return) {
            guard store.modelPasswordPrompt == nil else { return .ignored }
            selectHighlightedModel(entries)
            return .handled
        }
        .onKeyPress(characters: CharacterSet(charactersIn: "123456")) { press in
            guard press.modifiers.contains(.command),
                  let num = Int(press.characters),
                  num >= 1 && num <= entries.count
            else { return .ignored }
            let entry = entries[num - 1]
            applyModelEntry(entry)
            return .handled
        }
    }

    private func apply(value: String, label: String, from sender: Sender) async {
        if let taskId {
            await store.setTaskModel(taskId: taskId, roleKey: targetRoleKey, value: value, label: label, from: sender)
        } else {
            await store.selectModel(value: value, label: label, forRoleKey: targetRoleKey, from: sender)
        }
    }

    private func applyModelEntry(_ entry: FlatModelEntry) {
        guard store.modelPasswordPrompt == nil, taskId != nil || store.modelsRead.canChange else { return }
        Task { [sender = store.sender] in
            await apply(value: entry.formValue, label: entry.title, from: sender)
            if store.modelPasswordPrompt == nil && store.modelChangeError == nil {
                onDismiss()
            }
        }
    }

    private func selectHighlightedModel(_ entries: [FlatModelEntry]) {
        let idx = highlightedIndex ?? 0
        guard idx >= 0 && idx < entries.count else { return }
        applyModelEntry(entries[idx])
    }
}
