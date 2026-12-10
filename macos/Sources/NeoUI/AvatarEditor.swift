// Your avatar: pick a picture (Choose…, or drop a file), drag and zoom the
// round crop, see what will be sent ("256 × 256 · JPEG · 38 KB · limit
// 128 KB"), Upload; or Remove to go back to initials. The web's
// AvatarUploaderDialog, on AvatarPipeline (ImageIO). On the iPhone the
// picture comes from Photos or Files instead of an open panel, and the crop
// sits above the controls.

import NeoKit
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#else
import PhotosUI
#endif

public struct AvatarEditor: View {
    @Environment(AppModel.self) private var model
    @Environment(BlobStore.self) private var blobs: BlobStore?
    @State private var source: AvatarSource?
    @State private var crop = AvatarImage.Crop(zoom: 1, cx: 0, cy: 0)
    @State private var dragStart: AvatarImage.Crop?
    @State private var zoomStart: Double?
    @State private var result: AvatarResult?
    @State private var problem: String?
    @State private var encoding = false
    @State private var busy = false
    @State private var encodeSeq = 0
    #if os(iOS)
    @State private var photo: PhotosPickerItem?
    @State private var importing = false
    #endif

    static let view: CGFloat = 220

    public init() {}

    public var body: some View {
        let me = model.selfUser
        let max = ProfileActions.maxAvatarBytes(model)
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(symbol: "person.crop.circle", title: "Change Avatar", subtitle: "A picture everyone on the server sees next to your name.")
            stackLayout {
                cropArea
                VStack(alignment: .leading, spacing: 12) {
                    if let me {
                        HStack(spacing: 10) {
                            Avatar(user: me, talking: nil, size: 52)
                            VStack(alignment: .leading) {
                                Text("Now").font(.caption).foregroundStyle(.secondary)
                                Text(me.name).font(.headline)
                            }
                        }
                    }
                    #if os(macOS)
                    Button("Choose Image…") { choose() }
                        .disabled(busy)
                    #else
                    HStack {
                        PhotosPicker(selection: $photo, matching: .images) { Text("Choose Photo…") }
                        Button("Choose File…") { importing = true }
                    }
                    .disabled(busy)
                    #endif
                    if source != nil {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Zoom").font(.caption).foregroundStyle(.secondary)
                            Slider(value: Binding(get: { crop.zoom }, set: { setCrop(AvatarImage.zoomCrop(crop, $0 / crop.zoom, w, h)) }),
                                   in: 1...AvatarImage.maxZoom)
                                .frame(width: 160)
                                .accessibilityLabel("Zoom")
                        }
                    }
                    Group {
                        if let problem {
                            Text(problem).foregroundStyle(Neo.danger)
                        } else if let result {
                            Text(result.readout + (max > 0 ? " · limit \(AvatarImage.kb(max))" : ""))
                                .monospacedDigit()
                                .accessibilityIdentifier("avatar-readout")
                        } else if encoding {
                            Text("Fitting…").foregroundStyle(.secondary)
                        } else if source == nil {
                            Text("PNG, JPEG, HEIC, WebP or GIF. Drag the picture to place it in the circle.")
                                .foregroundStyle(.secondary)
                        }
                    }
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                }
                .frame(width: controlsWidth, alignment: .leading)
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 16)
            #if os(iOS)
            // The buttons at the bottom of the sheet, where the thumb is.
            Spacer(minLength: 0)
            #endif
            Divider()
            HStack {
                Button("Remove", role: .destructive) { remove() }
                    .disabled(busy || me?.avatarHash?.count != 32)
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("Cancel") { model.closeDialog() }
                    .keyboardShortcut(.cancelAction)
                Button("Upload") { upload() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(busy || result == nil || me == nil)
                    #if os(iOS)
                    .buttonStyle(.borderedProminent)
                    #endif
            }
            .padding(14)
            #if os(iOS)
            .controlSize(.large)
            .buttonBorderShape(.capsule)
            #endif
        }
        .onAppear {
            if let url = blobs?.pendingAvatarFile {
                blobs?.pendingAvatarFile = nil
                open(url)
            }
        }
        #if os(iOS)
        .onChange(of: photo) { _, item in
            guard let item else { return }
            Task {
                let data = try? await item.loadTransferable(type: Data.self)
                photo = nil
                if let data { open(data: data) } else { problem = "That photo could not be loaded." }
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.image]) { picked in
            guard case .success(let url) = picked else { return }
            // A Files pick is security-scoped: read it while access lasts.
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            if let data = try? Data(contentsOf: url) { open(data: data) } else { problem = "That file could not be read." }
        }
        #endif
    }

    /// Side by side on the Mac; the crop above the controls on the iPhone.
    private var stackLayout: AnyLayout {
        #if os(macOS)
        AnyLayout(HStackLayout(alignment: .top, spacing: 16))
        #else
        AnyLayout(VStackLayout(alignment: .leading, spacing: 16))
        #endif
    }

    private var controlsWidth: CGFloat? {
        #if os(macOS)
        180
        #else
        nil
        #endif
    }

    private var w: Double { Double(source?.width ?? 1) }
    private var h: Double { Double(source?.height ?? 1) }

    @ViewBuilder
    private var cropArea: some View {
        let side = Self.view
        ZStack {
            RoundedRectangle(cornerRadius: 8).fill(.background.secondary)
            if let source {
                let r = AvatarImage.cropRect(crop, w, h)
                let k = side / r.side
                Image(decorative: source.image, scale: 1)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: w * k, height: h * k)
                    .offset(x: (w / 2 - (r.sx + r.side / 2)) * k, y: (h / 2 - (r.sy + r.side / 2)) * k)
                    .frame(width: side, height: side)
                    .clipped()
                // Outside the circle dimmed: what is not sent shows as not sent.
                OutsideCircle().fill(.black.opacity(0.45), style: FillStyle(eoFill: true))
                    .allowsHitTesting(false)
                Circle().strokeBorder(.white.opacity(0.9), lineWidth: 1.5).allowsHitTesting(false)
            } else {
                VStack(spacing: 8) {
                    Image(systemName: "photo.badge.plus").font(.system(size: 34)).foregroundStyle(.secondary)
                    #if os(macOS)
                    Text("Drop a picture here").foregroundStyle(.secondary)
                    #else
                    Text("Choose a photo below").foregroundStyle(.secondary)
                    #endif
                }
            }
        }
        .frame(width: side, height: side)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 1)
                .onChanged { g in
                    guard source != nil else { return }
                    let start = dragStart ?? crop
                    if dragStart == nil { dragStart = crop }
                    crop = AvatarImage.panCrop(start, g.translation.width, g.translation.height, view: side, w, h)
                }
                .onEnded { _ in
                    dragStart = nil
                    reencode()
                }
        )
        .simultaneousGesture(
            MagnifyGesture()
                .onChanged { g in
                    guard source != nil else { return }
                    let start = zoomStart ?? crop.zoom
                    if zoomStart == nil { zoomStart = crop.zoom }
                    crop = AvatarImage.zoomCrop(crop, start * g.magnification / crop.zoom, w, h)
                }
                .onEnded { _ in
                    zoomStart = nil
                    reencode()
                }
        )
        .dropDestination(for: URL.self) { urls, _ in
            guard let url = urls.first else { return false }
            open(url)
            return true
        }
        .accessibilityLabel("Avatar crop")
    }

    private func setCrop(_ c: AvatarImage.Crop) {
        crop = c
        reencode()
    }

    #if os(macOS)
    private func choose() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.message = "Choose a picture for your avatar"
        if panel.runModal() == .OK, let url = panel.url { open(url) }
    }
    #endif

    func open(_ url: URL) {
        load { () throws(AvatarError) in try AvatarPipeline.load(url: url) }
    }

    func open(data: Data) {
        load { () throws(AvatarError) in try AvatarPipeline.load(data: data) }
    }

    private func load(_ read: () throws(AvatarError) -> AvatarSource) {
        problem = nil
        result = nil
        do {
            let s = try read()
            source = s
            crop = AvatarImage.centreCrop(Double(s.width), Double(s.height))
            reencode()
        } catch {
            source = nil
            problem = error.message
        }
    }

    /// Encode the current crop off the main thread; the last request wins.
    private func reencode() {
        guard let source else { return }
        encodeSeq += 1
        let seq = encodeSeq
        let c = crop
        let max = ProfileActions.maxAvatarBytes(model)
        encoding = true
        Task {
            let r = await Task.detached(priority: .userInitiated) { () -> Result<AvatarResult, AvatarError> in
                do throws(AvatarError) { return .success(try AvatarPipeline.encodeAvatar(source, c, maxBytes: max)) } catch { return .failure(error) }
            }.value
            guard seq == encodeSeq else { return }
            encoding = false
            switch r {
            case .success(let v):
                result = v
                problem = nil
            case .failure(let e):
                result = nil
                problem = e.message
            }
        }
    }

    private func upload() {
        guard let result, let blobs else { return }
        busy = true
        Task {
            let r = await ProfileActions.uploadAvatar(result, model: model, blobs: blobs)
            busy = false
            if case .success = r { model.closeDialog() }
        }
    }

    private func remove() {
        busy = true
        Task {
            let r = await ProfileActions.removeAvatar(model: model)
            busy = false
            if case .success = r { model.closeDialog() }
        }
    }
}

/// The square minus its inscribed circle (even-odd): the part of the picture not sent.
struct OutsideCircle: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.addRect(rect)
        p.addEllipse(in: rect)
        return p
    }
}
