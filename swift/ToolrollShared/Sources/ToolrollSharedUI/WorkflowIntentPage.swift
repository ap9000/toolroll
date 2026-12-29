#if os(iOS)
import SwiftUI
import ToolrollShared
import UIKit

/// A saved workflow on an iPhone: what it is for, when it runs and what happens to its pull request, then its options.
/// The steps are one row at the end, and open in the step editor.
struct WorkflowIntentPage<Steps: View>: View {
    let model: WorkflowIntentModel
    /// Asks for a change in plain words. Nil on a Mac from before it could answer.
    let ask: WorkflowAdjusting?
    let offline: Bool
    @Environment(\.workflowEditorLabel) private var editorLabel
    let openEditor: (() -> Void)?
    let start: (() -> Void)?
    let close: () -> Void
    /// The step editor, opened at a step.
    @ViewBuilder let steps: (WorkflowEdit, String?, @escaping () -> Void) -> Steps

    @AppStorage("workflow.options.open") private var optionsOpen = true
    @State private var stepsOpen = false
    @State private var editing: Editing?
    @State private var picking = false
    @State private var leaving: Leaving?
    @State private var picked: WorkflowClock?
    /// Options that just came, tinted for a moment.
    @State private var lit: Set<String> = []
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.dynamicTypeSize) private var size

    /// Where to, once what was asked for is let go.
    private struct Leaving { let go: () -> Void }
    private func leave(_ go: @escaping () -> Void) {
        if ask?.holds == true { leaving = Leaving(go: go) } else { go() }
    }

    private struct Editing: Identifiable { let step: String?; var id: String { step ?? "" } }

    var body: some View {
        sheets
            .onChange(of: model.applied) { applied() }
            .onChange(of: model.times) { if !model.spoken.isEmpty { AccessibilityNotification.Announcement(model.spoken).post() } }
            .modifier(WorkflowAskEnds(ask: ask, covered: editing != nil || picking || model.signing != nil))
            .alert("Discard your request?", isPresented: Binding(get: { leaving != nil }, set: { if !$0 { leaving = nil } }), presenting: leaving) { way in
                Button("Discard", role: .destructive) { ask?.reset(); way.go() }
                Button("Keep editing", role: .cancel) {}
            }
            .sensoryFeedback(.selection, trigger: model.intent?.options.map(\.value))
            .sensoryFeedback(.success, trigger: model.saved) { _, new in new != nil && new != .option }
    }

    private var sheets: some View {
        page
            .sheet(item: $editing) { place in steps(model.source, place.step) { editing = nil } }
            .sheet(isPresented: $picking, onDismiss: {
                // One sheet at a time: the review opens once the clock has closed.
                if let clock = picked { model.schedule(clock) }
                picked = nil
            }) {
                WorkflowClockPicker(clock: clock) { (picked, picking) = ($0, false) }
            }
            .sheet(item: Binding(get: { model.signing }, set: { if $0 == nil { model.cancelSigning() } })) { _ in
                WorkflowSigningSheet(model: model, offline: offline, openEditor: openEditor)
            }
    }

    private var page: some View {
        NavigationStack {
            ScrollViewReader { place in
                List {
                    if let intent = model.intent {
                        brief(intent)
                        controls(intent)
                        if !intent.options.isEmpty { options(intent) }
                        plumbing(intent)
                    }
                }
                .phoneWorkflowGroups(colors)
                // A new option can be below the last one that shows.
                .onChange(of: lit) { _, new in if let id = new.first { withAnimation(still ? nil : .smooth(duration: DesignTokens.motionPage)) { place.scrollTo(id, anchor: .center) } } }
            }
            .phoneBottomBar(colors.surfaceWindow) {
                if let ask { WorkflowAdjustBar(ask: ask, model: model, offline: offline) }
            }
            .navigationTitle(model.source.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { leave(close) } }
                if let start {
                    ToolbarItem(placement: .primaryAction) {
                        Button("Start") { leave(start) }.disabled(offline || model.busy).accessibilityIdentifier("workflow.start")
                    }
                }
            }
        }
        .interactiveDismissDisabled(model.busy || ask?.holds == true)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    /// What was asked for is saved. A new option is pointed out where it now is, open or not.
    private func applied() {
        ask?.dismiss()
        guard !model.arrived.isEmpty else { return }
        withAnimation(still ? nil : .smooth(duration: DesignTokens.motionPage)) { (optionsOpen, lit) = (true, model.arrived) }
        model.seen()
        Task {
            try? await Task.sleep(for: .seconds(3))
            withAnimation(still ? nil : .easeOut(duration: DesignTokens.motionPage)) { lit = [] }
        }
    }

    private func brief(_ intent: WorkflowIntent) -> some View {
        Section {
            Text(verbatim: intent.brief)
                .font(DesignTokens.typeTitle2.weight(.regular))
                .foregroundStyle(DesignTokens.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .contentTransition(still ? .identity : .opacity)
                .animation(still ? nil : .easeOut(duration: DesignTokens.motionQuick), value: intent.brief)
                .accessibilityIdentifier("workflow.brief")
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                .listRowSeparator(.hidden)
        }
    }

    // MARK: When and approval

    /// The clock it keeps now, else nine o'clock where this person is.
    private var clock: WorkflowClock {
        model.intent?.when.schedule.flatMap(WorkflowClock.init) ?? WorkflowClock(days: .weekly, hour: 9, minute: 0, zone: TimeZone.current.identifier)
    }

    @ViewBuilder private func controls(_ intent: WorkflowIntent) -> some View {
        Section {
            control(.when, "When", intent.when.label, id: "workflow.when") { whenChoices(intent.when) }
            if let approval = intent.approval {
                control(.approval, "Approval", approval.merges ? "Auto-merge when green" : approval.off, id: "workflow.approval") { approvalChoices(approval) }
            }
        } footer: {
            if offline { Text("Reconnect to make changes.") }
            else if let problem = model.problem, problem.control == .when || problem.control == .approval { failed(problem.said) }
            else if !model.note.isEmpty { Text(verbatim: model.note) }
        }
        .disabled(offline || model.busy)
    }

    @ViewBuilder private func whenChoices(_ when: WorkflowIntent.When) -> some View {
        // With no schedule to pause, how it starts is what it is: by hand, or when something happens.
        if when.pausable { choice(WorkflowIntentModel.manual, current: false) { model.pause() } }
        else { choice(when.label, current: true) {} }
        if when.editable {
            Section {
                if let text = when.schedule, WorkflowClock(text) == nil {
                    // One without a clock, like every two hours, can still be woken as it was.
                    choice(when.pausable ? when.label : "Resume its schedule", current: when.pausable) { model.schedule(text, "Every so often") }
                }
                ForEach([WorkflowClock.Days.daily, .weekdays, .weekly], id: \.self) { days in
                    let offer = clock.on(days)
                    choice(offer.words, current: when.pausable && when.schedule == offer.text) { model.schedule(offer) }
                }
                Button("Day and time…") { picking = true }
            }
        } else if let said = when.said {
            Text(verbatim: said)
        }
    }

    @ViewBuilder private func approvalChoices(_ approval: WorkflowIntent.Approval) -> some View {
        if approval.merges, approval.after != nil {
            choice(approval.off, current: false) { model.stopMerging() }.disabled(!approval.editable)
        } else {
            choice(approval.off, current: !approval.merges) { model.waitToMerge() }
        }
        if approval.editable || approval.merges {
            choice("Auto-merge when green", current: approval.merges) { model.merge() }
        }
        if !approval.editable, let said = approval.said { Text(verbatim: said) }
    }

    private func choice(_ words: String, current: Bool, _ pick: @escaping () -> Void) -> some View {
        Button { if !current { pick() } } label: {
            if current { Label(words, systemImage: "checkmark") } else { Text(verbatim: words) }
        }
    }

    private func control<Choices: View>(_ control: WorkflowIntentModel.Control, _ name: String, _ value: String, id: String,
                                        @ViewBuilder choices: @escaping () -> Choices) -> some View {
        let saving = model.choosing?.control == control
        let shown = saving ? model.choosing?.label ?? value : value
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 12))
        return Menu { choices() } label: {
            HStack(spacing: 8) {
                layout {
                    Text(verbatim: name).foregroundStyle(DesignTokens.textPrimary)
                    if !size.isAccessibilitySize { Spacer(minLength: 0) }
                    Text(verbatim: shown).foregroundStyle(.secondary).multilineTextAlignment(size.isAccessibilitySize ? .leading : .trailing)
                }
                if size.isAccessibilitySize { Spacer(minLength: 0) }
                // One place for all three, so nothing moves while it saves.
                ZStack {
                    if saving { ProgressView().controlSize(.small) }
                    else if model.saved == control { Image(systemName: "checkmark").foregroundStyle(DesignTokens.statusDone).fontWeight(.semibold) }
                    else { Image(systemName: "chevron.up.chevron.down").foregroundStyle(.tertiary) }
                }
                .imageScale(.small)
                .frame(minWidth: 20)
            }
            .font(DesignTokens.typeBody)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, size.isAccessibilitySize ? 8 : 0)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 12))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: name))
        .accessibilityValue(Text(verbatim: saving ? shown + ", saving" : shown))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier(id)
    }

    private func failed(_ said: String) -> some View {
        Text(verbatim: said).foregroundStyle(DesignTokens.statusFailed).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("workflow.problem")
    }

    // MARK: Options

    private func options(_ intent: WorkflowIntent) -> some View {
        Section {
            disclosure("Options", detail: optionsOpen ? nil : intent.summary, open: $optionsOpen, id: "workflow.options")
            if optionsOpen {
                ForEach(intent.options) { option in
                    row(option)
                        .id(option.id)
                        .listRowBackground(ZStack { colors.surfaceCell; if lit.contains(option.id) { colors.tint.opacity(0.16) } })
                        .disabled(offline || model.busy).accessibilityIdentifier("workflow.option." + option.id)
                }
            }
        } footer: {
            // Open, each says it in its own row.
            let unsaved = intent.options.filter { model.unsaved[$0.id] != nil }
            if optionsOpen { Text("Changes save right away, for the next run.") }
            else if !unsaved.isEmpty { failed(unsaved.map { $0.label + ": " + (model.unsaved[$0.id] ?? "") }.joined(separator: "\n")) }
        }
    }

    @ViewBuilder private func row(_ option: WorkflowIntent.Option) -> some View {
        let words = VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: option.label).foregroundStyle(DesignTokens.textPrimary)
            if !option.says.isEmpty { Text(verbatim: option.says).font(DesignTokens.typeFootnote).foregroundStyle(.secondary) }
            if let said = model.unsaved[option.id] { failed(said).font(DesignTokens.typeFootnote) }
        }
        .fixedSize(horizontal: false, vertical: true)
        if option.isToggle {
            Toggle(isOn: Binding(get: { option.isOn }, set: { model.flip(option.id, to: $0 ? "on" : "off") })) { words }
        } else {
            Picker(selection: Binding(get: { option.value }, set: { model.flip(option.id, to: $0) })) {
                ForEach(option.values) { Text(verbatim: $0.label).tag($0.id) }
            } label: { words }
            .pickerStyle(.menu)
        }
    }

    // MARK: Steps

    @ViewBuilder private func plumbing(_ intent: WorkflowIntent) -> some View {
        let editable = model.source.readOnly == nil && !model.source.kinds.isEmpty, count = intent.steps.count
        Section {
            disclosure("\(count) agent step\(count == 1 ? "" : "s")", detail: nil, open: $stepsOpen, id: "workflow.steps")
            if stepsOpen {
                ForEach(intent.steps) { step in
                    if editable {
                        Button { editing = Editing(step: step.id) } label: { row(step, opens: true) }
                            .buttonStyle(.plain).disabled(offline || model.busy)
                            .accessibilityIdentifier("workflow.intent.step." + step.id)
                    } else {
                        row(step, opens: false).accessibilityElement(children: .combine).accessibilityIdentifier("workflow.intent.step." + step.id)
                    }
                }
                if editable {
                    Button("Edit steps") { editing = Editing(step: nil) }.disabled(offline || model.busy).frame(minHeight: 44).accessibilityIdentifier("workflow.editSteps")
                } else if let openEditor, !offline {
                    Button(editorLabel, action: openEditor).frame(minHeight: DesignTokens.targetTouch)
                }
            }
        } footer: {
            if !editable {
                Text(verbatim: model.source.kinds.isEmpty ? restrictedStepsReason : model.source.readOnly ?? "These steps are read-only.")
                    .accessibilityIdentifier("workflow.readOnly")
            }
        }
    }

    private func row(_ step: WorkflowIntent.Step, opens: Bool) -> some View {
        HStack(spacing: 12) {
            WorkflowTile(symbol: step.symbol, color: step.color, side: 32)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: step.title).font(DesignTokens.typeBody).foregroundStyle(DesignTokens.textPrimary)
                Text(verbatim: step.title == step.name ? step.does : step.name).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if opens { Image(systemName: Vocabulary.Symbols.next).font(DesignTokens.typeFootnote).foregroundStyle(.tertiary).accessibilityHidden(true) }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
    }

    /// The whole row opens and closes what is under it.
    private func disclosure(_ name: String, detail: String?, open: Binding<Bool>, id: String) -> some View {
        Button {
            withAnimation(still ? nil : .smooth(duration: DesignTokens.motionPage)) { open.wrappedValue.toggle() }
        } label: {
            let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 12))
            HStack(spacing: 8) {
                layout {
                    Text(verbatim: name).font(DesignTokens.typeHeadline).foregroundStyle(DesignTokens.textPrimary).layoutPriority(1)
                    if !size.isAccessibilitySize { Spacer(minLength: 0) }
                    if let detail {
                        Text(verbatim: detail).font(DesignTokens.typeFootnote).foregroundStyle(.secondary).lineLimit(size.isAccessibilitySize ? 3 : 1).transition(.opacity)
                    }
                }
                if size.isAccessibilitySize { Spacer(minLength: 0) }
                Image(systemName: "chevron.right").imageScale(.small).fontWeight(.semibold).foregroundStyle(.tertiary)
                    .rotationEffect(.degrees(open.wrappedValue ? 90 : 0))
                    .frame(minWidth: 20)
            }
            .padding(.leading, 16).padding(.trailing, 12).padding(.vertical, size.isAccessibilitySize ? 12 : 0)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: name))
        .accessibilityValue(Text(verbatim: open.wrappedValue ? "Expanded" : ["Collapsed", detail].compactMap { $0 }.joined(separator: ", ")))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier(id)
    }
}

