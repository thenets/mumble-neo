// User information (lane 3.4), a port of
// web/src/components/dialogs/UserInfoDialog.tsx over NeoKit's UserInfoModel,
// with Swift Charts of the last two minutes of ping, loss and bandwidth.

import Charts
import NeoKit
import SwiftUI

public struct UserInfoView: View {
    let session: SessionID
    @Environment(AppModel.self) private var model
    @State private var m: UserInfoModel?

    public init(session: SessionID) { self.session = session }

    public var body: some View {
        Group {
            if let m { UserInfoForm(m: m) } else { Color.clear.frame(height: 300) }
        }
        .onAppear { if m == nil { m = UserInfoModel(model: model, session: session) } }
        .task(id: m == nil) { await m?.poll() }
    }
}

private struct UserInfoForm: View {
    let m: UserInfoModel
    @Environment(AppModel.self) private var model

    var body: some View {
        let user = m.user
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                if let user {
                    Avatar(user: user, talking: model.talking.context(user.session), size: 40)
                } else {
                    Image(systemName: "person.crop.circle.badge.xmark").font(.system(size: 30)).foregroundStyle(.secondary)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(m.name).font(.title3.weight(.semibold))
                    Text(user.map { "in \(Tree.channelPath(model.state.channels, $0.channel))" } ?? "has left the server")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
            .padding([.horizontal, .top], 20)
            .padding(.bottom, 8)
            if let user, !UserInfoModel.flags(user).isEmpty {
                HStack(spacing: 6) {
                    ForEach(UserInfoModel.flags(user), id: \.self) { f in
                        Text(f).font(.caption).padding(.horizontal, 7).padding(.vertical, 2)
                            .background(Color.secondary.opacity(0.15), in: Capsule())
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 6)
            }
            Form {
                if user?.bridged == true {
                    Section {
                        Label("Classic Mumble client. \(Classic.tooltip) The server’s bridge does their end-to-end encryption, so nothing said where they can hear it is end-to-end encrypted.", systemImage: "lock.open.fill")
                            .foregroundStyle(Neo.warn)
                    }
                }
                if let err = m.error {
                    Section { Label(err, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Neo.warn) }
                }
                if let s = m.stats {
                    Section {
                        StatsCharts(samples: m.history.samples, name: m.name)
                    } header: {
                        Text("Last two minutes")
                    }
                    Section("Identity") { InfoRowsView(rows: UserInfoModel.identityRows(s, user: user)) }
                    Section("Connection") { InfoRowsView(rows: UserInfoModel.connectionRows(s)) }
                    Section {
                        PacketTable(rows: UserInfoModel.packetRows(s), name: m.name)
                    } header: {
                        Text("Voice packets")
                    } footer: {
                        Text("“To \(m.name)” is what their client received; “To server” is what the server received from them. Refreshes every 2 s.")
                            .foregroundStyle(.secondary)
                    }
                } else if m.error == nil {
                    Section { Text("Loading…").foregroundStyle(.secondary) }
                }
            }
            .formStyle(.grouped)
            .frame(minHeight: 380, idealHeight: 520)
        }
    }
}

private struct PacketTable: View {
    let rows: [(String, String, String)]
    let name: String
    var body: some View {
        Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 4) {
            GridRow {
                Text("")
                Text("To \(name)").fontWeight(.semibold).lineLimit(1)
                Text("To server").fontWeight(.semibold)
            }
            Divider().gridCellUnsizedAxes(.horizontal)
            ForEach(rows, id: \.0) { r in
                GridRow {
                    Text(r.0).foregroundStyle(.secondary)
                    Text(r.1).monospacedDigit()
                    Text(r.2).monospacedDigit()
                }
            }
        }
        .font(.callout)
    }
}

/// Ping, loss and bandwidth over the history.
private struct StatsCharts: View {
    let samples: [UserStatsSample]
    let name: String

    var body: some View {
        if samples.count < 2 {
            Text("Collecting samples…").foregroundStyle(.secondary).frame(maxWidth: .infinity, minHeight: 60)
        } else {
            VStack(alignment: .leading, spacing: 14) {
                chart("Ping", unit: "ms") {
                    ForEach(samples) { s in
                        if let v = s.pingMs {
                            LineMark(x: .value("Time", s.t), y: .value("ms", v), series: .value("Path", "To \(name)"))
                                .foregroundStyle(by: .value("Path", "To \(name)"))
                        }
                        if let v = s.serverPingMs {
                            LineMark(x: .value("Time", s.t), y: .value("ms", v), series: .value("Path", "Server"))
                                .foregroundStyle(by: .value("Path", "Server"))
                        }
                    }
                }
                chart("Loss", unit: "%") {
                    ForEach(samples) { s in
                        if let v = s.lossToClient {
                            LineMark(x: .value("Time", s.t), y: .value("%", v), series: .value("Path", "To \(name)"))
                                .foregroundStyle(by: .value("Path", "To \(name)"))
                        }
                        if let v = s.lossToServer {
                            LineMark(x: .value("Time", s.t), y: .value("%", v), series: .value("Path", "Server"))
                                .foregroundStyle(by: .value("Path", "Server"))
                        }
                    }
                }
                chart("Bandwidth", unit: "kbit/s") {
                    ForEach(samples) { s in
                        AreaMark(x: .value("Time", s.t), y: .value("kbit/s", s.kbps))
                            .foregroundStyle(Neo.accent.opacity(0.25))
                        LineMark(x: .value("Time", s.t), y: .value("kbit/s", s.kbps))
                            .foregroundStyle(Neo.accent)
                    }
                }
            }
            .chartForegroundStyleScale(["To \(name)": Neo.accent, "Server": Neo.speaking])
        }
    }

    @ViewBuilder
    func chart<C: ChartContent>(_ title: String, unit: String, @ChartContentBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(title) (\(unit))").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            Chart { content() }
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: 4)) { v in
                        AxisGridLine()
                        AxisValueLabel { if let t = v.as(Double.self) { Text("\(Int(t)) s") } }
                    }
                }
                .chartYScale(domain: .automatic(includesZero: true))
                .chartLegend(title == "Bandwidth" ? .hidden : .automatic)
                .frame(height: 90)
                .overlay {
                    if title == "Loss", !samples.contains(where: { $0.lossToClient != nil || $0.lossToServer != nil }) {
                        Text("No voice packets counted yet").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .accessibilityLabel("\(title) over the last two minutes")
        }
    }
}
