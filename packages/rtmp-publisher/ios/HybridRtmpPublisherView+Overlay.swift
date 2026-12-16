//
//  HybridRtmpPublisherView+Overlay.swift
//  NitroRtmpPublisher
//
//  SportStage fork: image overlay drawn into the stream.
//
//  HaishinKit only renders ScreenObjects in `.offscreen` mixer mode, so the
//  first overlay switches the mixer to offscreen (once; it never switches back,
//  same as the beauty filter, because each switch stalls the pipeline ~2 s) and
//  enables the GPU screen renderer. `ImageScreenObject` draws its image at
//  native pixel size and crops (it does not scale), so the image is redrawn at
//  the exact target pixel size for the current encoder resolution.
//
//  NOT DEVICE-TESTED. SportStage JS does not call this on iOS yet.
//

import CoreGraphics
import Foundation
import HaishinKit
import ImageIO
import NitroModules
import UIKit

/// Holds the ScreenActor-isolated overlay object for the (non-isolated) view.
final class OverlayObjectHolder: @unchecked Sendable {
  @ScreenActor var object: ImageScreenObject?
  /// Sequence of the last update applied on the ScreenActor. Each update runs
  /// in its own Task, so Tasks may arrive out of order: an older one is dropped.
  @ScreenActor var appliedSequence = 0
}

extension HybridRtmpPublisherView {

  func setOverlay(path: String, x: Double, y: Double, width: Double, height: Double) throws {
    let filePath = path.hasPrefix("file://") ? String(path.dropFirst("file://".count)) : path
    guard !filePath.isEmpty else { log("setOverlay ignored — empty path"); return }
    func pct(_ v: Double) -> CGFloat { v.isFinite ? CGFloat(min(max(v, 0), 100)) : 0 }
    let rect = CGRect(x: pct(x), y: pct(y), width: pct(width), height: pct(height))
    guard rect.width > 0, rect.height > 0 else { log("setOverlay ignored — empty rect"); return }

    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.overlayGeneration += 1
      let generation = self.overlayGeneration
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        let url = URL(fileURLWithPath: filePath)
        var image: CGImage?
        if let src = CGImageSourceCreateWithURL(url as CFURL, nil) {
          image = CGImageSourceCreateImageAtIndex(src, 0, nil)
        }
        HybridRtmpPublisherView.deleteIfTemporary(url)
        DispatchQueue.main.async { [weak self] in
          guard let self, self.overlayGeneration == generation else { return }
          guard let image else { self.log("setOverlay ignored — could not decode image"); return }
          self.overlaySource = image
          self.overlayRect = rect
          self.applyOverlay()
        }
      }
    }
  }

  func clearOverlay() throws {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.overlayGeneration += 1
      self.overlaySource = nil
      self.overlayRect = nil
      self.applyOverlay()
    }
  }

  /// Push the desired overlay to the mixer screen. Call on the main queue only
  /// (`overlayApplySequence` orders the updates; stale ones are dropped).
  func applyOverlay() {
    let mixer = self.mixer
    let holder = overlayHolder
    overlayApplySequence += 1
    let sequence = overlayApplySequence
    guard let source = overlaySource, let rect = overlayRect else {
      Task { @ScreenActor in
        guard sequence > holder.appliedSequence else { return }
        holder.appliedSequence = sequence
        if let object = holder.object {
          mixer.screen.removeChild(object)
          holder.object = nil
        }
      }
      return
    }
    let size = orientedEncodedSize()
    let target = CGSize(
      width: max(1, (size.width * rect.width / 100).rounded()),
      height: max(1, (size.height * rect.height / 100).rounded())
    )
    guard let scaled = HybridRtmpPublisherView.redraw(source, to: target) else {
      log("setOverlay ignored — could not scale image")
      return
    }
    let left = size.width * rect.minX / 100
    let top = size.height * rect.minY / 100
    Task {
      let applied = await Task { @ScreenActor () -> Bool in
        guard sequence > holder.appliedSequence else { return false }
        holder.appliedSequence = sequence
        mixer.screen.size = size
        mixer.screen.isGPURendererEnabled = true
        let object = holder.object ?? ImageScreenObject()
        object.horizontalAlignment = .left
        object.verticalAlignment = .top
        object.layoutMargin = .init(top: top, left: left, bottom: 0, right: 0)
        object.size = .zero // native pixel size; the image is already scaled
        object.cgImage = scaled
        if holder.object == nil {
          do {
            try mixer.screen.addChild(object)
            holder.object = object
          } catch {
            NSLog("[RtmpPublisherView] overlay addChild failed: \(error)")
          }
        }
        return true
      }.value
      // No-op once offscreen (beauty may already have switched it).
      if applied { await mixer.setVideoMixerSettings(VideoMixerSettings(mode: .offscreen)) }
    }
  }

  /// Keep `screen.size` (and the overlay's pixel size) in step with the
  /// encoder after a profile change. Cheap no-op when nothing uses offscreen.
  func syncOffscreenScreenSize() {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      if self.overlaySource != nil {
        self.applyOverlay()
      } else if self.cachedBeautyEnabled {
        let size = self.orientedEncodedSize()
        let mixer = self.mixer
        Task { @ScreenActor in mixer.screen.size = size }
      }
    }
  }

  static func redraw(_ image: CGImage, to size: CGSize) -> CGImage? {
    let w = Int(size.width), h = Int(size.height)
    guard w > 0, h > 0,
          let ctx = CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else { return nil }
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage()
  }

  /// Only delete captures in our own temporary/caches directories.
  static func deleteIfTemporary(_ url: URL) {
    let path = url.standardizedFileURL.path
    var roots = [FileManager.default.temporaryDirectory.standardizedFileURL.path]
    if let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first {
      roots.append(caches.standardizedFileURL.path)
    }
    guard roots.contains(where: { path.hasPrefix($0) }) else { return }
    try? FileManager.default.removeItem(at: url)
  }
}
