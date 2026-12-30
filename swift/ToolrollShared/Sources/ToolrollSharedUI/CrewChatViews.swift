import SwiftUI
import ToolrollShared

private typealias D = DesignTokens

private extension CrewChatModel {
    var shown: Binding<CrewFilter> {
        Binding { self.filter } set: { value in Task { await self.select(value) } }
    }

    func stop(_ agent: LeadCrewTask) {
        var call = CrewCall("stop", board: agent.board, write: true)
        call.params.task = agent.task
        call.params.run = agent.run
        Task { await send(call) }
    }

    func label(_ agent: LeadCrewTask) -> String {
        let twins = agents.count { $0.provider == agent.provider } > 1
        return twins ? "\(crewName(agent.provider)) · \(agent.title)" : crewName(agent.provider)
    }
}

public extension EnvironmentValues {
    /// Each app draws the provider marks it already has. Without one, a plain symbol stands in.
    var providerMark: @MainActor @Sendable (String, CGFloat) -> AnyView? {
        get { self[ProviderMark.self] }
        set { self[ProviderMark.self] = newValue }
    }
}

private enum ProviderMark: EnvironmentKey {
    static let defaultValue: @MainActor @Sendable (String, CGFloat) -> AnyView? = { _, _ in nil }
}

private struct CrewFace: View {
    let id: String
    var size: CGFloat = D.space2xl
    @ScaledMetric(relativeTo: .body) private var scale = 1.0
    @Environment(\.providerMark) private var mark

    var body: some View {
        let side = (size * scale).rounded()
        Group {
            if id != "person" && id != "workflow", let mark = mark(id, side) { mark }
            else if id == "lead" { AgentFace(agent: "Lead", status: .fine, size: side, badge: false) }
            else {
                Image(systemName: id == "person" ? "person.crop.circle" : id == "workflow" ? "arrow.triangle.branch" : "sparkle")
                    .resizable().scaledToFit().foregroundStyle(D.textSecondaryOpaque)
            }
        }
        .frame(width: side, height: side)
        .accessibilityHidden(true)
    }
}

/// One line above the conversation: who is working, a way to stop each, and what it has cost.
public struct CrewHeader: View {
    @Bindable var model: CrewChatModel
    let folded: Bool
    @Environment(\.dynamicTypeSize) private var size
    public init(_ model: CrewChatModel, folded: Bool = false) { self.model = model; self.folded = folded }

