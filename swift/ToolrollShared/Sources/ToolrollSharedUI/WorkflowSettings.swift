import SwiftUI
import ToolrollShared

struct WorkflowText: View {
    let label: String
    @Binding var text: String
    var long = false
    var max: Int?
    var identifier = ""
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: label).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                .accessibilityHidden(true)
            field
            if let max, text.utf16.count > max {
                Text("Use at most \(max) characters.").font(DesignTokens.typeFootnote).foregroundStyle(.red)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var field: some View {
        TextField("", text: $text, axis: long ? .vertical : .horizontal)
            .textFieldStyle(.plain)
            .multilineTextAlignment(.leading)
            .lineLimit(long ? nil : 1)
            .fixedSize(horizontal: false, vertical: long)
            .foregroundStyle(.primary)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            #if os(macOS)
            .padding(8)
            .frame(minHeight: long ? 80 : 32, alignment: long ? .topLeading : .leading)
            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 8))
            #else
            .frame(minHeight: long ? 66 : 28, alignment: long ? .topLeading : .leading)
            #endif
            .accessibilityLabel(Text(verbatim: label))
            .accessibilityIdentifier(identifier)
    }
}

struct WorkflowLine<Control: View>: View {
    let label: String
    @ViewBuilder let control: () -> Control
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let layout = size.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 12))
        layout {
            Text(verbatim: label).foregroundStyle(.primary).fixedSize(horizontal: false, vertical: true)
                .layoutPriority(2).accessibilityHidden(true)
            if !size.isAccessibilitySize { Spacer(minLength: 0) }
            control().labelsHidden().layoutPriority(1)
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
    @State private var unit: Int
    @State private var amount: String
    @Environment(\.toolrollThemeColors) private var colors
    @ScaledMetric(relativeTo: .body) private var width = 56.0
    private let longest = 43_200

    init(label: String, minutes: Binding<Int>) {
        self.label = label
        _minutes = minutes
        let value = minutes.wrappedValue
        let unit = value > 0 ? [1_440, 60].first { value.isMultiple(of: $0) } ?? 1 : 1_440
        _unit = State(initialValue: unit)
        _amount = State(initialValue: value > 0 ? String(value / unit) : "")
    }

    private var units: some View {
        WorkflowMenu(label: label + ", unit", selection: $unit, choices: [(1, "minutes"), (60, "hours"), (1_440, "days")])
        .labelsHidden().fixedSize()
        .onChange(of: unit) { write() }
    }

    var body: some View {
        WorkflowLine(label: label) {
            HStack(spacing: 4) {
                TextField("", text: $amount)
                    .textFieldStyle(.plain).multilineTextAlignment(.trailing).monospacedDigit()
                    .frame(width: width)
                    #if os(iOS)
                    .keyboardType(.numberPad)
                    #else
                    .padding(.horizontal, 8).frame(height: 28)
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 8))
                    #endif
                    .accessibilityLabel(Text(verbatim: label))
                    .onChange(of: amount) { _, text in
                        let digits = text.filter { $0.isASCII && $0.isNumber }
                        if digits != text { amount = digits } else { write() }
                    }
                units
            }
        }
        .onChange(of: minutes) { _, value in
            if value != total { amount = value > 0 ? String(value / unit) : "" }
        }
    }

    private var total: Int { min(longest, (Int(amount) ?? 0) * unit) }
    private func write() { if total != minutes { minutes = total } }
}

private struct WorkflowPairs: View {
    let field: WorkflowEdit.Field
    @Binding var value: WorkflowValue?
    @State private var rows: [[String]]

    init(field: WorkflowEdit.Field, value: Binding<WorkflowValue?>) {
        self.field = field
        _value = value
        _rows = State(initialValue: Self.rows(value.wrappedValue))
    }

    private static func rows(_ value: WorkflowValue?) -> [[String]] {
        guard case .object(let map) = value else { return [] }
        return map.keys.sorted().map { [$0, map[$0]?.text ?? ""] }
    }

    private var map: WorkflowValue {
        .object(Dictionary(rows.filter { !$0[0].isEmpty }.map { ($0[0], WorkflowValue.string($0[1])) }) { _, last in last })
    }

    var body: some View {
        ForEach(rows.indices, id: \.self) { index in
            WorkflowEntry(name: "\(field.label) \(index + 1)", remove: { rows.remove(at: index) }) {
                ForEach([0, 1], id: \.self) { part in
                    WorkflowText(label: field.item?[part].label ?? field.label, text: Binding(
                        get: { rows.indices.contains(index) ? rows[index][part] : "" },
                        set: { if rows.indices.contains(index) { rows[index][part] = $0 } }
                    ), max: field.item?[part].max)
                }
            }
        }
        .onChange(of: rows) { if value != map { value = map } }
        .onChange(of: value) { if value != map { rows = Self.rows(value) } }
        if rows.count < field.max ?? Int.max {
            Button(field.add ?? "Add") { rows.append(["", ""]) }.workflowAction()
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
                         identifier: "workflow.field." + path)
        case "time": clock
        case "toggle":
            toggle(isOn: Binding(get: { current == .bool(true) }, set: { value[path] = .bool($0) }))
        case "choice": choices(field.options ?? [])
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
                WorkflowPairs(field: field, value: Binding(get: { value[path] }, set: { value[path] = $0 }))
            } else {
                entries(current?.list ?? [])
            }
        default:
            WorkflowLine(label: field.label) {
                Text(verbatim: current?.text ?? "—").foregroundStyle(.secondary).textSelection(.enabled)
            }
            .accessibilityElement(children: .combine)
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
            WorkflowMenu(label: label, selection: selection, choices: choices)
                #if os(macOS)
                .fixedSize()
                #endif
        }
    }

    private func choices(_ options: [WorkflowEdit.Field.Option]) -> some View {
        let item = item
        let index = options.firstIndex { $0.matches(item) } ??
            options.firstIndex { $0.set[field.path].map { $0 != .null && $0 == current } ?? false } ?? -1
        let text = current?.text ?? ""
        let unset = index < 0 ? [(-1, text.isEmpty ? field.empty ?? "Choose" : text)] : []
        return menu(field.label, selection: Binding(get: { index }, set: { choice in
            guard options.indices.contains(choice) else { return }
            var updated = item
            updated.patch(options[choice].set)
            value[String(prefix.dropLast())] = updated
        }), unset + options.indices.map { ($0, options[$0].label) })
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
