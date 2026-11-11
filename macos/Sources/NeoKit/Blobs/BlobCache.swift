// The blob cache: content-addressed bytes (avatars, long comments) kept by
// their SHA-256, so a picture fetched once is not fetched again on the next
// launch or the next reconnect.
//
//   DiskBlobCache    one file per blob in Application Support
//                    (org.thenets.mumbleneo.mac/blobs/<64 hex>), least
//                    recently used evicted past a size cap
//   MemoryBlobCache  the same in memory (NEO_EPHEMERAL, test mode, tests)
//
// Everything read back is checked against its name (a damaged file is a
// miss), and nothing is stored under a name that is not its hash.
//
// Deleting is narrow on purpose: the cache removes only regular files whose
// name is exactly 64 lowercase hex digits, directly inside its own
// directory, each through CachePath.checked. It never deletes a directory,
// never recurses, never follows a symlink, and never touches a file it did
// not name.

import CryptoKit
import Foundation

public enum BlobHash {
    /// Lowercase hex of a hash.
    public static func hex(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined() }

    /// The SHA-256 of some bytes.
    public static func sha256(_ d: Data) -> Data { Data(SHA256.hash(data: d)) }

    /// A file name the cache may own: exactly 64 lowercase hex digits.
    public static func isName(_ s: String) -> Bool {
        s.utf8.count == 64 && s.utf8.allSatisfy { (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }
    }
}

/// A second-level store for verified blobs. Thread-safe.
public protocol BlobCaching: Sendable {
    /// The bytes stored for this hash, verified; nil on a miss.
    func get(_ hash: Data) -> Data?
    /// Store bytes under their hash; ignored when they do not match it.
    func put(_ hash: Data, _ data: Data)
}

public final class MemoryBlobCache: BlobCaching, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Data: Data] = [:]
    private var order: [Data] = []
    private var total = 0
    public let capBytes: Int

    public init(capBytes: Int = 32 << 20) { self.capBytes = capBytes }

    public func get(_ hash: Data) -> Data? {
        lock.withLock {
            guard let d = items[hash] else { return nil }
            order.removeAll { $0 == hash }
            order.append(hash)
            return d
        }
    }

    public func put(_ hash: Data, _ data: Data) {
        guard data.count <= capBytes, BlobHash.sha256(data) == hash else { return }
        lock.withLock {
            if items[hash] == nil { total += data.count }
            items[hash] = data
            order.removeAll { $0 == hash }
            order.append(hash)
            while total > capBytes, let old = order.first {
                order.removeFirst()
                total -= items.removeValue(forKey: old)?.count ?? 0
            }
        }
    }
}

/// The only way the disk cache turns a name into a path it reads, writes or deletes.
public enum CachePath {
    /// `directory/name` when name is a cache name (64 lowercase hex digits)
    /// and the result is directly inside directory; nil otherwise.
    public static func checked(_ directory: URL, _ name: String) -> URL? {
        guard BlobHash.isName(name) else { return nil }
        let dir = directory.standardizedFileURL
        let url = dir.appendingPathComponent(name, isDirectory: false).standardizedFileURL
        guard url.deletingLastPathComponent().standardizedFileURL.path == dir.path, url.lastPathComponent == name else { return nil }
        return url
    }
}

public final class DiskBlobCache: BlobCaching, @unchecked Sendable {
    /// Where the files are (symlinks in the path resolved once, at init).
    public let directory: URL
    public let capBytes: Int
    private let fm = FileManager.default
    private let lock = NSLock()
    /// name -> (size, last use); built from the directory on first use.
    private var index: [String: (size: Int, used: Date)]?
    private var total = 0

    /// The default place: ~/Library/Application Support/org.thenets.mumbleneo.mac/blobs.
    public static func defaultDirectory() throws -> URL {
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        return base.appendingPathComponent("org.thenets.mumbleneo.mac", isDirectory: true).appendingPathComponent("blobs", isDirectory: true)
    }

    public static let defaultCap = 64 << 20

    public init(directory: URL, capBytes: Int = DiskBlobCache.defaultCap) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let resolved = directory.resolvingSymlinksInPath().standardizedFileURL
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDir), isDir.boolValue else {
            throw CocoaError(.fileWriteInvalidFileName)
        }
        self.directory = resolved
        self.capBytes = capBytes
    }

    public func get(_ hash: Data) -> Data? {
        let name = BlobHash.hex(hash)
        guard let url = CachePath.checked(directory, name) else { return nil }
        return lock.withLock {
            loadIndex()
            guard index?[name] != nil, isRegularFile(url), let d = try? Data(contentsOf: url) else { return nil }
            guard BlobHash.sha256(d) == hash else {
                // Damaged on disk: drop it, fetch it again.
                remove(name)
                return nil
            }
            let now = Date()
            index?[name]?.used = now
            try? fm.setAttributes([.modificationDate: now], ofItemAtPath: url.path)
            return d
        }
    }

    public func put(_ hash: Data, _ data: Data) {
        let name = BlobHash.hex(hash)
        guard data.count <= capBytes, BlobHash.sha256(data) == hash, let url = CachePath.checked(directory, name) else { return }
        lock.withLock {
            loadIndex()
            if index?[name] != nil { return }
            do { try data.write(to: url, options: .atomic) } catch { return }
            index?[name] = (data.count, Date())
            total += data.count
            evictLocked()
        }
    }

    /// Bytes on disk the cache accounts for.
    public var size: Int { lock.withLock { loadIndex(); return total } }

    /// Remove least recently used files until the total is under the cap.
    public func evict() { lock.withLock { loadIndex(); evictLocked() } }

    private func evictLocked() {
        guard total > capBytes, let idx = index else { return }
        for (name, _) in idx.sorted(by: { $0.value.used < $1.value.used }) {
            if total <= capBytes { break }
            remove(name)
        }
    }

    /// Delete one cache file: a checked name, a regular file (not a link, not a directory).
    private func remove(_ name: String) {
        let size = index?.removeValue(forKey: name)?.size ?? 0
        total -= size
        guard let url = CachePath.checked(directory, name), isRegularFile(url) else { return }
        try? fm.removeItem(at: url)
    }

    /// lstat semantics: the item itself, a symlink is not followed.
    private func isRegularFile(_ url: URL) -> Bool {
        (try? fm.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType) == .typeRegular
    }

    private func loadIndex() {
        guard index == nil else { return }
        var idx: [String: (size: Int, used: Date)] = [:]
        total = 0
        let keys: [URLResourceKey] = [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey]
        let items = (try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])) ?? []
        for url in items {
            let name = url.lastPathComponent
            guard BlobHash.isName(name), let v = try? url.resourceValues(forKeys: Set(keys)),
                  v.isRegularFile == true, v.isSymbolicLink != true else { continue }
            let size = v.fileSize ?? 0
            idx[name] = (size, v.contentModificationDate ?? .distantPast)
            total += size
        }
        index = idx
    }
}
