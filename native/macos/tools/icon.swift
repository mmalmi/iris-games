import AppKit

let output = URL(fileURLWithPath: CommandLine.arguments[1])
guard let image = NSImage(contentsOfFile: "../public/games.svg") else { fatalError("Missing icon") }
for size in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let pixels = size * scale
    let bitmap = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB,
      bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.current = context
    context.cgContext.scaleBy(x: CGFloat(pixels) / 1024, y: CGFloat(pixels) / 1024)
    NSColor(srgbRed: 0.063, green: 0.067, blue: 0.145, alpha: 1).setFill()
    NSBezierPath(
      roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824),
      xRadius: 185, yRadius: 185
    ).fill()
    image.draw(in: NSRect(x: 171, y: 171, width: 682, height: 682))
    NSGraphicsContext.current = nil
    let suffix = scale == 2 ? "@2x" : ""
    let file = output.appendingPathComponent("icon_\(size)x\(size)\(suffix).png")
    try bitmap.representation(using: .png, properties: [:])!.write(to: file)
  }
}
