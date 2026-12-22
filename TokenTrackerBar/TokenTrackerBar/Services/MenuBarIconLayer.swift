import AppKit
import QuartzCore

/// Plays the menu bar icon on Core Animation, over a blank slot in `button.image`.
///
/// On macOS 26+ every `button.image` assignment makes WindowServer log a batch of
/// `_CGXPackagesSetWindowConstraints: Invalid window` (#1305), so swapping the image
/// per frame burns WindowServer CPU for as long as the app runs. A keyframe animation
/// on a sublayer logs none and never wakes the app.
///
/// Only the focused display plays it; the others show a still copy of the button,
/// which they re-take when `button.image` is assigned. `update` therefore reports
/// every visible change so the caller can assign the image once.
@MainActor
final class MenuBarIconLayer {
    private static let animationKey = "frames"

    private let layer = CALayer()
    private var loop: MenuBarIconLoop?
    private var appearanceName: NSAppearance.Name?
    private var scale: CGFloat = 0

    /// - Parameters:
    ///   - loop: nil removes the layer, leaving `button.image` to draw the icon.
    ///   - imageWidth: width of the button image whose leading edge holds the icon.
    /// - Returns: true when what is on screen changed.
    func update(loop newLoop: MenuBarIconLoop?, imageWidth: CGFloat, in button: NSStatusBarButton) -> Bool {
        button.wantsLayer = true
        guard let newLoop, let host = button.layer else {
            guard layer.superlayer != nil else { return false }
            layer.removeAllAnimations()
            layer.removeFromSuperlayer()
            loop = nil
            return true
        }

        // The button centres its image; the icon sits at the image's leading edge.
        let size = newLoop.frames[0].size
        let frame = CGRect(
            x: ((button.bounds.width - imageWidth) / 2).rounded(),
            y: ((button.bounds.height - size.height) / 2).rounded(),
            width: size.width,
            height: size.height
        )
        let appearance = button.effectiveAppearance
        let newScale = max(button.window?.backingScaleFactor ?? 2, 2)

        let needsContents = layer.superlayer !== host
            || layer.animation(forKey: Self.animationKey) == nil
            || appearance.name != appearanceName
            || newScale != scale
            || loop.map { !$0.isEquivalent(to: newLoop) } ?? true
        guard needsContents || layer.frame != frame else { return false }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }

        if layer.superlayer !== host { host.addSublayer(layer) }
        layer.frame = frame
        guard needsContents else { return true }

        let images = newLoop.frames.compactMap {
            Self.rasterize($0, scale: newScale, appearance: appearance)
        }
        guard images.count == newLoop.frames.count else { return true }

        loop = newLoop
        appearanceName = appearance.name
        scale = newScale
        layer.contentsScale = newScale
        layer.contents = images[0]

        let animation = CAKeyframeAnimation(keyPath: "contents")
        animation.values = images
        animation.keyTimes = newLoop.keyTimes.map { NSNumber(value: $0) }
        animation.calculationMode = .discrete
        animation.duration = newLoop.duration
        animation.repeatCount = .infinity
        animation.isRemovedOnCompletion = false
        layer.add(animation, forKey: Self.animationKey)
        return true
    }

    /// Template frames are black alpha masks; a plain layer does not tint them, so
    /// bake in the colour the menu bar uses for the current appearance.
    private static func rasterize(_ image: NSImage, scale: CGFloat, appearance: NSAppearance) -> CGImage? {
        let size = image.size
        guard size.width > 0, size.height > 0,
              let bitmap = NSBitmapImageRep(
                  bitmapDataPlanes: nil,
                  pixelsWide: Int((size.width * scale).rounded()),
                  pixelsHigh: Int((size.height * scale).rounded()),
                  bitsPerSample: 8,
                  samplesPerPixel: 4,
                  hasAlpha: true,
                  isPlanar: false,
                  colorSpaceName: .deviceRGB,
                  bytesPerRow: 0,
                  bitsPerPixel: 0
              ) else { return nil }
        bitmap.size = size
        guard let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }

        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = context
        // Pixel-art frames (cat / pet silhouettes) must not be smoothed.
        context.imageInterpolation = .none
        appearance.performAsCurrentDrawingAppearance {
            let rect = NSRect(origin: .zero, size: size)
            image.draw(in: rect)
            if image.isTemplate {
                NSColor.labelColor.setFill()
                rect.fill(using: .sourceAtop)
            }
        }
        return bitmap.cgImage
    }
}
