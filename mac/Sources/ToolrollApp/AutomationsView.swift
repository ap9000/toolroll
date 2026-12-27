import AppKit
import SwiftUI
import ToolrollCore

struct AutomationsView: View {
    @Bindable var store: WorkbenchStore
    @State private var editsWorkflows = false
    @State private var editing: Automation?
    @State private var choosingTemplate = false

    private var editorAvailable: Bool { editsWorkflows || store.activeProfile.isDemo }

    private var response: AutomationsResponse? { store.automations ?? (store.activeProfile.isDemo ? .demo : nil) }

    private static let groups: [(key: String, title: String)] = [("needs", "Waiting on you"), ("running", "Running"), ("on", "On"), ("paused", "Paused")]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                header
                if let response {
                    if response.automations.isEmpty {
                        emptyState
                    } else {
                        ForEach(Self.groups, id: \.key) { group in
                            let rows = response.automations.filter { $0.group == group.key }
                            if !rows.isEmpty { section(group.title, rows: rows, canAct: response.canAct) }
                        }
                    }
                } else {
                    unavailable
                }
            }
            .padding(.horizontal, 44)
            .padding(.vertical, 32)
            .frame(maxWidth: 1040, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .background(ToolrollPalette.ground)
        .task { await store.refreshAll() }
        .task(id: store.pageSessionID) {
            editsWorkflows = false
            guard !store.activeProfile.isDemo, let client = store.client else { return }
            let supported = await client.supportsWorkflowEditing()
            if !Task.isCancelled { editsWorkflows = supported }
        }
        .sheet(item: $editing) { item in
            MacWorkflowSheet(store: store, project: item.project, workflowID: store.activeProfile.isDemo ? "returns" : String(item.id))
        }
        .sheet(isPresented: $choosingTemplate) {
            MacWorkflowSheet(store: store, project: store.activeProject ?? store.selectedProject, templatesOnly: true)
        }
        .confirmationDialog(
            "Resume \u{201C}\(store.automationToResume?.name ?? "")\u{201D}?",
            isPresented: Binding(get: { store.automationToResume != nil }, set: { if !$0 { store.automationToResume = nil } }),
            titleVisibility: .visible,
            presenting: store.automationToResume
        ) { automation in
            Button("Resume") { Task { [sender = store.sender] in await store.toggleAutomation(automation, from: sender) } }
            Button("Keep Paused", role: .cancel) { store.automationToResume = nil }
        } message: { _ in
            Text("It fell due while paused, so it may run once right away, under the terms you signed for it.")
        }
    }

    private var header: some View {
        ScreenHeader(title: "Workflows", detail: countLine) {
            if editorAvailable {
                Menu {
                    Button("Choose a template…") { choosingTemplate = true }
                    Button("Describe to the Lead") { store.startAutomationWithLead() }
                } label: { Label("New workflow", systemImage: "plus") }
                .fixedSize()
            } else {
                Button { store.startAutomationWithLead() } label: {
                    Label("New workflow", systemImage: "plus").font(.system(size: 12.5, weight: .medium))
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .help("Describe a workflow to the Lead")
            }
        }
    }

    private var countLine: String? {
        guard let count = response?.automations.count, count > 0 else { return nil }
        return count == 1 ? "1 workflow" : "\(count) workflows"
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Nothing runs on its own yet")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
            if !editorAvailable {
                Text("Describe what should happen and when, like “every weekday at 9, check my-site's failing checks”.")
                    .font(.system(size: 13))
                    .foregroundStyle(ToolrollPalette.muted)
                Button("New workflow") { store.startAutomationWithLead() }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .padding(.top, 12)
    }

    private var unavailable: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Workflows aren't available from this Toolroll yet")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
            Text("Update Toolroll on this computer to see and run them here.")
                .font(.system(size: 13))
                .foregroundStyle(ToolrollPalette.muted)
        }
        .padding(.top, 12)
    }

    private func section(_ title: String, rows: [Automation], canAct: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Text(title).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(ToolrollPalette.ink)
                Text("\(rows.count)").font(.system(size: 12.5)).foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            ForEach(rows) { row in
                AutomationRow(store: store, automation: row, canAct: canAct,
                              edit: editorAvailable ? { editing = row } : nil)
            }
        }
    }
}

