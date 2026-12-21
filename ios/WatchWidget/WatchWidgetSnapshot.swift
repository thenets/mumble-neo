import Foundation

struct WatchWidgetSnapshot: Codable {
    static let kind = "org.thenets.mumbleneo.watch.channel"
    static let speakingLifetime: TimeInterval = 45
    static let channelLifetime: TimeInterval = 300

    static var fileURL: URL? {
        FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: "group.org.thenets.mumbleneo.ios.watch"
        )?.appendingPathComponent("channel-widget.json")
    }

    let channel: String
    let isSpeaking: Bool
    let updatedAt: Date

    var channelExpiresAt: Date { updatedAt.addingTimeInterval(Self.channelLifetime) }
    var speakingExpiresAt: Date { updatedAt.addingTimeInterval(Self.speakingLifetime) }

    func isCurrent(at date: Date) -> Bool {
        updatedAt <= date && date < channelExpiresAt
    }

    static func read() -> Self? {
        guard let fileURL, let data = try? Data(contentsOf: fileURL) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }
}
