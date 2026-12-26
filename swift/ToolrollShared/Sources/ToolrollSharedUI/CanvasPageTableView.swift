import SwiftUI
import ToolrollShared

public struct CanvasPageTableView: View {
    private struct Series {
        let values: [Double?]
        let low, span: Double

        init?(_ cells: [String]) {
            guard let numbers = CanvasPageTable.amounts(cells) else { return nil }
            values = numbers
            let measured = numbers.compactMap { $0 }
            let bottom = min(0, measured.min() ?? 0)
            low = bottom
            let range = max(0, measured.max() ?? 0) - bottom
            span = range == 0 ? 1 : range
        }
    }

    private let table: CanvasPageTable
    private let series: [Series?]
    private let inline: (String) -> AttributedString
    @State private var sorted: Int?
    @State private var descending = false
    @State private var charts = Set<Int>()
    @ScaledMetric private var width: CGFloat = 148

    public init(_ table: CanvasPageTable, inline: @escaping (String) -> AttributedString) {
        self.table = table
        self.inline = inline
        self.series = table.headers.indices.map { column in Series(table.rows.map { $0[column] }) }
    }

    private var order: [Int] {
        guard let column = sorted else { return Array(table.rows.indices) }
        return table.rows.indices.sorted { a, b in
            let left = table.rows[a][column], right = table.rows[b][column]
            if left.isEmpty || right.isEmpty { return !left.isEmpty }
            if let numbers = series[column], let x = numbers.values[a], let y = numbers.values[b] {
                return descending ? x > y : x < y
            }
            return left.localizedStandardCompare(right) == (descending ? .orderedDescending : .orderedAscending)
        }
    }

    private func heading(_ column: Int) -> some View {
        let active = sorted == column
        let label = inline(table.headers[column])
        let name = label.characters.isEmpty ? "column \(column + 1)" : String(label.characters)
        return HStack(spacing: 4) {
            if table.rows.count > 1 {
                Button {
                    if !active { sorted = column; descending = false }
                    else if descending { sorted = nil }
                    else { descending = true }
                } label: {
                    HStack(spacing: 4) {
                        Text(label).multilineTextAlignment(.leading)
                        Image(systemName: active ? (descending ? "arrow.down" : "arrow.up") : "arrow.up.arrow.down")
                    }.frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .accessibilityLabel(Text("Sort by \(name)"))
                .accessibilityValue(active ? (descending ? "Descending" : "Ascending") : "Unsorted")
            } else { Text(label) }
            if series[column] != nil {
                Button {
                    if !charts.insert(column).inserted { charts.remove(column) }
                } label: {
                    Image(systemName: charts.contains(column) ? "chart.bar.fill" : "chart.bar")
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .help(charts.contains(column) ? "Hide chart" : "Show chart")
                .accessibilityLabel(Text("Chart \(name)"))
                .accessibilityValue(charts.contains(column) ? "Shown" : "Hidden")
            }
        }.buttonStyle(.borderless).font(.headline)
    }

    private func cell(_ row: Int, _ column: Int) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(inline(table.rows[row][column])).monospacedDigit().fixedSize(horizontal: false, vertical: true)
            if charts.contains(column), let data = series[column], let value = data.values[row] {
                GeometryReader { proxy in
                    Rectangle().fill(.tint)
                        .frame(width: proxy.size.width * CGFloat(abs(value) / data.span))
                        .offset(x: proxy.size.width * CGFloat((min(0, value) - data.low) / data.span))
                }.frame(height: 8).background(.quaternary).accessibilityHidden(true)
            }
        }
    }

    public var body: some View {
        ScrollView(.horizontal) {
            LazyVStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    ForEach(table.headers.indices, id: \.self) { column in
                        heading(column).frame(width: width, alignment: .leading)
                    }
                }
                ForEach(order, id: \.self) { row in
                    Divider()
                    HStack(alignment: .top, spacing: 8) {
                        ForEach(table.headers.indices, id: \.self) { column in
                            cell(row, column).frame(width: width, alignment: .leading)
                        }
                    }
                }
            }
        }
    }
}
