import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.LeadTaskMention

struct LeadConversationMenu: View {
    @Bindable var store: WorkbenchStore

    var body: some View {
        Menu {
            Button("New Lead conversation", systemImage: "square.and.pencil") { Task { [sender = store.sender] in await store.newLeadConversation(from: sender) } }
            if !store.activeProfile.isDemo {
                Button("Open phone settings", systemImage: "iphone") { store.showSettings(.phone) }
            }
            if !store.earlierLeadConversations.isEmpty {
                Section("Earlier") {
                    ForEach(store.earlierLeadConversations) { conversation in
                        Button {
                            Task { await store.openPastConversation(conversation.id) }
                        } label: {
                            Text(LeadConversationText.menuTitle(conversation))
                        }
                    }
                }
            }
            if store.teamLeads.canCreateLead {
                Section {
                    Button("New Lead…", systemImage: "person.badge.plus") { store.isNewLeadSheetOpen = true }
                }
            }
        } label: {
            Label("New Lead conversation", systemImage: "square.and.pencil")
        } primaryAction: {
            Task { [sender = store.sender] in await store.newLeadConversation(from: sender) }
        }
        .disabled(store.isStartingLeadConversation)
        .help("New Lead conversation (⇧⌘N)")
    }
}

enum LeadConversationText {
    static func menuTitle(_ conversation: LeadEarlierConversation) -> String {
        guard let place = conversation.place, !place.isEmpty else { return conversation.title }
        return "\(conversation.title) — \(place)"
    }

    static func ended(_ iso: String) -> String {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = withFraction.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else {
            return iso.isEmpty ? "Ended" : "Ended \(iso)"
        }
        return "Ended \(date.formatted(date: .abbreviated, time: .shortened))"
    }
}

struct PastLeadConversationView: View {
    @Bindable var store: WorkbenchStore
    let chat: LeadChatResponse
    @State private var memory = LeadThreadMemory()

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Button { store.openWorkHome() } label: { Label("Work", systemImage: "chevron.left") }
                    .buttonStyle(.plain)
                Spacer()
            }
            .overlay { Text(chat.past?.title ?? "Earlier conversation").font(.headline).accessibilityAddTraits(.isHeader) }
            .padding(.horizontal, 24)
            .padding(.vertical, 10)
            ScrollViewReader { proxy in
                let joined = LeadTranscriptLayout.joinedMessageIDs(messages: chat.messages)
                let visible = chat.messages.filter { !($0.isOperator && joined.contains($0.id)) }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        ForEach(visible) { message in
                            LeadMessageRow(
                                message: message,
                                memory: memory,
                                answer: "\(message.id)",
                                account: store.activeProfile.account,
                                leadName: chat.leadName,
                                wide: true,
                                onOpenLink: { link in Task { await store.openLeadLink(link) } },
                                onOpenTask: { item, active in store.act { await store.openLeadTask(item, active: active) } }
                            )
                        }
                        Color.clear.frame(height: 1).id("past-bottom")
                    }
                    .environment(\.newestLeadTasks, memory.newestTasks(visible))
                    .padding(.horizontal, 28)
                    .padding(.top, 20)
                    .padding(.bottom, 18)
                    .frame(maxWidth: 800, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .onAppear { proxy.scrollTo("past-bottom", anchor: .bottom) }
            }
            HStack(spacing: 12) {
                Text(LeadConversationText.ended(chat.past?.endedAt ?? ""))
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Back to Current Conversation") { store.backToCurrentConversation() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 12)
            .frame(maxWidth: 848)
            .frame(maxWidth: .infinity)
        }
    }
}

struct NewLeadSheet: View {
    @Bindable var store: WorkbenchStore
    @State private var name = ""
    @State private var picked: Set<String> = []
    @State private var problem: String?
    @State private var saving = false

    var body: some View {
        VStack(spacing: 0) {
            Text("New Lead")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
                .padding(.top, 20)
            WorkspaceForm {
                TextField("Name", text: $name, prompt: Text("Lead"))
                Section("Projects") {
                    ForEach(store.newLeadProjectChoices, id: \.path) { choice in
                        Toggle(choice.name, isOn: Binding(
                            get: { picked.contains(choice.path) },
                            set: { on in if on { picked.insert(choice.path) } else { picked.remove(choice.path) } }
                        ))
                    }
                }
                if let problem {
                    Text(problem).foregroundStyle(.red)
                }
            }
            HStack {
                Spacer()
                Button("Cancel") { store.isNewLeadSheetOpen = false }
                    .keyboardShortcut(.cancelAction)
                Button("Create") {
                    saving = true
                    Task { [sender = store.sender] in
                        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
                        problem = await store.createTeamLead(name: trimmed, projects: Array(picked).sorted(), from: sender)
                        saving = false
                        if problem == nil { store.isNewLeadSheetOpen = false }
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(saving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || picked.isEmpty)
            }
            .padding(20)
        }
        .frame(width: 420)
        .workspaceBackground()
    }
}