    #if os(macOS)
    private var shown: Bool { model.active || model.canWrite && model.jobs.contains { $0.finished != true } }
    #else
    private var shown: Bool { model.active && !folded }
    #endif

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if shown {
                HStack(spacing: D.spaceSm) {
                    if model.active { agents }
                    Spacer(minLength: 0)
                    notice
                    menu.layoutPriority(1)
                }
                .frame(minHeight: D.targetTouch)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("crew.viewport")
            }
            if model.composer == nil && model.failure != nil {
                SendFailure(model: model).padding(.bottom, D.spaceSm)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(macOS)
        .sheet(item: $model.composer) { draft in CrewComposer(model: model, draft: draft) }
        #else
        .sheet(item: Binding(get: { model.thread == nil ? model.composer : nil },
                             set: { if model.thread == nil { model.composer = $0 } })) { draft in
            CrewComposer(model: model, draft: draft)
        }
        .sheet(isPresented: Binding(get: { model.thread != nil }, set: { if !$0 { model.closeThread() } })) {
            NavigationStack {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: D.spaceMd) {
                        CrewThread(model: model)
                    }.padding()
                }
                .navigationTitle(model.root?.direct == nil ? "Thread" : "Direct messages")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Done") { model.closeThread() }.accessibilityIdentifier("crew.close") }
            }
            .sheet(item: $model.composer) { draft in CrewComposer(model: model, draft: draft) }
        }
        #endif
    }

    @ViewBuilder private var agents: some View {
        if model.offline {
            Label("Offline", systemImage: "wifi.slash").font(D.typeCallout).foregroundStyle(D.textSecondaryOpaque)
            Button("Try again") { Task { await model.reload() } }.font(D.typeCallout)
                .frame(minHeight: D.targetTouch).contentShape(Rectangle())
        } else if model.agents.isEmpty {
            if !model.jobs.isEmpty {
                Text(model.jobs.allSatisfy { $0.finished == true } ? "Finished" : "No one is working").font(D.typeCallout)
                    .foregroundStyle(D.textSecondaryOpaque)
            }
        } else {
            ViewThatFits(in: .horizontal) {
                crowd
                HStack(spacing: 0) {
                    ScrollView(.horizontal, showsIndicators: false) { crowd.padding(.trailing, D.spaceXl) }
                        .mask {
                            HStack(spacing: 0) {
                                Color.black
                                LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: D.spaceXl)
                            }
                        }
                    // Only a line that goes on past the edge says so.
                    Image(systemName: "chevron.right").font(D.typeCaption.weight(.semibold)).foregroundStyle(D.textTertiary)
                        .padding(.leading, D.spaceXs).accessibilityHidden(true)
                }
            }
        }
    }

    private var crowd: some View {
        HStack(spacing: D.spaceSm) {
            ForEach(model.agents, id: \.run) { RunningAgent(model: model, agent: $0) }
        }
    }

    /// Beside the menu, never in its place: the menu holds a Stop for every agent.
    @ViewBuilder private var notice: some View {
        if let notice = model.notice {
            Text(notice).font(D.typeFootnote).foregroundStyle(D.textSecondaryOpaque)
                .lineLimit(size.isAccessibilitySize ? 2 : 1).multilineTextAlignment(.trailing).layoutPriority(1)
                .accessibilityIdentifier("crew.notice")
                .task(id: notice) { try? await Task.sleep(for: .seconds(3)); if !Task.isCancelled { model.noticeRead() } }
        }
    }

    @ViewBuilder private var menu: some View {
        if model.active {
            Menu {
                Section("Crew spend") {
                    Text(model.spend)
                    ForEach(model.costs, id: \.self) { Text($0) }
                }
                if model.agents.contains(where: { model.writable($0.board) }) {
                    Section {
                        ForEach(model.agents, id: \.run) { agent in
                            if model.writable(agent.board) {
                                Button("Stop \(model.label(agent))", role: .destructive) { model.stop(agent) }
                            }
                        }
                    }
                }
                #if os(macOS)
                CrewMenu(model)
                #endif
            } label: {
                Text(model.knowsSpend ? model.spend : "Cost").font(D.typeCallout).monospacedDigit()
                    .foregroundStyle(D.textSecondaryOpaque).fixedSize()
                    .frame(minWidth: D.targetTouch, minHeight: D.targetTouch, alignment: .trailing).contentShape(Rectangle())
            }
            #if os(macOS)
            .menuStyle(.borderlessButton).fixedSize()
            #endif
            .accessibilityLabel("Crew spend, \(model.spend)")
            .accessibilityIdentifier("crew.cost")
        } else {
            Menu { CrewMenu(model) } label: { Label("Crew chat", systemImage: "person.2").font(D.typeCallout) }
                #if os(macOS)
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                #endif
                .accessibilityIdentifier("crew.options")
        }
    }
}

/// What to show and what to change. The iPhone puts it in the title menu, the Mac beside the cost.
public struct CrewMenu: View {
    let model: CrewChatModel
    public init(_ model: CrewChatModel) { self.model = model }

    public var body: some View {
        if model.active {
            Picker("Show", selection: model.shown) {
                ForEach(CrewFilter.allCases, id: \.self) { Text($0 == .all ? "All messages" : $0.rawValue).tag($0) }
            }
            .pickerStyle(.inline)
        }
        if model.canWrite {
            ForEach(model.jobs) { job in
                if job.finished != true {
                    Section(job.name) {
                        if let board = job.board, job.enabled == true {
                            Button("Message crew", systemImage: "bubble.left") {
                                model.composer = CrewDraft(title: job.name, request: CrewCall("post", board: board, write: true))
                            }
                        }
                        Button(job.enabled == true ? "Turn off crew chat" : "Turn on crew chat",
                               systemImage: job.enabled == true ? "person.2.slash" : "person.2") {
                            var call = CrewCall("configure", board: job.board, write: true)
                            call.params.sweep = job.sweep
                            call.params.enabled = job.enabled != true
                            Task { await model.send(call) }
                        }
                    }
                }
            }
        }
        if model.hasMoreJobs {
            Button("More jobs") { Task { await model.nextPage(jobsOnly: true) } }
        }
    }
}

