import SwiftUI
import ToolrollShared

struct WorkflowText: View {
    let label: String
    @Binding var text: String
    var long = false
    var max: Int?
    var identifier = ""
    /// Toolroll fills this in when the step runs, so there is a menu of what to insert.
    var fills = false
    /// Under Details a fill-in shows as it is saved.
    var raw = false
    @Environment(\.workflowFillIns) private var fillIns
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.self) private var environment
    @Environment(\.dynamicTypeSize) private var size
    @State private var handle = WorkflowFillInHandle()
    /// A text that has had several lines stays a growing field, so no break is hidden or lost.
    @State private var lines = false
    #if os(iOS)
    @FocusState private var focused: Bool
    #endif

    private var wraps: Bool { long || lines || text.contains(where: \.isNewline) || Self.onPhone && size.isAccessibilitySize }
    #if os(iOS)
    private static let onPhone = true
    #else
    private static let onPhone = false
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: label).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                if fills, let fillIns {
                    Spacer(minLength: 0)
                    WorkflowInsertMenu(label: label, fillIns: fillIns, handle: handle)
                }
            }
            Group {
                if fills, let fillIns {
                    WorkflowFillInField(label: label, identifier: identifier, text: $text, style: style, fillIns: fillIns, handle: handle)
                } else {
                    field
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
            #if os(macOS)
            .padding(8)
            .frame(minHeight: long ? 80 : 32, alignment: long ? .topLeading : .leading)
            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 8))
            #else
            .frame(minHeight: long ? 66 : 28, alignment: long ? .topLeading : .leading)
            #endif
            if let max, text.utf16.count > max {
                Text("Use at most \(max) characters.").font(DesignTokens.typeFootnote).foregroundStyle(.red)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var style: WorkflowFillInStyle {
        .init(ink: ToolrollColor.mix(colors.tint, DesignTokens.textPrimary, 0.2, in: environment).resolve(in: environment),
              fill: colors.tint.opacity(0.1).resolve(in: environment), raw: raw, long: long, spaced: !identifier.hasSuffix(".url"))
    }

    private var field: some View {
        TextField("", text: Binding(get: { text }, set: { typed in
            let kept = WorkflowTyping.kept(typed, was: text, long: long)
            #if os(iOS)
            if kept == text, typed != text { focused = false }
            #endif
            text = kept
        }), axis: wraps ? .vertical : .horizontal)
            .textFieldStyle(.plain)
            .multilineTextAlignment(.leading)
            .lineLimit(wraps ? nil : 1)
            .fixedSize(horizontal: false, vertical: wraps)
            .foregroundStyle(.primary)
            #if os(iOS)
            .focused($focused)
            #endif
            .onChange(of: text, initial: true) { _, text in if text.contains(where: \.isNewline) { lines = true } }
            .accessibilityLabel(Text(verbatim: label))
            .accessibilityIdentifier(identifier)
    }
}

struct WorkflowLine<Control: View>: View {
    let label: String
    @ViewBuilder let control: () -> Control
    @Environment(\.dynamicTypeSize) private var size

    private func row(stacked: Bool) -> some View {
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            Text(verbatim: label).foregroundStyle(.primary).fixedSize(horizontal: false, vertical: true)
                .layoutPriority(2).accessibilityHidden(true)
            if !stacked { Spacer(minLength: 0) }
            control().labelsHidden().layoutPriority(1)
        }
    }

    var body: some View {
        Group {
            #if os(macOS)
            // In the narrow side panel, a long choice goes under its label.
            ViewThatFits(in: .horizontal) { row(stacked: false); row(stacked: true) }
            #else
            row(stacked: size.isAccessibilitySize)
            #endif
        }
        .padding(.vertical, size.isAccessibilitySize ? 12 : 0)
        .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
    }
}

struct WorkflowMenu<Value: Hashable>: View {
    let label: String
    @Binding var selection: Value
    let choices: [(value: Value, label: String)]
    @Environment(\.dynamicTypeSize) private var size

    private var picker: some View {
        Picker(label, selection: $selection) {
            ForEach(choices.indices, id: \.self) { i in Text(verbatim: choices[i].label).tag(choices[i].value) }
        }
    }

