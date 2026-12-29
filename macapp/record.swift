// The microphone and its waveform. Both live here, apart from the page and the transcription:
// sound is measured as it arrives and drawn on the next screen refresh, whatever else is busy.
import AppKit
import AVFoundation

/// Collects sound on the audio thread. Everyone else reads copies under a short lock.
final class Microphone {
    static let step = 0.03          // Seconds per bar.
    static let rate = 48_000.0      // What the page and the file receive.

    struct Meter {
        var bars: [Float] = []      // Finished bars, 0 to 1.
        var open: Float = 0         // The bar being filled right now.
        var seconds = 0.0           // Recorded so far, pauses left out.
        var arrived = 0.0           // When the last sound came in.
        var paused = false
    }

    private let lock = NSLock()
    private var meter = Meter()
    private var power = 0.0, filled = 0, owed = 0.0
    private var sound: [Float] = [], soundRate = rate
    private var engine = AVAudioEngine()
    private var change: NSObjectProtocol?
    private var fake: DispatchSourceTimer?
    private(set) var device = ""
    var lost: () -> Void = {}

    func start(test: URL? = nil) throws {
        meter.arrived = CACurrentMediaTime()
        if let test { return try play(test) }
        try listen()
        // Another microphone was chosen or unplugged: carry on with the one macOS uses now.
        change = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
            guard let self, note.object as? AVAudioEngine === self.engine else { return }
            do { try self.again() } catch { self.lost() }
        }
    }

    /// After the microphone was lost: the same recording goes on with the one there is now.
    func again() throws {
        engine.stop()
        engine = AVAudioEngine()
        try listen()
    }

    private func listen() throws {
        let format = engine.inputNode.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw NSError(domain: "none", code: 1) }
        device = AVCaptureDevice.default(for: .audio)?.localizedName ?? ""
        let sink = AVAudioSinkNode { [weak self] _, frames, list in
            let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: list))
            let lines = buffers.compactMap { $0.mData?.assumingMemoryBound(to: Float.self) }
            guard let first = lines.first else { return noErr }
            self?.take(first, Int(frames), Int(buffers[0].mNumberChannels), format.sampleRate)
            return noErr
        }
        engine.attach(sink)
        engine.connect(engine.inputNode, to: sink, format: format)
        try engine.start()
    }

    /// The first channel is the microphone itself; others repeat it or belong to other inputs.
    private func take(_ data: UnsafePointer<Float>, _ frames: Int, _ stride: Int, _ rate: Double) {
        lock.lock()
        defer { lock.unlock() }
        guard !meter.paused else { return }
        if rate != soundRate { sound.removeAll(); soundRate = rate }
        // A bar is not always a whole number of samples; carry the rest over, or long recordings would drift.
        var size = Int((owed + rate * Self.step).rounded())
        for i in 0..<frames {
            let value = data[i * stride]
            sound.append(value)
            power += Double(value * value)
            filled += 1
            if filled >= size {
                meter.bars.append(Self.height(power / Double(filled)))
                owed += rate * Self.step - Double(size)
                size = Int((owed + rate * Self.step).rounded())
                power = 0
                filled = 0
            }
        }
        meter.open = filled > 0 ? Self.height(power / Double(filled)) : 0
        meter.seconds += Double(frames) / rate
        meter.arrived = CACurrentMediaTime()
    }

    /// Decibels, so that quiet and loud voices are both visible.
    private static func height(_ power: Double) -> Float {
        pow(Float(max(0, min(1, (10 * log10(power + 1e-10) + 55) / 49))), 1.7)
    }

    func read() -> Meter { lock.lock(); defer { lock.unlock() }; return meter }

    func pause(_ on: Bool) { lock.lock(); meter.paused = on; meter.arrived = CACurrentMediaTime(); lock.unlock() }

    private var converter: AVAudioConverter?

    /// Everything heard since the last call, as 16-bit samples at one fixed rate.
    func drain() -> Data {
        lock.lock()
        let part = sound, from = soundRate
        sound.removeAll(keepingCapacity: true)
        lock.unlock()
        guard !part.isEmpty else { return Data() }
        var plain = part
        if from != Self.rate, let a = AVAudioFormat(standardFormatWithSampleRate: from, channels: 1),
           let b = AVAudioFormat(standardFormatWithSampleRate: Self.rate, channels: 1),
           let input = AVAudioPCMBuffer(pcmFormat: a, frameCapacity: AVAudioFrameCount(part.count)),
           let output = AVAudioPCMBuffer(pcmFormat: b, frameCapacity: AVAudioFrameCount(Double(part.count) * Self.rate / from) + 1024) {
            if converter?.inputFormat != a { converter = AVAudioConverter(from: a, to: b) }
            input.frameLength = input.frameCapacity
            part.withUnsafeBufferPointer { input.floatChannelData![0].update(from: $0.baseAddress!, count: part.count) }
            var given = false
            converter?.convert(to: output, error: nil) { _, status in
                status.pointee = given ? .noDataNow : .haveData
                given = true
                return input
            }
            plain = Array(UnsafeBufferPointer(start: output.floatChannelData![0], count: Int(output.frameLength)))
        }
        return plain.map { Int16(max(-1, min(1, $0)) * 32767).littleEndian }.withUnsafeBytes { Data($0) }
    }

    func stop() {
        if let change { NotificationCenter.default.removeObserver(change) }
        change = nil
        engine.stop()
        fake?.cancel()
    }

    /// For the self-test: a sound file at its real speed, in place of the microphone.
    private func play(_ url: URL) throws {
        let file = try AVAudioFile(forReading: url)
        let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
        try file.read(into: buffer)
        let rate = file.processingFormat.sampleRate, began = CACurrentMediaTime()
        var at = 0
        device = "Test sound"
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: DispatchQueue(label: "sound", qos: .userInteractive))
        timer.schedule(deadline: .now(), repeating: .milliseconds(10), leeway: .milliseconds(1))
        timer.setEventHandler { [weak self] in
            let due = Int((CACurrentMediaTime() - began) * rate)
            while at < due {
                let start = at % Int(buffer.frameLength), count = min(due - at, Int(buffer.frameLength) - start)
                self?.take(buffer.floatChannelData![0] + start, count, 1, rate)
                at += count
            }
        }
        timer.resume()
        fake = timer
    }
}