/// What one change comes to, in the server's own words, and the one button that signs exactly that.
private struct WorkflowSigningSheet: View {
    let model: WorkflowIntentModel
    let offline: Bool
    @Environment(\.workflowEditorLabel) private var editorLabel
    let openEditor: (() -> Void)?
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        NavigationStack {
            List {
                if let review = model.signing?.review {
                    // Once it is on screen, its button can be pressed.
                    Group { WorkflowSheet.reviewContent(review) }.onAppear { model.shown(review) }
                    if offline { Text("Reconnect to continue.").foregroundStyle(.secondary) }
                } else if case .stopped(let said, _) = model.signing?.stage {
                    Text(verbatim: said).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("workflow.signing.stopped")
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 88).listRowBackground(Color.clear).accessibilityLabel("Loading the review")
                }
            }
            .phoneWorkflowGroups(colors)
            .phoneBottomBar(colors.surfaceWindow) { act }
            .navigationTitle("Review")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(stopped ? "Close" : "Cancel") { model.cancelSigning() }.disabled(model.signing?.saving == true).accessibilityIdentifier("workflow.signing.cancel")
                }
            }
        }
        .interactiveDismissDisabled(model.signing?.saving == true)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private var stopped: Bool { if case .stopped = model.signing?.stage { true } else { false } }

    @ViewBuilder private var act: some View {
        switch model.signing?.stage {
        case .review(let review), .saving(let review):
            let saving = model.signing?.saving == true
            bottom("workflow.signing.confirm", disabled: saving || offline) { model.confirmShown() } label: {
                Label(review.button, systemImage: "faceid").opacity(saving ? 0 : 1).overlay { if saving { ProgressView() } }
            }
        case .stopped(_, again: true):
            bottom("workflow.signing.again", disabled: offline) { model.lookAgain() } label: { Text("Look again") }
        case .stopped(_, again: false):
            if let openEditor, model.signing?.control != .ask { bottom("workflow.signing.editor", disabled: false, openEditor) { Text(editorLabel) } }
        case .loading, nil: EmptyView()
        }
    }

    private func bottom<Words: View>(_ id: String, disabled: Bool, _ press: @escaping () -> Void, @ViewBuilder label: () -> Words) -> some View {
        Button(action: press) { label().frame(maxWidth: .infinity) }
            .buttonStyle(.borderedProminent).buttonBorderShape(.capsule).controlSize(.large)
            .disabled(disabled)
            .padding(.horizontal, 16).padding(.vertical, 8)
            .accessibilityIdentifier(id)
    }
}

