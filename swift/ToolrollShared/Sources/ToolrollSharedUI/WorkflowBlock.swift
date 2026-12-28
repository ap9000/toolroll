import SwiftUI
import ToolrollShared

/// A setting opened from its own word in a sentence.
struct WorkflowWord: Identifiable, Hashable {
    let step, path: String
    /// Which line on the block it is in, when a line under the sentence opens the same setting. Only that word opens it.
    var place = ""
    var id: String { step + "/" + path }
}

struct WorkflowTile: View {
    let symbol: String
    let color: Color
    @ScaledMetric private var side: CGFloat

    init(symbol: String, color: String?, side: CGFloat) {
        self.symbol = symbol
        self.color = Self.color(color)
        _side = ScaledMetric(wrappedValue: side, relativeTo: .body)
    }

    init(_ kind: WorkflowEdit.Kind?, side: CGFloat) {
        self.init(symbol: kind?.block?.symbol ?? kind?.symbol ?? "", color: kind?.block?.color, side: side)
    }

    static func color(_ family: String?) -> Color {
        switch family {
        case "start": DesignTokens.presence4
        case "get": DesignTokens.presence1
        case "choose": DesignTokens.presence6
        case "make": DesignTokens.presence2
        case "ask": DesignTokens.presence3
        case "send": DesignTokens.presence5
        default: Color.gray
        }
    }

    private var known: Bool {
        #if os(macOS)
        NSImage(systemSymbolName: symbol, accessibilityDescription: nil) != nil
        #else
        UIImage(systemName: symbol) != nil
        #endif
    }

    var body: some View {
        // A tile stops growing where the words beside it need the room.
        let side = min(side, 56)
        RoundedRectangle(cornerRadius: side * 0.27, style: .continuous).fill(color.gradient)
            .frame(width: side, height: side)
            .overlay {
                Image(systemName: known ? symbol : "square.stack.3d.up.fill")
                    .font(.system(size: side * 0.46, weight: .semibold)).foregroundStyle(.white)
            }
            .accessibilityHidden(true)
    }
}

/// Lines of words that share a baseline, the way text sets them.
private struct WordLines: Layout {
    let space, leading: CGFloat

    private struct Line { var items: [(index: Int, x: CGFloat)] = []; var width, above, below: CGFloat }

