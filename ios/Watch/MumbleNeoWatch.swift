import SwiftUI

@main
struct MumbleNeoWatchApp: App {
    @StateObject private var configuration = WatchConfigurationStore()
    @StateObject private var call = WatchCall()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                if call.running {
                    Conversation(call: call)
                } else if let servers = configuration.snapshot?.servers, !servers.isEmpty {
                    List {
                        if !call.status.isEmpty { Text(call.status).foregroundStyle(.orange) }
                        ForEach(servers) { server in
                            NavigationLink {
                                JoinWatchServer(call: call, server: server)
                            } label: {
                                VStack(alignment: .leading) {
                                    Text(server.address)
                                    Text(server.displayName).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            .accessibilityIdentifier(server.channels?.isEmpty == false ? "watch-server-with-channels" : "watch-server")
                        }
                    }
                    .navigationTitle("Servers")
                } else {
                    ContentUnavailableView("No servers", systemImage: "iphone.and.arrow.forward",
                        description: Text("Open Mumble Neo on your paired iPhone and save a server."))
                }
            }
            .onChange(of: phase) { _, phase in if phase != .active { call.talk(false) } }
            .task { configuration.start() }
            #if targetEnvironment(simulator)
            .task(id: configuration.snapshot) {
                guard let name = ProcessInfo.processInfo.environment["NEO_WATCH_TEST"],
                      let server = configuration.snapshot?.servers.first(where: { $0.displayName == name }),
                      server.address.hasPrefix("127.0.0.1:"), server.pinnedCertificate != nil else { return }
                await WatchSimulation.run(server)
            }
            #endif
        }
    }
}

private struct JoinWatchServer: View {
    @ObservedObject var call: WatchCall
    let server: WatchServerConfiguration
    @State private var password = ""
    @State private var guestName = ""
    @State private var selected: UInt32?
    @State private var choosing = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                Text(server.address).font(.headline)
                if let rooms = server.channels, !rooms.isEmpty {
                    Button {
                        choosing = true
                    } label: {
                        Label(rooms.first { $0.id == selected }?.name ?? "Choose channel", systemImage: "list.bullet.indent")
                    }
                    .sheet(isPresented: $choosing) {
                        ChannelPicker(rooms: rooms, current: selected, counts: [:]) {
                            selected = $0
                            choosing = false
                        }
                    }
                } else {
                    Text("Choose a channel after connecting.").font(.caption)
                }
                TextField("Guest name", text: $guestName, prompt: Text(server.suggestedGuestName))
                SecureField("Server password", text: $password)
                Button("Join", systemImage: "phone.fill") { start(false) }.tint(.green)
                Button("Link via iPhone", systemImage: "iphone") { start(true) }
                Text("Joining a linked account disconnects your other device.").font(.caption)
            }
        }.navigationTitle("Voice call")
    }

    private func start(_ linking: Bool) {
        dismiss()
        var login = server
        if !linking {
            let name = guestName.trimmingCharacters(in: .whitespacesAndNewlines)
            login.displayName = name.isEmpty ? server.suggestedGuestName : name
        }
        call.start(login, channel: selected, linking: linking, password: password)
        password = ""
    }
}

private struct Conversation: View {
    @ObservedObject var call: WatchCall
    @GestureState private var held = false

    var body: some View {
        List {
            if !call.status.isEmpty { Text(call.status).font(.caption) }
            if let me = call.me {
                Button { call.choosingChannel = true } label: {
                    VStack(alignment: .leading) {
                        Label("Change channel", systemImage: "list.bullet.indent")
                        Text(call.roster.channels[me.channel]?.name ?? "Root").font(.caption).foregroundStyle(.secondary)
                    }
                }
                Text(call.transmitting ? "Talking" : "Hold to talk")
                    .font(.headline)
                    .frame(maxWidth: .infinity, minHeight: 62)
                    .background(call.transmitting ? Color.green : Color.blue, in: Capsule())
                    .contentShape(Capsule())
                    .gesture(DragGesture(minimumDistance: 0).updating($held) { _, state, _ in state = true })
                    .onChange(of: held) { _, down in call.talk(down) }
                    .onDisappear { call.talk(false) }
                    .disabled(me.muted || me.deaf || !call.audioActive)
                    .opacity(me.muted || me.deaf || !call.audioActive ? 0.4 : 1)
                HStack {
                    Button(me.muted ? "Unmute" : "Mute", systemImage: me.muted ? "mic.slash" : "mic", action: call.toggleMute)
                    Button(me.deaf ? "Listen" : "Deafen", systemImage: me.deaf ? "speaker.slash" : "speaker.wave.2", action: call.toggleDeaf)
                }.labelStyle(.iconOnly).buttonStyle(.bordered)
                ForEach(call.roster.users.values.filter { $0.channel == me.channel }.sorted { $0.name < $1.name }) { member in
                    let active = member.id == me.id ? call.transmitting : call.speaking.contains(member.id)
                    Label(member.name, systemImage: active ? "waveform" : member.muted ? "mic.slash" : "person")
                        .foregroundStyle(active ? Color.green : Color.primary)
                        .accessibilityValue(active ? "Speaking" : member.muted ? "Muted" : "")
                }
            }
            Button("Leave", systemImage: "phone.down.fill", role: .destructive, action: call.leave)
        }
        .navigationTitle("Voice")
        .sheet(isPresented: $call.choosingChannel) {
            ChannelPicker(rooms: call.roster.tree, current: call.me?.channel,
                          counts: Dictionary(grouping: call.roster.users.values, by: \.channel).mapValues(\.count),
                          select: call.join)
        }
    }
}

private struct ChannelPicker: View {
    let rooms: [WatchChannel]
    let current: UInt32?
    let counts: [UInt32: Int]
    let select: (UInt32) -> Void

    var body: some View {
        List(rooms) { room in
            Button { select(room.id) } label: {
                HStack {
                    Text(room.name).padding(.leading, CGFloat(min(5, room.depth)) * 6)
                    Spacer()
                    if let count = counts[room.id] { Text("\(count)").foregroundStyle(.secondary) }
                    if !room.canEnter { Image(systemName: "lock.fill") }
                    else if room.id == current { Image(systemName: "checkmark") }
                }
            }.disabled(!room.canEnter)
        }.navigationTitle("Channels")
    }
}
