import Foundation
import Testing

@testable import NeoKit

@Suite("BlobCache")
struct BlobCacheTests {
    static func blob(_ n: Int, _ seed: UInt8) -> (Data, Data) {
        let d = Data((0..<n).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ Int(seed)) })
        return (BlobHash.sha256(d), d)
    }

    /// A fresh directory under the temporary folder (the OS clears it; tests remove only what they made).
    static func tempDir() -> URL {
        let u = FileManager.default.temporaryDirectory.appendingPathComponent("neo-blobcache-\(UUID().uuidString)", isDirectory: true)
        try! FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }

    static func names(_ dir: URL) -> Set<String> {
        Set((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? [])
    }

    @Test func checkedPathsAreCacheNamesDirectlyInside() {
        let dir = URL(fileURLWithPath: "/tmp/cache")
        let good = String(repeating: "ab", count: 32)
        #expect(CachePath.checked(dir, good)?.path == "/tmp/cache/\(good)")
        #expect(CachePath.checked(dir, good.uppercased()) == nil)
        #expect(CachePath.checked(dir, String(good.dropLast())) == nil)
        #expect(CachePath.checked(dir, good + "0") == nil)
        #expect(CachePath.checked(dir, "../" + String(good.dropFirst(3))) == nil)
        #expect(CachePath.checked(dir, "..") == nil)
        #expect(CachePath.checked(dir, "") == nil)
        #expect(CachePath.checked(dir, String(repeating: "a", count: 31) + "/" + String(repeating: "a", count: 32)) == nil)
        #expect(CachePath.checked(dir, String(repeating: "g", count: 64)) == nil)
    }

    @Test func roundTripsAndPersists() throws {
        let dir = Self.tempDir()
        let c = try DiskBlobCache(directory: dir, capBytes: 1 << 20)
        let (h, d) = Self.blob(1000, 1)
        #expect(c.get(h) == nil)
        c.put(h, d)
        #expect(c.get(h) == d)
        #expect(Self.names(c.directory).contains(BlobHash.hex(h)))
        // A new instance finds it on disk.
        let again = try DiskBlobCache(directory: dir, capBytes: 1 << 20)
        #expect(again.get(h) == d)
        #expect(again.size == 1000)
    }

    @Test func refusesBytesThatAreNotTheirHashAndDropsDamagedFiles() throws {
        let dir = Self.tempDir()
        let c = try DiskBlobCache(directory: dir)
        let (h, d) = Self.blob(500, 2)
        c.put(h, Data(d.reversed()))
        #expect(c.get(h) == nil)
        #expect(!Self.names(c.directory).contains(BlobHash.hex(h)))
        c.put(h, d)
        try Data("garbage".utf8).write(to: c.directory.appendingPathComponent(BlobHash.hex(h)))
        #expect(c.get(h) == nil)
        #expect(!Self.names(c.directory).contains(BlobHash.hex(h)))
    }

    @Test func evictsTheLeastRecentlyUsed() throws {
        let c = try DiskBlobCache(directory: Self.tempDir(), capBytes: 3000)
        let a = Self.blob(1200, 1), b = Self.blob(1200, 2), x = Self.blob(1200, 3)
        c.put(a.0, a.1)
        Thread.sleep(forTimeInterval: 0.01)
        c.put(b.0, b.1)
        Thread.sleep(forTimeInterval: 0.01)
        #expect(c.get(a.0) == a.1) // a is now the most recent
        Thread.sleep(forTimeInterval: 0.01)
        c.put(x.0, x.1)
        #expect(c.size <= 3000)
        #expect(c.get(b.0) == nil)
        #expect(c.get(a.0) == a.1)
        #expect(c.get(x.0) == x.1)
        #expect(!Self.names(c.directory).contains(BlobHash.hex(b.0)))
    }

    @Test func evictionNeverTouchesWhatItDidNotName() throws {
        let dir = Self.tempDir()
        let fm = FileManager.default
        // Foreign things in the cache directory: a file, a directory with a
        // cache-like name, and a symlink with a cache name to a file outside.
        let outside = Self.tempDir().appendingPathComponent("keep.bin")
        try Data(repeating: 7, count: 5000).write(to: outside)
        try Data(repeating: 1, count: 5000).write(to: dir.appendingPathComponent("notes.txt"))
        let dirName = String(repeating: "c", count: 64)
        try fm.createDirectory(at: dir.appendingPathComponent(dirName), withIntermediateDirectories: false)
        try Data(repeating: 2, count: 10).write(to: dir.appendingPathComponent(dirName).appendingPathComponent("inner"))
        let linkName = String(repeating: "d", count: 64)
        try fm.createSymbolicLink(at: dir.appendingPathComponent(linkName), withDestinationURL: outside)

        let c = try DiskBlobCache(directory: dir, capBytes: 2000)
        #expect(c.size == 0)
        for i in 0..<6 {
            let (h, d) = Self.blob(900, UInt8(10 + i))
            c.put(h, d)
        }
        c.evict()
        #expect(c.size <= 2000)
        let left = Self.names(c.directory)
        #expect(left.contains("notes.txt"))
        #expect(left.contains(dirName))
        #expect(left.contains(linkName))
        #expect(fm.fileExists(atPath: dir.appendingPathComponent(dirName).appendingPathComponent("inner").path))
        #expect(try Data(contentsOf: outside) == Data(repeating: 7, count: 5000))
        // Reading through the symlink's name is a miss, never the outside file.
        #expect(c.get(Data(repeating: 0xdd, count: 32)) == nil)
    }

    @Test func memoryCacheIsAnLRUToo() {
        let c = MemoryBlobCache(capBytes: 2500)
        let a = Self.blob(1000, 1), b = Self.blob(1000, 2), x = Self.blob(1000, 3)
        c.put(a.0, a.1)
        c.put(b.0, b.1)
        _ = c.get(a.0)
        c.put(x.0, x.1)
        #expect(c.get(b.0) == nil)
        #expect(c.get(a.0) == a.1)
        #expect(c.get(x.0) == x.1)
        c.put(a.0, b.1) // not its hash
        #expect(c.get(a.0) == a.1)
    }
}