    var body: some View {
        #if os(iOS)
        let chosen = choices.first { $0.value == selection }?.label ?? ""
        Menu { picker.pickerStyle(.inline).labelsHidden() } label: {
            HStack(spacing: 4) {
                Text(verbatim: chosen)
                    .multilineTextAlignment(size.isAccessibilitySize ? .leading : .trailing)
                    .fixedSize(horizontal: false, vertical: true)
                Image(systemName: "chevron.up.chevron.down").imageScale(.small).accessibilityHidden(true)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityValue(Text(verbatim: chosen))
        #else
        picker.pickerStyle(.menu)
        #endif
    }
}

private struct WorkflowDuration: View {
    let label: String
    @Binding var minutes: Int
    @State private var length: WorkflowLength
    @State private var amount: String
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.dynamicTypeSize) private var size
    @ScaledMetric(relativeTo: .body) private var width = 56.0

    init(label: String, minutes: Binding<Int>) {
        self.label = label
        _minutes = minutes
        let length = WorkflowLength(minutes: minutes.wrappedValue)
        _length = State(initialValue: length)
        _amount = State(initialValue: length.amount)
    }

    private func show(_ next: WorkflowLength) {
        length = next
        if amount != next.amount { amount = next.amount }
        if minutes != next.minutes { minutes = next.minutes }
    }

    private var units: some View {
        WorkflowMenu(label: label + ", unit", selection: Binding(get: { length.unit }, set: { unit in
            var next = length
            next.choose(unit)
            show(next)
        }), choices: [(1, "minutes"), (60, "hours"), (1_440, "days")])
        .labelsHidden()
        .fixedSize(horizontal: !size.isAccessibilitySize, vertical: true)
    }

    var body: some View {
        let stacked = size.isAccessibilitySize
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 4))
        WorkflowLine(label: label) {
            layout {
                TextField("", text: $amount)
                    .textFieldStyle(.plain).multilineTextAlignment(stacked ? .leading : .trailing).monospacedDigit()
                    .frame(maxWidth: stacked ? .infinity : width)
                    #if os(iOS)
                    .keyboardType(.numberPad)
                    #else
                    .padding(.horizontal, 8).frame(height: 28)
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 8))
                    #endif
                    .accessibilityLabel(Text(verbatim: label))
                    .onChange(of: amount) { _, text in
                        guard text != length.amount else { return }
                        var next = length
                        next.enter(text)
                        show(next)
                    }
                units
            }
        }
        .onChange(of: minutes) { _, value in
            var next = length
            next.reload(value)
            if next != length { show(next) }
        }
    }
}

private struct WorkflowPairFields: View {
    let field: WorkflowEdit.Field
    @Binding var value: WorkflowValue?
    @State private var edited: WorkflowPairs

    init(field: WorkflowEdit.Field, value: Binding<WorkflowValue?>) {
        self.field = field
        _value = value
        _edited = State(initialValue: WorkflowPairs(value.wrappedValue))
    }

    private var pairs: WorkflowPairs { edited.value == value ? edited : WorkflowPairs(value) }

    private func edit(_ change: (inout WorkflowPairs) -> Void) {
        var next = pairs
        change(&next)
        edited = next
        if value != next.value { value = next.value }
    }

    var body: some View {
        let rows = pairs.rows
        ForEach(rows.indices, id: \.self) { index in
            WorkflowEntry(name: "\(field.label) \(index + 1)", remove: { edit { $0.remove(index) } }) {
                ForEach([0, 1], id: \.self) { part in
                    WorkflowText(label: field.item?[part].label ?? field.label, text: Binding(
                        get: { pairs.rows.indices.contains(index) ? pairs.rows[index][part] : "" },
                        set: { text in edit { $0.set(text, row: index, part: part) } }
                    ), max: field.item?[part].max, fills: part == 1 && WorkflowEdit.filled.contains(field.path), raw: true)
                }
            }
        }
        if rows.count < field.max ?? Int.max {
            Button(field.add ?? "Add") { edit { $0.add() } }.workflowAction()
        }
    }
}

private struct WorkflowEntry<Fields: View>: View {
    let name: String
    let remove: (() -> Void)?
    @ViewBuilder let fields: () -> Fields

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 8) { fields() }
            if let remove {
                Button(role: .destructive, action: remove) {
                    Image(systemName: "minus.circle").foregroundStyle(.secondary)
                        #if os(iOS)
                        .frame(width: 44, height: 44)
                        #else
                        .frame(width: 28, height: 28)
                        #endif
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .help("Remove " + name)
                .accessibilityLabel(Text(verbatim: "Remove " + name))
            }
        }
        #if os(macOS)
        .padding(.bottom, 8)
        #endif
    }
}