/// Bars run to the left from a playhead in the middle, with a time scale and the clock below.
final class WaveView: NSView {
    let microphone: Microphone
    private var link: CADisplayLink?
    var split: CGFloat = 0, zoom: CGFloat = 1   // Where the clock begins, and its size.
    private var shown = 0.0, before = 0.0
    private(set) var gaps: [Double] = [], behind: [Double] = []

    init(_ microphone: Microphone) {
        self.microphone = microphone
        super.init(frame: .zero)
        wantsLayer = true
        clipsToBounds = true   // Otherwise anything drawn outside stays there for good.
        layerContentsRedrawPolicy = .onSetNeedsDisplay
    }
    required init?(coder: NSCoder) { nil }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        link?.invalidate()
        link = window == nil ? nil : displayLink(target: self, selector: #selector(tick))
        link?.add(to: .main, forMode: .common)
    }
    @objc private func tick() { display() }

    override func draw(_ dirty: NSRect) {
        guard split > 0, let pen = NSGraphicsContext.current?.cgContext else { return }   // The page has not said where yet.
        let meter = microphone.read(), time = CACurrentMediaTime(), passed = before == 0 ? 0 : time - before
        if before > 0, selfTest { gaps.append(passed); behind.append(time - meter.arrived) }
        before = time
        // Sound comes in small parts; run on our own clock and stay with it.
        let heard = meter.seconds + (meter.paused ? 0 : min(0.1, time - meter.arrived))
        shown = meter.paused || abs(heard - shown) > 0.15 ? heard : shown + passed + (heard - shown - passed) * 0.12

        let gap: CGFloat = 2.5, thick: CGFloat = 1, middle = (bounds.width / 2).rounded(), ruler = split - 22, centre = ruler / 2
        let scale = gap / Microphone.step
        func x(_ seconds: Double) -> CGFloat { middle + (seconds - shown) * scale }
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            let faint = NSColor(white: dark ? 0.5 : 0.55, alpha: 1), line = NSColor(white: dark ? 0.25 : 0.86, alpha: 1)
            let text: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular), .foregroundColor: faint]
            var second = max(0, Int(shown - middle / scale) - 1)
            while x(Double(second)) < bounds.width + 30 {
                let at = x(Double(second))
                line.setFill()
                pen.fill(CGRect(x: at, y: ruler, width: 1, height: second % 2 == 0 ? 7 : 4))
                if second % 2 == 0 {
                    let label = NSAttributedString(string: "\(second / 60):" + String(format: "%02d", second % 60), attributes: text)
                    label.draw(at: NSPoint(x: at - label.size().width / 2, y: split - 14))
                }
                second += 1
            }
            func bar(_ index: Int, _ height: CGFloat) {
                let tall = max(thick, height * (ruler - 26))
                pen.addPath(CGPath(roundedRect: CGRect(x: x(Double(index) * Microphone.step), y: centre - tall / 2, width: thick, height: tall),
                                   cornerWidth: thick / 2, cornerHeight: thick / 2, transform: nil))
            }
            // What is still to come
            line.setFill()
            var next = meter.bars.count + 1
            while x(Double(next) * Microphone.step) < bounds.width { bar(next, 0); next += 1 }
            pen.fillPath()
            // What was heard, including the bar that is still growing
            NSColor.systemRed.withAlphaComponent(meter.paused ? 0.45 : 1).setFill()
            for i in max(0, Int((shown - middle / scale) / Microphone.step) - 1)..<max(meter.bars.count, 1) where i < meter.bars.count { bar(i, CGFloat(meter.bars[i])) }
            if meter.seconds > 0 { bar(meter.bars.count, CGFloat(meter.open)) }
            pen.fillPath()
            NSColor.systemBlue.setFill()
            pen.fill(CGRect(x: middle - 0.75, y: 6, width: 1.5, height: ruler - 12))
            pen.fillEllipse(in: CGRect(x: middle - 3.5, y: 2.5, width: 7, height: 7))
            pen.fillEllipse(in: CGRect(x: middle - 3.5, y: ruler - 9.5, width: 7, height: 7))
            // The clock; its start stays put while the digits change
            let whole = Int(shown), hours = whole / 3600
            let clock = (hours > 0 ? "\(hours):" : "") + String(format: "%02d:%02d.%02d", whole / 60 % 60, whole % 60, Int(shown * 100) % 100)
            let digits = NSAttributedString(string: clock, attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 44 * zoom, weight: .light),
                                                                        .foregroundColor: NSColor(white: dark ? 0.94 : 0.09, alpha: 1)])
            let size = digits.size()
            digits.draw(at: NSPoint(x: (middle - size.width / 2).rounded(), y: split + (bounds.height - split - size.height) / 2))
        }
    }
}