extension View {
    /// A bar below what scrolls, which fades out just above it.
    func phoneBottomBar(_ back: Color, @ViewBuilder _ bar: () -> some View) -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) {
            bar().frame(maxWidth: .infinity).background {
                back.ignoresSafeArea(edges: .bottom).overlay(alignment: .top) {
                    LinearGradient(colors: [back.opacity(0), back], startPoint: .top, endPoint: .bottom).frame(height: 24).offset(y: -24)
                }
                .allowsHitTesting(false)
            }
        }
    }
}

/// A day and a time of a person's own, reviewed next like any schedule.
private struct WorkflowClockPicker: View {
    @State var clock: WorkflowClock
    let set: (WorkflowClock) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollThemeColors) private var colors

    private var time: Binding<Date> {
        let calendar = Calendar(identifier: .gregorian)
        return Binding(get: { calendar.date(from: DateComponents(year: 2001, month: 1, day: 1, hour: clock.hour, minute: clock.minute)) ?? .distantPast }, set: {
            let parts = calendar.dateComponents([.hour, .minute], from: $0)
            (clock.hour, clock.minute) = (parts.hour ?? 9, parts.minute ?? 0)
        })
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Repeats", selection: $clock.days) {
                        Text("Every day").tag(WorkflowClock.Days.daily)
                        Text("Weekdays").tag(WorkflowClock.Days.weekdays)
                        Text("Every week").tag(WorkflowClock.Days.weekly)
                    }
                    if clock.days == .weekly {
                        Picker("Day", selection: $clock.weekday) {
                            ForEach([1, 2, 3, 4, 5, 6, 0], id: \.self) { Text(WorkflowClock.weekdayNames[$0]).tag($0) }
                        }
                    }
                    DatePicker("Time", selection: time, displayedComponents: .hourAndMinute)
                } footer: {
                    if clock.zone != TimeZone.current.identifier { Text("In \(clock.zone.replacing("_", with: " ")) time.") }
                }
            }
            .phoneWorkflowGroups(colors)
            .navigationTitle("Day and time")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .safeAreaInset(edge: .bottom) {
                Button { set(clock) } label: { Text("Review").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).buttonBorderShape(.capsule).controlSize(.large)
                    .padding(.horizontal, 16).padding(.vertical, 8)
                    .accessibilityIdentifier("workflow.setSchedule")
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
#endif
