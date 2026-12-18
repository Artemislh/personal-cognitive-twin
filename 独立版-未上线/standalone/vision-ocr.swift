// The parent supplies a validated page list and the original bytes over stdin.
// No input path, URLs, application credentials or document text in diagnostics.
import Foundation
import Vision
import ImageIO
import CoreGraphics

struct ResultPage: Encodable {
    let page: Int
    let text: String
    let review: Bool
    let uncertain: [Int]
}

enum ScanError: Error { case invalid }

func raster(_ page: CGPDFPage, size: CGFloat = 2200) throws -> CGImage {
    let bounds = page.getBoxRect(.cropBox)
    guard bounds.width.isFinite, bounds.height.isFinite,
          bounds.width >= 1, bounds.height >= 1 else { throw ScanError.invalid }
    let scale = size / max(bounds.width, bounds.height)
    let rotated = page.rotationAngle % 180 != 0
    let width = Int(((rotated ? bounds.height : bounds.width) * scale).rounded())
    let height = Int(((rotated ? bounds.width : bounds.height) * scale).rounded())
    guard width > 0, height > 0, let canvas = CGContext(data: nil, width: width, height: height,
        bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw ScanError.invalid }
    let rect = CGRect(x: 0, y: 0, width: width, height: height)
    canvas.setFillColor(gray: 1, alpha: 1)
    canvas.fill(rect)
    canvas.concatenate(page.getDrawingTransform(.cropBox, rect: rect, rotate: 0, preserveAspectRatio: true))
    canvas.drawPDFPage(page)
    guard let image = canvas.makeImage() else { throw ScanError.invalid }
    return image
}

func resample(_ image: CGImage) throws -> CGImage {
    let scale = min(1.35, 2400.0 / CGFloat(max(image.width, image.height)))
    guard let canvas = CGContext(data: nil, width: max(1, Int(CGFloat(image.width)*scale)),
        height: max(1, Int(CGFloat(image.height)*scale)), bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
        throw ScanError.invalid
    }
    canvas.interpolationQuality = .high
    let rect = CGRect(x: 0, y: 0, width: canvas.width, height: canvas.height)
    canvas.setFillColor(gray: 1, alpha: 1)
    canvas.fill(rect)
    canvas.draw(image, in: rect)
    guard let result = canvas.makeImage() else { throw ScanError.invalid }
    return result
}

func recognize(_ image: CGImage, orientation: CGImagePropertyOrientation, page: Int,
               alternate: (() throws -> CGImage)? = nil) throws -> ResultPage {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:]).perform([request])
    let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first }
    let text = lines.map { $0.string }.joined(separator: "\n")
    // Recheck less certain lines using language correction. Never substitute guesses in the stored quote.
    let scores = lines.map { $0.confidence }
    let minimum = scores.min() ?? 0
    var review = minimum < 0.75
    if review && !lines.isEmpty {
        let second = VNRecognizeTextRequest()
        second.recognitionLevel = .accurate
        second.recognitionLanguages = request.recognitionLanguages
        second.usesLanguageCorrection = true
        try VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:]).perform([second])
        let check = (second.results ?? []).compactMap { $0.topCandidates(1).first?.string }
        let weights = lines.map { Float($0.string.count) }
        let mean = zip(weights, scores).reduce(Float(0)) { $0 + $1.0 * $1.1 } / max(1, weights.reduce(0, +))
        if check == lines.map({ $0.string }) && minimum >= 0.30 && mean >= 0.60 {
            review = false
        }
    }
    // Compare independent raster scales for borderline readings. A mismatch
    // never replaces the original line. Keep the flag on that specific line.
    var uncertain = review ? scores.indices.filter { scores[$0] < 0.75 } : []
    if !uncertain.isEmpty {
        do {
            let other = try alternate?() ?? resample(image)
            let check = VNRecognizeTextRequest()
            check.recognitionLevel = .accurate
            check.recognitionLanguages = request.recognitionLanguages
            check.usesLanguageCorrection = false
            try VNImageRequestHandler(cgImage: other, orientation: orientation, options: [:]).perform([check])
            func key(_ text: String) -> String { text.filter { !$0.isWhitespace } }
            let verified = Set((check.results ?? []).compactMap { result -> String? in
                guard let item = result.topCandidates(1).first, item.confidence >= 0.50 else { return nil }
                return key(item.string)
            })
            uncertain = uncertain.filter { scores[$0] < 0.50 || !verified.contains(key(lines[$0].string)) }
        } catch { /* Keep all unresolved flags if the extra pass fails. */ }
    }
    return ResultPage(page: page, text: text, review: !uncertain.isEmpty, uncertain: uncertain)
}

func scan() throws -> [ResultPage] {
    let args = CommandLine.arguments
    guard args.count == 3 else { throw ScanError.invalid }
    let pages = args[2].split(separator: ",").compactMap { Int($0) }
    let bytes = FileHandle.standardInput.readDataToEndOfFile() as CFData
    if args[1] == "pdf" {
        guard let provider = CGDataProvider(data: bytes), let pdf = CGPDFDocument(provider),
              !pdf.isEncrypted, pdf.numberOfPages <= 80 else { throw ScanError.invalid }
        var size = 0
        return try pages.map { index in
            try autoreleasepool {
                guard let page = pdf.page(at: index) else { throw ScanError.invalid }
                let result = try recognize(raster(page), orientation: .up, page: index) { try raster(page, size: 3000) }
                size += result.text.utf8.count
                guard size <= 2800000 else { throw ScanError.invalid }
                return result
            }
        }
    }
    guard pages == [1], let source = CGImageSourceCreateWithData(bytes, nil),
          CGImageSourceGetCount(source) == 1,
          let meta = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = meta[kCGImagePropertyPixelWidth] as? Int,
          let height = meta[kCGImagePropertyPixelHeight] as? Int,
          height > 0, width > 0, width <= 50000000 / height else { throw ScanError.invalid }
    if max(width, height) > 3200 {
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 3200]
        guard let scaled = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            throw ScanError.invalid
        }
        return [try recognize(scaled, orientation: .up, page: 1)]
    }
    guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw ScanError.invalid }
    let orientation = CGImagePropertyOrientation(rawValue: meta[kCGImagePropertyOrientation] as? UInt32 ?? 1) ?? .up
    return [try recognize(image, orientation: orientation, page: 1)]
}

do {
    FileHandle.standardOutput.write(try JSONEncoder().encode(scan()))
} catch {
    exit(1)
}