    private func lines(_ views: Subviews, _ width: CGFloat) -> [Line] {
        var lines: [Line] = []
        for index in views.indices {
            let size = views[index].dimensions(in: .init(width: width.isFinite ? width : nil, height: nil))
            let above = size[.firstTextBaseline], below = size.height - above
            if var line = lines.last, line.width + space + size.width <= width {
                line.items.append((index, line.width + space))
                line.width += space + size.width
                line.above = max(line.above, above)
                line.below = max(line.below, below)
                lines[lines.count - 1] = line
            } else {
                lines.append(Line(items: [(index, 0)], width: size.width, above: above, below: below))
            }
        }
        return lines
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let lines = lines(subviews, proposal.width ?? .infinity)
        return CGSize(width: lines.map(\.width).max() ?? 0,
                      height: lines.map { $0.above + $0.below }.reduce(0, +) + leading * CGFloat(max(0, lines.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for line in lines(subviews, bounds.width + 0.5) {
            for item in line.items {
                let baseline = subviews[item.index].dimensions(in: .init(width: bounds.width, height: nil))[.firstTextBaseline]
                subviews[item.index].place(at: CGPoint(x: bounds.minX + item.x, y: y + line.above - baseline),
                                           proposal: .init(width: bounds.width, height: nil))
            }
            y += line.above + line.below + leading
        }
    }
}

/// Opens a word's setting beside it on the Mac. The iPhone opens a sheet of its own.
struct WorkflowWords {
    @Binding var open: WorkflowWord?
    let setting: (WorkflowWord) -> AnyView
}

/// A sentence whose blue words open the setting they name.
struct WorkflowSentenceView: View {
    let parts: [WorkflowSentence.Part]
    let step: String
    var place = ""
    /// Without it nothing can be changed, so nothing is blue.
    let words: WorkflowWords?
    @Environment(\.self) private var environment
    @Environment(\.toolrollThemeColors) private var colors
    @ScaledMetric(relativeTo: .body) private var space = WorkflowMetrics.space

    private struct Piece { let text: String; let part: Int; let path: String?; let first, last: Bool }

    /// Words that touch, like a quote mark and what it opens, stay on one line.
    private var clusters: [[Piece]] {
        var result: [[Piece]] = []
        var touches = false
        for (number, part) in parts.enumerated() {
            let texts = part.text.components(separatedBy: " ")
            let shown = texts.indices.filter { !texts[$0].isEmpty }
            for index in shown {
                let piece = Piece(text: texts[index], part: number, path: part.path, first: index == shown.first, last: index == shown.last)
                if index == 0, touches { result[result.count - 1].append(piece) } else { result.append([piece]) }
            }
            touches = !result.isEmpty && texts.last?.isEmpty == false
        }
        return result
    }

    var body: some View {
        let clusters = clusters
        let blue = ToolrollColor.mix(colors.tint, DesignTokens.textPrimary, 0.2, in: environment)
        WordLines(space: space, leading: 4) {
            ForEach(clusters.indices, id: \.self) { index in
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    ForEach(clusters[index].indices, id: \.self) { piece(clusters[index][$0], blue) }
                }
            }
        }
        #if os(macOS)
        .overlayPreferenceValue(WordPlaces.self) { places in
            if let words { WordSetting(words: words, here: parts.compactMap(\.path).map { WorkflowWord(step: step, path: $0, place: place) }, places: places) }
        }
        #endif
    }

    @ViewBuilder private func piece(_ piece: Piece, _ blue: Color) -> some View {
        if let path = piece.path, let words {
            let word = WorkflowWord(step: step, path: path, place: place)
            let text = Text(verbatim: piece.text).fontWeight(.semibold).foregroundStyle(blue)
                .fixedSize(horizontal: false, vertical: true)
                .background {
                    UnevenRoundedRectangle(topLeadingRadius: piece.first ? 3 : 0, bottomLeadingRadius: piece.first ? 3 : 0,
                                           bottomTrailingRadius: piece.last ? 3 : 0, topTrailingRadius: piece.last ? 3 : 0)
                        .fill(colors.tint.opacity(0.1))
                        .padding(.trailing, piece.last ? -1 : -space).padding(.leading, piece.first ? -1 : 0)
                }
                .contentShape(Rectangle())
                .background {
                    GeometryReader { Color.clear.preference(key: WordPlaces.self, value: [.init(word: word, at: $0.frame(in: .named(WordPlaces.space)))]) }
                }
            // One control for the whole setting. A tap on the rest of its words is taken by the block, which knows where they are.
            if piece.first {
                Button { words.open = word } label: { text }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: parts[piece.part].text))
                    .accessibilityHint("Changes this")
                    .accessibilityIdentifier("workflow.word." + word.id)
            } else {
                text.accessibilityHidden(true)
            }
        } else {
            Text(verbatim: piece.text).fixedSize(horizontal: false, vertical: true).accessibilityHidden(true)
        }
    }
}

#if os(macOS)
/// The open word's setting, under the word. It belongs to the sentence, not to the word: typing changes how many words
/// there are and where they stand, and what is being typed in has to stay open.
private struct WordSetting: View {
    let words: WorkflowWords
    let here: [WorkflowWord]
    let places: [WordPlaces.Place]
    @State private var shown: WorkflowWord?

    var body: some View {
        GeometryReader { space in
            let sentence = space.frame(in: .named(WordPlaces.space))
            let word = places.first { $0.word == shown }?.at.offsetBy(dx: -sentence.minX, dy: -sentence.minY)
            Color.clear
                .popover(isPresented: Binding(get: { shown != nil && words.open == shown }, set: { if !$0, words.open == shown { words.open = nil } }),
                         attachmentAnchor: .rect(.rect(word ?? CGRect(origin: .zero, size: space.size))), arrowEdge: .bottom) {
                    if let shown { words.setting(shown) }
                }
        }
        .allowsHitTesting(false)
        .onChange(of: words.open, initial: true) { _, open in
            shown = open.flatMap { here.contains($0) ? $0 : nil }
        }
    }
}
#endif

/// Where the blue words are, so a touch beside one goes to the nearest. Areas of their own would cover the line above.
private struct WordPlaces: PreferenceKey {
    struct Place: Equatable { let word: WorkflowWord; let at: CGRect }
    static let space = "workflow.words"
    static let defaultValue: [Place] = []
    static func reduce(value: inout [Place], nextValue: () -> [Place]) { value += nextValue() }

    /// Each word answers in an area 44 points high where no other word is nearer.
    static func word(at point: CGPoint, in places: [Place]) -> WorkflowWord? {
        func off(_ place: Place) -> (x: CGFloat, y: CGFloat) {
            (max(place.at.minX - point.x, point.x - place.at.maxX, 0), max(place.at.minY - point.y, point.y - place.at.maxY, 0))
        }
        return places.filter { off($0).x <= 8 && off($0).y <= max(4, (44 - $0.at.height) / 2) }
            .min { off($0).x + off($0).y < off($1).x + off($1).y }?.word
    }
}

