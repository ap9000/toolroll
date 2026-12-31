import SwiftUI
import ToolrollShared

/// What a workflow's steps have read. The screen that shows them owns it, so moving them doesn't read everything again.
@MainActor @Observable
public final class WorkflowStepReads {
    fileprivate let id = UUID()
    fileprivate var jobs: [String: WorkflowSteps.Job] = [:]
    fileprivate var missing = Set<String>()
    fileprivate var expanded: String?
    fileprivate var message: String?
    fileprivate var wanted: [String: Int] = [:]
    @ObservationIgnored fileprivate var read: [String: Int] = [:]

    public init() {}

    /// The results that can be merged, once every step has answered. Until then there is nothing to choose from.
    public func merges(_ progress: WorkflowProgress?) -> [WorkflowSteps.Job] {
        let tasks = progress?.steps.flatMap(\.tasks) ?? []
        guard tasks.allSatisfy({ jobs[$0] != nil || missing.contains($0) }) else { return [] }
        return tasks.compactMap { jobs[$0] }.filter { $0.finish?.canMerge == true }
    }

    public func reload(_ task: String) { wanted[task, default: 0] += 1 }

    fileprivate func load(_ id: String, _ fetch: @MainActor (String) async throws -> WorkflowSteps.Job) async {
        let want = wanted[id, default: 0]
        guard read[id] != want else { return }
        do {
            let job = try await fetch(id)
            guard !Task.isCancelled, job.id == id else { return }
            jobs[id] = job
            missing.remove(id)
        } catch {
            guard !Task.isCancelled else { return }
            jobs[id] = nil
            missing.insert(id)
        }
        read[id] = want
    }
}

public struct WorkflowSteps: View {
    public struct Job: Equatable, Identifiable {
        public let id: String
        public let title: String
        public let state: String
        public let output: String
        public let done: Bool
        public let run: Int?
        public let retry: StepRetry?
        public let finish: StepFinish?

        public init(id: String, title: String, state: String, output: [String], done: Bool, run: Int?, retry: StepRetry?, finish: StepFinish?) {
            self.id = id
            self.title = title
            self.state = state
            self.output = output.filter { !$0.isEmpty && $0 != state }.joined(separator: "\n")
            self.done = done
            self.run = run
            self.retry = retry
            self.finish = finish
        }
    }

    let progress: WorkflowProgress
    let read: @MainActor (String) async throws -> Job
    let act: @MainActor (Job) async throws -> String
    let reads: WorkflowStepReads
    @State private var busy = false

    public init(_ progress: WorkflowProgress, reads: WorkflowStepReads, read: @escaping @MainActor (String) async throws -> Job,
                act: @escaping @MainActor (Job) async throws -> String) {
        self.progress = progress
        self.reads = reads
        self.read = read
        self.act = act
    }