private struct RunningAgent: View {
    let model: CrewChatModel
    let agent: LeadCrewTask
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        HStack(spacing: D.spaceXs) {
            CrewFace(id: agent.provider, size: D.spaceXl)
            Text(model.label(agent)).font(D.typeCallout.weight(.medium)).lineLimit(1).fixedSize()
                .accessibilityLabel("\(crewName(agent.provider)), working on \(agent.title)")
            if model.writable(agent.board) {
                Button(role: .destructive) { model.stop(agent) } label: {
                    Image(systemName: "stop.circle").foregroundStyle(D.textSecondaryOpaque)
                        .frame(minWidth: D.targetTouch, minHeight: D.targetTouch).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.horizontal, size.isAccessibilitySize ? 0 : -D.spaceSm)
                .help("Stop \(crewName(agent.provider))")
                .accessibilityLabel("Stop \(crewName(agent.provider)), \(agent.title)")
                .accessibilityIdentifier("crew.stop.\(agent.run)")
                .disabled(model.sending)
            }
        }
        .frame(minHeight: D.targetTouch)
        .padding(.trailing, model.writable(agent.board) ? 0 : D.spaceSm)
        .help(agent.title)
    }
}

public struct CrewRows: View {
    let model: CrewChatModel
    let anchor: Int
    public init(_ model: CrewChatModel, after: Int = 0) { self.model = model; anchor = after }
    public var body: some View {
        let rows = model.rows(after: anchor)
        if !rows.isEmpty {
            LazyVStack(alignment: .leading, spacing: D.spaceMd) {
                ForEach(rows) { row in
                    CrewPostRow(model: model, row: row)
                }
            }
        }
    }
}

public struct CrewPageStart: View {
    let model: CrewChatModel
    public init(_ model: CrewChatModel) { self.model = model }
    public var body: some View {
        if model.earlier {
            Button("Earlier messages") { Task { await model.showEarlier() } }
                .font(D.typeCallout.weight(.medium))
                .disabled(model.loading)
                .frame(maxWidth: .infinity, minHeight: D.targetTouch)
                .accessibilityIdentifier("crew.earlier")
        }
    }
}

public struct CrewPageEnd: View {
    let model: CrewChatModel
    public init(_ model: CrewChatModel) { self.model = model }
    public var body: some View {
        if model.active {
            if model.loading && model.empty { ProgressView("Loading messages").frame(maxWidth: .infinity) }
            else if model.more {
                Button("More messages") { Task { await model.nextPage() } }
                    .accessibilityIdentifier("crew.more")
            } else if model.empty && !model.earlier {
                Text(model.filter == .all ? "No messages yet" : "No matching messages").font(D.typeCallout)
                    .foregroundStyle(D.textSecondaryOpaque).frame(maxWidth: .infinity)
            }
        }
    }
}

#if os(iOS)
private let crewCard = D.surfaceCell
#else
private let crewCard = D.surfaceField
#endif

private struct CrewPostRow: View {
    let model: CrewChatModel
    let row: CrewRow
    var inThread = false
    @ScaledMetric(relativeTo: .body) private var face = D.space2xl

    var body: some View {
        VStack(alignment: .leading, spacing: D.spaceSm) {
            if let job = row.job {
                Text(job).font(D.typeFootnote.weight(.semibold)).foregroundStyle(D.textSecondaryOpaque)
                    .accessibilityAddTraits(.isHeader)
            }
            if inThread || row.direct == nil { message }
            if !inThread, let label = row.direct ?? row.replies {
                Button {
                    if model.thread == row.id { model.closeThread() }
                    else { Task { await model.openThread(row.id) } }
                } label: {
                    Label(model.thread == row.id ? "Hide thread" : label,
                          systemImage: model.thread == row.id ? "chevron.down" : "chevron.right")
                    .font(D.typeCallout.weight(.semibold)).multilineTextAlignment(.leading)
                    .padding(.vertical, D.spaceMd).frame(minHeight: D.targetTouch).contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundStyle(D.tintAction)
                .accessibilityIdentifier("crew.thread.\(row.id)")
                .padding(.leading, face + D.spaceSm)
                .padding(.vertical, -D.spaceMd)
                #if os(macOS)
                if model.thread == row.id {
                    CrewThread(model: model).padding(.leading, face + D.spaceSm)
                }
                #endif
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var message: some View {
        HStack(alignment: .top, spacing: D.spaceSm) {
            CrewFace(id: row.face)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .center, spacing: D.spaceXs) {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: D.spaceSm) { byline }.fixedSize()
                        VStack(alignment: .leading, spacing: 2) { byline }
                    }
                    Spacer(minLength: 0)
                    if model.writable(row.post.board) { actions }
                }
                .frame(minHeight: D.space2xl)
                Text(verbatim: row.post.body)
                    .font(D.typeBody)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .padding(.horizontal, row.post.kind == "decision" ? D.spaceMd : 0)
                    .padding(.vertical, row.post.kind == "decision" ? D.spaceSm : 0)
                    .background(row.post.kind == "decision" ? crewCard : Color.clear, in: RoundedRectangle(cornerRadius: D.radiusGroup))
                    .accessibilityIdentifier("crew.post.\(row.id)")
                ForEach(row.post.files.filter { path in !row.overlaps.contains { $0.path == path } }, id: \.self) { path in
                    Text(verbatim: path).font(D.typeMono).foregroundStyle(D.textSecondaryOpaque)
                        .accessibilityLabel("File, \(path)")
                }
                ForEach(row.overlaps.indices, id: \.self) { index in clash(row.overlaps[index]) }
            }
        }
    }

