import Foundation

/// Files dropped on the conversation (iPad). Room in the composer is reserved before anything is read; each file is read
/// in place from the system's copy, bounded, and only when it is a regular file (never a link or a folder). Nothing is
/// copied to disk, so nothing is left behind.
public enum ChatDrops {
    /// How many dropped photos and files the composer takes, given its room; the rest are refused up front.
    public struct Plan: Equatable, Sendable {
        public let photos: Int
        public let files: Int
        public let refused: Int
    }

    public static func plan(photos: Int, files: Int, photoRoom: Int, fileRoom: Int) -> Plan {
        let takePhotos = min(max(0, photos), max(0, photoRoom))
        let takeFiles = min(max(0, files), max(0, fileRoom))
        return Plan(photos: takePhotos, files: takeFiles, refused: max(0, photos) - takePhotos + max(0, files) - takeFiles)
    }

    /// A dropped photo's bytes are re-encoded before upload; anything past this isn't loaded at all.
    public static let maxPhotoBytes = 64 * 1024 * 1024

    /// The bytes of a dropped file: a regular file (not a symbolic link, folder or device), at most `limit` bytes, read
    /// with the same bounded reader as Files.
    public static func read(_ url: URL, limit: Int) throws -> Data {
        var info = stat()
        guard lstat(url.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { throw ChatPrepError.unreadable }
        guard Int64(info.st_size) <= Int64(limit) else { throw ChatPrepError.tooLarge(limitMB: max(1, limit / (1024 * 1024))) }
        return try ChatFileReader.read(url, limit: limit)
    }

    /// Copies an older build left in the temporary folder (`ComposerDrops`): removed at launch.
    public static func sweepLegacyCopies(in temporary: URL = FileManager.default.temporaryDirectory) {
        try? FileManager.default.removeItem(at: temporary.appendingPathComponent("ComposerDrops", isDirectory: true))
    }
}
