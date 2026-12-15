import SwiftUI
import WidgetKit

private struct ChannelEntry: TimelineEntry {
    let date: Date
    var channel: String? = nil
    var isSpeaking = false
}

private struct ChannelProvider: TimelineProvider {
    func placeholder(in context: Context) -> ChannelEntry {
        ChannelEntry(date: .now, channel: "General")
    }

    func getSnapshot(in context: Context, completion: @escaping (ChannelEntry) -> Void) {
        if context.isPreview {
            completion(placeholder(in: context))
        } else {
            let snapshot = WatchWidgetSnapshot.read()
            completion(entries(at: .now, snapshot: snapshot)[0])
        }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<ChannelEntry>) -> Void) {
        let snapshot = WatchWidgetSnapshot.read()
        completion(Timeline(entries: entries(at: .now, snapshot: snapshot), policy: .never))
    }

    private func entries(at now: Date, snapshot: WatchWidgetSnapshot?) -> [ChannelEntry] {
        guard let snapshot, snapshot.isCurrent(at: now) else { return [ChannelEntry(date: now)] }
        let speaking = snapshot.isSpeaking && now < snapshot.speakingExpiresAt
        var entries = [ChannelEntry(date: now, channel: snapshot.channel, isSpeaking: speaking)]
        if speaking {
            entries.append(ChannelEntry(date: snapshot.speakingExpiresAt, channel: snapshot.channel))
        }
        entries.append(ChannelEntry(date: snapshot.channelExpiresAt))
        return entries
    }
}

private struct ChannelView: View {
    @Environment(\.widgetFamily) private var family
    let entry: ChannelEntry

    private var symbol: String {
        if entry.channel == nil { return "headphones" }
        return entry.isSpeaking ? "waveform" : "speaker.wave.1"
    }

    var body: some View {
        Group {
            if family == .accessoryInline {
                if let channel = entry.channel {
                    Label {
                        Text(verbatim: channel)
                    } icon: {
                        Image(systemName: symbol)
                    }
                    .accessibilityValue(entry.isSpeaking ? "Speaking" : "Quiet")
                    .privacySensitive()
                } else {
                    Label("No active call", systemImage: symbol)
                }
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Mumble Neo")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    if let channel = entry.channel {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(verbatim: channel)
                                .font(.headline)
                                .lineLimit(1)
                            Label(entry.isSpeaking ? "Speaking" : "Quiet", systemImage: symbol)
                                .font(.caption2)
                        }
                        .privacySensitive()
                    } else {
                        Label("No active call", systemImage: symbol)
                            .font(.caption)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .containerBackground(for: .widget) { Color.clear }
    }
}

@main
struct WatchChannelWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchWidgetSnapshot.kind, provider: ChannelProvider()) { entry in
            ChannelView(entry: entry)
        }
        .configurationDisplayName("Current Channel")
        .description("See your Mumble channel and voice activity.")
        .supportedFamilies([.accessoryRectangular, .accessoryInline])
    }
}
