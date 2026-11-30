import Foundation

public enum CompanionText {
    public static func inlineMarkdown(_ string: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false,
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible
        )
        var attributed = (try? AttributedString(markdown: string, options: options)) ?? AttributedString(string)
        for run in attributed.runs {
            attributed[run.range].link = nil
            attributed[run.range].imageURL = nil
        }
        return attributed
    }
}