private struct WordTaps: ViewModifier {
    let words: WorkflowWords?
    let otherwise: () -> Void
    @State private var places: [WordPlaces.Place] = []

    func body(content: Content) -> some View {
        content
            .onPreferenceChange(WordPlaces.self) { new in MainActor.assumeIsolated { places = new } }
            .onTapGesture(coordinateSpace: .named(WordPlaces.space)) { point in
                if let words, let word = WordPlaces.word(at: point, in: places) { words.open = word } else { otherwise() }
            }
            .coordinateSpace(.named(WordPlaces.space))
    }
}

extension View {
    /// A tap on or beside a blue word opens its setting. Anywhere else does the other thing.
    func workflowTaps(_ words: WorkflowWords?, otherwise: @escaping () -> Void = {}) -> some View {
        modifier(WordTaps(words: words, otherwise: otherwise))
    }
}

/// What a block hands on, on the tab that hangs from it into the next one.
struct WorkflowTab: View {
    let gives: String?
    let color: Color
    @Environment(\.colorScheme) private var scheme
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.down").fontWeight(.bold).imageScale(.small).foregroundStyle(color)
            if let gives { Text(verbatim: gives).fontWeight(.semibold).foregroundStyle(DesignTokens.textSecondary).lineLimit(1) }
        }
        .font(DesignTokens.typeFootnote)
        .padding(.horizontal, 12)
        .frame(height: Self.height(size))
        .background {
            let shape = UnevenRoundedRectangle(bottomLeadingRadius: 8, bottomTrailingRadius: 8, style: .continuous)
            shape.fill(colors.workflowBlock(scheme)).padding(.top, -4)
                .background { shape.inset(by: -WorkflowMetrics.gap).fill(colors.workflowCanvas(scheme)).padding(.top, WorkflowMetrics.gap) }
        }
        .accessibilityHidden(true)
    }

    static func height(_ size: DynamicTypeSize) -> CGFloat {
        #if os(macOS)
        20
        #else
        switch size {
        case ...(.large): 24
        case ...(.xxxLarge): 30
        case ...(.accessibility2): 42
        default: 58
        }
        #endif
    }
}

extension ThemeColors {
    /// On the Mac the window and a cell can be the same white, so a block stands on a field's gray in light and is lifted in dark.
    func workflowCanvas(_ scheme: ColorScheme) -> Color {
        #if os(macOS)
        scheme == .light ? surfaceField : surfaceWindow
        #else
        surfaceWindow
        #endif
    }

    func workflowBlock(_ scheme: ColorScheme) -> Color {
        #if os(macOS)
        composerFill(scheme)
        #else
        surfaceCell
        #endif
    }
}

enum WorkflowMetrics {
    static let gap: CGFloat = 3
    static let pad: CGFloat = 12
    static let radius = DesignTokens.radiusCard
    #if os(macOS)
    static let tile: CGFloat = 28
    static let space = 3.5
    static let indent: CGFloat = 36
    #else
    static let tile: CGFloat = 34
    static let space = 4.5
    static let indent: CGFloat = 40
    #endif
}