    @ViewBuilder private var byline: some View {
        Text(row.name).font(D.typeHeadline)
        let failed = row.post.kind == "failure"
        HStack(alignment: .firstTextBaseline, spacing: D.spaceXs) {
            if failed || row.post.kind == "decision" {
                Image(systemName: failed ? "exclamationmark.triangle.fill" : "diamond.fill").imageScale(.small)
                    .foregroundStyle(failed ? D.statusFailed : D.tintAction).accessibilityHidden(true)
            }
            Text(row.label)
        }.font(D.typeFootnote.weight(.medium))
        Text(row.time).font(D.typeCaption).monospacedDigit().foregroundStyle(D.textSecondaryOpaque)
    }

    private var actions: some View {
        HStack(spacing: D.spaceXs) {
            #if os(macOS)
            Button { reply() } label: {
                Image(systemName: "arrowshape.turn.up.left").foregroundStyle(D.textSecondaryOpaque)
                    .frame(width: D.space3xl, height: D.space3xl).contentShape(Rectangle())
            }
            .buttonStyle(.plain).disabled(model.sending)
            .help("Reply").accessibilityLabel("Reply to \(row.name)").accessibilityIdentifier("crew.reply.\(row.id)")
            #endif
            Menu {
                #if os(iOS)
                Button("Reply", systemImage: "arrowshape.turn.up.left") { reply() }
                    .accessibilityIdentifier("crew.reply.\(row.id)")
                #endif
                if let task = row.task {
                    Button("Mention \(row.name)", systemImage: "at") { mention(task) }
                }
                if let agent = row.agent {
                    Button("Redirect \(row.name)", systemImage: "arrow.triangle.turn.up.right.diamond") { redirect() }
                        .accessibilityIdentifier("crew.redirect.\(row.id)")
                    Button("Stop \(row.name)", role: .destructive) { model.stop(agent) }
                }
            } label: {
                Image(systemName: "ellipsis").foregroundStyle(D.textSecondaryOpaque)
                    #if os(iOS)
                    .frame(minWidth: D.targetTouch, minHeight: D.targetTouch, alignment: .trailing).contentShape(Rectangle())
                    #else
                    .frame(width: D.space3xl, height: D.space3xl).contentShape(Rectangle())
                    #endif
            }
            #if os(macOS)
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .disabled(model.sending || row.task == nil)
            .opacity(row.task == nil ? 0 : 1)
            #endif
            .accessibilityLabel("Actions for \(row.name)’s message")
            .accessibilityIdentifier("crew.actions.\(row.id)")
        }
        #if os(iOS)
        .padding(.vertical, -D.spaceMd)
        #endif
    }

    private func reply() { draft("Reply to \(row.name)", action: "reply") }
    private func mention(_ task: String) { draft("Mention \(row.name)", action: "reply", prefix: "@\(task) ") }
    private func redirect() { draft("Redirect \(row.name)", action: "redirect") }

    private func draft(_ title: String, action: String, prefix: String = "") {
        var call = CrewCall(action, board: row.post.board, write: true)
        if action == "reply" { call.params.replyTo = row.id }
        else { call.params.task = row.agent?.task; call.params.run = row.agent?.run }
        model.composer = CrewDraft(title: title, request: call, text: prefix)
    }

