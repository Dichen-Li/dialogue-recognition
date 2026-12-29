// Draws the app icon at the sizes iconutil needs: icon.swift <out.iconset>
// Two people talking: one bubble holds the sound, the other the text it becomes. Flat colours only:
// green stands for the text, a little red for the recording.
import AppKit
import SwiftUI

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: alpha)
}
let black = color(0x1c1c1e), white = color(0xffffff), green = color(0x0f9d86), red = color(0xff3b30)

func rounded(_ rect: CGRect, _ radius: CGFloat) -> CGPath {
    RoundedRectangle(cornerRadius: radius, style: .continuous).path(in: rect).cgPath
}
func outline(_ path: CGPath, _ width: CGFloat) -> CGPath {
    path.union(path.copy(strokingWithWidth: width, lineCap: .round, lineJoin: .round, miterLimit: 1))
}

/// A rounded rectangle with a small tail of its own under the speaker's side.
func bubble(_ r: CGRect, tailOnLeft: Bool) -> CGPath {
    let tail = CGMutablePath(), x = tailOnLeft ? r.minX : r.maxX, d: CGFloat = tailOnLeft ? 1 : -1
    tail.move(to: CGPoint(x: x + d * 84, y: r.minY + 20))
    tail.addLine(to: CGPoint(x: x + d * 84, y: r.minY - 42))
    tail.addLine(to: CGPoint(x: x + d * 164, y: r.minY + 20))
    tail.closeSubpath()
    return rounded(r, 92).union(outline(tail, 18))
}

/// "文" as an outline, fitted by height and centred on a point.
func glyph(_ height: CGFloat, center: CGPoint, font name: String) -> CGPath {
    let font = CTFontCreateWithName(name as CFString, 400, nil)
    var letters = Array("文".utf16), glyphs = [CGGlyph(0)]
    CTFontGetGlyphsForCharacters(font, &letters, &glyphs, 1)
    let path = CTFontCreatePathForGlyph(font, glyphs[0], nil)!, box = path.boundingBoxOfPath
    var fit = CGAffineTransform(translationX: center.x, y: center.y)
        .scaledBy(x: height / box.height, y: height / box.height).translatedBy(x: -box.midX, y: -box.midY)
    return path.copy(using: &fit)!
}

func draw(_ c: CGContext, small: Bool) {
    func fill(_ path: CGPath, _ color: CGColor) {
        c.addPath(path)
        c.setFillColor(color)
        c.fillPath()
    }
    c.saveGState()
    c.setShadow(offset: CGSize(width: 0, height: -10 * c.ctm.a), blur: 22 * c.ctm.a, color: color(0, 0.28))
    fill(rounded(CGRect(x: 100, y: 100, width: 824, height: 824), 186), black)
    c.restoreGState()

    let sound = bubble(CGRect(x: 188, y: 514, width: 430, height: 296), tailOnLeft: true)
    let words = bubble(CGRect(x: 406, y: 242, width: 430, height: 296), tailOnLeft: false)
    fill(sound.subtracting(outline(words, small ? 48 : 36)), white)   // The gap keeps the two bubbles apart.
    fill(words, green)

    // Fine lines blur away in the Finder's small sizes, so those get fewer and thicker ones.
    let heights: [CGFloat] = small ? [70, 130, 190, 120, 60] : [22, 54, 34, 92, 64, 140, 196, 116, 164, 80, 126, 56, 88, 40, 24]
    let thick: CGFloat = small ? 32 : 10, pitch: CGFloat = small ? 64 : 23, recorded = small ? 3 : 10
    for (i, h) in heights.enumerated() {
        let x = 403 + (CGFloat(i) - CGFloat(heights.count - 1) / 2) * pitch
        fill(CGPath(roundedRect: CGRect(x: x - thick / 2, y: 684 - h / 2, width: thick, height: h), cornerWidth: thick / 2, cornerHeight: thick / 2, transform: nil),
             i < recorded ? black : red)
    }
    fill(glyph(small ? 216 : 200, center: CGPoint(x: 621, y: 390), font: small ? "PingFangSC-Semibold" : "PingFangSC-Regular"), white)
}

let folder = CommandLine.arguments[1]
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let side = points * scale
        let c = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        c.scaleBy(x: CGFloat(side) / 1024, y: CGFloat(side) / 1024)
        draw(c, small: points <= 32)
        let name = "icon_\(points)x\(points)" + (scale == 2 ? "@2x" : "") + ".png"
        try! NSBitmapImageRep(cgImage: c.makeImage()!).representation(using: .png, properties: [:])!
            .write(to: URL(fileURLWithPath: folder + "/" + name))
    }
}