/// One solid block. Its background is the block a person opens. The blue words on it are controls of their own.
struct WorkflowBlockCard<Actions: View>: View {
    let tile: WorkflowTile
    let lines: [WorkflowSentence]
    var name: String?
    var asides: [WorkflowSentence] = []
    /// What starts the workflow at this block.
    var begins: [String] = []
    /// What is wrong here, in plain words.
    var notes: [String] = []
    var how: String?
    let step: String
    let words: WorkflowWords?
    /// The block above hangs its tab into this one.
    var joined = false
    /// Too narrow for "Uses AI" beside the sentence, so it goes under it.
    var narrow = true
    /// Its own tab, and what it says.
    var tab = false
    var selected = false
    /// Kept from someone's words just now.
    var untried = false
    let identifier: String
    /// Thumb-friendly explicit step controls on iPhone (Move up, Move down, Add step after).
    var onMoveUp: (() -> Void)? = nil
    var onMoveDown: (() -> Void)? = nil
    var onInsertAfter: (() -> Void)? = nil
    let tap: () -> Void
    @ViewBuilder let actions: () -> Actions
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.colorScheme) private var scheme
    @Environment(\.toolrollThemeColors) private var colors

    private var spoken: String {
        var said: [String] = []
        for one in begins { said.append("Also starts here: " + one) }
        if let name { said.append(name) }
        said += lines.map(\.text)
        said += asides.map(\.text)
        said += notes
        if let howWords { said.append(howWords) }
        if tab, let gives = lines.first?.gives { said.append("Hands on: " + gives) }
        return said.joined(separator: ". ")
    }
    private var howWords: String? {
        let words = [how == "ai" ? "Uses AI" : how == "fixed" ? "Fixed" : nil, untried ? "Not tried yet" : nil].compactMap { $0 }
        return words.isEmpty ? nil : words.joined(separator: " · ")
    }

    var body: some View {
        let drop = WorkflowTab.height(size)
        let shape = RoundedRectangle(cornerRadius: WorkflowMetrics.radius, style: .continuous)
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 12))
        layout {
            tile
            said
            if !narrow, let howWords { howLabel(howWords).fixedSize() }
        }
        .padding(WorkflowMetrics.pad)
        .padding(.top, joined ? drop : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            shape.fill(colors.workflowBlock(scheme))
                .accessibilityElement()
                .accessibilityLabel(Text(verbatim: spoken))
                .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction { tap() }
                .accessibilityActions { actions() }
                .accessibilityIdentifier(identifier)
        }
        .overlay { if selected { shape.strokeBorder(colors.tint, lineWidth: 2).allowsHitTesting(false) } }
        .contentShape(shape)
        .workflowTaps(words, otherwise: tap)
        .overlay(alignment: .bottomLeading) {
            if tab {
                WorkflowTab(gives: lines.first?.gives, color: tile.color)
                    .padding(.leading, WorkflowMetrics.indent).padding(.trailing, WorkflowMetrics.pad)
                    .offset(y: drop).allowsHitTesting(false)
            }
        }
    }

    private var said: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(begins, id: \.self) { said($0, "arrow.turn.down.right", before: "Also starts here: ") }
            if let name {
                Text(verbatim: name).font(DesignTokens.typeFootnote).foregroundStyle(.secondary).accessibilityHidden(true)
            }
            ForEach(lines.indices, id: \.self) { WorkflowSentenceView(parts: lines[$0].parts, step: step, words: words).fontWeight(.medium) }
            ForEach(asides.indices, id: \.self) {
                WorkflowSentenceView(parts: asides[$0].parts, step: step, place: "aside.\($0)", words: words)
                    .font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
            }
            ForEach(notes, id: \.self) { said($0, "exclamationmark.triangle") }
            #if os(iOS)
            if narrow && (howWords != nil || hasPhoneControls) {
                HStack(spacing: 8) {
                    if let howWords { howLabel(howWords) }
                    Spacer(minLength: 4)
                    if hasPhoneControls { phoneStepControls }
                }
            }
            #else
            if narrow, let howWords { howLabel(howWords) }
            #endif
        }
        .font(DesignTokens.typeBody)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    #if os(iOS)
    private var hasPhoneControls: Bool {
        onMoveUp != nil || onMoveDown != nil || onInsertAfter != nil
    }

    private var phoneStepControls: some View {
        HStack(spacing: 4) {
            if let onMoveUp {
                Button(action: onMoveUp) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .frame(width: 34, height: 34)
                        .background(colors.surfaceField, in: Circle())
                        .frame(minWidth: 38, minHeight: 38)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Move up")
                .accessibilityIdentifier("workflow.moveUp." + step)
            }
            if let onMoveDown {
                Button(action: onMoveDown) {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .frame(width: 34, height: 34)
                        .background(colors.surfaceField, in: Circle())
                        .frame(minWidth: 38, minHeight: 38)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Move down")
                .accessibilityIdentifier("workflow.moveDown." + step)
            }
            if let onInsertAfter {
                Button(action: onInsertAfter) {
                    Image(systemName: "plus")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(DesignTokens.tintAction)
                        .frame(width: 34, height: 34)
                        .background(colors.tint.opacity(0.12), in: Circle())
                        .frame(minWidth: 38, minHeight: 38)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Add step after")
                .accessibilityIdentifier("workflow.insertAfter." + step)
            }
        }
    }
    #endif

    private func said(_ words: String, _ symbol: String, before: String = "") -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Image(systemName: symbol).imageScale(.small)
            Text(verbatim: before + words).fixedSize(horizontal: false, vertical: true)
        }
        .font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
        .accessibilityHidden(true)
    }

    private func howLabel(_ words: String) -> some View { WorkflowHow(how: how, after: words).accessibilityHidden(true) }
}

/// What the Mac's side panel is about.
struct WorkflowPanelHeading: View {
    let tile: WorkflowTile
    let title, about: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                tile
                Text(verbatim: title).font(DesignTokens.typeTitle2).fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
            }
            if !about.isEmpty {
                Text(verbatim: about).font(DesignTokens.typeCallout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
