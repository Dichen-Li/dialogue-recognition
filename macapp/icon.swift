// Draws the app icon at the sizes iconutil needs: icon.swift <out.iconset>
// Two people talking: one bubble holds the sound, the other the text it becomes.
import AppKit
import SwiftUI

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: alpha)
}
func rounded(_ rect: CGRect, _ radius: CGFloat) -> CGPath {
    RoundedRectangle(cornerRadius: radius, style: .continuous).path(in: rect).cgPath
}

/// A bubble whose tail leaves the bottom corner on the speaker's side.
func bubble(_ r: CGRect, tailOnLeft: Bool) -> CGPath {
    let tail = CGMutablePath()
    let x = tailOnLeft ? r.minX : r.maxX, d: CGFloat = tailOnLeft ? 1 : -1
    tail.move(to: CGPoint(x: x, y: r.minY + 150))
    tail.addLine(to: CGPoint(x: x, y: r.minY - 34))
    tail.addQuadCurve(to: CGPoint(x: x + d * 26, y: r.minY - 46), control: CGPoint(x: x, y: r.minY - 62))
    tail.addCurve(to: CGPoint(x: x + d * 176, y: r.minY), control1: CGPoint(x: x + d * 62, y: r.minY - 14), control2: CGPoint(x: x + d * 112, y: r.minY))
    tail.addLine(to: CGPoint(x: x + d * 176, y: r.minY + 150))
    tail.closeSubpath()
    return rounded(r, 104).union(tail)
}

/// "文" as an outline, fitted by height and centred on a point.
func glyph(_ height: CGFloat, center: CGPoint) -> CGPath {
    let font = CTFontCreateWithName("PingFangSC-Semibold" as CFString, 400, nil)
    var letters = Array("文".utf16), glyphs = [CGGlyph(0)]
    CTFontGetGlyphsForCharacters(font, &letters, &glyphs, 1)
    let path = CTFontCreatePathForGlyph(font, glyphs[0], nil)!, box = path.boundingBoxOfPath
    var fit = CGAffineTransform(translationX: center.x, y: center.y)
        .scaledBy(x: height / box.height, y: height / box.height).translatedBy(x: -box.midX, y: -box.midY)
    return path.copy(using: &fit)!
}

func draw(_ c: CGContext) {
    func fill(_ path: CGPath, _ top: CGColor, _ bottom: CGColor) {
        let box = path.boundingBoxOfPath
        c.saveGState()
        c.addPath(path)
        c.clip()
        c.drawLinearGradient(CGGradient(colorsSpace: nil, colors: [top, bottom] as CFArray, locations: nil)!,
                             start: CGPoint(x: 0, y: box.maxY), end: CGPoint(x: 0, y: box.minY), options: [])
        c.restoreGState()
    }
    /// A hairline of light along the upper edge, as on a physical key.
    func shine(_ path: CGPath, _ alpha: CGFloat) {
        c.saveGState()
        c.addPath(path)
        c.clip()
        c.addPath(path.copy(strokingWithWidth: 7, lineCap: .round, lineJoin: .round, miterLimit: 1))
        c.clip()
        let box = path.boundingBoxOfPath
        c.drawLinearGradient(CGGradient(colorsSpace: nil, colors: [color(0xffffff, alpha), color(0xffffff, 0)] as CFArray, locations: nil)!,
                             start: CGPoint(x: 0, y: box.maxY), end: CGPoint(x: 0, y: box.midY), options: [])
        c.restoreGState()
    }

    let plate = rounded(CGRect(x: 100, y: 100, width: 824, height: 824), 186)
    c.saveGState()
    c.setShadow(offset: CGSize(width: 0, height: -10 * c.ctm.a), blur: 22 * c.ctm.a, color: color(0, 0.28))
    c.addPath(plate)
    c.setFillColor(color(0x14201f))
    c.fillPath()
    c.restoreGState()
    fill(plate, color(0x2b3a39), color(0x0e1716))
    shine(plate, 0.30)

    let sound = bubble(CGRect(x: 186, y: 506, width: 436, height: 320), tailOnLeft: true)
    let words = bubble(CGRect(x: 402, y: 246, width: 436, height: 320), tailOnLeft: false)
    fill(sound, color(0x4fe0c4), color(0x0f9a86))
    shine(sound, 0.55)
    c.setFillColor(color(0xffffff))
    for (i, h) in [CGFloat(60), 128, 204, 104, 164, 72].enumerated() {
        let x = 275 + CGFloat(i) * 46
        c.addPath(rounded(CGRect(x: x, y: 676 - h / 2, width: 28, height: h), 14))
    }
    c.fillPath()

    // The gap keeps the two bubbles apart at every size.
    c.saveGState()
    c.addPath(sound.intersection(words.copy(strokingWithWidth: 40, lineCap: .round, lineJoin: .round, miterLimit: 1).union(words)))
    c.clip()
    fill(plate, color(0x2b3a39), color(0x0e1716))
    c.restoreGState()
    fill(words, color(0xffffff), color(0xdfe9e7))
    let text = glyph(220, center: CGPoint(x: 620, y: 407))
    fill(text, color(0x17403a), color(0x0b2b27))
}

let folder = CommandLine.arguments[1]
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let side = points * scale
        let c = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        c.scaleBy(x: CGFloat(side) / 1024, y: CGFloat(side) / 1024)
        draw(c)
        let name = "icon_\(points)x\(points)" + (scale == 2 ? "@2x" : "") + ".png"
        try! NSBitmapImageRep(cgImage: c.makeImage()!).representation(using: .png, properties: [:])!
            .write(to: URL(fileURLWithPath: folder + "/" + name))
    }
}
