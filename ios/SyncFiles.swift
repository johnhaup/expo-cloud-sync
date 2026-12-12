import CloudKit
import Foundation

/// The files rows name (`SyncTable.fileColumn`): `<documents>/sync-files/<name>`, the directory JS reads
/// (`src/localFiles.ts`). A file is immutable and named by the app; on a record it travels as asset `f` with its
/// name in `n`.
enum SyncFiles {
  static let directoryName = "sync-files"

  enum Outgoing {
    case ready(URL)
    /// Not on this device (never fetched here): the cloud's copy must be left alone.
    case missing
    case tooBig(Int64)
  }

  static func directory() throws -> URL {
    let files = FileManager.default
    let directory = try files
      .url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      .appendingPathComponent(directoryName, isDirectory: true)
    try files.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }

  /// The same rule as `isSyncFileName` in `src/files.ts`: letters, digits, `.`, `_`, `-`, not starting with a
  /// dot, at most 200 characters. A name from the cloud is used as a path component, so nothing else is accepted.
  static func isValid(_ name: String) -> Bool {
    guard let first = name.unicodeScalars.first, name.unicodeScalars.count <= 200 else { return false }
    let alphanumerics = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")
    let allowed = alphanumerics.union(CharacterSet(charactersIn: "._-"))
    return alphanumerics.contains(first) && name.unicodeScalars.allSatisfy { allowed.contains($0) }
  }

  static func outgoing(_ name: String, maxBytes: Int64) -> Outgoing {
    guard isValid(name), let url = try? directory().appendingPathComponent(name),
      let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
      let size = (attributes[.size] as? NSNumber)?.int64Value
    else { return .missing }
    return size > maxBytes ? .tooBig(size) : .ready(url)
  }

  /// Copies a fetched asset to its place, replacing a file of that name in one step. The copy is stamped now:
  /// JS removes files no row names once they are a day old, and this one's row is applied only after this returns.
  /// A failure leaves the file missing; the row is applied all the same and the app shows its placeholder.
  static func store(_ asset: CKAsset, as name: String) {
    guard isValid(name), let source = asset.fileURL, let directory = try? directory() else { return }
    let files = FileManager.default
    let destination = directory.appendingPathComponent(name)
    let temporary = directory.appendingPathComponent(".\(UUID().uuidString).part")
    do {
      try files.copyItem(at: source, to: temporary)
      try files.setAttributes([.modificationDate: Date()], ofItemAtPath: temporary.path)
      guard rename(temporary.path, destination.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
    } catch {
      try? files.removeItem(at: temporary)
    }
  }

  /// Stores the file a fetched or server record carries, before JS hears of the record.
  static func store(from record: CKRecord) {
    guard let name = record["n"] as? String, let asset = record["f"] as? CKAsset else { return }
    store(asset, as: name)
  }
}
