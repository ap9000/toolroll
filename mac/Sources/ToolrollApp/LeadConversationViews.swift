import struct ToolrollCompanionCore.DomainConversation
import struct ToolrollCompanionCore.DomainChat
import struct ToolrollShared.LeadPin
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
            if !store.activeProfile.isDemo {
                Button("Leads…", systemImage: "person.2") {
                    store.choosingLead = true
                    store.isNewLeadSheetOpen = true
                }
            }
            if store.teamLeads.canCreateLead {
                Section {
                    Button("New Lead…", systemImage: "person.badge.plus") { store.isNewLeadSheetOpen = true }
                }
            }
        } label: {
            Label("New Lead conversation", systemImage: "square.and.pencil")
                .toolrollTooltip("New Lead Conversation", shortcut: "⇧⌘N")
        } primaryAction: {
            Task { [sender = store.sender] in await store.newLeadConversation(from: sender) }
        }
        .disabled(store.isStartingLeadConversation)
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
                    .padding(.top, 20)
                    .padding(.bottom, 18)
                    .pageColumn()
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
            .padding(.vertical, 12)
            .pageColumn()
        }
    }
}

struct NewLeadSheet: View {
    @Bindable var store: WorkbenchStore
    @State private var name = ""
    @State private var focus = ""
    @State private var instructions = ""
    @State private var starter: LeadStarter?
    @State private var picked: Set<String> = []
    @State private var problem: String?
    @State private var saving = false
    @State private var request = UUID()
    @State private var roomRequest = UUID()

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                if store.domainLead != nil {
                    Button("Leads", systemImage: "chevron.left") {
                        store.domainLead = nil
                        store.choosingLead = true
                        roomRequest = UUID()
                    }
                }
                Spacer()
                Text(verbatim: store.domainLead?.name ?? (store.choosingLead ? "Leads" : "New Lead"))
                    .font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                Button(store.domainLead != nil || store.choosingLead ? "Done" : "Cancel") { store.isNewLeadSheetOpen = false }
                    .keyboardShortcut(.cancelAction).disabled(saving)
            }.padding()
            if let pin = store.domainLead, let client = store.client {
                let projects = store.teamLeads.leads.first { $0.id == pin.id }?.projects ?? []
                let account = store.accountMark
                DomainConversation(leadId: pin.id, name: pin.name, projects: projects, draft: { id in
                    Binding(get: { store.accountMark == account ? store.domainDrafts[id] ?? "" : "" },
                            set: { if store.accountMark == account { store.domainDrafts[id] = $0 } })
                }, load: { room in
                    guard store.client === client, store.accountMark == account else { throw ToolrollClientError.unauthenticated }
                    return try await client.fetchDomainChat(leadId: pin.id, conversationId: room, as: DomainChat.self)
                }, send: { message in
                    guard store.client === client, store.accountMark == account else { throw ToolrollClientError.unauthenticated }
                    try await client.sendDomainMessage(conversationId: message.conversationId, text: message.text, requestId: message.idempotencyKey)
                }, start: {
                    guard store.client === client, store.accountMark == account else { throw ToolrollClientError.unauthenticated }
                    return try await client.startPrivateChat(leadId: pin.id, title: pin.name, projects: projects, requestId: roomRequest.uuidString)
                }, authorize: { room, digest in
                    guard store.client === client, store.accountMark == account else { throw ToolrollClientError.unauthenticated }
                    try await client.enableDomainChat(conversationId: room, terms: digest)
                }, fallback: {
                    store.openInBrowser(path: "/chat?" + ToolrollClient.formEncoded([("lead", pin.id)]))
                }).id(pin.id)
            } else if store.choosingLead {
                picker
            } else {
                creation
            }
            if store.teamUnavailable {
                Button("Retry loading Leads") { Task { await store.refreshTeamLeads() } }.padding()
            }
            if let problem { Text(verbatim: problem).foregroundStyle(.red).padding() }
        }
        .frame(width: 530, height: 560)
        .workspaceBackground()
        .task { await store.refreshTeamLeads() }
    }

    private var picker: some View {
        VStack {
            List(store.teamLeads.leads) { lead in
                let pinned = store.pinnedLeads.contains { $0.id == lead.id }
                HStack {
                    Button {
                        problem = nil
                        store.openDomainLead(LeadPin(id: lead.id, name: lead.name))
                    } label: {
                        VStack(alignment: .leading) {
                            Text(verbatim: lead.name).font(.headline)
                            Text(verbatim: lead.projects.joined(separator: ", ")).foregroundStyle(.secondary)
                        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    Button(pinned ? "Unpin" : "Pin") {
                        saving = true
                        problem = nil
                        Task {
                            do { try await store.pinLead(lead.id, pinned: !pinned) }
                            catch { problem = error.localizedDescription }
                            saving = false
                        }
                    }.accessibilityLabel("\(pinned ? "Unpin" : "Pin") \(lead.name)")
                }.padding(.vertical, 5)
            }.disabled(saving)
            if store.pinsUnavailable {
                Button("Reload pins") { Task { await store.refreshLeadPins() } }
            }
            if store.teamLeads.canCreateLead {
                Button("New Lead") {
                    problem = nil
                    store.choosingLead = false
                    request = UUID()
                }.padding()
            }
        }.task { await store.refreshLeadPins() }
    }

    private var creation: some View {
        VStack {
            WorkspaceForm {
                if !store.teamLeads.starters.isEmpty && store.isLocalSession {
                    Picker("Starter", selection: Binding(get: { starter?.name ?? "" }, set: { value in
                        starter = store.teamLeads.starters.first { $0.name == value }
                        name = starter?.name ?? ""
                        focus = starter?.domainSummary ?? ""
                        instructions = starter?.instructions ?? ""
                    })) {
                        Text("Custom").tag("")
                        ForEach(store.teamLeads.starters) { Text($0.name).tag($0.name) }
                    }
                }
                TextField("Name", text: $name)
                if store.isLocalSession {
                    TextField("Focus", text: $focus)
                    TextField("Instructions", text: $instructions, axis: .vertical).lineLimit(2...6)
                }
                Section("Project access") {
                    ForEach(store.newLeadProjectChoices, id: \.path) { choice in
                        Toggle(isOn: Binding(get: { picked.contains(choice.path) }, set: { on in
                            if on { picked.insert(choice.path) } else { picked.remove(choice.path) }
                        })) { Text(verbatim: choice.path).fixedSize(horizontal: false, vertical: true) }
                    }
                }
            }.disabled(saving)
            Button("Create Lead") {
                saving = true
                problem = nil
                Task { [sender = store.sender] in
                    problem = await store.createTeamLead(name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                        projects: picked.sorted(), starter: starter, focus: store.isLocalSession ? focus : nil,
                        instructions: store.isLocalSession ? instructions : nil, requestId: request.uuidString, from: sender)
                    saving = false
                }
            }
            .keyboardShortcut(.defaultAction)
            .disabled(saving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || picked.isEmpty ||
                      !picked.isSubset(of: store.teamLeads.projects))
            .padding()
        }
    }
}