struct AutomationRow: View {
    let store: WorkbenchStore
    let automation: Automation
    let canAct: Bool
    var edit: (() -> Void)? = nil

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: Self.icon(for: automation.triggers.first?.kind))
                .font(.system(size: 14))
                .foregroundStyle(automation.isPaused ? ToolrollPalette.muted : ToolrollPalette.ink)
                .frame(width: 30, height: 30)
                .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                Text(automation.name)
                    .font(.system(size: 14))
                    .foregroundStyle(automation.isPaused ? ToolrollPalette.muted : ToolrollPalette.ink)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.system(size: 12))
                    .foregroundStyle(automation.trouble == nil ? ToolrollPalette.muted : ToolrollPalette.danger)
                    .lineLimit(1)
            }
            Spacer(minLength: 12)
            if let edit {
                Button("Edit", action: edit)
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .accessibilityLabel("Edit " + automation.name)
            }
            if canAct {
                if automation.runNowTrigger != nil && !automation.isPaused {
                    Button("Run now") { Task { [sender = store.sender] in await store.runAutomationNow(automation, from: sender) } }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                if !automation.triggers.isEmpty {
                    Button(automation.isPaused ? "Resume" : "Pause") { toggle() }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
            }
        }
        .disabled(store.busyLabel != nil)
        .padding(.horizontal, 16)
        .frame(minHeight: 58)
        .contentShape(Rectangle())
        .toolrollHoverSurface(cornerRadius: 10, isSelected: false)
        .contextMenu {
            if let edit { Button("Edit", action: edit) }
            if canAct, automation.runNowTrigger != nil, !automation.isPaused {
                Button("Run Now") { Task { [sender = store.sender] in await store.runAutomationNow(automation, from: sender) } }
            }
            if canAct, !automation.triggers.isEmpty {
                Button(automation.isPaused ? "Resume" : "Pause") { toggle() }
            }
            Divider()
            Button("Copy Name") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(automation.name, forType: .string)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(automation.name), \(subtitle)")
    }

    private func toggle() {
        if automation.isPaused && automation.resumeRunsNow {
            store.automationToResume = automation
        } else {
            Task { [sender = store.sender] in await store.toggleAutomation(automation, from: sender) }
        }
    }

    private var subtitle: String {
        if let trouble = automation.trouble { return trouble }
        var parts = [automation.starts]
        if let project = automation.project, !project.isEmpty { parts.append(project) }
        if automation.waiting > 0 { parts.append(automation.waiting == 1 ? "1 waits on you" : "\(automation.waiting) wait on you") }
        else if automation.inProgress > 0 { parts.append("\(automation.inProgress) in progress") }
        else if automation.isPaused { parts.append("paused") }
        else if let next = automation.nextAt.flatMap(Self.relative) { parts.append("next \(next)") }
        return parts.joined(separator: " · ")
    }

    static func icon(for kind: String?) -> String {
        switch kind {
        case "schedule": return "clock"
        case "github": return "chevron.left.forwardslash.chevron.right"
        case "linear": return "line.3.horizontal.decrease"
        case "webhook": return "antenna.radiowaves.left.and.right"
        case "email": return "envelope"
        case "chat": return "bubble.left"
        case "flow": return "arrow.triangle.branch"
        case "button": return "hand.tap"
        case "plane-review": return "checkmark.seal"
        default: return "clock.arrow.2.circlepath"
        }
    }

    static func relative(_ iso: String) -> String? {
        let parse = ISO8601DateFormatter()
        parse.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = parse.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return nil }
        let minutes = Int(date.timeIntervalSinceNow / 60)
        if minutes < 1 { return "now" }
        if minutes < 60 { return "in \(minutes) min" }
        let hours = Int((Double(minutes) / 60).rounded())
        if hours < 24 { return "in \(hours) h" }
        let days = Int((Double(hours) / 24).rounded())
        return "in \(days) day\(days == 1 ? "" : "s")"
    }
}