    public var body: some View {
        let jobs = reads.jobs
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            Text(verbatim: progress.budget).font(DesignTokens.typeCallout).monospacedDigit()
            if let cap = progress.cap, cap > 0, let spent = progress.spent {
                ProgressView(value: Double(min(spent, cap)), total: Double(cap)).accessibilityHidden(true)
            }
            if progress.paused { Label("Paused at the limit", systemImage: "pause.fill") }
            if let message = reads.message { Text(verbatim: message).font(DesignTokens.typeCallout) }
            if progress.partial { Text("Some run details are unavailable.").font(DesignTokens.typeFootnote) }
            ForEach(progress.steps) { step in
                VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                    let total = step.total ?? step.tasks.count
                    let complete = step.tasks.count { jobs[$0]?.done == true }
                    let loaded = step.tasks.allSatisfy { jobs[$0] != nil }
                    HStack {
                        Text(verbatim: step.title).font(DesignTokens.typeHeadline)
                        if total > 1 && loaded {
                            Spacer()
                            Text("\(complete) of \(total)").monospacedDigit().fixedSize()
                        }
                    }.accessibilityAddTraits(.isHeader)
                    if total > 1 && loaded {
                        ProgressView(value: Double(complete), total: Double(total)).accessibilityHidden(true)
                    }
                    #if os(macOS)
                    ScrollView(.horizontal) {
                        HStack(alignment: .top, spacing: DesignTokens.spaceSm) {
                            ForEach(step.tasks, id: \.self) { id in node(id) }
                        }
                        .padding(.vertical, DesignTokens.spaceLg)
                        .background {
                            fork(step.tasks.count)
                            if step.tasks.count > 1 { fork(step.tasks.count).rotationEffect(.degrees(180)) }
                        }
                    }.scrollBounceBehavior(.basedOnSize)
                    #else
                    ForEach(step.tasks, id: \.self) { id in node(id) }
                    #endif
                }
                #if os(iOS)
                .padding(.leading, DesignTokens.spaceLg)
                .overlay(alignment: .leading) { Rectangle().fill(DesignTokens.separator).frame(width: 1) }
                #else
                .frame(maxWidth: .infinity)
                #endif
            }
            if !progress.branches.isEmpty {
                ViewThatFits(in: .horizontal) {
                    HStack { routes }
                    VStack(alignment: .leading) { routes }
                }.font(DesignTokens.typeCallout)
            }
        }
        .disabled(busy)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var routes: some View {
        Self.branchRoutes(progress.branches)
    }

    nonisolated private static func branchRoutes(_ branches: [String]) -> some View {
        ForEach(branches.indices, id: \.self) { index in
            Label(branches[index], systemImage: "arrow.triangle.branch")
        }
    }

    private func node(_ id: String) -> some View {
        let expanded = reads.expanded
        return VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            if let job = reads.jobs[id] {
                Button { reads.expanded = expanded == id ? nil : id } label: {
                    HStack(alignment: .top, spacing: DesignTokens.spaceSm) {
                        StatusGlyph(job.done ? .done : job.run != nil ? .live : job.retry != nil ? .failed : .neutral)
                        VStack(alignment: .leading) {
                            Text(verbatim: job.title).font(DesignTokens.typeCallout.weight(.medium))
                            Text(verbatim: job.state).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                        }
                    }.frame(maxWidth: .infinity, minHeight: homeStepTarget, alignment: .leading).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityIdentifier("step.output." + id)
                if expanded == id {
                    Text(verbatim: job.output.isEmpty ? "No output yet" : job.output).textSelection(.enabled)
                }
                if job.run != nil || job.retry != nil {
                    #if os(macOS)
                    if expanded == id || job.run == nil { control(job) }
                    #else
                    control(job)
                    #endif
                }
            } else if reads.missing.contains(id) {
                Button("Retry loading " + id) { reads.reload(id) }
            } else { ProgressView() }
        }
        #if os(macOS)
        .frame(width: 168)
        .padding(DesignTokens.spaceSm)
        .background(expanded == id ? DesignTokens.selection.opacity(0.15) : DesignTokens.surfaceField,
                    in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field))
        #endif
        .task(id: [id, reads.id.uuidString, String(reads.wanted[id, default: 0])]) { await reads.load(id, read) }
    }

    #if os(macOS)
    private var homeStepTarget: CGFloat { DesignTokens.targetDesktop }
    private func fork(_ count: Int) -> some View {
        Canvas { context, size in
            guard count > 0 else { return }
            for index in 0..<count {
                var path = Path()
                let x = size.width * (CGFloat(index) + 0.5) / CGFloat(count)
                path.move(to: CGPoint(x: size.width / 2, y: 0))
                path.addLine(to: CGPoint(x: size.width / 2, y: DesignTokens.spaceSm))
                path.addLine(to: CGPoint(x: x, y: DesignTokens.spaceSm))
                path.addLine(to: CGPoint(x: x, y: DesignTokens.spaceLg))
                context.stroke(path, with: .color(DesignTokens.textSecondary))
            }
        }.accessibilityHidden(true)
    }
    #else
    private var homeStepTarget: CGFloat { DesignTokens.targetTouch }
    #endif

    private func control(_ job: Job) -> some View {
        Button(job.run != nil ? "Stop" : "Retry", role: job.run != nil ? .destructive : nil) {
            guard !busy else { return }
            busy = true
            Task {
                defer { busy = false }
                do { reads.message = try await act(job) } catch { reads.message = error.localizedDescription }
                reads.reload(job.id)
            }
        }.buttonStyle(ThemeButtonStyle(job.run != nil ? .stop : .secondary, expand: false))
        .accessibilityIdentifier((job.run != nil ? "step.stop." : "step.retry.") + job.id)
    }
}
