/// Full-resolution uploads use the attachment service's pixel limits before encoding.
public enum ChatImageLimits {
    public static func accepts(width: Int, height: Int) -> Bool {
        width > 0 && height > 0 && width <= 8_192 && height <= 8_192 && width * height <= 40_000_000
    }

    public static let dimensionMessage = "Full resolution allows up to 40 megapixels and 8,192 pixels per side. Choose a smaller image or turn off full resolution."
}