struct WorkflowSetting: View {
    let field: WorkflowEdit.Field
    @Binding var value: WorkflowValue
    let steps: [WorkflowValue]
    let stepID: String
    var prefix = ""
    private var path: String { prefix + field.path }
    private var current: WorkflowValue? { value[path] }
    private var item: WorkflowValue { value[String(prefix.dropLast())] ?? .null }

    private func words(_ key: String) -> Binding<String> {
        Binding(get: { value[key]?.text ?? "" }, set: { value[key] = .string($0) })
    }

    private func minutes(_ key: String) -> Binding<Int> {
        Binding(get: {
            guard case .number(let number) = value[key] else { return 0 }
            return NSDecimalNumber(decimal: number).intValue
        }, set: { value[key] = .number(Decimal($0)) })
    }

    var body: some View {
        if field.visible(in: item) { control }
    }

    @ViewBuilder private var control: some View {
        switch field.input {
        case "text", "longText":
            WorkflowText(label: field.label, text: words(path), long: field.input == "longText", max: field.max,
                         identifier: "workflow.field." + path, fills: WorkflowEdit.filled.contains(path), raw: field.isAdvanced)
        case "time": clock
        case "toggle":
            toggle(isOn: Binding(get: { current == .bool(true) }, set: { value[path] = .bool($0) }))
        case "choice":
            choices(field.options ?? [])
            if path == "script" { ForEach(value.scriptGets, id: \.path) { gets($0) } }
        case "step": destination(path, label: field.label, empty: field.empty)
        case "duration": WorkflowDuration(label: field.label, minutes: minutes(path))
        case "percent": percent
        case "limit":
            let enabled = current != nil && current != .null
            toggle(isOn: Binding(get: { enabled }, set: {
                value[path] = $0 ? .object(["minutes": .number(1440), "to": .null]) : nil
            }))
            if enabled {
                WorkflowDuration(label: "Remind after", minutes: minutes(path + ".minutes"))
                if field.empty != nil || current?["to"]?.text.isEmpty == false {
                    destination(path + ".to", label: "Then", empty: field.empty ?? "Keep it here")
                }
            }
        case "list":
            if case .object = current, field.item?.count == 2 {
                WorkflowPairFields(field: field, value: Binding(get: { value[path] }, set: { value[path] = $0 }))
            } else {
                entries(current?.list ?? [])
            }
        default:
            WorkflowLine(label: field.label) {
                Text(verbatim: current?.text ?? "—").foregroundStyle(.secondary).textSelection(.enabled)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: field.label))
            .accessibilityValue(Text(verbatim: current?.text ?? "Not set"))
        }
    }

    private func toggle(isOn: Binding<Bool>) -> some View {
        WorkflowLine(label: field.label) {
            Toggle(field.label, isOn: isOn).toggleStyle(.switch)
                #if os(macOS)
                .controlSize(.small)
                #endif
        }
    }

    @ViewBuilder private var clock: some View {
        let parts = (current?.text ?? "").split(separator: ":").compactMap { Int($0) }
        if parts.count == 2, let date = Calendar.current.date(bySettingHour: parts[0], minute: parts[1], second: 0, of: .now) {
            WorkflowLine(label: field.label) {
                DatePicker(field.label, selection: Binding(get: { date }, set: {
                    let time = Calendar.current.dateComponents([.hour, .minute], from: $0)
                    value[path] = .string(String(format: "%02d:%02d", time.hour ?? 0, time.minute ?? 0))
                }), displayedComponents: .hourAndMinute)
            }
        } else {
            WorkflowText(label: field.label, text: words(path), identifier: "workflow.field." + path)
        }
    }

    private var percent: some View {
        let number: Int = {
            guard case .number(let share) = current else { return field.min ?? 0 }
            return Int(NSDecimalNumber(decimal: share * 100).doubleValue.rounded())
        }()
        return WorkflowLine(label: field.label) {
            HStack(spacing: 8) {
                Text(verbatim: "\(number)%").monospacedDigit().foregroundStyle(.secondary).accessibilityHidden(true)
                Stepper(field.label, value: Binding(get: { number }, set: { value[path] = .number(Decimal($0) / 100) }),
                        in: Swift.min(field.min ?? 0, number)...Swift.max(field.max ?? 100, number))
                    .accessibilityValue("\(number)%")
            }
        }
    }

    private func menu<Choice: Hashable>(_ label: String, selection: Binding<Choice>,
                                        _ choices: [(value: Choice, label: String)]) -> some View {
        WorkflowLine(label: label) {
            let menu = WorkflowMenu(label: label, selection: selection, choices: choices)
            #if os(macOS)
            // A choice wider than the panel is cut short rather than pushing the panel wider.
            ViewThatFits(in: .horizontal) { menu.fixedSize(); menu }
            #else
            menu
            #endif
        }
    }

    /// The step keeps these when another script is chosen, so they are said where that is done.
    private func gets(_ one: (path: String, said: String, take: String)) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(verbatim: one.said).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("workflow.gets." + one.path)
            Spacer(minLength: 0)
            Button("Take away") { value[one.path] = nil }.buttonStyle(.borderless)
                .accessibilityLabel(Text(verbatim: one.take)).accessibilityIdentifier("workflow.take." + one.path)
        }
        .font(DesignTokens.typeFootnote)
    }

    private func choices(_ options: [WorkflowEdit.Field.Option]) -> some View {
        let item = item
        let index = options.firstIndex { $0.matches(item) } ??
            options.firstIndex { $0.set[field.path].map { $0 != .null && $0 == current } ?? false } ?? -1
        let text = current?.text ?? ""
        let unset = index < 0 ? [(-1, text.isEmpty ? field.empty ?? "Choose" : text)] : []
        return menu(field.label, selection: Binding(get: { index }, set: { choice in
            if options.indices.contains(choice) { choose(options[choice]) }
        }), unset + options.indices.map { ($0, options[$0].label) })
    }

    func choose(_ option: WorkflowEdit.Field.Option) {
        var updated = item
        updated.patch(option.set)
        value[String(prefix.dropLast())] = updated
    }

    private func destination(_ key: String, label: String, empty: String?) -> some View {
        let selected = value[key]?.text ?? ""
        let end = key.hasPrefix("options.") ? "end" : ""
        var choices: [(value: String, label: String)] = []
        if empty != nil || selected.isEmpty || end == "end" { choices.append((end, empty ?? (end == "end" ? "End" : "Choose a step"))) }
        if !selected.isEmpty && selected != end && !steps.contains(where: { $0.id == selected }) { choices.append((selected, selected)) }
        choices += steps.filter { $0.id != stepID || $0.id == selected }.map { ($0.id, $0.title) }
        return menu(label, selection: Binding(get: { selected }, set: {
            value[key] = $0.isEmpty ? .null : .string($0)
        }), choices)
    }

    @ViewBuilder private func entries(_ items: [WorkflowValue]) -> some View {
        let fields = field.item ?? []
        ForEach(items.indices, id: \.self) { index in
            WorkflowEntry(name: "\(field.label) \(index + 1)", remove: items.count > (field.min ?? 0) ? {
                var updated = items
                updated.remove(at: index)
                value[path] = .array(updated)
            } : nil) {
                let base = path + ".\(index)."
                ForEach(fields.indices, id: \.self) { i in
                    if fields[i].input == "list", fields[i].visible(in: items[index]) {
                        Text(verbatim: fields[i].label).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                    }
                    AnyView(WorkflowSetting(field: fields[i], value: $value, steps: steps, stepID: stepID, prefix: base))
                }
                if fields.isEmpty { WorkflowText(label: field.label, text: words(path + ".\(index)")) }
            }
        }
        if items.count < (field.max ?? Int.max) {
            Button(field.add ?? "Add") { value[path] = .array(items + [blank]) }.workflowAction()
        }
    }

    private var blank: WorkflowValue {
        guard let fields = field.item, fields.contains(where: { !$0.path.isEmpty }) else { return .string("") }
        var entry = WorkflowValue.object([:])
        for child in fields {
            if let option = child.options?.first { entry.patch(option.set) }
            else if child.input == "step" { entry[child.path] = .string(field.path == "options" ? "end" : "") }
            else if child.input != "list" { entry[child.path] = .string("") }
        }
        return entry
    }
}
