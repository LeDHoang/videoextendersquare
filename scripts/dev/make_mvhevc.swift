// Write an Apple MV-HEVC spatial video from two per-eye files (macOS 14+).
// usage: swift make_mvhevc.swift left.mp4 right.mp4 out.mov [bits_per_second]
// Follows Apple's "Converting side-by-side 3D video to multiview HEVC and spatial video".
//
// tests/fixtures/spatial_mvhevc.mov was made with it: two 320x180 eyes, 15
// frames at 30 fps, the left with a red box, the right with a blue one and an
// 8 px horizontal shift, then a 0.5 s sine track muxed in:
//   ffmpeg -f lavfi -i "testsrc2=size=328x180:rate=30" -frames:v 15 \
//     -vf "crop=320:180:0:0,drawbox=x=20:y=20:w=60:h=60:color=red:t=fill" \
//     -c:v libx264 -crf 10 -pix_fmt yuv420p fl.mp4
//   (fr.mp4: the same with crop=320:180:8:0 and color=blue)
//   swift make_mvhevc.swift fl.mp4 fr.mp4 fixture.mov 400000
//   ffmpeg -i fixture.mov -f lavfi -t 0.5 -i "sine=frequency=440:sample_rate=48000" \
//     -map 0:v -map 1:a -c:v copy -c:a aac -b:a 32k -shortest spatial_mvhevc.mov
import AVFoundation
import CoreMedia
import VideoToolbox

let args = CommandLine.arguments
let leftURL = URL(fileURLWithPath: args[1])
let rightURL = URL(fileURLWithPath: args[2])
let outURL = URL(fileURLWithPath: args[3])
try? FileManager.default.removeItem(at: outURL)

func reader(_ url: URL) async throws -> (AVAssetReader, AVAssetReaderTrackOutput, CGSize, Float) {
    let asset = AVURLAsset(url: url)
    let track = try await asset.loadTracks(withMediaType: .video).first!
    let size = try await track.load(.naturalSize)
    let fps = try await track.load(.nominalFrameRate)
    let r = try AVAssetReader(asset: asset)
    let out = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        kCVPixelBufferIOSurfacePropertiesKey as String: [:],
    ])
    r.add(out)
    r.startReading()
    return (r, out, size, fps)
}

let sem = DispatchSemaphore(value: 0)
Task {
    do {
        let (lr, lo, size, fps) = try await reader(leftURL)
        let (rr, ro, _, _) = try await reader(rightURL)
        let writer = try AVAssetWriter(outputURL: outURL, fileType: .mov)
        let props: [String: Any] = [
            kVTCompressionPropertyKey_MVHEVCVideoLayerIDs as String: [0, 1],
            kVTCompressionPropertyKey_MVHEVCViewIDs as String: [0, 1],
            kVTCompressionPropertyKey_MVHEVCLeftAndRightViewIDs as String: [0, 1],
            kVTCompressionPropertyKey_HasLeftStereoEyeView as String: true,
            kVTCompressionPropertyKey_HasRightStereoEyeView as String: true,
            kVTCompressionPropertyKey_ProjectionKind as String: kCMFormatDescriptionProjectionKind_Rectilinear,
            kVTCompressionPropertyKey_HeroEye as String: kCMFormatDescriptionHeroEye_Left,
            kVTCompressionPropertyKey_StereoCameraBaseline as String: UInt32(19240),  // micrometres
            kVTCompressionPropertyKey_HorizontalFieldOfView as String: UInt32(63400),  // millidegrees
            kVTCompressionPropertyKey_HorizontalDisparityAdjustment as String: Int32(200),
            AVVideoAverageBitRateKey as String: args.count > 4 ? Int(args[4])! : 12_000_000,
        ]
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.hevc,
            AVVideoWidthKey: Int(size.width),
            AVVideoHeightKey: Int(size.height),
            AVVideoCompressionPropertiesKey: props,
        ])
        input.expectsMediaDataInRealTime = false
        let adaptor = AVAssetWriterInputTaggedPixelBufferGroupAdaptor(assetWriterInput: input)
        writer.add(input)
        guard writer.startWriting() else { throw writer.error! }
        writer.startSession(atSourceTime: .zero)
        var n = 0
        while true {
            guard let ls = lo.copyNextSampleBuffer(), let rs = ro.copyNextSampleBuffer(),
                  let lpb = CMSampleBufferGetImageBuffer(ls), let rpb = CMSampleBufferGetImageBuffer(rs) else { break }
            let t = CMSampleBufferGetPresentationTimeStamp(ls)
            let left = CMTaggedBuffer(tags: [.stereoView(.leftEye), .videoLayerID(0)], pixelBuffer: lpb)
            let right = CMTaggedBuffer(tags: [.stereoView(.rightEye), .videoLayerID(1)], pixelBuffer: rpb)
            while !input.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 5_000_000) }
            guard adaptor.appendTaggedBuffers([left, right], withPresentationTime: t) else { throw writer.error! }
            n += 1
        }
        input.markAsFinished()
        await writer.finishWriting()
        if writer.status != .completed { throw writer.error! }
        _ = (lr, rr, fps)
        print("wrote \(n) frames \(Int(size.width))x\(Int(size.height)) to \(outURL.path)")
    } catch {
        print("ERROR: \(error)")
        exit(1)
    }
    sem.signal()
}
sem.wait()