    private func clash(_ conflict: CrewRow.Clash) -> some View {
        VStack(alignment: .leading, spacing: D.spaceXs) {
            Label {
                Text("\(conflict.other) is editing \(conflict.path.split(separator: "/").last.map(String.init) ?? conflict.path) too")
            } icon: { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(D.statusNeeds).accessibilityHidden(true) }
                .font(D.typeFootnote.weight(.semibold))
                .accessibilityLabel("\(conflict.other) is editing \(conflict.path) too")
            if model.writable(row.post.board) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: D.spaceSm) { choices(conflict) }.fixedSize()
                    VStack(alignment: .leading, spacing: D.spaceSm) { choices(conflict) }
                }
                .buttonStyle(ThemeButtonStyle(.secondary))
                .disabled(model.sending)
            }
        }
        .padding(.horizontal, D.spaceMd).padding(.vertical, D.spaceSm)
        .background(crewCard, in: RoundedRectangle(cornerRadius: D.radiusGroup))
        .padding(.top, D.spaceXs)
    }

    @ViewBuilder private func choices(_ conflict: CrewRow.Clash) -> some View {
        Button("Let \(conflict.first) go first") { resolve(conflict, "Let \(conflict.first) go first.") }
            .accessibilityIdentifier("crew.first.\(row.id)")
        Button("Split the file") { resolve(conflict, "Split the file between \(row.name) and \(conflict.other).") }
            .accessibilityIdentifier("crew.divide.\(row.id)")
    }

    private func resolve(_ clash: CrewRow.Clash, _ decision: String) {
        var request = CrewCall("resolve", board: row.post.board, write: true)
        request.params.post = clash.post
        request.params.path = clash.path
        request.params.body = decision
        Task { await model.send(request) }
    }
}

private struct CrewThread: View {
    let model: CrewChatModel
    var body: some View {
        if let root = model.root, root.id == model.thread {
            #if os(iOS)
            CrewPostRow(model: model, row: root, inThread: true)
            #else
            if root.direct != nil { CrewPostRow(model: model, row: root, inThread: true) }
            #endif
            ForEach(model.replies) { row in
                CrewPostRow(model: model, row: row, inThread: true)
            }
            if model.repliesElsewhere {
                Text("Earlier replies aren’t shown in a remote session.").font(D.typeFootnote)
                    .foregroundStyle(D.textSecondaryOpaque).fixedSize(horizontal: false, vertical: true)
            }
            if model.readingThread { ProgressView("Loading replies") }
            else if model.moreReplies || model.offline {
                Button(model.offline ? "Try again" : "More replies") { Task { await model.nextReplies() } }
                    .accessibilityIdentifier("crew.replies.more")
            }
        }
    }
}

private struct SendFailure: View {
    let model: CrewChatModel
    var body: some View {
        if let failure = model.failure {
            HStack(alignment: .firstTextBaseline, spacing: D.spaceMd) {
                Label(failure, systemImage: "exclamationmark.circle").fixedSize(horizontal: false, vertical: true)
                Button("Try again") { Task { await model.retry() } }.disabled(model.sending)
                    .accessibilityIdentifier("crew.retry")
            }.font(D.typeFootnote)
        }
    }
}

private struct CrewComposer: View {
    @Bindable var model: CrewChatModel
    @State var draft: CrewDraft
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool

    private var redirects: Bool { draft.request.params.run != nil }
    private var ready: Bool {
        !model.sending && model.failure == nil && draft.text.utf16.count <= 2000
            && !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func send() {
        var request = draft.request
        if redirects { request.params.note = draft.text }
        else { request.params.kind = "question"; request.params.body = draft.text }
        Task { await model.send(request) }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: D.spaceMd) {
                    TextField(redirects ? "What should change?" : "Message", text: $draft.text, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(D.typeBody)
                        .lineLimit(3...8)
                        .padding(D.spaceMd)
                        .background(D.surfaceField, in: RoundedRectangle(cornerRadius: D.radiusCard))
                        .focused($focused)
                        .accessibilityIdentifier("crew.input")
                        .disabled(model.sending)
                        .onChange(of: draft.text) { _, _ in
                            if model.failure != nil {
                                draft.request.params.idempotencyKey = UUID().uuidString.lowercased()
                                model.edited()
                            }
                        }
                    if draft.text.utf16.count > 2000 {
                        Text("Shorten your message to 2,000 characters.").font(D.typeFootnote)
                    }
                    SendFailure(model: model)
                }.padding(D.spaceLg)
            }
            .navigationTitle(draft.title)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { model.edited(); dismiss() }.disabled(model.sending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(redirects ? "Redirect" : "Send", action: send).disabled(!ready)
                        .accessibilityIdentifier("crew.send")
                }
            }
        }
        .task { focused = true }
        .interactiveDismissDisabled(model.sending || model.failure != nil)
        #if os(macOS)
        .frame(width: 420, height: 220)
        #else
        .presentationDetents([.medium, .large])
        #endif
    }
}
